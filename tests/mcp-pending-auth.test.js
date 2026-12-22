import assert from "node:assert/strict";
import {
  createPendingAuth,
  readPendingAuth,
  savePendingAuth,
  consumePendingAuth,
  clearPendingCookie,
  PENDING_COOKIE_NAME,
  PENDING_TTL_SECONDS,
  timingSafeEqual,
} from "../mcp-worker/src/pending-auth.js";

function createKv() {
  const store = new Map();
  const puts = [];
  return {
    store,
    puts,
    async get(key) {
      return store.has(key) ? store.get(key) : null;
    },
    async put(key, value, options) {
      puts.push({ key, value, options });
      store.set(key, value);
    },
    async delete(key) {
      store.delete(key);
    },
  };
}

function cookieValue(setCookie) {
  const match = setCookie.match(new RegExp(`^${PENDING_COOKIE_NAME}=([^;]*)`));
  return match ? match[1] : "";
}

function requestWithCookie(cookie) {
  return new Request("https://mcp.example/login", {
    method: "POST",
    headers: cookie ? { Cookie: cookie } : {},
  });
}

let clock = 1_800_000_000_000;
const now = () => clock;

const oauthReq = {
  responseType: "code",
  clientId: "client-1",
  redirectUri: "https://claude.ai/api/mcp/auth_callback",
  scope: ["drafts"],
  state: "client-state",
  codeChallenge: "challenge",
  codeChallengeMethod: "S256",
};

const kv = createKv();
const created = await createPendingAuth(kv, { oauthReq, display: { clientName: "Claude" } }, { now });

// Cookie attributes.
assert.match(created.setCookie, /^__Host-cg-mcp-pending=[A-Za-z0-9_-]{43}; /);
for (const attribute of ["Path=/", "Secure", "HttpOnly", "SameSite=Lax", `Max-Age=${PENDING_TTL_SECONDS}`]) {
  assert.ok(created.setCookie.split("; ").includes(attribute), `cookie has ${attribute}`);
}
assert.ok(!/Domain=/i.test(created.setCookie), "__Host- cookie must not set Domain");
assert.equal(cookieValue(created.setCookie), created.id);
assert.match(created.csrfToken, /^[A-Za-z0-9_-]{43}$/);
assert.notEqual(created.csrfToken, created.id);

// KV: hashed key, 10-minute TTL, encrypted body.
assert.equal(kv.puts.length, 1);
assert.match(kv.puts[0].key, /^pending:[0-9a-f]{64}$/);
assert.ok(!kv.puts[0].key.includes(created.id), "KV key must not contain the cookie id");
assert.equal(kv.puts[0].options.expirationTtl, 600);
const storedText = kv.puts[0].value;
for (const plaintext of [created.id, created.csrfToken, "client-state", "claude.ai", "challenge"]) {
  assert.ok(!storedText.includes(plaintext), `stored record must not contain ${plaintext} in clear`);
}

const cookie = `other=1; ${PENDING_COOKIE_NAME}=${created.id}; more=2`;

// Requires the cookie.
assert.equal(await readPendingAuth(kv, requestWithCookie(""), { csrfToken: created.csrfToken, now }), null);
// Requires the matching CSRF token.
assert.equal(await readPendingAuth(kv, requestWithCookie(cookie), { csrfToken: "", now }), null);
assert.equal(await readPendingAuth(kv, requestWithCookie(cookie), { csrfToken: "x".repeat(43), now }), null);
assert.equal(await readPendingAuth(kv, requestWithCookie(cookie), { now }), null, "csrf required by default");
// A different (attacker's) cookie with the victim's token fails.
const attacker = await createPendingAuth(kv, { oauthReq, display: {} }, { now });
assert.equal(
  await readPendingAuth(kv, requestWithCookie(`${PENDING_COOKIE_NAME}=${attacker.id}`), { csrfToken: created.csrfToken, now }),
  null
);
// Garbage cookie.
assert.equal(await readPendingAuth(kv, requestWithCookie(`${PENDING_COOKIE_NAME}=../../etc`), { csrfToken: created.csrfToken, now }), null);

// Correct cookie + token works.
const loaded = await readPendingAuth(kv, requestWithCookie(cookie), { csrfToken: created.csrfToken, now });
assert.ok(loaded);
assert.deepEqual(loaded.record.oauthReq, oauthReq);
assert.equal(loaded.record.stage, "consent");

// Stage check.
assert.equal(await readPendingAuth(kv, requestWithCookie(cookie), { csrfToken: created.csrfToken, expectStage: "google", now }), null);

// Update to google stage keeps expiry; the verifier is stored encrypted.
clock += 60_000;
await savePendingAuth(kv, loaded.id, { ...loaded.record, stage: "google", codeVerifier: "verifier-xyz" }, { now });
const lastPut = kv.puts.at(-1);
assert.ok(!lastPut.value.includes("verifier-xyz"));
assert.equal(lastPut.options.expirationTtl, 540, "remaining TTL is kept, not reset");
const googleStage = await readPendingAuth(kv, requestWithCookie(cookie), { allowWithoutCsrf: true, expectStage: "google", now });
assert.equal(googleStage.record.codeVerifier, "verifier-xyz");

// Single use.
const consumed = await consumePendingAuth(kv, requestWithCookie(cookie), { allowWithoutCsrf: true, expectStage: "google", now });
assert.ok(consumed);
assert.equal(await consumePendingAuth(kv, requestWithCookie(cookie), { allowWithoutCsrf: true, expectStage: "google", now }), null);
assert.equal(await readPendingAuth(kv, requestWithCookie(cookie), { csrfToken: created.csrfToken, now }), null);

// Expiry is enforced in code even if KV still returns the record.
const expiring = await createPendingAuth(kv, { oauthReq, display: {} }, { now });
clock += PENDING_TTL_SECONDS * 1000 + 1;
assert.equal(
  await readPendingAuth(kv, requestWithCookie(`${PENDING_COOKIE_NAME}=${expiring.id}`), { csrfToken: expiring.csrfToken, now }),
  null
);

// Tampered ciphertext is rejected.
const tampered = await createPendingAuth(kv, { oauthReq, display: {} }, { now });
const tamperedKey = kv.puts.at(-1).key;
const envelope = JSON.parse(kv.store.get(tamperedKey));
envelope.data = envelope.data.slice(0, -4) + (envelope.data.endsWith("AAAA") ? "BBBB" : "AAAA");
kv.store.set(tamperedKey, JSON.stringify(envelope));
assert.equal(
  await readPendingAuth(kv, requestWithCookie(`${PENDING_COOKIE_NAME}=${tampered.id}`), { csrfToken: tampered.csrfToken, now }),
  null
);

// Clearing cookie.
assert.match(clearPendingCookie(), /^__Host-cg-mcp-pending=; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=0$/);

assert.equal(timingSafeEqual("abc", "abc"), true);
assert.equal(timingSafeEqual("abc", "abd"), false);
assert.equal(timingSafeEqual("abc", "abcd"), false);

console.log("mcp pending auth checks passed");
