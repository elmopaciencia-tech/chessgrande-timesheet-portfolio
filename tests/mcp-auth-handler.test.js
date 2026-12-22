import assert from "node:assert/strict";
import { createDefaultHandler } from "../mcp-worker/src/auth-handler.js";
import { createCodeChallenge } from "../mcp-worker/src/supabase-auth.js";
import { PENDING_COOKIE_NAME } from "../mcp-worker/src/pending-auth.js";

const ORIGIN = "https://mcp.example.workers.dev";
const USER_ID = "11111111-2222-4333-8444-555555555555";
const NOW_MS = 1_800_000_000_000;
const SB_ACCESS = "sb-access-token-SECRET-AAA";
const SB_REFRESH = "sb-refresh-token-SECRET-BBB";
const PASSWORD = "correct horse battery staple";

// ---- mocks ----

class FakeAuthorizationError extends Error {
  constructor(code, { description, redirectUri, state } = {}) {
    super(description);
    this.name = "AuthorizationError";
    this.code = code;
    this.description = description;
    if (redirectUri) {
      this.redirectUri = redirectUri;
      const target = new URL(redirectUri);
      target.searchParams.set("error", code);
      if (state) target.searchParams.set("state", state);
      this.redirectTo = target.href;
    }
  }
}

function createKv() {
  const store = new Map();
  return {
    store,
    async get(key) {
      return store.has(key) ? store.get(key) : null;
    },
    async put(key, value) {
      store.set(key, value);
    },
    async delete(key) {
      store.delete(key);
    },
  };
}

function createProvider(clients) {
  const completed = [];
  return {
    completed,
    async parseAuthRequest(request) {
      const url = new URL(request.url);
      const clientId = url.searchParams.get("client_id") || "";
      const client = clients[clientId];
      if (!client) throw new FakeAuthorizationError("invalid_request", { description: "Invalid client_id" });
      const redirectUri = url.searchParams.get("redirect_uri") || "";
      if (!client.redirectUris.includes(redirectUri)) {
        throw new FakeAuthorizationError("invalid_request", { description: "Invalid redirect URI" });
      }
      const state = url.searchParams.get("state") || "";
      if (url.searchParams.get("response_type") !== "code") {
        throw new FakeAuthorizationError("unsupported_response_type", { description: "bad", redirectUri, state });
      }
      return {
        responseType: "code",
        clientId,
        redirectUri,
        scope: (url.searchParams.get("scope") || "").split(" ").filter(Boolean),
        state,
        codeChallenge: url.searchParams.get("code_challenge") || undefined,
        codeChallengeMethod: "S256",
        resource: `${ORIGIN}/mcp`,
        issuer: ORIGIN,
      };
    },
    async lookupClient(clientId) {
      const client = clients[clientId];
      return client ? { clientId, redirectUris: client.redirectUris, clientName: client.clientName, tokenEndpointAuthMethod: "none" } : null;
    },
    async completeAuthorization(options) {
      completed.push(options);
      const url = new URL(options.request.redirectUri);
      url.searchParams.set("code", `${options.userId}:grant:mcp-code`);
      if (options.request.state) url.searchParams.set("state", options.request.state);
      if (options.request.issuer) url.searchParams.set("iss", options.request.issuer);
      return { redirectTo: url.href };
    },
  };
}

function allowAll() {
  const calls = [];
  return { calls, async limit(options) { calls.push(options); return { success: true }; } };
}
function denyAll() {
  return { async limit() { return { success: false }; } };
}

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function createSupabaseFetch() {
  const calls = [];
  const fn = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url: String(url), body });
    const href = String(url);
    const session = {
      access_token: SB_ACCESS,
      refresh_token: SB_REFRESH,
      expires_in: 3600,
      user: { id: USER_ID, email: "coach@example.com" },
    };
    if (href.endsWith("/token?grant_type=password")) {
      return body.password === PASSWORD ? jsonResponse(200, session) : jsonResponse(400, { error_code: "invalid_credentials" });
    }
    if (href.endsWith("/token?grant_type=pkce")) {
      const expected = fn.expectedChallenge;
      const actual = await createCodeChallenge(body.code_verifier);
      return body.auth_code === "good-google-code" && actual === expected
        ? jsonResponse(200, session)
        : jsonResponse(400, { error_code: "flow_state_not_found" });
    }
    return jsonResponse(404, {});
  };
  fn.calls = calls;
  return fn;
}

