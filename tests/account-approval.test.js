import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const read = (file) => fs.readFileSync(path.join(process.cwd(), file), "utf8");

// --- auth.js: waiting accounts are sent to the waiting page -----------------
async function runGuard(profile, pathname, guard = "requireProfileSetup") {
  const location = { pathname, search: "", href: pathname };
  const context = {
    console: { error() {}, log() {} },
    encodeURIComponent,
    window: {
      location,
      supabaseClient: {
        auth: { getUser: async () => ({ data: { user: { id: "user-1" } }, error: null }) },
        from: () => ({
          select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: profile, error: null }) }) }),
        }),
      },
    },
    document: { body: {} },
  };
  vm.createContext(context);
  vm.runInContext(read("auth.js"), context);
  const result = await context.window[guard]();
  return { result, href: location.href, window: context.window };
}

const complete = {
  id: "user-1", role: "employee", full_name: "A", phone_number: "1",
  bank_account_number: "2", bank_name: "B", account_type: "savings",
};

{
  const pending = await runGuard({ ...complete, approved_at: null }, "/chess-timesheet.html");
  assert.equal(pending.result, false, "a waiting account does not pass the page guard");
  assert.equal(pending.href, "./pending-approval.html");

  const approved = await runGuard({ ...complete, approved_at: "2026-12-08T00:00:00Z" }, "/chess-timesheet.html");
  assert.equal(approved.result, true);
  assert.equal(approved.href, "/chess-timesheet.html", "an approved account is not redirected");

  // Before the database column exists, nobody is locked out.
  const legacy = await runGuard({ ...complete }, "/chess-timesheet.html");
  assert.equal(legacy.result, true);
  assert.equal(legacy.href, "/chess-timesheet.html");

  // An incomplete profile still goes to profile setup first.
  const incomplete = await runGuard({ id: "user-1", role: "employee", approved_at: null }, "/chess-timesheet.html");
  assert.equal(incomplete.result, false);
  assert.match(incomplete.href, /^\.\/profile-setup\.html/);

  // Role pages do not render for a waiting account either.
  for (const guard of ["requireManager", "requireWebAdmin"]) {
    const waitingAdmin = await runGuard({ ...complete, role: "webadmin", approved_at: null }, "/webadmin-dashboard.html", guard);
    assert.equal(waitingAdmin.result, null, guard);
    assert.equal(waitingAdmin.href, "./pending-approval.html", guard);
  }
  const admin = await runGuard({ ...complete, role: "webadmin", approved_at: "2026-12-08T00:00:00Z" }, "/webadmin-dashboard.html", "requireWebAdmin");
  assert.ok(admin.result, "an approved webadmin passes");

  assert.equal(approved.window.isAccountApproved({ approved_at: null }), false);
  assert.equal(approved.window.isAccountApproved({ approved_at: "2026-12-08" }), true);
  assert.equal(approved.window.isAccountApproved({}), true);
}

// --- Pages -------------------------------------------------------------------
const pending = read("pending-approval.html");
assert.match(pending, /<script src="\.\/auth\.js"><\/script>/);
assert.match(pending, /isAccountApproved\(profile\)/);
assert.match(pending, /id="logoutButton"/);

const webadmin = read("webadmin-dashboard.html");
assert.match(webadmin, /\.rpc\("set_profile_approval", \{\s*target_profile_id: profile\.id,\s*is_approved: true,\s*\}\)/);
assert.match(webadmin, /class="approve-button"/);

// The paid import is closed to waiting accounts in the Worker as well.
const worker = read("cloudflare-worker/claim-proof-worker.js");
assert.match(worker, /searchParams\.set\("select", "id,role,approved_at"\)/);
assert.match(worker, /if \(!profile\?\.approved_at\) \{\s*throw new ErrorResponse\(403, "This account is waiting for approval\."\);/);

console.log("account-approval tests passed");
