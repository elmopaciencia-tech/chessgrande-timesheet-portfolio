// Drives the MCP tools through a real McpServer and SDK Client connected by the
// SDK's in-memory transport. The repository is the real createDraftRepo talking
// to a small in-memory fake of PostgREST (no network).
import assert from "node:assert/strict";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerTools, NOT_FOUND_MESSAGE } from "../mcp-worker/src/tools.js";
import { createDraftRepo, resetSchemaCache } from "../mcp-worker/src/supabase-data.js";
import { createAudit } from "../mcp-worker/src/audit.js";

const USER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const OWN_ACTIVE = "10000000-0000-4000-8000-000000000001";
const OWN_CLAIM = "10000000-0000-4000-8000-000000000002";
const OWN_SUBMITTED = "10000000-0000-4000-8000-000000000003";
const OTHER_ACTIVE = "10000000-0000-4000-8000-000000000004";
const MISSING = "10000000-0000-4000-8000-0000000000ff";
const today = "2026-12-08";

// --- Fake PostgREST -------------------------------------------------------
function createFakePostgrest(initialRows) {
  const rows = initialRows.map((row) => ({ ...row }));
  const templates = [
    { id: "20000000-0000-4000-8000-000000000001", employee_id: USER, school_name: "ACS", weekday: 2, start_time: "14:15", hours: 2, calendar_color: "#A0C5E3" },
    { id: "20000000-0000-4000-8000-000000000002", employee_id: OTHER, school_name: "Other's school", weekday: 3, start_time: "09:00", hours: 1, calendar_color: null },
  ];
  const requests = [];
  let nextId = 100;

  function matches(row, params) {
    for (const [key, value] of params) {
      if (["select", "order", "limit"].includes(key)) continue;
      const [op, ...rest] = value.split(".");
      const operand = rest.join(".");
      const actual = row[key] == null ? "" : String(row[key]);
      if (op === "eq" && actual !== operand) return false;
      if (op === "gte" && !(actual >= operand)) return false;
      if (op === "lte" && !(actual <= operand)) return false;
      if (op === "in" && !operand.replace(/^\(|\)$/g, "").split(",").includes(actual)) return false;
    }
    return true;
  }

  function project(row, select) {
    const out = {};
    for (const column of select.split(",")) out[column] = row[column] ?? null;
    return out;
  }

  async function fetchImpl(url, init = {}) {
    const parsed = new URL(url);
    const method = init.method || "GET";
    const body = init.body ? JSON.parse(init.body) : undefined;
    requests.push({ method, url: String(url), body });
    const params = [...parsed.searchParams.entries()];
    const select = parsed.searchParams.get("select") || "id";
    const table = parsed.pathname.split("/").pop();
    const json = (status, payload) => new Response(JSON.stringify(payload), { status, headers: { "Content-Type": "application/json" } });

    if (table === "quick_add_templates") {
      return json(200, templates.filter((row) => matches(row, params)).map((row) => project(row, select)));
    }
    if (method === "GET") {
      return json(200, rows.filter((row) => matches(row, params)).map((row) => project(row, select)));
    }
    if (method === "POST") {
      const created = body.map((row) => {
        // RLS stand-in: inserts must be own + active.
        assert.equal(row.employee_id, USER);
        assert.equal(row.status, "active");
        const stored = { ...row, id: `30000000-0000-4000-8000-${String(nextId++).padStart(12, "0")}` };
        rows.push(stored);
        return stored;
      });
      return json(201, created.map((row) => project(row, select)));
    }
    if (method === "PATCH") {
      const hit = rows.filter((row) => matches(row, params));
      for (const row of hit) Object.assign(row, body);
      return json(200, hit.map((row) => project(row, select)));
    }
    if (method === "DELETE") {
      const hit = rows.filter((row) => matches(row, params));
      for (const row of hit) rows.splice(rows.indexOf(row), 1);
      return json(200, hit.map((row) => project(row, select)));
    }
    return json(405, {});
  }

  return { fetchImpl, rows, requests };
}

function baseRow(overrides) {
  return {
    employee_id: USER,
    created_by: USER,
    updated_by: USER,
    submission_id: null,
    status: "active",
    school_name: "Anchor Green",
    date: "2026-12-01",
    type: "School Coaching",
    start_time: "14:00",
    end_time: "16:00",
    start_time_minutes: 840,
    hours: 2,
    replacement_name: null,
    custom_rate: null,
    notes: null,
    repeats_weekly: false,
    repeat_until: null,
    claim_amount_cents: 0,
    claim_proof_name: null,
    claim_image_url: null,
    calendar_color: null,
    ...overrides,
  };
}

