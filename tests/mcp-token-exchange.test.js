import assert from "node:assert/strict";
import { createTokenExchangeCallback } from "../mcp-worker/src/token-exchange.js";

// Stand-in for the library's OAuthError (the real one is injected in index.js).
class FakeOAuthError extends Error {
  constructor(code, options) {
    super(options.description);
    this.name = "OAuthError";
    this.code = code;
    this.options = options;
    this.statusCode = options.statusCode ?? 400;
    this.headers = options.headers;
  }
}

const USER_ID = "11111111-2222-4333-8444-555555555555";
const NOW_MS = 1_800_000_000_000;
const NOW_S = NOW_MS / 1000;
const env = { SUPABASE_URL: "https://project.supabase.test", SUPABASE_ANON_KEY: "sb_publishable_test" };
const quietLog = { warn() {} };

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function mockFetch(responder) {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ url: String(url), body: init.body ? JSON.parse(init.body) : null });
    return responder(String(url), init);
  };
  fn.calls = calls;
  return fn;
}

function baseProps(overrides = {}) {
  return {
    userId: USER_ID,
    email: "coach@example.com",
    supabaseAccessToken: "sb-access-OLD",
    supabaseRefreshToken: "sb-refresh-OLD",
    supabaseExpiresAt: NOW_S + 3000,
    ...overrides,
  };
}

function make(fetch) {
  return createTokenExchangeCallback({ OAuthError: FakeOAuthError, fetch, now: () => NOW_MS, log: quietLog });
}

assert.throws(() => createTokenExchangeCallback({}), TypeError, "OAuthError injection is required");

// ---- refresh_token: refresh updates props and TTL ----
{
  const fetch = mockFetch(() =>
    jsonResponse(200, {
      access_token: "sb-access-NEW",
      refresh_token: "sb-refresh-NEW",
      expires_at: NOW_S + 3600,
      user: { id: USER_ID, email: "coach@example.com" },
    })
  );
  const callback = make(fetch);
  const result = await callback({ grantType: "refresh_token", props: baseProps(), env });
  assert.equal(fetch.calls.length, 1);
  assert.equal(fetch.calls[0].url, "https://project.supabase.test/auth/v1/token?grant_type=refresh_token");
  assert.deepEqual(fetch.calls[0].body, { refresh_token: "sb-refresh-OLD" });
  assert.deepEqual(result.newProps, {
    userId: USER_ID,
    email: "coach@example.com",
    supabaseAccessToken: "sb-access-NEW",
    supabaseRefreshToken: "sb-refresh-NEW",
    supabaseExpiresAt: NOW_S + 3600,
  });
  assert.equal(result.accessTokenProps.supabaseAccessToken, "sb-access-NEW");
  assert.ok(!("supabaseRefreshToken" in result.accessTokenProps), "access tokens never carry the Supabase refresh token");
  assert.equal(result.accessTokenTTL, 1800, "capped at the configured access TTL");
}

// TTL no longer than the Supabase token's remaining life (minus skew).
{
  const fetch = mockFetch(() =>
    jsonResponse(200, {
      access_token: "sb-access-NEW",
      refresh_token: "sb-refresh-NEW",
      expires_in: 600,
      user: { id: USER_ID, email: "coach@example.com" },
    })
  );
  const result = await make(fetch)({ grantType: "refresh_token", props: baseProps(), env });
  assert.equal(result.accessTokenTTL, 540);
}

// Retrying with the previous refresh token: the library hands the callback the
// latest grant props, and the callback refreshes from exactly those.
{
  const fetch = mockFetch(() =>
    jsonResponse(200, {
      access_token: "sb-access-3",
      refresh_token: "sb-refresh-3",
      expires_at: NOW_S + 3600,
      user: { id: USER_ID, email: "coach@example.com" },
    })
  );
  const latest = baseProps({ supabaseAccessToken: "sb-access-2", supabaseRefreshToken: "sb-refresh-2" });
  const result = await make(fetch)({ grantType: "refresh_token", props: latest, env });
  assert.deepEqual(fetch.calls[0].body, { refresh_token: "sb-refresh-2" });
  assert.equal(result.newProps.supabaseRefreshToken, "sb-refresh-3");
}

