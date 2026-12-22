import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

// Runs the demo scripts in one browser-like context and exercises them through
// the same client API the pages use.
const storage = new Map();
const window = {
  CG_CONFIG: { supabaseUrl: "" },
  fetch: async () => { throw new Error("The demo must not use the network."); },
};
const context = vm.createContext({
  window,
  document: { readyState: "loading", addEventListener() {} },
  localStorage: {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
    removeItem: (key) => storage.delete(key),
  },
  crypto: globalThis.crypto,
  Response,
  console,
});
["trainee-pay-policy.js", "demo/demo-data.js", "demo/demo-backend.js", "supabase-client.js"]
  .forEach((file) => vm.runInContext(fs.readFileSync(file, "utf8"), context, { filename: file }));

const db = window.supabaseClient;
const signIn = async (email) => (await db.auth.signInWithPassword({ email, password: "x" })).data.user;
const rows = async (query) => {
  const { data, error } = await query;
  assert.equal(error, null, error?.message);
  return data;
};

// Signed out: nothing is visible.
assert.equal((await db.auth.getUser()).data.user, null);
assert.equal((await rows(db.from("profiles").select("*"))).length, 0);

// Employees see only their own records.
const coach = await signIn("coach@example.com");
for (const table of ["draft_timesheet_entries", "payroll_submissions"]) {
  const own = await rows(db.from(table).select("*"));
  assert.ok(own.length > 0 && own.every((row) => row.employee_id === coach.id), `${table} should be own rows only`);
}
assert.equal((await rows(db.from("profiles").select("id"))).length, 1);

// Employees cannot promote themselves, approve payroll or change paid records.
assert.equal((await db.from("profiles").update({ role: "webadmin" }).eq("id", coach.id)).error?.code, "42501");
assert.equal((await db.rpc("set_profile_app_role", { target_profile_id: coach.id, new_role: "webadmin" })).error?.code, "42501");
const mine = await rows(db.from("payroll_submissions").select("*"));
const unpaid = mine.find((row) => !row.paid_at);
const paid = mine.find((row) => row.paid_at);
await db.from("payroll_submissions").update({ paid_at: "2026-01-01" }).eq("id", unpaid.id);
await db.from("payroll_submissions").delete().eq("id", paid.id);
const after = await rows(db.from("payroll_submissions").select("*"));
assert.equal(after.find((row) => row.id === unpaid.id).paid_at, null);
assert.ok(after.some((row) => row.id === paid.id));

// Seeded totals agree with the entries they were built from.
for (const submission of mine) {
  const entries = await rows(db.from("payroll_entries").select("*").eq("submission_id", submission.id));
  const work = entries.reduce((sum, row) => sum + row.hours * (row.custom_rate || submission.hourly_rate), 0);
  assert.equal(submission.base_pay, work);
  assert.equal(submission.total_pay, work + submission.reimbursement_pay);
}

// Unknown columns fail with the Postgres code the stores rely on.
assert.equal((await db.from("draft_timesheet_entries").select("id, nope")).error?.code, "42703");

// A trainee week can be submitted once, for one fixed stipend.
const trainee = await signIn("trainee@example.com");
const drafts = await rows(db.from("draft_timesheet_entries").select("*").eq("status", "active").order("date"));
const period = window.traineePayPolicy.getWeekPeriod(drafts[0].date);
const submitted = await rows(db.rpc("submit_trainee_weekly_payroll", { requested_period_start: period.start }));
assert.equal(submitted.total_pay, 120);
assert.equal((await db.rpc("submit_trainee_weekly_payroll", { requested_period_start: period.start })).error?.code, "23505");
const openWeek = window.traineePayPolicy.getWeekPeriod(drafts.at(-1).date);
assert.match((await db.rpc("submit_trainee_weekly_payroll", { requested_period_start: openWeek.start })).error.message, /not ended/);

// Managers see everyone and can mark a submission paid, once.
const manager = await signIn("manager@example.com");
assert.ok((await rows(db.from("profiles").select("*"))).length >= 7);
const pay = () => db.from("payroll_submissions").update({ paid_at: "2026-01-01T00:00:00Z", paid_by: manager.id })
  .eq("id", submitted.id).is("paid_at", null).select("id").maybeSingle();
assert.equal((await rows(pay())).id, submitted.id);
assert.equal(await rows(pay()), null);
assert.equal((await db.rpc("set_profile_approval", { target_profile_id: trainee.id, is_approved: true })).error?.code, "42501");

// New accounts wait for a webadmin.
const created = (await db.auth.signUp({ email: "new@example.com", password: "x", options: { data: {} } })).data.user;
await rows(db.from("profiles").upsert({ id: created.id, full_name: "New Person", role: "employee", approved_at: "2026-01-01" }, { onConflict: "id" }));
assert.equal((await rows(db.from("profiles").select("*").single())).approved_at, null);
assert.equal((await db.from("draft_timesheet_entries").insert({ employee_id: created.id, date: "2026-01-01", type: "Camp" })).error?.code, "42501");
await signIn("admin@example.com");
await rows(db.rpc("set_profile_approval", { target_profile_id: created.id, is_approved: true }));
await signIn("new@example.com");
await rows(db.from("draft_timesheet_entries").insert({ employee_id: created.id, date: "2026-01-01", type: "Camp" }));

// The worker stand-in answers locally and keeps webadmin endpoints closed to others.
const call = (path) => window.fetch(`${window.cgDemo.workerUrl}${path}`, { method: "POST", body: "{}" });
assert.equal((await call("/api/webadmin-chat")).status, 403);

console.log("demo backend tests passed");
