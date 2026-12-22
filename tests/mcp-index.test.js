// End-to-end test of the wired MCP Worker (mcp-worker/src/index.js): the real
// OAuthProvider, auth handler, token exchange, MCP server and tools, with fake
// KV, fake rate-limit bindings and a mocked global fetch standing in for
// Supabase. No network.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { installCloudflareWorkersStub } from "./helpers/cloudflare-workers-loader.mjs";

installCloudflareWorkersStub();

const ORIGIN = "https://mcp.example.workers.dev";
const MCP_URL = `${ORIGIN}/mcp`;
const SUPABASE_URL = "https://project.supabase.test";
const ANON_KEY = "sb_publishable_test_key";
const USER_ID = "11111111-2222-4333-8444-555555555555";
const OTHER_USER_ID = "99999999-8888-4777-8666-555555555555";
const EMAIL = "coach@example.com";
const SB_ACCESS = "sb-access-token-SECRET-AAA";
const SB_REFRESH = "sb-refresh-token-SECRET-BBB";
const CLAUDE_CALLBACK = "https://claude.ai/api/mcp/auth_callback";

// ---- fakes -------------------------------------------------------------

function createKv() {
  const store = new Map();
  const read = (entry, options) => {
    const type = typeof options === "string" ? options : options?.type;
    return type === "json" ? JSON.parse(entry.value) : entry.value;
  };
  return {
    store,
    async get(key, options) {
      const entry = store.get(key);
      return entry ? read(entry, options) : null;
    },
    async getWithMetadata(key, options) {
      const entry = store.get(key);
      return entry ? { value: read(entry, options), metadata: entry.metadata ?? null } : { value: null, metadata: null };
    },
    async put(key, value, options = {}) {
      store.set(key, { value: typeof value === "string" ? value : JSON.stringify(value), metadata: options.metadata, options });
    },
    async delete(key) {
      store.delete(key);
    },
    async list({ prefix = "" } = {}) {
      const keys = [...store.keys()].filter((key) => key.startsWith(prefix)).sort().map((name) => ({ name, metadata: store.get(name).metadata }));
      return { keys, list_complete: true };
    },
  };
}

function createRateLimitBinding() {
  const binding = {
    mode: "allow", // "allow" | "deny" | "throw"
    keys: [],
    async limit({ key }) {
      binding.keys.push(key);
      if (binding.mode === "throw") throw new Error("binding down");
      return { success: binding.mode === "allow" };
    },
  };
  return binding;
}

// Supabase stand-in: Auth password grant plus a tiny PostgREST for drafts.
const supabaseCalls = [];
const draftRows = new Map();
let rowCounter = 0;

function json(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function headerOf(init, name) {
  const headers = new Headers(init?.headers || {});
  return headers.get(name);
}

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === "string" ? input : input.url);
  assert.equal(url.origin, SUPABASE_URL, `unexpected outbound fetch to ${url.origin}`);
  const method = (init.method || "GET").toUpperCase();
  const body = init.body ? JSON.parse(init.body) : undefined;
  const call = { url, method, body, authorization: headerOf(init, "Authorization"), apikey: headerOf(init, "apikey") };
  supabaseCalls.push(call);

  if (url.pathname === "/auth/v1/token" && url.searchParams.get("grant_type") === "password") {
    if (body.password !== "correct horse") return json(400, { error_code: "invalid_credentials" });
    return json(200, {
      access_token: SB_ACCESS,
      refresh_token: SB_REFRESH,
      expires_in: 3600,
      user: { id: USER_ID, email: EMAIL },
    });
  }

  if (url.pathname === "/rest/v1/draft_timesheet_entries") {
    assert.equal(call.authorization, `Bearer ${SB_ACCESS}`);
    const params = url.searchParams;
    const ownActive = (row) =>
      params.get("employee_id") === `eq.${row.employee_id}` &&
      (!params.get("status") || params.get("status") === `eq.${row.status}`);
    const idFilter = params.get("id");
    const matchesId = (row) => {
      if (!idFilter) return true;
      if (idFilter.startsWith("eq.")) return row.id === idFilter.slice(3);
      if (idFilter.startsWith("in.(")) return idFilter.slice(4, -1).split(",").includes(row.id);
      return false;
    };
    const matching = () => [...draftRows.values()].filter((row) => ownActive(row) && matchesId(row));
    if (method === "GET") return json(200, matching());
    if (method === "POST") {
      const inserted = body.map((row) => {
        rowCounter += 1;
        const id = `aaaaaaaa-0000-4000-8000-${String(rowCounter).padStart(12, "0")}`;
        const stored = { ...row, id, submission_id: null };
        draftRows.set(id, stored);
        return stored;
      });
      return json(201, inserted);
    }
    if (method === "PATCH") {
      const rows = matching().map((row) => {
        const updated = { ...row, ...body, id: row.id };
        draftRows.set(row.id, updated);
        return updated;
      });
      return json(200, rows);
    }
    if (method === "DELETE") {
      const rows = matching();
      for (const row of rows) draftRows.delete(row.id);
      return json(200, rows);
    }
  }
  return json(404, { message: "not mocked" });
};