// ---- upstream failure fails the exchange ----
async function expectOAuthError(promise, code, label) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof FakeOAuthError, `${label}: is OAuthError`);
    assert.equal(error.code, code, `${label}: code`);
    for (const secret of ["sb-access", "sb-refresh", "upstream-secret"]) {
      assert.ok(!error.message.includes(secret), `${label}: leaks ${secret}`);
      assert.ok(!JSON.stringify(error.options).includes(secret), `${label}: options leak ${secret}`);
    }
    return true;
  });
}

await expectOAuthError(
  make(mockFetch(() => jsonResponse(400, { error_code: "refresh_token_already_used", msg: "upstream-secret" })))({
    grantType: "refresh_token",
    props: baseProps(),
    env,
  }),
  "invalid_grant",
  "revoked refresh token"
);
await expectOAuthError(
  make(mockFetch(() => jsonResponse(503, {})))({ grantType: "refresh_token", props: baseProps(), env }),
  "temporarily_unavailable",
  "supabase down"
);
await expectOAuthError(
  make(mockFetch(() => jsonResponse(429, {})))({ grantType: "refresh_token", props: baseProps(), env }),
  "temporarily_unavailable",
  "supabase rate limited"
);
await expectOAuthError(
  make(
    mockFetch(() => {
      throw new TypeError("network upstream-secret");
    })
  )({ grantType: "refresh_token", props: baseProps(), env }),
  "temporarily_unavailable",
  "network error"
);
await expectOAuthError(
  make(
    mockFetch(() =>
      jsonResponse(200, {
        access_token: "sb-access-NEW",
        refresh_token: "sb-refresh-NEW",
        expires_at: NOW_S + 3600,
        user: { id: "99999999-2222-4333-8444-555555555555", email: "someone-else@example.com" },
      })
    )
  )({ grantType: "refresh_token", props: baseProps(), env }),
  "invalid_grant",
  "different user"
);
await expectOAuthError(
  make(mockFetch(() => jsonResponse(200, {})))({ grantType: "refresh_token", props: baseProps({ supabaseRefreshToken: "" }), env }),
  "invalid_grant",
  "no refresh token in props"
);
await expectOAuthError(
  make(mockFetch(() => jsonResponse(200, {})))({ grantType: "refresh_token", props: {}, env }),
  "invalid_grant",
  "empty props"
);
await expectOAuthError(
  make(
    mockFetch(() =>
      jsonResponse(200, {
        access_token: "sb-access-NEW",
        refresh_token: "sb-refresh-NEW",
        expires_in: 30,
        user: { id: USER_ID, email: "coach@example.com" },
      })
    )
  )({ grantType: "refresh_token", props: baseProps(), env }),
  "temporarily_unavailable",
  "supabase token too short-lived"
);

// ---- authorization_code ----
{
  const fetch = mockFetch(() => {
    throw new Error("should not be called");
  });
  const result = await make(fetch)({ grantType: "authorization_code", props: baseProps({ supabaseExpiresAt: NOW_S + 1000 }), env });
  assert.equal(fetch.calls.length, 0, "fresh Supabase token is not refreshed at code exchange");
  assert.equal(result.newProps, undefined, "grant props unchanged");
  assert.equal(result.accessTokenTTL, 940);
  assert.ok(!("supabaseRefreshToken" in result.accessTokenProps));
  assert.equal(result.accessTokenProps.supabaseAccessToken, "sb-access-OLD");
}
{
  // Nearly expired Supabase token at code exchange -> refresh first.
  const fetch = mockFetch(() =>
    jsonResponse(200, {
      access_token: "sb-access-NEW",
      refresh_token: "sb-refresh-NEW",
      expires_at: NOW_S + 3600,
      user: { id: USER_ID, email: "coach@example.com" },
    })
  );
  const result = await make(fetch)({ grantType: "authorization_code", props: baseProps({ supabaseExpiresAt: NOW_S + 90 }), env });
  assert.equal(fetch.calls.length, 1);
  assert.equal(result.newProps.supabaseRefreshToken, "sb-refresh-NEW");
  assert.equal(result.accessTokenTTL, 1800);
}

// Other grant types keep library defaults.
assert.equal(
  await make(mockFetch(() => jsonResponse(200, {})))({ grantType: "urn:ietf:params:oauth:grant-type:token-exchange", props: baseProps(), env }),
  undefined
);

console.log("mcp token exchange checks passed");