function seedRows() {
  return [
    baseRow({ id: OWN_ACTIVE, type: "Private", school_name: "Alex", custom_rate: 75 }),
    baseRow({
      id: OWN_CLAIM, type: "Claim", school_name: "Claims", date: "2026-12-02", start_time: null, end_time: null,
      start_time_minutes: 0, hours: 0, notes: "Taxi secret note", claim_amount_cents: 1450,
      claim_proof_name: "receipt.jpg", claim_image_url: "r2/aaaa/2026-12/receipt.jpg",
    }),
    baseRow({ id: OWN_SUBMITTED, status: "submitted", submission_id: "40000000-0000-4000-8000-000000000001", date: "2026-12-03" }),
    baseRow({ id: OTHER_ACTIVE, employee_id: OTHER, created_by: OTHER, updated_by: OTHER, date: "2026-12-04" }),
  ];
}

async function setup({ allow = async () => true, rows = seedRows() } = {}) {
  resetSchemaCache();
  const fake = createFakePostgrest(rows);
  const repo = createDraftRepo({ supabaseUrl: "https://project.supabase.test", apiKey: "pk", accessToken: "secret-token", userId: USER, fetch: fake.fetchImpl });
  const kvPuts = [];
  const logLines = [];
  const audit = createAudit({
    kv: { async put(key, value, options) { kvPuts.push({ key, value, options }); } },
    log: (line) => logLines.push(line),
  });
  const limitCalls = [];
  const limits = { async allow(kind) { limitCalls.push(kind); return allow(kind); } };
  const server = new McpServer({ name: "test-timesheet", version: "0.0.0" });
  registerTools(server, { repo, audit, limits, user: { id: USER, email: "coach@example.com" }, clientId: "client-123", today });
  const client = new Client({ name: "test-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  async function call(name, args = {}) {
    const result = await client.callTool({ name, arguments: args });
    const text = result.content?.[0]?.text ?? "";
    let data = null;
    if (!result.isError) data = JSON.parse(text);
    return { result, text, data, isError: Boolean(result.isError) };
  }
  return { fake, call, client, kvPuts, logLines, limitCalls, close: () => client.close() };
}

// --- Tool listing and annotations ----------------------------------------
{
  const ctx = await setup();
  const { tools } = await ctx.client.listTools();
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
  assert.deepEqual(Object.keys(byName).sort(), ["add_entries", "delete_entries", "get_my_account", "list_entries", "list_quick_add_templates", "update_entry"]);
  for (const name of ["get_my_account", "list_entries", "list_quick_add_templates"]) {
    assert.equal(byName[name].annotations.readOnlyHint, true, `${name} is read-only`);
  }
  assert.equal(byName.delete_entries.annotations.destructiveHint, true);
  assert.equal(byName.add_entries.annotations.readOnlyHint, false);
  assert.match(byName.add_entries.description, /draft/i);
  assert.match(byName.add_entries.description, /receipt/i);
  const entrySchema = byName.add_entries.inputSchema.properties.entries.items;
  assert.equal(entrySchema.additionalProperties, false, "entry input schema is strict");
  assert.equal("status" in entrySchema.properties, false);
  assert.equal("employee_id" in entrySchema.properties, false);
  assert.equal(byName.update_entry.inputSchema.properties.changes.additionalProperties, false);
  await ctx.close();
}

// --- get_my_account -------------------------------------------------------
{
  const ctx = await setup();
  const { data } = await ctx.call("get_my_account");
  assert.equal(data.email, "coach@example.com");
  assert.equal(data.user_id, USER);
  assert.equal(ctx.fake.requests.length, 0, "no database call");
  await ctx.close();
}

// --- list_entries ---------------------------------------------------------
{
  const ctx = await setup();
  const { data, isError } = await ctx.call("list_entries", { month: "2026-12" });
  assert.equal(isError, false);
  const ids = data.entries.map((entry) => entry.id);
  assert.deepEqual(ids.sort(), [OWN_ACTIVE, OWN_CLAIM].sort(), "own active entries only");
  assert.equal(data.total_hours, 2);
  assert.deepEqual(data.hours_by_type, { Private: 2 });
  const claim = data.entries.find((entry) => entry.id === OWN_CLAIM);
  assert.equal(claim.has_receipt, true);
  assert.equal(claim.claim_cost, 14.5);
  const priv = data.entries.find((entry) => entry.id === OWN_ACTIVE);
  assert.equal(priv.custom_rate, 75, "custom rate is reported");
  const serialized = JSON.stringify(data);
  for (const forbidden of ["receipt.jpg", "r2/", "claimProofDataUrl", "claimImagePath", "claim_image", "employee_id", OTHER]) {
    assert.equal(serialized.includes(forbidden), false, `list output never contains ${forbidden}`);
  }

  const withSubmitted = await ctx.call("list_entries", { from: "2026-12-01", to: "2026-12-31", include_submitted: true });
  assert.deepEqual(withSubmitted.data.entries.map((entry) => entry.id).sort(), [OWN_ACTIVE, OWN_CLAIM, OWN_SUBMITTED].sort());
  assert.equal(withSubmitted.data.entries.find((entry) => entry.id === OWN_SUBMITTED).status, "submitted");

  const tooLong = await ctx.call("list_entries", { from: "2026-01-01", to: "2026-12-31" });
  assert.equal(tooLong.isError, true);
  assert.match(tooLong.text, /maximum is 92/);
  const both = await ctx.call("list_entries", { month: "2026-12", from: "2026-12-01", to: "2026-12-02" });
  assert.equal(both.isError, true);
  const neither = await ctx.call("list_entries", {});
  assert.equal(neither.isError, true);
  const unknown = await ctx.call("list_entries", { month: "2026-12", employee_id: OTHER });
  assert.equal(unknown.isError, true, "unknown keys rejected");
  assert.equal(ctx.kvPuts.length, 0, "reads are not audited to KV");
  await ctx.close();
}

// --- add_entries ----------------------------------------------------------
{
  const ctx = await setup();
  const good = { date: "2026-12-10", type: "School Coaching", school_name: "ACS", start_time: "14:15", hours: 2 };
  const before = ctx.fake.rows.length;

  // One invalid entry rejects the whole batch, with per-entry errors.
  const rejected = await ctx.call("add_entries", {
    entries: [good, { date: "2026-12-11", type: "Claim", claim_cost: 0, notes: "x" }, { ...good, hours: 30 }],
  });
  assert.equal(rejected.isError, true);
  assert.match(rejected.text, /Nothing was saved/);
  assert.match(rejected.text, /Entry 2: claim_cost must be greater than 0/);
  assert.match(rejected.text, /Entry 3: hours must be between/);
  assert.equal(ctx.fake.rows.length, before, "nothing written");
  assert.equal(ctx.fake.requests.filter((request) => request.method === "POST").length, 0);

  // Unknown keys (e.g. status, employee_id) are refused by the input schema.
  for (const key of ["status", "employee_id", "submission_id", "claim_image_url"]) {
    const sneaky = await ctx.call("add_entries", { entries: [{ ...good, [key]: key === "status" ? "submitted" : OTHER }] });
    assert.equal(sneaky.isError, true, `add_entries rejects ${key}`);
  }
  assert.equal(ctx.fake.rows.length, before);

  // Too many entries.
  const tooMany = await ctx.call("add_entries", { entries: Array.from({ length: 51 }, () => good) });
  assert.equal(tooMany.isError, true);

  // Successful add with an in-batch duplicate and an existing-draft duplicate.
  const existingDuplicate = { date: "2026-12-01", type: "Private", school_name: "alex ", start_time: "14:00", hours: 2, custom_rate: 75 };
  const claim = { date: "2026-12-12", type: "Claim", claim_cost: 9.5, notes: "Bus fare" };
  const added = await ctx.call("add_entries", {
    entries: [good, { ...good }, existingDuplicate, claim, { ...good, type: "Private", school_name: "Bea", custom_rate: 120 }],
  });
  assert.equal(added.isError, false, added.text);
  assert.equal(added.data.added.length, 3);
  assert.deepEqual(added.data.skipped_duplicates.map((skip) => skip.entry), [2, 3]);
  assert.equal(added.data.skipped_duplicates[1].existing_id, OWN_ACTIVE);
  assert.match(added.data.note, /receipt/);
  const savedPrivate = added.data.added.find((entry) => entry.school_name === "Bea");
  assert.equal(savedPrivate.custom_rate, 120, "custom rate round-trips through add");
  const insertedRows = ctx.fake.rows.slice(before);
  assert.equal(insertedRows.length, 3);
  for (const row of insertedRows) {
    assert.equal(row.employee_id, USER);
    assert.equal(row.status, "active");
  }

  // Retrying the same call adds nothing.
  const retry = await ctx.call("add_entries", { entries: [good, claim] });
  assert.equal(retry.data.added.length, 0);
  assert.equal(retry.data.skipped_duplicates.length, 2);
  assert.equal(ctx.fake.rows.length, before + 3);

  // Audit: one KV record per write call; no notes, amounts or tokens.
  const audits = ctx.kvPuts.map((put) => JSON.parse(put.value));
  const addAudits = audits.filter((record) => record.tool === "add_entries");
  assert.ok(addAudits.some((record) => record.outcome === "rejected"));
  const ok = addAudits.find((record) => record.outcome === "ok");
  assert.equal(ok.count, 3);
  assert.equal(ok.entryIds.length, 3);
  assert.equal(ok.userId, USER);
  assert.equal(ok.clientId, "client-123");
  // Timestamps and ids are expected in audit records and can contain any digits,
  // so they are removed before looking for entry content.
  const auditText = (ctx.kvPuts.map((put) => put.value).join("\n") + ctx.logLines.join("\n"))
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, "")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "");
  for (const secret of ["Bus fare", "9.5", "950", "secret-token", "Bea", "ACS", "120"]) {
    assert.equal(auditText.includes(secret), false, `audit never contains ${secret}`);
  }
  await ctx.close();
}