// ---- worker ------------------------------------------------------------

const { default: worker, createApiHandler } = await import("../mcp-worker/src/index.js");

const env = {
  PUBLIC_MCP_URL: MCP_URL,
  SUPABASE_URL,
  SUPABASE_ANON_KEY: ANON_KEY,
  ALLOWED_REDIRECT_URIS: "",
  OAUTH_KV: createKv(),
  AUDIT_KV: createKv(),
  PUBLIC_IP_LIMITER: createRateLimitBinding(),
  LOGIN_IP_LIMITER: createRateLimitBinding(),
  LOGIN_EMAIL_LIMITER: createRateLimitBinding(),
  MCP_READ_LIMITER: createRateLimitBinding(),
  MCP_WRITE_LIMITER: createRateLimitBinding(),
};

// Every response body and Location header seen by the client, to prove the
// Supabase tokens never leave the Worker.
const seenByClient = [];

async function call(request) {
  const ctx = { waitUntil() {}, passThroughOnException() {} };
  const response = await worker.fetch(request, env, ctx);
  const text = await response.clone().text();
  seenByClient.push(text, response.headers.get("Location") || "", response.headers.get("Set-Cookie") || "");
  return { response, text };
}

function todaySingapore() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Singapore", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

// 1. Unauthenticated /mcp: 401 with a discovery challenge.
{
  const { response } = await call(new Request(MCP_URL, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }));
  assert.equal(response.status, 401);
  const challenge = response.headers.get("WWW-Authenticate");
  assert.ok(challenge && challenge.startsWith("Bearer"), "WWW-Authenticate challenge present");
  assert.ok(challenge.includes(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`), challenge);

  const bogus = await call(new Request(MCP_URL, { method: "POST", headers: { Authorization: "Bearer not-a-token" }, body: "{}" }));
  assert.equal(bogus.response.status, 401);
  assert.equal(supabaseCalls.length, 0, "no upstream call without a valid token");
}

// 2. Dynamic client registration.
async function register(redirectUris, clientName) {
  const { response, text } = await call(new Request(`${ORIGIN}/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ redirect_uris: redirectUris, client_name: clientName, token_endpoint_auth_method: "none" }),
  }));
  assert.equal(response.status, 201, text);
  return JSON.parse(text);
}
const client = await register([CLAUDE_CALLBACK], "Claude");
assert.ok(client.client_id);
const evilClient = await register(["https://evil.example/callback"], "Evil");

const verifier = "v".repeat(64);
const challenge = createHash("sha256").update(verifier).digest("base64url");
function authorizeUrl(clientId, redirectUri) {
  return `${ORIGIN}/authorize?${new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    state: "state-123",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: MCP_URL,
    scope: "drafts",
  })}`;
}

// 3. A registered but disallowed redirect URI: error page, never a redirect.
{
  const { response, text } = await call(new Request(authorizeUrl(evilClient.client_id, "https://evil.example/callback")));
  assert.equal(response.status, 400);
  assert.equal(response.headers.get("Location"), null);
  assert.ok(text.includes("approved list"), "explains the redirect is not allowed");
  assert.ok(!text.includes("evil.example/callback?"), "no redirect link with a code");
}

// 4. Consent page, password login, code, token exchange.
const page = await call(new Request(authorizeUrl(client.client_id, CLAUDE_CALLBACK)));
assert.equal(page.response.status, 200, page.text.slice(0, 300));
const cookie = page.response.headers.get("Set-Cookie").split(";")[0];
const csrf = page.text.match(/name="csrf" value="([^"]+)"/)[1];

