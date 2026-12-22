// Supabase Auth REST calls used by the MCP authorization flow.
//
// Every function takes its dependencies (supabaseUrl, apiKey, fetch, clock) as
// arguments so tests can mock them. Successful calls return
//   { accessToken, refreshToken, expiresAt, user: { id, email } }
// where expiresAt is a Unix time in seconds. Failures throw SupabaseAuthError,
// whose `message` is a generic sentence safe to show to a user. Error objects
// never carry tokens, passwords, or raw upstream response bodies.

const REQUEST_TIMEOUT_MS = 10_000;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UPSTREAM_CODE_PATTERN = /^[a-z0-9_]{1,64}$/;
const MAX_TOKEN_LENGTH = 8192;

export const AUTH_ERROR_MESSAGES = Object.freeze({
  invalid_credentials: "Email or password is incorrect.",
  rate_limited: "Too many sign-in attempts. Please wait a minute and try again.",
  unavailable: "Sign-in is temporarily unavailable. Please try again in a few minutes.",
  session_invalid: "Your sign-in has ended. Please sign in again.",
  sign_in_failed: "Sign-in could not be completed. Please start again from your app.",
  config: "Sign-in is not configured correctly. Please contact a manager.",
});

// kind:
//   invalid_credentials  wrong email/password (or unconfirmed account)
//   session_invalid      refresh token / PKCE code rejected for good
//   rate_limited         Supabase answered 429
//   unavailable          network failure, timeout, or 5xx
//   bad_response         Supabase answered 2xx with an unusable body
//   config               missing or invalid Supabase URL / key
export class SupabaseAuthError extends Error {
  constructor(kind, { status = 0, upstreamCode = "" } = {}) {
    const messageKey = kind === "bad_response" ? "unavailable" : kind;
    super(AUTH_ERROR_MESSAGES[messageKey] || AUTH_ERROR_MESSAGES.sign_in_failed);
    this.name = "SupabaseAuthError";
    this.kind = kind;
    this.status = status;
    // Supabase error codes (e.g. "invalid_credentials") are not secrets; keep
    // them for logs, but only in a strictly sanitized form.
    this.upstreamCode = UPSTREAM_CODE_PATTERN.test(String(upstreamCode)) ? String(upstreamCode) : "";
  }

  // True when retrying with the same credential can never succeed.
  get isTerminal() {
    return this.kind === "invalid_credentials" || this.kind === "session_invalid";
  }
}

