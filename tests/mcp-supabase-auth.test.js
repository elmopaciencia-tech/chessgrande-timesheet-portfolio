import assert from "node:assert/strict";
import {
  passwordSignIn,
  exchangePkceCode,
  refreshSession,
  getUser,
  buildGoogleAuthorizeUrl,
  createCodeVerifier,
  createCodeChallenge,
  SupabaseAuthError,
} from "../mcp-worker/src/supabase-auth.js";

const SUPABASE_URL = "https://project.supabase.test";
const API_KEY = "sb_publishable_test";
const USER_ID = "11111111-2222-4333-8444-555555555555";
const NOW = 1_800_000_000_000;
const now = () => NOW;

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function mockFetch(responder) {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ url: String(url), init, body: init.body ? JSON.parse(init.body) : null });
    return responder(String(url), init);
  };
  fn.calls = calls;
  return fn;
}

const goodSession = {
  access_token: "sb-access-token-AAA",
  refresh_token: "sb-refresh-token-BBB",
  expires_in: 3600,
  expires_at: NOW / 1000 + 3600,
  user: { id: USER_ID, email: "coach@example.com" },
};

async function assertAuthError(promise, kind, label) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof SupabaseAuthError, `${label}: SupabaseAuthError`);
    assert.equal(error.kind, kind, `${label}: kind`);
    for (const secret of ["sb-access-token", "sb-refresh-token", "hunter2", "upstream-detail-secret"]) {
      assert.ok(!String(error.message).includes(secret), `${label}: message leaks ${secret}`);
      assert.ok(!String(error.stack || "").includes(secret), `${label}: stack leaks ${secret}`);
    }
    return true;
  });
}

// ---- password sign-in ----
{
  const fetch = mockFetch(() => jsonResponse(200, goodSession));
  const session = await passwordSignIn({ supabaseUrl: SUPABASE_URL, apiKey: API_KEY, email: "coach@example.com", password: "hunter2", fetch, now });
  assert.deepEqual(session, {
    accessToken: "sb-access-token-AAA",
    refreshToken: "sb-refresh-token-BBB",
    expiresAt: NOW / 1000 + 3600,
    user: { id: USER_ID, email: "coach@example.com" },
  });
  assert.equal(fetch.calls.length, 1);
  assert.equal(fetch.calls[0].url, `${SUPABASE_URL}/auth/v1/token?grant_type=password`);
  assert.equal(fetch.calls[0].init.method, "POST");
  assert.equal(fetch.calls[0].init.headers.apikey, API_KEY);
  assert.deepEqual(fetch.calls[0].body, { email: "coach@example.com", password: "hunter2" });
}

{
  // expires_at missing -> computed from expires_in.
  const fetch = mockFetch(() => jsonResponse(200, { ...goodSession, expires_at: undefined, expires_in: 1200 }));
  const session = await passwordSignIn({ supabaseUrl: SUPABASE_URL, apiKey: API_KEY, email: "a@b.co", password: "x", fetch, now });
  assert.equal(session.expiresAt, NOW / 1000 + 1200);
}

{
  const fetch = mockFetch(() =>
    jsonResponse(400, { error_code: "invalid_credentials", msg: "Invalid login credentials upstream-detail-secret" })
  );
  const promise = passwordSignIn({ supabaseUrl: SUPABASE_URL, apiKey: API_KEY, email: "a@b.co", password: "hunter2", fetch, now });
  await assertAuthError(promise, "invalid_credentials", "wrong password");
  await promise.catch((error) => {
    assert.equal(error.message, "Email or password is incorrect.");
    assert.equal(error.upstreamCode, "invalid_credentials");
    assert.equal(error.isTerminal, true);
  });
}

await assertAuthError(
  passwordSignIn({ supabaseUrl: SUPABASE_URL, apiKey: API_KEY, email: "a@b.co", password: "x", fetch: mockFetch(() => jsonResponse(429, {})), now }),
  "rate_limited",
  "429"
);
await assertAuthError(
  passwordSignIn({ supabaseUrl: SUPABASE_URL, apiKey: API_KEY, email: "a@b.co", password: "x", fetch: mockFetch(() => jsonResponse(503, {})), now }),
  "unavailable",
  "503"
);
await assertAuthError(
  passwordSignIn({
    supabaseUrl: SUPABASE_URL,
    apiKey: API_KEY,
    email: "a@b.co",
    password: "x",
    fetch: mockFetch(() => {
      throw new TypeError("network down upstream-detail-secret");
    }),
    now,
  }),
  "unavailable",
  "network error"
);
await assertAuthError(
  passwordSignIn({
    supabaseUrl: SUPABASE_URL,
    apiKey: API_KEY,
    email: "a@b.co",
    password: "x",
    fetch: mockFetch(() => jsonResponse(200, { ...goodSession, user: { id: "not-a-uuid" } })),
    now,
  }),
  "bad_response",
  "bad user id"
);
await assertAuthError(
  passwordSignIn({
    supabaseUrl: SUPABASE_URL,
    apiKey: API_KEY,
    email: "a@b.co",
    password: "x",
    fetch: mockFetch(() => jsonResponse(200, { ...goodSession, refresh_token: "" })),
    now,
  }),
  "bad_response",
  "missing refresh token"
);
await assertAuthError(
  passwordSignIn({ supabaseUrl: "http://evil.example", apiKey: API_KEY, email: "a@b.co", password: "x", fetch: mockFetch(() => jsonResponse(200, goodSession)), now }),
  "config",
  "non-https supabase url"
);
await assertAuthError(
  passwordSignIn({ supabaseUrl: SUPABASE_URL, apiKey: "", email: "a@b.co", password: "x", fetch: mockFetch(() => jsonResponse(200, goodSession)), now }),
  "config",
  "missing api key"
);