function loginRequest(password) {
  return new Request(`${ORIGIN}/login`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: cookie, "Sec-Fetch-Site": "same-origin", "CF-Connecting-IP": "203.0.113.7" },
    body: new URLSearchParams({ csrf, email: EMAIL, password }),
  });
}
const wrongPassword = await call(loginRequest("wrong"));
assert.equal(wrongPassword.response.status, 401);
assert.equal(wrongPassword.response.headers.get("Location"), null);

const login = await call(loginRequest("correct horse"));
assert.equal(login.response.status, 302, login.text.slice(0, 300));
const location = new URL(login.response.headers.get("Location"));
assert.equal(`${location.origin}${location.pathname}`, CLAUDE_CALLBACK);
assert.equal(location.searchParams.get("state"), "state-123");
const code = location.searchParams.get("code");
assert.ok(code);
assert.ok(env.LOGIN_IP_LIMITER.keys.includes("login-ip:203.0.113.7"));

const tokenResult = await call(new Request(`${ORIGIN}/token`, {
  method: "POST",
  headers: { "Content-Type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({
    grant_type: "authorization_code",
    code,
    code_verifier: verifier,
    client_id: client.client_id,
    redirect_uri: CLAUDE_CALLBACK,
    resource: MCP_URL,
  }),
}));
assert.equal(tokenResult.response.status, 200, tokenResult.text);
const tokens = JSON.parse(tokenResult.text);
const accessToken = tokens.access_token;
assert.ok(accessToken && tokens.refresh_token);
assert.notEqual(accessToken, SB_ACCESS);
assert.notEqual(tokens.refresh_token, SB_REFRESH);
assert.ok(!accessToken.includes(SB_ACCESS));

// ---- MCP over the wired /mcp route --------------------------------------

let rpcId = 0;
let protocolVersion = "";
async function rpc(method, params, { token = accessToken } = {}) {
  rpcId += 1;
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    Authorization: `Bearer ${token}`,
  };
  if (protocolVersion) headers["MCP-Protocol-Version"] = protocolVersion;
  const { response, text } = await call(new Request(MCP_URL, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcId, method, params }),
  }));
  assert.equal(response.status, 200, text);
  assert.ok(response.headers.get("Content-Type").includes("application/json"), "JSON response, not SSE");
  assert.equal(response.headers.get("Mcp-Session-Id"), null, "stateless: no session id");
  const message = JSON.parse(text);
  assert.equal(message.id, rpcId);
  return message;
}
async function callTool(name, args) {
  const message = await rpc("tools/call", { name, arguments: args });
  assert.ok(message.result, JSON.stringify(message));
  return message.result;
}

const init = await rpc("initialize", {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "test-client", version: "0.0.0" },
});
protocolVersion = init.result.protocolVersion;
assert.equal(init.result.serverInfo.name, "chessgrande-timesheet");

// 5. Exactly the six tools.
{
  const list = await rpc("tools/list", {});
  const names = list.result.tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, [
    "add_entries",
    "delete_entries",
    "get_my_account",
    "list_entries",
    "list_quick_add_templates",
    "update_entry",
  ]);
}

// GET on the stateless endpoint is refused rather than opening a stream.
{
  const { response } = await call(new Request(MCP_URL, { headers: { Authorization: `Bearer ${accessToken}`, Accept: "text/event-stream" } }));
  assert.equal(response.status, 405);
}

// get_my_account comes from the session.
{
  const result = await callTool("get_my_account", {});
  const payload = JSON.parse(result.content[0].text);
  assert.equal(payload.user_id, USER_ID);
  assert.equal(payload.email, EMAIL);
}