// --- update_entry ---------------------------------------------------------
{
  const ctx = await setup();
  const updated = await ctx.call("update_entry", { id: OWN_ACTIVE, changes: { hours: 3 } });
  assert.equal(updated.isError, false, updated.text);
  assert.equal(updated.data.updated.hours, 3);
  assert.equal(updated.data.updated.end_time, "17:00");
  assert.equal(updated.data.updated.custom_rate, 75, "custom rate preserved through update");
  const patch = ctx.fake.requests.find((request) => request.method === "PATCH");
  assert.ok(patch.url.includes(`employee_id=eq.${USER}`));
  assert.ok(patch.url.includes("status=eq.active"));
  assert.equal("submission_id" in patch.body, false);
  assert.equal(patch.body.status, "active");

  // Not found, someone else's, already submitted, and malformed ids all look the same.
  const messages = [];
  for (const id of [MISSING, OTHER_ACTIVE, OWN_SUBMITTED, "not-a-uuid"]) {
    const result = await ctx.call("update_entry", { id, changes: { hours: 1 } });
    assert.equal(result.isError, true);
    messages.push(result.text);
  }
  assert.deepEqual(new Set(messages), new Set([NOT_FOUND_MESSAGE]), "uniform not-found message");
  assert.equal(ctx.fake.rows.find((row) => row.id === OTHER_ACTIVE).hours, 2, "other employee's row untouched");
  assert.equal(ctx.fake.rows.find((row) => row.id === OWN_SUBMITTED).hours, 2, "submitted row untouched");

  // Claim edit keeps the receipt and never exposes it.
  const claimEdit = await ctx.call("update_entry", { id: OWN_CLAIM, changes: { claim_cost: 16 } });
  assert.equal(claimEdit.isError, false, claimEdit.text);
  assert.equal(claimEdit.data.updated.claim_cost, 16);
  assert.equal(claimEdit.data.updated.has_receipt, true);
  assert.equal(claimEdit.text.includes("receipt.jpg"), false);
  assert.equal(claimEdit.text.includes("r2/"), false);
  const claimRow = ctx.fake.rows.find((row) => row.id === OWN_CLAIM);
  assert.equal(claimRow.claim_image_url, "r2/aaaa/2026-12/receipt.jpg", "receipt reference untouched");
  assert.equal(claimRow.claim_amount_cents, 1600);

  const forbidden = await ctx.call("update_entry", { id: OWN_ACTIVE, changes: { status: "submitted" } });
  assert.equal(forbidden.isError, true);
  const invalid = await ctx.call("update_entry", { id: OWN_ACTIVE, changes: { notes: "hi" } });
  assert.equal(invalid.isError, true);
  assert.match(invalid.text, /not allowed/);
  await ctx.close();
}

