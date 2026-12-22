import assert from "node:assert/strict";
import {
  DraftRepoError,
  UpstreamAuthError,
  createDraftRepo,
  resetSchemaCache,
} from "../mcp-worker/src/supabase-data.js";
import { parseNewEntry } from "../mcp-worker/src/entry-validation.js";

const USER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ENTRY_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const ENTRY_ID_2 = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const TOKEN = "user-access-token-secret";
const SUPABASE_URL = "https://project.supabase.test";

function jsonResponse(status, body) {
  return new Response(body === undefined ? "" : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function mockFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const call = {
      url: String(url),
      parsed: new URL(String(url)),
      method: init.method || "GET",
      headers: init.headers || {},
      body: init.body === undefined ? undefined : JSON.parse(init.body),
    };
    calls.push(call);
    return handler(call, calls.length);
  };
  return { fetchImpl, calls };
}

function makeRepo(fetchImpl, overrides = {}) {
  return createDraftRepo({ supabaseUrl: SUPABASE_URL, apiKey: "publishable-key", accessToken: TOKEN, userId: USER, fetch: fetchImpl, ...overrides });
}

function rowFor(entry, id = ENTRY_ID) {
  return {
    id,
    employee_id: USER,
    created_by: USER,
    updated_by: USER,
    status: "active",
    submission_id: null,
    school_name: entry.school_name ?? "Anchor Green",
    date: entry.date ?? "2026-12-01",
    type: entry.type ?? "School Coaching",
    start_time: "14:00",
    end_time: "16:00",
    start_time_minutes: 840,
    hours: 2,
    custom_rate: null,
    notes: null,
    claim_amount_cents: 0,
    claim_proof_name: null,
    claim_image_url: null,
    calendar_color: null,
    ...entry,
  };
}

function assertOwnActiveFilters(call) {
  const params = call.parsed.searchParams;
  assert.equal(params.get("employee_id"), `eq.${USER}`, `${call.method} carries employee_id filter`);
  assert.equal(params.get("status"), "eq.active", `${call.method} carries status=eq.active filter`);
  assert.ok(params.get("id"), `${call.method} carries id filter`);
}

const today = "2026-12-08";

// --- Constructor guards -------------------------------------------------
assert.throws(() => makeRepo(async () => jsonResponse(200, []), { userId: "not-a-uuid" }), /Invalid user id/);
assert.throws(() => makeRepo(async () => jsonResponse(200, []), { userId: `${USER}&employee_id=neq.x` }), /Invalid user id/);

// --- listEntries ----------------------------------------------------------
{
  resetSchemaCache();
  const { fetchImpl, calls } = mockFetch(() => jsonResponse(200, [rowFor({})]));
  const repo = makeRepo(fetchImpl);
  const entries = await repo.listEntries({ from: "2026-12-01", to: "2026-12-31" });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].schoolName, "Anchor Green");
  const call = calls[0];
  assert.equal(call.method, "GET");
  assert.ok(call.url.startsWith(`${SUPABASE_URL}/rest/v1/draft_timesheet_entries?`));
  assert.equal(call.parsed.searchParams.get("employee_id"), `eq.${USER}`);
  assert.equal(call.parsed.searchParams.get("status"), "eq.active");
  assert.deepEqual(call.parsed.searchParams.getAll("date"), ["gte.2026-12-01", "lte.2026-12-31"]);
  assert.equal(call.headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(call.headers.apikey, "publishable-key");

  await repo.listEntries({ from: "2026-12-01", to: "2026-12-31", includeSubmitted: true });
  assert.equal(calls[1].parsed.searchParams.get("employee_id"), `eq.${USER}`, "includeSubmitted still pins employee_id");
  assert.equal(calls[1].parsed.searchParams.get("status"), null);
  await assert.rejects(repo.listEntries({ from: "2026-12-01&employee_id=neq.x" }), DraftRepoError);
}