// 6. add_entries: insert pinned to the signed-in user, active, with the
// user's own Supabase token.
const date = todaySingapore();
let insertedId;
{
  const before = supabaseCalls.length;
  const result = await callTool("add_entries", {
    entries: [{ date, type: "School Coaching", school_name: "Anchor Green", start_time: "14:00", hours: 2 }],
  });
  assert.ok(!result.isError, result.content[0].text);
  const inserts = supabaseCalls.slice(before).filter((c) => c.method === "POST" && c.url.pathname === "/rest/v1/draft_timesheet_entries");
  assert.equal(inserts.length, 1);
  const [insert] = inserts;
  assert.equal(insert.authorization, `Bearer ${SB_ACCESS}`);
  assert.equal(insert.apikey, ANON_KEY);
  assert.equal(insert.body.length, 1);
  assert.equal(insert.body[0].employee_id, USER_ID);
  assert.equal(insert.body[0].created_by, USER_ID);
  assert.equal(insert.body[0].status, "active");
  assert.ok(!("submission_id" in insert.body[0]));
  const payload = JSON.parse(result.content[0].text);
  insertedId = payload.added[0].id;
  assert.ok(insertedId);
}

// 7. update_entry and delete_entries carry the ownership and status filters.
function assertOwnActive(c) {
  assert.equal(c.url.searchParams.get("employee_id"), `eq.${USER_ID}`, `${c.method} employee_id filter`);
  assert.equal(c.url.searchParams.get("status"), "eq.active", `${c.method} status filter`);
  assert.equal(c.authorization, `Bearer ${SB_ACCESS}`);
}
{
  const before = supabaseCalls.length;
  const result = await callTool("update_entry", { id: insertedId, changes: { hours: 1.5 } });
  assert.ok(!result.isError, result.content[0].text);
  const writes = supabaseCalls.slice(before).filter((c) => c.url.pathname === "/rest/v1/draft_timesheet_entries");
  const patch = writes.find((c) => c.method === "PATCH");
  assert.ok(patch, "update issued a PATCH");
  for (const c of writes) assertOwnActive(c);
  assert.equal(patch.url.searchParams.get("id"), `eq.${insertedId}`);
  assert.ok(!("submission_id" in patch.body));
  assert.equal(patch.body.status, "active");
}
{
  const before = supabaseCalls.length;
  const result = await callTool("delete_entries", { ids: [insertedId] });
  assert.ok(!result.isError, result.content[0].text);
  const deletes = supabaseCalls.slice(before).filter((c) => c.method === "DELETE");
  assert.equal(deletes.length, 1);
  assertOwnActive(deletes[0]);
  assert.equal(deletes[0].url.searchParams.get("id"), `in.(${insertedId})`);
  assert.equal(JSON.parse(result.content[0].text).deleted.length, 1);
}

// Per-user limiter keys.
assert.ok(env.MCP_WRITE_LIMITER.keys.every((key) => key === `mcp-write:${USER_ID}`));
assert.ok(env.MCP_READ_LIMITER.keys.every((key) => key === `mcp-read:${USER_ID}`));
assert.ok(env.MCP_READ_LIMITER.keys.length >= 1);

// 8. Write rate limit refusal: nothing reaches Supabase.
{
  env.MCP_WRITE_LIMITER.mode = "deny";
  const before = supabaseCalls.length;
  const result = await callTool("add_entries", {
    entries: [{ date, type: "Private", school_name: "Home lesson", start_time: "10:00", hours: 1 }],
  });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Too many/);
  assert.equal(supabaseCalls.length, before);
  // A failing limiter binding also refuses.
  env.MCP_WRITE_LIMITER.mode = "throw";
  const thrown = await callTool("delete_entries", { ids: [insertedId] });
  assert.equal(thrown.isError, true);
  assert.equal(supabaseCalls.length, before);
  env.MCP_WRITE_LIMITER.mode = "allow";
  env.MCP_READ_LIMITER.mode = "throw";
  const read = await callTool("list_entries", { month: date.slice(0, 7) });
  assert.equal(read.isError, true);
  assert.equal(supabaseCalls.length, before);
  env.MCP_READ_LIMITER.mode = "allow";
}

// 9. Audit records land in AUDIT_KV with the OAuth client id, without tokens.
{
  const records = [...env.AUDIT_KV.store.entries()].map(([key, entry]) => ({ key, record: JSON.parse(entry.value), options: entry.options }));
  const add = records.find((r) => r.record.tool === "add_entries" && r.record.outcome === "ok");
  assert.ok(add, "add_entries audit record");
  assert.ok(add.key.startsWith(`audit:${new Date().toISOString().slice(0, 10)}:${USER_ID}:`));
  assert.equal(add.record.userId, USER_ID);
  assert.equal(add.record.clientId, client.client_id);
  assert.deepEqual(add.record.entryIds, [insertedId]);
  assert.ok(add.options.expirationTtl > 0);
  assert.ok(records.some((r) => r.record.tool === "update_entry" && r.record.outcome === "ok"));
  assert.ok(records.some((r) => r.record.tool === "delete_entries" && r.record.outcome === "ok"));
  assert.ok(records.some((r) => r.record.tool === "add_entries" && r.record.outcome === "rate_limited"));
  for (const { record } of records) {
    const text = JSON.stringify(record);
    assert.ok(!text.includes(SB_ACCESS) && !text.includes(accessToken) && !text.includes("Anchor Green"));
  }
}