// --- delete_entries -------------------------------------------------------
{
  const ctx = await setup();
  const result = await ctx.call("delete_entries", { ids: [OWN_ACTIVE, OTHER_ACTIVE, OWN_SUBMITTED, "junk"] });
  assert.equal(result.isError, false, result.text);
  assert.deepEqual(result.data.deleted.map((entry) => entry.id), [OWN_ACTIVE]);
  assert.equal(result.data.deleted[0].custom_rate, 75, "deleted entries are returned for re-adding");
  assert.deepEqual(result.data.not_deleted.map((item) => item.id).sort(), [OTHER_ACTIVE, OWN_SUBMITTED, "junk"].sort());
  assert.ok(result.data.not_deleted.every((item) => item.reason === NOT_FOUND_MESSAGE));
  assert.ok(ctx.fake.rows.some((row) => row.id === OTHER_ACTIVE), "other employee's row kept");
  assert.ok(ctx.fake.rows.some((row) => row.id === OWN_SUBMITTED), "submitted row kept");
  const del = ctx.fake.requests.find((request) => request.method === "DELETE");
  assert.ok(del.url.includes(`employee_id=eq.${USER}`));
  assert.ok(del.url.includes("status=eq.active"));

  const claimDelete = await ctx.call("delete_entries", { ids: [OWN_CLAIM] });
  assert.equal(claimDelete.data.deleted[0].has_receipt, true);
  assert.equal(claimDelete.text.includes("r2/"), false, "no proof path in delete output");
  const audit = ctx.kvPuts.map((put) => JSON.parse(put.value)).filter((record) => record.tool === "delete_entries");
  assert.equal(audit[0].outcome, "partial");
  assert.deepEqual(audit[0].entryIds, [OWN_ACTIVE]);
  assert.equal(ctx.kvPuts.map((put) => put.value).join("").includes("Taxi"), false);
  await ctx.close();
}

