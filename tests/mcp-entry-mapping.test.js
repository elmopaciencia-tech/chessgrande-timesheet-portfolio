// Parity test: the MCP Worker's entry mapping must behave exactly like the
// browser store in draft-timesheet-store.js, which is loaded here unmodified.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import * as mapping from "../mcp-worker/src/entry-mapping.js";
import { CALENDAR_COLORS } from "../mcp-worker/src/config.js";

const source = fs.readFileSync(path.join(process.cwd(), "draft-timesheet-store.js"), "utf8");

function loadBrowserStore(supabaseClient = {}) {
  const context = { console, URL, window: { supabaseClient } };
  vm.createContext(context);
  vm.runInContext(source, context);
  return context.window.draftTimesheetStore;
}

const store = loadBrowserStore();

// Objects from the vm realm have a different Object.prototype, so compare
// key order and JSON form (undefined-valued keys are checked via the key list).
function assertSameShape(actual, expected, label) {
  assert.deepEqual(Object.keys(actual), Object.keys(expected), `${label}: keys differ`);
  for (const key of Object.keys(expected)) {
    assert.ok(
      Object.is(actual[key], expected[key]),
      `${label}: ${key} differs (worker ${JSON.stringify(actual[key])}, browser ${JSON.stringify(expected[key])})`
    );
  }
}

const SCHEMAS = ["iosColor", "webColor", "ios", "web"];
const context = { employeeId: "employee-1", createdBy: "employee-1", updatedBy: "employee-1" };

const entryFixtures = {
  schoolCoaching: {
    employeeId: "employee-1", schoolName: "Anchor Green", date: "2026-05-16", type: "School Coaching",
    startTime: "14:15", endTime: "16:15", hours: 2, status: "active", calendarColor: "#a0c5e3",
  },
  legacyAlias: {
    employeeId: "employee-1", schoolName: "ACS", date: "2026-05-17", type: "schoolCoaching",
    startTime: "09:00", endTime: "10:30", hours: 1.5,
  },
  coachingAlias: { schoolName: "Old", date: "2026-05-17", type: "Coaching", startTime: "09:00", hours: 1 },
  replacement: {
    employeeId: "employee-1", schoolName: "SCF Beginner Saturday", date: "2026-05-12", type: "replacement",
    startTime: "15:30", endTime: "17:00", hours: 1.5, replacementName: "Coach Tan", calendarColor: "#FFF689",
  },
  replacementNameOnOtherType: {
    schoolName: "Anchor Green", date: "2026-05-12", type: "Private", startTime: "15:30", hours: 1,
    replacementName: "ignored",
  },
  privateCustomRate: {
    employeeId: "employee-1", schoolName: "Private Student", date: "2026-07-01", type: "Private",
    startTime: "12:00", endTime: "15:00", hours: 3, customRate: 3343, status: "active",
  },
  privateZeroRate: { schoolName: "P", date: "2026-07-01", type: "private", startTime: "12:00", hours: 1, customRate: 0 },
  camp: { schoolName: "Holiday Camp", date: "2026-06-02", type: "camp", startTime: "08:30", endTime: "16:30", hours: 8, calendarColor: "#bogus" },
  timedEvent: { schoolName: "Inter-school", date: "2026-06-03", type: "Event", startTime: "10:00", endTime: "13:00", hours: 3 },
  timedEventWithStrayNotes: { schoolName: "Inter-school", date: "2026-06-03", type: "event", startTime: "10:00", hours: 3, claimNotes: "   " },
  expenseEvent: {
    employeeId: "employee-1", schoolName: "Tournament Support", date: "2026-05-18", type: "Event",
    claimNotes: "Pairing desk", claimCost: 45, startTime: "09:00", hours: 2, customRate: 50,
  },
  expenseEventNotesOnly: { schoolName: "Tournament", date: "2026-05-18", type: "Event", claimNotes: "Volunteer", claimCost: null },
  claim: {
    employeeId: "employee-1", schoolName: "", date: "2026-05-16", type: "claim", claimNotes: "Transport", claimCost: 14.5,
    claimProofName: "receipt.jpg", claimImagePath: "r2/employee-1/2026-05/receipt.jpg",
    claimProofDataUrl: "https://signed.example/receipt.jpg", status: "active",
  },
  claimDataUrlOnly: { date: "2026-05-16", type: "Claim", claimNotes: "Taxi", claimCost: 0.1, claimProofDataUrl: "data:image/png;base64,AAAA" },
  claimFloat: { date: "2026-05-16", type: "Claim", claimNotes: "Odd", claimCost: 19.999 },
  timedWithNotesWeb: { schoolName: "X", date: "2026-05-16", type: "School Coaching", startTime: "07:05", hours: 0.25, claimNotes: "kept on web" },
  missingStart: { schoolName: "X", date: "2026-05-16", type: "School Coaching", hours: 2 },
  stringNumbers: { schoolName: "X", date: "2026-05-16", type: "Private", startTime: "10:00", hours: "2.5", customRate: "40" },
  createdByFromEntry: { employeeId: "e2", createdBy: "c2", updatedBy: "u2", schoolName: "X", date: "2026-05-16", type: "Camp", startTime: "10:00", hours: 1 },
};