const logLines = [];
const log = {
  log: (...args) => logLines.push(args.join(" ")),
  warn: (...args) => logLines.push(args.join(" ")),
  error: (...args) => logLines.push(args.join(" ")),
};

const HOSTILE_NAME = `<script>alert(1)</script>"' onmouseover=alert(2) <img src=x onerror=alert(3)>‮gnp.exe`;

function setup({ ipLimiter = allowAll(), emailLimiter = allowAll(), extraEnv = {} } = {}) {
  const supabaseFetch = createSupabaseFetch();
  const provider = createProvider({
    claude: { clientName: "Claude", redirectUris: ["https://claude.ai/api/mcp/auth_callback"] },
    hostile: { clientName: HOSTILE_NAME, redirectUris: ["https://claude.ai/api/mcp/auth_callback"] },
    evil: { clientName: "Claude", redirectUris: ["https://claude.ai.evil.com/api/mcp/auth_callback", "https://evil.com/cb"] },
    desktop: { clientName: "Desktop", redirectUris: ["http://localhost:6274/oauth/callback"] },
  });
  const env = {
    OAUTH_PROVIDER: provider,
    OAUTH_KV: createKv(),
    SUPABASE_URL: "https://project.supabase.test",
    SUPABASE_ANON_KEY: "sb_publishable_test",
    ALLOWED_REDIRECT_URIS: "",
    LOGIN_IP_LIMITER: ipLimiter,
    LOGIN_EMAIL_LIMITER: emailLimiter,
    ...extraEnv,
  };
  const handler = createDefaultHandler({ fetch: supabaseFetch, now: () => NOW_MS, log });
  return { handler, env, provider, supabaseFetch };
}

function authorizeUrl(clientId, redirectUri, extra = {}) {
  const url = new URL(`${ORIGIN}/authorize`);
  url.searchParams.set("response_type", extra.responseType || "code");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("state", "client-state-123");
  url.searchParams.set("code_challenge", "client-challenge");
  url.searchParams.set("code_challenge_method", "S256");
  return url.href;
}

async function startAuthorization(handler, env, clientId = "claude", redirectUri = "https://claude.ai/api/mcp/auth_callback") {
  const response = await handler.fetch(new Request(authorizeUrl(clientId, redirectUri)), env);
  const html = await response.text();
  const setCookie = response.headers.get("Set-Cookie") || "";
  const cookieMatch = setCookie.match(new RegExp(`${PENDING_COOKIE_NAME}=([A-Za-z0-9_-]+)`));
  const csrfMatch = html.match(/name="csrf" value="([^"]+)"/);
  return { response, html, cookie: cookieMatch ? `${PENDING_COOKIE_NAME}=${cookieMatch[1]}` : "", csrf: csrfMatch ? csrfMatch[1] : "" };
}

function post(path, fields, { cookie, headers = {} } = {}) {
  return new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "Sec-Fetch-Site": "same-origin",
      Origin: ORIGIN,
      "CF-Connecting-IP": "203.0.113.7",
      ...(cookie ? { Cookie: cookie } : {}),
      ...headers,
    },
    body: new URLSearchParams(fields).toString(),
  });
}

function assertNoSecrets(text, label) {
  for (const secret of [SB_ACCESS, SB_REFRESH, PASSWORD]) {
    assert.ok(!String(text).includes(secret), `${label} must not contain ${secret}`);
  }
}

function assertSecurityHeaders(response, label) {
  assert.equal(response.headers.get("Cache-Control"), "no-store", `${label}: Cache-Control`);
  assert.equal(response.headers.get("X-Frame-Options"), "DENY", `${label}: X-Frame-Options`);
  assert.equal(response.headers.get("Referrer-Policy"), "no-referrer", `${label}: Referrer-Policy`);
  assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff", `${label}: nosniff`);
  const csp = response.headers.get("Content-Security-Policy") || "";
  assert.ok(csp.includes("default-src 'none'"), `${label}: default-src`);
  assert.ok(csp.includes("frame-ancestors 'none'"), `${label}: frame-ancestors`);
  assert.ok(!csp.includes("form-action"), `${label}: no form-action directive`);
  assert.ok(!csp.includes("script-src"), `${label}: no script sources`);
}