// --- list_quick_add_templates --------------------------------------------
{
  const ctx = await setup();
  const { data } = await ctx.call("list_quick_add_templates");
  assert.deepEqual(data.templates, [
    { id: "20000000-0000-4000-8000-000000000001", school_name: "ACS", weekday: 2, start_time: "14:15", hours: 2, calendar_color: "#A0C5E3" },
  ]);
  await ctx.close();
}

// --- Rate limiting --------------------------------------------------------
{
  const ctx = await setup({ allow: async (kind) => kind !== "write" });
  const list = await ctx.call("list_entries", { month: "2026-12" });
  assert.equal(list.isError, false);
  const add = await ctx.call("add_entries", { entries: [{ date: "2026-12-10", type: "Camp", school_name: "C", start_time: "09:00", hours: 1 }] });
  assert.equal(add.isError, true);
  assert.match(add.text, /Too many/);
  const del = await ctx.call("delete_entries", { ids: [OWN_ACTIVE] });
  assert.equal(del.isError, true);
  assert.ok(ctx.fake.rows.some((row) => row.id === OWN_ACTIVE));
  assert.equal(ctx.fake.requests.filter((request) => request.method !== "GET").length, 0, "no writes when rate limited");
  assert.deepEqual(ctx.limitCalls, ["read", "write", "write"]);
  assert.ok(ctx.kvPuts.map((put) => JSON.parse(put.value)).every((record) => record.outcome === "rate_limited"));
  await ctx.close();
}
{
  const ctx = await setup({ allow: async () => { throw new Error("binding down"); } });
  const list = await ctx.call("list_entries", { month: "2026-12" });
  assert.equal(list.isError, true, "limiter failure fails closed");
  await ctx.close();
}

// --- Upstream auth failure ------------------------------------------------
{
  resetSchemaCache();
  const repo = createDraftRepo({
    supabaseUrl: "https://project.supabase.test",
    apiKey: "pk",
    accessToken: "secret-token",
    userId: USER,
    fetch: async () => new Response(JSON.stringify({ message: "JWT expired" }), { status: 401 }),
  });
  const server = new McpServer({ name: "t", version: "0.0.0" });
  registerTools(server, { repo, user: { id: USER, email: "coach@example.com" }, clientId: "c", today });
  const client = new Client({ name: "c", version: "0.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  const result = await client.callTool({ name: "list_entries", arguments: { month: "2026-12" } });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Reconnect/);
  assert.equal(result.content[0].text.includes("secret-token"), false);
  await client.close();
}

console.log("mcp-tools tests passed");