// --- insertEntries ----------------------------------------------------------
{
  resetSchemaCache();
  const { fetchImpl, calls } = mockFetch((call) => jsonResponse(201, call.body.map((row, index) => ({ ...row, id: index ? ENTRY_ID_2 : ENTRY_ID }))));
  const repo = makeRepo(fetchImpl);
  const entry = parseNewEntry({ date: "2026-12-01", type: "Private", school_name: "Alex", start_time: "18:00", hours: 1.5, custom_rate: 70 }, { today });
  // A hostile entry object claiming another employee, status and proof.
  const hostile = {
    ...entry,
    employeeId: OTHER,
    createdBy: OTHER,
    updatedBy: OTHER,
    status: "submitted",
    submissionId: ENTRY_ID_2,
  };
  const claim = {
    ...parseNewEntry({ date: "2026-12-02", type: "Claim", claim_cost: 9.9, notes: "Taxi" }, { today }),
    claimImagePath: "r2/other/2026-12/x.jpg",
    claimProofName: "x.jpg",
    claimProofDataUrl: "https://evil.example/x.jpg",
  };
  const saved = await repo.insertEntries([hostile, claim]);
  assert.equal(saved.length, 2);
  const call = calls[0];
  assert.equal(call.method, "POST");
  assert.equal(call.headers.Prefer, "return=representation");
  for (const row of call.body) {
    assert.equal(row.employee_id, USER, "insert forces employee_id to the session user");
    assert.equal(row.created_by, USER);
    assert.equal(row.updated_by, USER);
    assert.equal(row.status, "active");
    assert.equal("submission_id" in row, false);
    for (const column of ["claim_proof_name", "claim_image_url", "claim_image_path", "claim_proof_data_url"]) {
      assert.equal(column in row, false, `insert never writes ${column}`);
    }
  }
  assert.equal(call.body[0].custom_rate, 70, "custom rate is written");
  assert.equal(call.body[1].claim_amount_cents, 990);
  assert.equal(call.body[1].school_name, "Claims");
  assert.deepEqual(await repo.insertEntries([]), []);
  assert.equal(calls.length, 1, "empty insert makes no request");
}

// --- Missing-column fallback and per-isolate cache -----------------------
{
  resetSchemaCache();
  const { fetchImpl, calls } = mockFetch((call) => {
    const select = call.parsed.searchParams.get("select") || "";
    if (select.includes("calendar_color")) {
      return jsonResponse(400, { code: "42703", message: "column draft_timesheet_entries.calendar_color does not exist" });
    }
    if (select.includes("start_time_minutes")) {
      return jsonResponse(400, { code: "PGRST204", message: "Could not find the 'notes' column of 'draft_timesheet_entries' in the schema cache" });
    }
    return jsonResponse(200, [{ id: ENTRY_ID, type: "Claim", claim_cost: 12, claim_notes: "Parking", date: "2026-12-01", claim_image_path: "r2/x/y.jpg" }]);
  });
  const repo = makeRepo(fetchImpl);
  const entries = await repo.listEntries({ from: "2026-12-01", to: "2026-12-31" });
  assert.equal(calls.length, 4, "tries iosColor, webColor, ios, then web");
  assert.equal(entries[0].claimCost, 12);
  assert.equal(entries[0].claimNotes, "Parking");
  assert.equal(calls[3].parsed.searchParams.get("order"), "date.asc,start_time.asc");

  await repo.listEntries({ from: "2026-12-01", to: "2026-12-31" });
  assert.equal(calls.length, 5, "the working schema is cached and tried first");

  // A second repo in the same isolate (another request) reuses the cache.
  const again = makeRepo(fetchImpl);
  await again.insertEntries([parseNewEntry({ date: "2026-12-02", type: "Claim", claim_cost: 5, notes: "Bus" }, { today })]);
  const insertCall = calls[5];
  assert.equal(insertCall.body[0].claim_cost, 5, "web schema row shape used");
  assert.equal("claim_amount_cents" in insertCall.body[0], false);
}

// --- getActiveEntry / updateEntry ----------------------------------------
{
  resetSchemaCache();
  const { fetchImpl, calls } = mockFetch((call) => {
    if (call.method === "GET") return jsonResponse(200, [rowFor({ custom_rate: 60 })]);
    return jsonResponse(200, [rowFor({ ...call.body, id: ENTRY_ID })]);
  });
  const repo = makeRepo(fetchImpl);
  const existing = await repo.getActiveEntry(ENTRY_ID);
  assertOwnActiveFilters(calls[0]);
  assert.equal(calls[0].parsed.searchParams.get("id"), `eq.${ENTRY_ID}`);
  assert.equal(existing.customRate, 60);

  const updated = await repo.updateEntry(ENTRY_ID, {
    ...existing,
    hours: 3,
    status: "submitted",
    submissionId: ENTRY_ID_2,
    employeeId: OTHER,
    claimImagePath: "r2/x.jpg",
  });
  const patch = calls[1];
  assert.equal(patch.method, "PATCH");
  assertOwnActiveFilters(patch);
  assert.equal(patch.body.status, "active", "update never sends a status other than active");
  assert.equal("submission_id" in patch.body, false, "update never sends submission_id");
  assert.equal("created_by" in patch.body, false, "update leaves created_by alone");
  assert.equal(patch.body.employee_id, USER);
  assert.equal(patch.body.updated_by, USER);
  assert.equal("claim_image_url" in patch.body, false, "update never writes proof columns");
  assert.equal(patch.body.custom_rate, 60, "custom rate preserved on update");
  assert.equal(updated.hours, 3);

  // Bad ids never reach the URL.
  assert.equal(await repo.getActiveEntry("1 or 1=1"), null);
  assert.equal(await repo.updateEntry(`${ENTRY_ID}&status=eq.submitted`, existing), null);
  assert.equal(calls.length, 2);
}
{
  resetSchemaCache();
  const { fetchImpl } = mockFetch(() => jsonResponse(200, []));
  const repo = makeRepo(fetchImpl);
  assert.equal(await repo.getActiveEntry(ENTRY_ID), null, "not found / not own / submitted => null");
  assert.equal(await repo.updateEntry(ENTRY_ID, { type: "Camp", date: "2026-12-01", schoolName: "C", startTime: "10:00", hours: 1 }), null);
}