function authBase(supabaseUrl) {
  let url;
  try {
    url = new URL(String(supabaseUrl || ""));
  } catch {
    throw new SupabaseAuthError("config");
  }
  const isLocal = url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1");
  if ((url.protocol !== "https:" && !isLocal) || url.username || url.password || url.search || url.hash) {
    throw new SupabaseAuthError("config");
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}/auth/v1`;
}

function requireApiKey(apiKey) {
  if (typeof apiKey !== "string" || !apiKey.trim()) {
    throw new SupabaseAuthError("config");
  }
  return apiKey.trim();
}

function timeoutSignal() {
  return typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
    ? AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    : undefined;
}

async function callAuth(fetchImpl, url, init) {
  if (typeof fetchImpl !== "function") {
    throw new SupabaseAuthError("config");
  }
  let response;
  try {
    response = await fetchImpl(url, { ...init, signal: timeoutSignal() });
  } catch {
    throw new SupabaseAuthError("unavailable");
  }
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  return { response, body };
}

function upstreamCodeOf(body) {
  if (!body || typeof body !== "object") return "";
  return String(body.error_code || body.code || body.error || "").toLowerCase();
}

function failureFromResponse(response, body, terminalKind) {
  const status = response.status;
  const upstreamCode = upstreamCodeOf(body);
  if (status === 429) {
    return new SupabaseAuthError("rate_limited", { status, upstreamCode });
  }
  if (status >= 500) {
    return new SupabaseAuthError("unavailable", { status, upstreamCode });
  }
  return new SupabaseAuthError(terminalKind, { status, upstreamCode });
}

function normalizeUser(rawUser) {
  const id = typeof rawUser?.id === "string" ? rawUser.id : "";
  if (!UUID_PATTERN.test(id)) {
    return null;
  }
  const email = typeof rawUser?.email === "string" && rawUser.email.length <= 320 ? rawUser.email : null;
  return { id: id.toLowerCase(), email };
}

function isTokenString(value) {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_TOKEN_LENGTH && !/\s/.test(value);
}

function toSession(body, nowMs) {
  const accessToken = body?.access_token;
  const refreshToken = body?.refresh_token;
  const user = normalizeUser(body?.user);
  if (!isTokenString(accessToken) || !isTokenString(refreshToken) || !user) {
    throw new SupabaseAuthError("bad_response");
  }
  const nowSeconds = Math.floor(nowMs / 1000);
  let expiresAt = Number(body.expires_at);
  if (!Number.isFinite(expiresAt) || expiresAt <= 0) {
    const expiresIn = Number(body.expires_in);
    if (!Number.isFinite(expiresIn) || expiresIn <= 0) {
      throw new SupabaseAuthError("bad_response");
    }
    expiresAt = nowSeconds + expiresIn;
  }
  return { accessToken, refreshToken, expiresAt: Math.floor(expiresAt), user };
}

function jsonPost(apiKey, payload) {
  return {
    method: "POST",
    headers: {
      apikey: apiKey,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(payload),
  };
}

export async function passwordSignIn({ supabaseUrl, apiKey, email, password, fetch: fetchImpl, now = Date.now }) {
  const base = authBase(supabaseUrl);
  const key = requireApiKey(apiKey);
  if (typeof email !== "string" || !email || typeof password !== "string" || !password) {
    throw new SupabaseAuthError("invalid_credentials");
  }
  const { response, body } = await callAuth(
    fetchImpl,
    `${base}/token?grant_type=password`,
    jsonPost(key, { email, password })
  );
  if (!response.ok) {
    throw failureFromResponse(response, body, "invalid_credentials");
  }
  return toSession(body, now());
}

export async function exchangePkceCode({ supabaseUrl, apiKey, authCode, codeVerifier, fetch: fetchImpl, now = Date.now }) {
  const base = authBase(supabaseUrl);
  const key = requireApiKey(apiKey);
  if (!isTokenString(authCode) || !isTokenString(codeVerifier)) {
    throw new SupabaseAuthError("session_invalid");
  }
  const { response, body } = await callAuth(
    fetchImpl,
    `${base}/token?grant_type=pkce`,
    jsonPost(key, { auth_code: authCode, code_verifier: codeVerifier })
  );
  if (!response.ok) {
    throw failureFromResponse(response, body, "session_invalid");
  }
  return toSession(body, now());
}

export async function refreshSession({ supabaseUrl, apiKey, refreshToken, fetch: fetchImpl, now = Date.now }) {
  const base = authBase(supabaseUrl);
  const key = requireApiKey(apiKey);
  if (!isTokenString(refreshToken)) {
    throw new SupabaseAuthError("session_invalid");
  }
  const { response, body } = await callAuth(
    fetchImpl,
    `${base}/token?grant_type=refresh_token`,
    jsonPost(key, { refresh_token: refreshToken })
  );
  if (!response.ok) {
    throw failureFromResponse(response, body, "session_invalid");
  }
  return toSession(body, now());
}

// Returns the same shape as the other calls for uniformity; refreshToken and
// expiresAt are null because /user does not issue tokens.
export async function getUser({ supabaseUrl, apiKey, accessToken, fetch: fetchImpl }) {
  const base = authBase(supabaseUrl);
  const key = requireApiKey(apiKey);
  if (!isTokenString(accessToken)) {
    throw new SupabaseAuthError("session_invalid");
  }
  const { response, body } = await callAuth(fetchImpl, `${base}/user`, {
    method: "GET",
    headers: {
      apikey: key,
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
    },
  });
  if (!response.ok) {
    throw failureFromResponse(response, body, "session_invalid");
  }
  const user = normalizeUser(body);
  if (!user) {
    throw new SupabaseAuthError("bad_response");
  }
  return { accessToken, refreshToken: null, expiresAt: null, user };
}

// ---- PKCE helpers ----

function base64UrlEncode(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function createCodeVerifier() {
  // 64 random bytes -> 86 base64url characters (RFC 7636 allows 43-128).
  const bytes = new Uint8Array(64);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

export async function createCodeChallenge(codeVerifier) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(codeVerifier));
  return base64UrlEncode(new Uint8Array(digest));
}

// Builds the browser redirect to Supabase's Google sign-in. Only the S256
// challenge goes into the URL; the verifier is returned to the caller, which
// must keep it server-side (see pending-auth.js).
export async function buildGoogleAuthorizeUrl({ supabaseUrl, redirectTo, codeVerifier = createCodeVerifier() }) {
  const base = authBase(supabaseUrl);
  let redirect;
  try {
    redirect = new URL(String(redirectTo || ""));
  } catch {
    throw new SupabaseAuthError("config");
  }
  if (!isTokenString(codeVerifier) || codeVerifier.length < 43 || codeVerifier.length > 128) {
    throw new SupabaseAuthError("config");
  }
  const url = new URL(`${base}/authorize`);
  url.searchParams.set("provider", "google");
  url.searchParams.set("redirect_to", redirect.href);
  url.searchParams.set("code_challenge", await createCodeChallenge(codeVerifier));
  url.searchParams.set("code_challenge_method", "s256");
  return { url: url.href, codeVerifier };
}