// 10. Supabase tokens never reached the client.
for (const text of seenByClient) {
  assert.ok(!text.includes(SB_ACCESS), "Supabase access token leaked to the client");
  assert.ok(!text.includes(SB_REFRESH), "Supabase refresh token leaked to the client");
}

// 11. The api handler refuses missing, malformed or expired props (never falls through).
{
  const handler = createApiHandler({
    fetch: async () => {
      throw new Error("must not be called");
    },
  });
  const auth = { scope: ["drafts"], clientId: "c", token: "t", audience: MCP_URL };
  const request = () => new Request(MCP_URL, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  const future = Math.floor(Date.now() / 1000) + 3600;
  const badProps = [
    undefined,
    {},
    { userId: "not-a-uuid", supabaseAccessToken: SB_ACCESS, supabaseExpiresAt: future },
    { userId: USER_ID, supabaseAccessToken: "", supabaseExpiresAt: future },
    { userId: USER_ID, supabaseAccessToken: SB_ACCESS },
    { userId: USER_ID, supabaseAccessToken: SB_ACCESS, supabaseExpiresAt: Math.floor(Date.now() / 1000) - 5 },
  ];
  for (const props of badProps) {
    const response = await handler.fetch(request(), env, { props, auth });
    assert.equal(response.status, 401, JSON.stringify(props));
    assert.ok(response.headers.get("WWW-Authenticate").includes('error="invalid_token"'));
    assert.ok(!(await response.text()).includes(SB_ACCESS));
  }
  // A token without the drafts scope is refused too.
  const narrow = await handler.fetch(request(), env, {
    props: { userId: USER_ID, email: EMAIL, supabaseAccessToken: SB_ACCESS, supabaseExpiresAt: future },
    auth: { ...auth, scope: [] },
  });
  assert.equal(narrow.status, 403);
}

// The props tools act on come from the session only: another user's id in the
// grant would be the only way to reach other rows, and tool input cannot set it.
assert.ok(supabaseCalls
  .filter((c) => c.url.pathname.startsWith("/rest/v1/"))
  .every((c) => c.url.searchParams.get("employee_id") === `eq.${USER_ID}` || (c.method === "POST" && c.body.every((row) => row.employee_id === USER_ID))));
assert.ok(!supabaseCalls.some((c) => JSON.stringify(c.body || {}).includes(OTHER_USER_ID)));

// Pre-sign-in endpoints that write to KV are throttled per IP and fail closed.
for (const mode of ["deny", "throw"]) {
  env.PUBLIC_IP_LIMITER.mode = mode;
  const kvWritesBefore = JSON.stringify([...(env.OAUTH_KV.store?.keys?.() || [])]);
  for (const [path, init] of [
    ["/authorize?response_type=code&client_id=x&redirect_uri=http%3A%2F%2Flocalhost%3A1%2Fx", { method: "GET" }],
    ["/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ redirect_uris: ["http://localhost:1/x"] }) }],
  ]) {
    const response = await worker.fetch(
      new Request(`https://mcp.example.test${path}`, { ...init, headers: { ...(init.headers || {}), "CF-Connecting-IP": "198.51.100.9" } }),
      env,
      { waitUntil() {}, passThroughOnException() {} }
    );
    assert.equal(response.status, 429, `${path} is refused when the public limiter says ${mode}`);
  }
  assert.equal(JSON.stringify([...(env.OAUTH_KV.store?.keys?.() || [])]), kvWritesBefore);
}
assert.ok(env.PUBLIC_IP_LIMITER.keys.includes("public-ip:198.51.100.9"));
env.PUBLIC_IP_LIMITER.mode = "allow";

console.log("mcp-index tests passed");