// --- deleteEntries --------------------------------------------------------
{
  resetSchemaCache();
  const { fetchImpl, calls } = mockFetch(() => jsonResponse(200, [rowFor({})]));
  const repo = makeRepo(fetchImpl);
  const deleted = await repo.deleteEntries([ENTRY_ID, ENTRY_ID_2, ENTRY_ID.toUpperCase()]);
  assert.equal(deleted.length, 1);
  const call = calls[0];
  assert.equal(call.method, "DELETE");
  assertOwnActiveFilters(call);
  assert.equal(call.parsed.searchParams.get("id"), `in.(${ENTRY_ID},${ENTRY_ID_2})`);
  assert.equal(call.headers.Prefer, "return=representation");
  await assert.rejects(repo.deleteEntries([ENTRY_ID, "x)"]), /Invalid entry id/);
  assert.equal(calls.length, 1, "invalid ids abort before any request");
}

// --- Quick-add templates --------------------------------------------------
{
  const { fetchImpl, calls } = mockFetch((call, index) => {
    if (index === 1) return jsonResponse(400, { code: "42703", message: "column quick_add_templates.calendar_color does not exist" });
    return jsonResponse(200, [{ id: ENTRY_ID, school_name: "ACS", weekday: 2, start_time: "14:15:00", hours: "2.00" }]);
  });
  const repo = makeRepo(fetchImpl);
  const templates = await repo.listQuickAddTemplates();
  assert.deepEqual(templates, [{ id: ENTRY_ID, schoolName: "ACS", weekday: 2, startTime: "14:15", hours: 2, calendarColor: "" }]);
  for (const call of calls) {
    assert.ok(call.url.startsWith(`${SUPABASE_URL}/rest/v1/quick_add_templates?`));
    assert.equal(call.parsed.searchParams.get("employee_id"), `eq.${USER}`);
  }
  assert.equal(calls.length, 2);
}

// --- Errors ---------------------------------------------------------------
{
  resetSchemaCache();
  const { fetchImpl } = mockFetch(() => jsonResponse(401, { code: "PGRST301", message: "JWT expired" }));
  const repo = makeRepo(fetchImpl);
  await assert.rejects(repo.listEntries({}), UpstreamAuthError);
  await assert.rejects(repo.insertEntries([{ type: "Camp", date: "2026-12-01", schoolName: "C", startTime: "10:00", hours: 1 }]), UpstreamAuthError);
  await assert.rejects(repo.deleteEntries([ENTRY_ID]), UpstreamAuthError);
  await assert.rejects(repo.listQuickAddTemplates(), UpstreamAuthError);
}
{
  resetSchemaCache();
  const secretBody = { code: "42501", message: `new row violates row-level security policy; token ${TOKEN}`, details: "secret detail" };
  const { fetchImpl, calls } = mockFetch(() => jsonResponse(403, secretBody));
  const repo = makeRepo(fetchImpl);
  await assert.rejects(repo.listEntries({}), (error) => {
    assert.ok(error instanceof DraftRepoError);
    assert.equal(error.message.includes(TOKEN), false, "token never in message");
    assert.equal(error.message.includes("row-level"), false, "raw upstream text never in message");
    assert.equal(JSON.stringify(error).includes(TOKEN), false);
    assert.equal(String(error.stack).includes(TOKEN), false);
    return true;
  });
  assert.equal(calls.length, 1, "non-column errors are not retried across schemas");
}
{
  resetSchemaCache();
  const repo = makeRepo(async () => { throw new Error(`network down ${TOKEN}`); });
  await assert.rejects(repo.listEntries({}), (error) => error instanceof DraftRepoError && !error.message.includes(TOKEN));
}
{
  resetSchemaCache();
  const { fetchImpl } = mockFetch(() => new Response("<html>bad gateway</html>", { status: 502 }));
  await assert.rejects(makeRepo(fetchImpl).listEntries({}), (error) => error instanceof DraftRepoError && !error.message.includes("html"));
}

console.log("mcp-supabase-data tests passed");