const contexts = [context, {}, { employeeId: "ctx-employee" }];

let comparisons = 0;
for (const [name, entry] of Object.entries(entryFixtures)) {
  for (const schema of SCHEMAS) {
    for (const ctx of contexts) {
      const expected = store.toRow(entry, ctx, schema);
      const actual = mapping.toRow(entry, ctx, schema);
      assertSameShape(actual, expected, `toRow ${name} ${schema} ${JSON.stringify(ctx)}`);
      comparisons += 1;

      // Round trip through toEntry must match too.
      const row = { id: `id-${name}`, created_at: "2026-05-01T00:00:00Z", ...expected };
      assertSameShape(mapping.toEntry(row), store.toEntry(row), `toEntry(toRow) ${name} ${schema}`);
      comparisons += 1;
    }
  }
}

// Default schema: browser defaults to "ios" before it has probed a schema.
assertSameShape(mapping.toRow(entryFixtures.claim, context), store.toRow(entryFixtures.claim, context), "toRow default schema");

const rowFixtures = {
  iosClaimCents: {
    id: "d1", employee_id: "employee-1", status: "active", school_name: "Claims", date: "2026-05-16", type: "claim",
    start_time: null, end_time: null, start_time_minutes: 0, hours: 0, notes: "Transport", claim_amount_cents: 1450,
    claim_proof_name: "receipt.jpg", claim_image_url: "r2/employee-1/2026-05/receipt.jpg", calendar_color: "#BBA6DD",
  },
  webClaimLegacyCost: {
    id: "d2", employee_id: "employee-1", status: "submitted", submission_id: "s1", school_name: "", date: "2026-04-01",
    type: "Claim", claim_notes: "Parking", claim_cost: "12.30", claim_image_path: "https://x.example/a/b/Receipt%20One.png",
  },
  webClaimDataUrl: { id: "d3", type: "Claim", claim_cost: 5, claim_proof_data_url: "data:image/png;base64,AAAA", claim_notes: "Lunch" },
  claimBothCentsAndCost: { id: "d4", type: "Claim", claim_amount_cents: 0, claim_cost: 9, notes: "Zero cents wins" },
  claimNoProofName: { id: "d5", type: "Claim", claim_amount_cents: 500, notes: "Taxi", claim_image_url: "r2/u/2026-05/taxi.jpg" },
  claimBadUriPath: { id: "d5b", type: "Claim", claim_amount_cents: 500, notes: "Taxi", claim_image_url: "https://x.example/%E0%A4%A.png" },
  iosTimedMinutesOnly: {
    id: "d6", type: "School Coaching", school_name: "ACS", date: "2026-05-02", start_time: null, end_time: null,
    start_time_minutes: 855, hours: "2.00", custom_rate: null, calendar_color: "#a0c5e3",
  },
  timedSeconds: { id: "d7", type: "Private", school_name: "P", start_time: "18:30:00", end_time: "20:00:00", hours: 1.5, custom_rate: "55.50" },
  timedPastMidnight: { id: "d8", type: "Camp", school_name: "C", start_time: "22:00", hours: 3 },
  expenseEventCents: { id: "d9", type: "Event", school_name: "Open", notes: "Arbiter fee", claim_amount_cents: 4500, start_time: "10:00", hours: 2 },
  expenseEventWebNotesOnly: { id: "d10", type: "event", school_name: "Open", claim_notes: "Helped", claim_cost: null, start_time: "10:00", hours: 2 },
  timedEventWeb: { id: "d11", type: "Event", school_name: "Open", start_time: "10:00", end_time: "12:00", hours: 2, claim_cost: null, claim_notes: null },
  replacementRow: { id: "d12", type: "replacement", school_name: "SCF", replacement_name: "Coach Tan", start_time: "15:30", hours: 1.5 },
  unknownTypeRow: { id: "d13", type: "Mystery", school_name: "?", start_time: "10:00", hours: 1 },
  emptyTypeRow: { id: "d14", type: "", school_name: "?", start_time: "10:00", hours: "abc" },
};

