// Pending authorization state, kept between the consent page and the login
// result (password POST or Google callback).
//
// Security design:
// - A random 256-bit id is generated per authorization attempt and set as a
//   `__Host-` cookie (HttpOnly; Secure; SameSite=Lax; Path=/). The id never
//   appears in a URL or a page.
// - KV holds the record under `pending:<SHA-256(id)>`, encrypted with AES-GCM
//   under a key derived from the id, so reading KV alone reveals neither the
//   OAuth request nor the Google PKCE verifier, and cannot be turned back into a
//   cookie.
// - Every form on the consent page also carries a separate random CSRF token
//   stored inside the record. A POST must present both the cookie and the
//   matching token (double submit). The Google callback, which arrives as a
//   cross-site top-level GET from Supabase, is bound by the cookie alone, and by
//   PKCE: the Supabase code only exchanges with the verifier held in *this*
//   browser's record.
// - Records expire after 10 minutes (checked in code as well as by KV TTL) and
//   are deleted when consumed, so a completed authorization cannot be replayed.
//
// Attacks this defeats:
// - Attacker starts an authorization and lures a victim into finishing it: the
//   victim's browser lacks the attacker's cookie, so the attacker's form token is
//   useless there, and a fresh /authorize in the victim's browser shows the
//   victim the consent page naming the client and redirect host.
// - Login CSRF (attacker signs the victim's pending authorization in as the
//   attacker): a cross-site POST carries no SameSite=Lax cookie and no CSRF
//   token; a forged /callback carries a Supabase code bound to the attacker's
//   PKCE verifier, which fails against the victim's verifier.
// - Session fixation: the cookie is `__Host-` (no Domain, Secure, Path=/), so a
//   sibling subdomain or plain-http origin cannot plant one, and the record is
//   deleted on success.

export const PENDING_COOKIE_NAME = "__Host-cg-mcp-pending";
export const PENDING_TTL_SECONDS = 600;
export const PENDING_KEY_PREFIX = "pending:";
const KV_MIN_TTL_SECONDS = 60;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function base64UrlEncode(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlDecode(value) {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((value.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function randomToken() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

async function sha256(label, value) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(`${label}:${value}`)));
}

function toHex(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function storageKey(id) {
  return `${PENDING_KEY_PREFIX}${toHex(await sha256("cg-mcp-pending-key", id))}`;
}

async function encryptionKey(id) {
  const raw = await sha256("cg-mcp-pending-enc", id);
  return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

async function sealRecord(id, record) {
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const key = await encryptionKey(id);
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoder.encode(JSON.stringify(record)));
  return JSON.stringify({ v: 1, iv: base64UrlEncode(iv), data: base64UrlEncode(new Uint8Array(ciphertext)) });
}

async function openRecord(id, stored) {
  try {
    const envelope = typeof stored === "string" ? JSON.parse(stored) : stored;
    if (!envelope || envelope.v !== 1 || typeof envelope.iv !== "string" || typeof envelope.data !== "string") {
      return null;
    }
    const key = await encryptionKey(id);
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: base64UrlDecode(envelope.iv) },
      key,
      base64UrlDecode(envelope.data)
    );
    return JSON.parse(decoder.decode(plaintext));
  } catch {
    return null;
  }
}

export function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function readCookie(request, name) {
  const header = request.headers.get("Cookie") || "";
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) {
      return part.slice(index + 1).trim();
    }
  }
  return "";
}

export function pendingCookie(id) {
  return `${PENDING_COOKIE_NAME}=${id}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${PENDING_TTL_SECONDS}`;
}

export function clearPendingCookie() {
  return `${PENDING_COOKIE_NAME}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`;
}

function remainingTtlSeconds(record, nowMs) {
  return Math.max(KV_MIN_TTL_SECONDS, Math.ceil((record.expiresAt - nowMs) / 1000));
}

// Creates a pending record for a validated OAuth request.
// `oauthReq` must come from env.OAUTH_PROVIDER.parseAuthRequest().
// Returns { id, csrfToken, record, setCookie }. `id` belongs only in the cookie.
export async function createPendingAuth(kv, { oauthReq, display = {} }, { now = Date.now } = {}) {
  if (!kv || typeof kv.put !== "function") {
    throw new TypeError("Pending authorization storage is not configured.");
  }
  if (!oauthReq || typeof oauthReq.redirectUri !== "string" || typeof oauthReq.clientId !== "string") {
    throw new TypeError("A parsed authorization request is required.");
  }
  const nowMs = now();
  const id = randomToken();
  const record = {
    oauthReq,
    display,
    csrfToken: randomToken(),
    stage: "consent",
    codeVerifier: null,
    attempts: 0,
    createdAt: nowMs,
    expiresAt: nowMs + PENDING_TTL_SECONDS * 1000,
  };
  await kv.put(await storageKey(id), await sealRecord(id, record), { expirationTtl: PENDING_TTL_SECONDS });
  return { id, csrfToken: record.csrfToken, record, setCookie: pendingCookie(id) };
}

// Loads the pending record bound to this browser.
// - The cookie must be present and well formed.
// - `csrfToken` must match the record unless `allowWithoutCsrf` is true (only
//   for the Google callback, which is protected by PKCE instead).
// - `expectStage`, when given, must equal the record's stage.
// Returns { id, record } or null. Expired or undecryptable records are deleted.
export async function readPendingAuth(kv, request, { csrfToken, allowWithoutCsrf = false, expectStage, now = Date.now } = {}) {
  if (!kv || typeof kv.get !== "function") {
    return null;
  }
  const id = readCookie(request, PENDING_COOKIE_NAME);
  if (!TOKEN_PATTERN.test(id)) {
    return null;
  }
  const key = await storageKey(id);
  const stored = await kv.get(key);
  if (!stored) {
    return null;
  }
  const record = await openRecord(id, stored);
  if (!record || typeof record.expiresAt !== "number" || record.expiresAt <= now()) {
    await kv.delete(key);
    return null;
  }
  if (!allowWithoutCsrf && !timingSafeEqual(String(csrfToken || ""), String(record.csrfToken || ""))) {
    return null;
  }
  if (expectStage && record.stage !== expectStage) {
    return null;
  }
  return { id, record };
}

// Writes an updated record back under the same id, keeping the original expiry.
export async function savePendingAuth(kv, id, record, { now = Date.now } = {}) {
  if (!TOKEN_PATTERN.test(String(id || ""))) {
    throw new TypeError("Invalid pending authorization id.");
  }
  await kv.put(await storageKey(id), await sealRecord(id, record), {
    expirationTtl: remainingTtlSeconds(record, now()),
  });
}

// Deletes the record. Call before completing the authorization so it is single use.
export async function deletePendingAuth(kv, id) {
  if (!TOKEN_PATTERN.test(String(id || ""))) {
    return;
  }
  await kv.delete(await storageKey(id));
}

// Reads and deletes in one step. Same options as readPendingAuth.
// KV has no atomic get-and-delete, so two simultaneous requests from the *same*
// browser could both pass; the cookie binding excludes every other browser.
export async function consumePendingAuth(kv, request, options = {}) {
  const pending = await readPendingAuth(kv, request, options);
  if (!pending) {
    return null;
  }
  await deletePendingAuth(kv, pending.id);
  return pending;
}