// ---- disallowed redirect never redirects ----
{
  const { handler, env, provider } = setup();
  for (const uri of ["https://claude.ai.evil.com/api/mcp/auth_callback", "https://evil.com/cb"]) {
    const response = await handler.fetch(new Request(authorizeUrl("evil", uri)), env);
    assert.equal(response.status, 400, `${uri}: rendered locally`);
    assert.equal(response.headers.get("Location"), null, `${uri}: no redirect`);
    assert.equal(response.headers.get("Set-Cookie"), null, `${uri}: no pending state`);
    assert.ok((await response.text()).includes("approved list"));
    assertSecurityHeaders(response, uri);
  }
  // A library error that would redirect to a disallowed URI is rendered instead.
  const badType = await handler.fetch(new Request(authorizeUrl("evil", "https://evil.com/cb", { responseType: "token" })), env);
  assert.equal(badType.status, 400);
  assert.equal(badType.headers.get("Location"), null);
  // ...but to an allowed URI the error redirect is fine.
  const okType = await handler.fetch(
    new Request(authorizeUrl("claude", "https://claude.ai/api/mcp/auth_callback", { responseType: "token" })),
    env
  );
  assert.equal(okType.status, 302);
  assert.ok(okType.headers.get("Location").startsWith("https://claude.ai/api/mcp/auth_callback?error=unsupported_response_type"));
  // Unknown client and unregistered redirect: rendered, never redirected.
  const unknown = await handler.fetch(new Request(authorizeUrl("nobody", "https://claude.ai/api/mcp/auth_callback")), env);
  assert.equal(unknown.status, 400);
  assert.equal(unknown.headers.get("Location"), null);
  const unregistered = await handler.fetch(new Request(authorizeUrl("claude", "https://evil.com/cb")), env);
  assert.equal(unregistered.status, 400);
  assert.equal(unregistered.headers.get("Location"), null);
  assert.equal(provider.completed.length, 0);
  assert.equal(env.OAUTH_KV.store.size, 0);
}

// ---- consent page: escaping, headers, content ----
{
  const { handler, env } = setup();
  const { response, html, cookie, csrf } = await startAuthorization(handler, env, "hostile");
  assert.equal(response.status, 200);
  assertSecurityHeaders(response, "consent page");
  assert.ok(cookie, "pending cookie set");
  assert.match(response.headers.get("Set-Cookie"), /HttpOnly; SameSite=Lax/);
  assert.ok(csrf);
  assert.ok(!/<script/i.test(html), "no script element, hostile or otherwise");
  assert.ok(!html.includes("<img src=x"), "hostile markup is escaped");
  assert.ok(!html.includes("onmouseover=alert"), "attribute injection is escaped");
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"), "name shown as text");
  assert.ok(!html.includes("‮"), "bidi override removed");
  assert.ok(html.includes("claude.ai"), "redirect host shown");
  assert.ok(html.includes("has not been checked"), "client name marked self-declared");
  assert.ok(html.includes("Submit your timesheet"), "lists what it cannot do");
  assert.ok(html.includes("anyone else"), "states no access to others' entries");
  assert.ok(html.includes("bank details"), "states no bank details");
  assert.ok(html.includes("receipts"), "states no receipts");
  assert.ok(!html.includes(cookie.split("=")[1]), "cookie id never in the page");
}

{
  // Loopback redirect gets a warning.
  const { handler, env } = setup();
  const { html } = await startAuthorization(handler, env, "desktop", "http://localhost:6274/oauth/callback");
  assert.ok(html.includes("program on this computer"));
  assert.ok(html.includes("localhost:6274"));
}