// ---- PKCE code exchange ----
{
  const fetch = mockFetch(() => jsonResponse(200, goodSession));
  const session = await exchangePkceCode({ supabaseUrl: SUPABASE_URL, apiKey: API_KEY, authCode: "code-123", codeVerifier: "v".repeat(64), fetch, now });
  assert.equal(session.user.id, USER_ID);
  assert.equal(fetch.calls[0].url, `${SUPABASE_URL}/auth/v1/token?grant_type=pkce`);
  assert.deepEqual(fetch.calls[0].body, { auth_code: "code-123", code_verifier: "v".repeat(64) });
}
await assertAuthError(
  exchangePkceCode({ supabaseUrl: SUPABASE_URL, apiKey: API_KEY, authCode: "code", codeVerifier: "v".repeat(64), fetch: mockFetch(() => jsonResponse(400, { error_code: "flow_state_not_found" })), now }),
  "session_invalid",
  "bad pkce"
);

// ---- refresh ----
{
  const fetch = mockFetch(() => jsonResponse(200, { ...goodSession, access_token: "sb-access-token-NEW", refresh_token: "sb-refresh-token-NEW" }));
  const session = await refreshSession({ supabaseUrl: SUPABASE_URL, apiKey: API_KEY, refreshToken: "sb-refresh-token-OLD", fetch, now });
  assert.equal(session.accessToken, "sb-access-token-NEW");
  assert.equal(session.refreshToken, "sb-refresh-token-NEW");
  assert.equal(fetch.calls[0].url, `${SUPABASE_URL}/auth/v1/token?grant_type=refresh_token`);
  assert.deepEqual(fetch.calls[0].body, { refresh_token: "sb-refresh-token-OLD" });
}
{
  const promise = refreshSession({
    supabaseUrl: SUPABASE_URL,
    apiKey: API_KEY,
    refreshToken: "sb-refresh-token-OLD",
    fetch: mockFetch(() => jsonResponse(400, { error_code: "refresh_token_already_used" })),
    now,
  });
  await assertAuthError(promise, "session_invalid", "used refresh token");
  await promise.catch((error) => assert.equal(error.isTerminal, true));
}
{
  const promise = refreshSession({ supabaseUrl: SUPABASE_URL, apiKey: API_KEY, refreshToken: "sb-refresh-token-OLD", fetch: mockFetch(() => jsonResponse(502, {})), now });
  await assertAuthError(promise, "unavailable", "refresh 502");
  await promise.catch((error) => assert.equal(error.isTerminal, false));
}

// ---- getUser ----
{
  const fetch = mockFetch(() => jsonResponse(200, { id: USER_ID, email: "coach@example.com" }));
  const result = await getUser({ supabaseUrl: SUPABASE_URL, apiKey: API_KEY, accessToken: "sb-access-token-AAA", fetch });
  assert.deepEqual(result.user, { id: USER_ID, email: "coach@example.com" });
  assert.equal(fetch.calls[0].url, `${SUPABASE_URL}/auth/v1/user`);
  assert.equal(fetch.calls[0].init.method, "GET");
  assert.equal(fetch.calls[0].init.headers.Authorization, "Bearer sb-access-token-AAA");
}
await assertAuthError(
  getUser({ supabaseUrl: SUPABASE_URL, apiKey: API_KEY, accessToken: "sb-access-token-AAA", fetch: mockFetch(() => jsonResponse(401, {})) }),
  "session_invalid",
  "getUser 401"
);

// ---- Google authorize URL (PKCE S256) ----
{
  // RFC 7636 appendix B test vector.
  assert.equal(
    await createCodeChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
    "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
  );
  const verifier = createCodeVerifier();
  assert.match(verifier, /^[A-Za-z0-9_-]{86}$/);
  assert.notEqual(createCodeVerifier(), verifier);

  const { url, codeVerifier } = await buildGoogleAuthorizeUrl({
    supabaseUrl: SUPABASE_URL,
    redirectTo: "https://mcp.example.workers.dev/callback",
    codeVerifier: verifier,
  });
  assert.equal(codeVerifier, verifier);
  const parsed = new URL(url);
  assert.equal(parsed.origin + parsed.pathname, `${SUPABASE_URL}/auth/v1/authorize`);
  assert.equal(parsed.searchParams.get("provider"), "google");
  assert.equal(parsed.searchParams.get("redirect_to"), "https://mcp.example.workers.dev/callback");
  assert.equal(parsed.searchParams.get("code_challenge"), await createCodeChallenge(verifier));
  assert.equal(parsed.searchParams.get("code_challenge_method"), "s256");
  assert.ok(!url.includes(verifier), "the PKCE verifier must never appear in the URL");
}

console.log("mcp supabase auth checks passed");