for (const [name, row] of Object.entries(rowFixtures)) {
  assertSameShape(mapping.toEntry(row), store.toEntry(row), `toEntry ${name}`);
  comparisons += 1;
}

// normalizeType parity across aliases, via toEntry (the browser does not export it).
for (const type of ["schoolCoaching", "School Coaching", "Coaching", "replacement", "Replacement", "claim", "Claim", "event", "Event", "private", "Private", "camp", "Camp", "", null, "Other"]) {
  assert.equal(mapping.normalizeType(type), store.toEntry({ type }).type, `normalizeType ${type}`);
}

// Every palette colour normalises the same way in both, in any case.
for (const color of CALENDAR_COLORS) {
  const row = { type: "Camp", calendar_color: color.toLowerCase() };
  assert.equal(mapping.toEntry(row).calendarColor, store.toEntry(row).calendarColor);
  assert.equal(mapping.toEntry(row).calendarColor, color);
}
assert.equal(CALENDAR_COLORS.length, 18);

// isMissingColumnError parity: the browser's copy is exercised through its
// schema probing; here we check the documented codes and messages directly.
assert.equal(mapping.isMissingColumnError({ code: "42703" }), true);
assert.equal(mapping.isMissingColumnError({ code: "PGRST204" }), true);
assert.equal(mapping.isMissingColumnError({ message: "column draft.calendar_color does not exist" }), true);
assert.equal(mapping.isMissingColumnError({ message: "Could not find the 'notes' column" }), true);
assert.equal(mapping.isMissingColumnError({ message: "schema cache" }), true);
assert.equal(mapping.isMissingColumnError({ code: "42501", message: "permission denied" }), false);
assert.equal(mapping.isMissingColumnError(null), false);

// SCHEMA_PRIORITY and getSelectColumns parity: drive the browser store's own
// schema probing with a fake client that fails every select with a
// missing-column error, and record the column lists it asks for in order.
const requestedSelects = [];
const fakeClient = {
  from() {
    const builder = {
      select(columns) {
        requestedSelects.push(columns);
        return builder;
      },
      eq() { return builder; },
      order() { return builder; },
      then(resolve) {
        resolve({ data: null, error: { code: "42703", message: "column does not exist" } });
      },
    };
    return builder;
  },
};
const probingStore = loadBrowserStore(fakeClient);
await assert.rejects(probingStore.loadEntriesForEmployee("employee-1"));
assert.deepEqual([...mapping.SCHEMA_PRIORITY], ["iosColor", "webColor", "ios", "web"]);
assert.deepEqual(requestedSelects, mapping.SCHEMA_PRIORITY.map((schema) => mapping.getSelectColumns(schema)));

// Positive custom rates survive the full round trip in every schema.
for (const schema of SCHEMAS) {
  const row = mapping.toRow(entryFixtures.privateCustomRate, context, schema);
  assert.equal(mapping.toEntry(row).customRate, 3343, `custom rate round trip ${schema}`);
}

// Expense Event and timed Event stay distinct in every schema.
for (const schema of SCHEMAS) {
  const expense = mapping.toEntry(mapping.toRow(entryFixtures.expenseEvent, context, schema));
  assert.equal(expense.hours, 0);
  assert.equal(expense.startTime, "");
  assert.equal(expense.claimCost, 45);
  const timed = mapping.toEntry(mapping.toRow(entryFixtures.timedEvent, context, schema));
  assert.equal(timed.hours, 3);
  assert.equal(timed.startTime, "10:00");
  assert.equal(timed.claimCost, null);
}

console.log(`mcp-entry-mapping tests passed (${comparisons} parity comparisons)`);