// ---- login without the cookie / wrong CSRF / cross-site ----
{
  const { handler, env, provider, supabaseFetch } = setup();
  const { cookie, csrf } = await startAuthorization(handler, env);

  const noCookie = await handler.fetch(post("/login", { csrf, email: "coach@example.com", password: PASSWORD }), env);
  assert.equal(noCookie.status, 400);
  assert.equal(noCookie.headers.get("Location"), null);

  const wrongCsrf = await handler.fetch(post("/login", { csrf: "A".repeat(43), email: "coach@example.com", password: PASSWORD }, { cookie }), env);
  assert.equal(wrongCsrf.status, 400);

  const crossSite = await handler.fetch(
    post("/login", { csrf, email: "coach@example.com", password: PASSWORD }, { cookie, headers: { "Sec-Fetch-Site": "cross-site" } }),
    env
  );
  assert.equal(crossSite.status, 403);

  const foreignOrigin = await handler.fetch(
    post("/login", { csrf, email: "coach@example.com", password: PASSWORD }, { cookie, headers: { Origin: "https://evil.example", "Sec-Fetch-Site": "" } }),
    env
  );
  assert.equal(foreignOrigin.status, 403);

  const json = await handler.fetch(
    new Request(`${ORIGIN}/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ csrf, email: "coach@example.com", password: PASSWORD }),
    }),
    env
  );
  assert.equal(json.status, 400);

  assert.equal(supabaseFetch.calls.length, 0, "Supabase never called without a bound pending record");
  assert.equal(provider.completed.length, 0);
}

// ---- wrong password, then success; props carry tokens, redirect does not; single use ----
{
  const { handler, env, provider, supabaseFetch } = setup();
  const { cookie, csrf } = await startAuthorization(handler, env);

  const wrong = await handler.fetch(post("/login", { csrf, email: "coach@example.com", password: "wrong" }, { cookie }), env);
  assert.equal(wrong.status, 401);
  const wrongHtml = await wrong.text();
  assert.ok(wrongHtml.includes("Email or password is incorrect."));
  assert.ok(wrongHtml.includes('value="coach@example.com"'), "email kept");
  assert.ok(!wrongHtml.includes("wrong"), "password never echoed");
  assert.equal(provider.completed.length, 0);

  const ok = await handler.fetch(post("/login", { csrf, email: "coach@example.com", password: PASSWORD }, { cookie }), env);
  assert.equal(ok.status, 302);
  const location = ok.headers.get("Location");
  assert.ok(location.startsWith("https://claude.ai/api/mcp/auth_callback?"));
  assert.equal(new URL(location).searchParams.get("state"), "client-state-123");
  assertNoSecrets(location, "redirect URL");
  assertNoSecrets(await ok.text(), "redirect body");
  assert.match(ok.headers.get("Set-Cookie"), /Max-Age=0/, "pending cookie cleared");
  assertSecurityHeaders(ok, "redirect");

  assert.equal(provider.completed.length, 1);
  const completion = provider.completed[0];
  assert.equal(completion.userId, USER_ID);
  assert.deepEqual(completion.scope, ["drafts"]);
  assert.deepEqual(completion.props, {
    userId: USER_ID,
    email: "coach@example.com",
    supabaseAccessToken: SB_ACCESS,
    supabaseRefreshToken: SB_REFRESH,
    supabaseExpiresAt: NOW_MS / 1000 + 3600,
  });
  assert.equal(completion.request.redirectUri, "https://claude.ai/api/mcp/auth_callback");
  assertNoSecrets(JSON.stringify(completion.metadata), "grant metadata");
  assert.equal(supabaseFetch.calls.filter((call) => call.url.includes("grant_type=password")).length, 2);

  // Single use: the same cookie + token cannot complete again.
  const replay = await handler.fetch(post("/login", { csrf, email: "coach@example.com", password: PASSWORD }, { cookie }), env);
  assert.equal(replay.status, 400);
  assert.equal(replay.headers.get("Location"), null);
  assert.equal(provider.completed.length, 1);
  // Google start with the used record also fails.
  const replayGoogle = await handler.fetch(post("/login/google", { csrf }, { cookie }), env);
  assert.equal(replayGoogle.status, 400);
}

// ---- rate limiting: by IP, by email, and fail closed ----
{
  const { handler, env, supabaseFetch } = setup({ ipLimiter: denyAll() });
  const { cookie, csrf } = await startAuthorization(handler, env);
  const limited = await handler.fetch(post("/login", { csrf, email: "coach@example.com", password: PASSWORD }, { cookie }), env);
  assert.equal(limited.status, 429);
  assert.ok((await limited.text()).includes("Too many sign-in attempts"));
  assert.equal(supabaseFetch.calls.length, 0);
}
{
  const ipLimiter = allowAll();
  const emailLimiter = allowAll();
  const { handler, env } = setup({ ipLimiter, emailLimiter });
  const { cookie, csrf } = await startAuthorization(handler, env);
  await handler.fetch(post("/login", { csrf, email: "Coach@Example.com", password: "wrong" }, { cookie }), env);
  assert.deepEqual(ipLimiter.calls, [{ key: "login-ip:203.0.113.7" }]);
  assert.equal(emailLimiter.calls.length, 1);
  assert.match(emailLimiter.calls[0].key, /^login-email:[0-9a-f]{64}$/, "email is hashed in the limiter key");
  assert.ok(!emailLimiter.calls[0].key.toLowerCase().includes("coach"));
}
{
  const { handler, env, supabaseFetch } = setup({ emailLimiter: denyAll() });
  const { cookie, csrf } = await startAuthorization(handler, env);
  const limited = await handler.fetch(post("/login", { csrf, email: "coach@example.com", password: PASSWORD }, { cookie }), env);
  assert.equal(limited.status, 429);
  assert.equal(supabaseFetch.calls.length, 0);
}
{
  const { handler, env, supabaseFetch } = setup({ extraEnv: { LOGIN_IP_LIMITER: undefined, LOGIN_EMAIL_LIMITER: undefined } });
  const { cookie, csrf } = await startAuthorization(handler, env);
  const limited = await handler.fetch(post("/login", { csrf, email: "coach@example.com", password: PASSWORD }, { cookie }), env);
  assert.equal(limited.status, 429, "missing limiter bindings fail closed");
  assert.equal(supabaseFetch.calls.length, 0);
}
{
  const throwing = { async limit() { throw new Error("boom"); } };
  const { handler, env, supabaseFetch } = setup({ ipLimiter: throwing });
  const { cookie, csrf } = await startAuthorization(handler, env);
  const limited = await handler.fetch(post("/login", { csrf, email: "coach@example.com", password: PASSWORD }, { cookie }), env);
  assert.equal(limited.status, 429, "erroring limiter fails closed");
  assert.equal(supabaseFetch.calls.length, 0);
}
{
  // Too many wrong passwords on one page ends the attempt.
  const { handler, env } = setup();
  const { cookie, csrf } = await startAuthorization(handler, env);
  let last;
  for (let i = 0; i < 8; i += 1) {
    last = await handler.fetch(post("/login", { csrf, email: "coach@example.com", password: `wrong-${i}` }, { cookie }), env);
  }
  assert.equal(last.status, 429);
  const after = await handler.fetch(post("/login", { csrf, email: "coach@example.com", password: PASSWORD }, { cookie }), env);
  assert.equal(after.status, 400, "record gone after too many attempts");
}

// ---- cancel ----
{
  const { handler, env, provider } = setup();
  const { cookie, csrf } = await startAuthorization(handler, env);
  const cancel = await handler.fetch(post("/login", { csrf, decision: "cancel" }, { cookie }), env);
  assert.equal(cancel.status, 302);
  const location = new URL(cancel.headers.get("Location"));
  assert.equal(location.origin + location.pathname, "https://claude.ai/api/mcp/auth_callback");
  assert.equal(location.searchParams.get("error"), "access_denied");
  assert.equal(location.searchParams.get("state"), "client-state-123");
  assert.equal(provider.completed.length, 0);
  const cancelNoCookie = await handler.fetch(post("/login", { csrf, decision: "cancel" }), env);
  assert.equal(cancelNoCookie.headers.get("Location"), null);
}

// ---- Google sign-in with PKCE ----
{
  const { handler, env, provider, supabaseFetch } = setup();
  const { cookie, csrf } = await startAuthorization(handler, env);

  // Callback before Google was started is rejected (no verifier).
  const early = await handler.fetch(new Request(`${ORIGIN}/callback?code=good-google-code`, { headers: { Cookie: cookie } }), env);
  assert.equal(early.status, 400);
  assert.equal(early.headers.get("Location"), null);
  // ...and it consumed nothing it shouldn't: start over for the real flow.
  const fresh = await startAuthorization(handler, env);

  const start = await handler.fetch(post("/login/google", { csrf: fresh.csrf }, { cookie: fresh.cookie }), env);
  assert.equal(start.status, 303);
  const supabaseUrl = new URL(start.headers.get("Location"));
  assert.equal(supabaseUrl.origin + supabaseUrl.pathname, "https://project.supabase.test/auth/v1/authorize");
  assert.equal(supabaseUrl.searchParams.get("provider"), "google");
  assert.equal(supabaseUrl.searchParams.get("redirect_to"), `${ORIGIN}/callback`);
  assert.equal(supabaseUrl.searchParams.get("code_challenge_method"), "s256");
  supabaseFetch.expectedChallenge = supabaseUrl.searchParams.get("code_challenge");
  assert.ok(supabaseFetch.expectedChallenge);

  // Callback without the cookie: rejected, no redirect, no exchange.
  const noCookie = await handler.fetch(new Request(`${ORIGIN}/callback?code=good-google-code`), env);
  assert.equal(noCookie.status, 400);
  assert.equal(noCookie.headers.get("Location"), null);
  assert.equal(supabaseFetch.calls.length, 0);

  const done = await handler.fetch(new Request(`${ORIGIN}/callback?code=good-google-code`, { headers: { Cookie: fresh.cookie } }), env);
  assert.equal(done.status, 302);
  const location = done.headers.get("Location");
  assert.ok(location.startsWith("https://claude.ai/api/mcp/auth_callback?"));
  assertNoSecrets(location, "google redirect URL");

  const pkceCall = supabaseFetch.calls.find((call) => call.url.endsWith("grant_type=pkce"));
  assert.ok(pkceCall, "code exchanged");
  assert.equal(await createCodeChallenge(pkceCall.body.code_verifier), supabaseFetch.expectedChallenge, "verifier matches challenge");
  assert.ok(!start.headers.get("Location").includes(pkceCall.body.code_verifier), "verifier never in a URL");

  assert.equal(provider.completed.length, 1);
  assert.equal(provider.completed[0].props.supabaseAccessToken, SB_ACCESS);
  assert.equal(provider.completed[0].props.supabaseRefreshToken, SB_REFRESH);

  // Single use.
  const replay = await handler.fetch(new Request(`${ORIGIN}/callback?code=good-google-code`, { headers: { Cookie: fresh.cookie } }), env);
  assert.equal(replay.status, 400);
  assert.equal(replay.headers.get("Location"), null);
  assert.equal(provider.completed.length, 1);
}
{
  // An attacker's Supabase code (bound to another verifier) fails in the victim's browser.
  const { handler, env, provider, supabaseFetch } = setup();
  const victim = await startAuthorization(handler, env);
  await handler.fetch(post("/login/google", { csrf: victim.csrf }, { cookie: victim.cookie }), env);
  supabaseFetch.expectedChallenge = "attacker-challenge-not-matching";
  const forged = await handler.fetch(new Request(`${ORIGIN}/callback?code=good-google-code`, { headers: { Cookie: victim.cookie } }), env);
  assert.equal(forged.status, 400);
  assert.equal(forged.headers.get("Location"), null);
  assert.equal(provider.completed.length, 0);
}
{
  // Google cancelled at Supabase: access_denied back to the (allowed) client.
  const { handler, env, provider } = setup();
  const { cookie, csrf } = await startAuthorization(handler, env);
  await handler.fetch(post("/login/google", { csrf }, { cookie }), env);
  const denied = await handler.fetch(
    new Request(`${ORIGIN}/callback?error=access_denied&error_description=nope`, { headers: { Cookie: cookie } }),
    env
  );
  assert.equal(denied.status, 302);
  const location = new URL(denied.headers.get("Location"));
  assert.equal(location.searchParams.get("error"), "access_denied");
  assert.equal(location.searchParams.get("state"), "client-state-123");
  assert.equal(provider.completed.length, 0);
}
{
  // Google start requires cookie + CSRF too.
  const { handler, env } = setup();
  const { csrf } = await startAuthorization(handler, env);
  const noCookie = await handler.fetch(post("/login/google", { csrf }), env);
  assert.equal(noCookie.status, 400);
  assert.equal(noCookie.headers.get("Location"), null);
}

// ---- routing ----
{
  const { handler, env } = setup();
  for (const [method, path] of [
    ["GET", "/login"],
    ["GET", "/login/google"],
    ["POST", "/authorize"],
    ["POST", "/callback"],
    ["GET", "/nope"],
    ["GET", "/.env"],
  ]) {
    const response = await handler.fetch(new Request(`${ORIGIN}${path}`, { method }), env);
    assert.equal(response.status, 404, `${method} ${path}`);
  }
  const landing = await handler.fetch(new Request(`${ORIGIN}/`), env);
  assert.equal(landing.status, 200);
  assertSecurityHeaders(landing, "landing");
  assert.ok((await landing.text()).includes(`${ORIGIN}/mcp`));
}

// ---- logs never contain secrets ----
assertNoSecrets(logLines.join("\n"), "logs");
assert.ok(!logLines.join("\n").includes("coach@example.com"), "logs do not contain the email");

console.log("mcp auth handler checks passed");
