import assert from "node:assert/strict";
import {
  ValidationError,
  parseEntryChanges,
  parseNewEntry,
  resolveToday,
  singaporeDateString,
} from "../mcp-worker/src/entry-validation.js";
import { toEntry, toRow } from "../mcp-worker/src/entry-mapping.js";

const today = "2026-12-08";
const opts = { today };

function rejects(input, pattern, label) {
  assert.throws(
    () => parseNewEntry(input, opts),
    (error) => error instanceof ValidationError && pattern.test(error.message),
    label
  );
}

const coaching = { date: "2026-12-01", type: "School Coaching", school_name: "Anchor Green", start_time: "14:15", hours: 2 };

// --- Timed entries ------------------------------------------------------
{
  const entry = parseNewEntry(coaching, opts);
  assert.equal(entry.type, "School Coaching");
  assert.equal(entry.schoolName, "Anchor Green");
  assert.equal(entry.startTime, "14:15");
  assert.equal(entry.endTime, "16:15");
  assert.equal(entry.hours, 2);
  assert.equal(entry.status, "active");
  assert.equal(entry.claimCost, null);
  assert.equal("employeeId" in entry, false);
}
{
  const entry = parseNewEntry({ ...coaching, hours: undefined, end_time: "15:35" }, opts);
  assert.equal(entry.hours, 1.33, "end_time-only entries derive hours");
  assert.equal(entry.endTime, "15:35");
}
assert.equal(parseNewEntry({ ...coaching, end_time: "16:15" }, opts).hours, 2, "hours and end_time that agree pass");
rejects({ ...coaching, end_time: "16:00" }, /disagree/, "hours and end_time must agree to the minute");
rejects({ ...coaching, hours: undefined }, /hours or end_time/, "needs hours or end_time");
rejects({ ...coaching, school_name: "   " }, /school_name is required/, "timed needs school_name");
rejects({ ...coaching, start_time: undefined }, /start_time/, "timed needs start_time");
rejects({ ...coaching, start_time: "2pm" }, /HH:MM/, "bad start time");
rejects({ ...coaching, start_time: "24:00" }, /HH:MM/, "start cannot be 24:00");
rejects({ ...coaching, hours: 0.2 }, /between 0.25 and 16/, "below min hours");
rejects({ ...coaching, start_time: "00:00", hours: 16.5 }, /between 0.25 and 16/, "above max hours");
rejects({ ...coaching, hours: 1.333 }, /2 decimal/, "hours precision");
rejects({ ...coaching, start_time: "22:00", hours: 3 }, /end by 24:00/, "cannot cross midnight");
rejects({ ...coaching, start_time: "22:00", hours: undefined, end_time: "01:00" }, /after start_time/, "end before start");
{
  const midnight = parseNewEntry({ ...coaching, start_time: "22:00", hours: 2 }, opts);
  assert.equal(midnight.endTime, "00:00", "ending exactly at 24:00 is allowed and stored like the browser");
  const viaEnd = parseNewEntry({ ...coaching, start_time: "22:00", hours: undefined, end_time: "24:00" }, opts);
  assert.equal(viaEnd.hours, 2);
}
rejects({ ...coaching, hours: "2" }, /number|expected/i, "hours must be a number");
rejects({ ...coaching, notes: "hi" }, /not allowed/, "notes not allowed on timed entries");
rejects({ ...coaching, claim_cost: 5 }, /not allowed/, "claim_cost not allowed on timed entries");
rejects({ ...coaching, claim_cost: 0 }, /not allowed/, "even a zero claim_cost is rejected on timed entries");

// custom_rate: positive employee-authored rates are preserved.
{
  const entry = parseNewEntry({ ...coaching, type: "Private", custom_rate: 85.5 }, opts);
  assert.equal(entry.customRate, 85.5);
  for (const schema of ["iosColor", "webColor", "ios", "web"]) {
    assert.equal(toEntry(toRow(entry, { employeeId: "u" }, schema)).customRate, 85.5, `custom rate round trip ${schema}`);
  }
}
rejects({ ...coaching, custom_rate: 0 }, /greater than 0/, "rate must be positive");
rejects({ ...coaching, custom_rate: -5 }, /greater than 0/, "negative rate");
rejects({ ...coaching, custom_rate: 1000.01 }, /1000 or less/, "rate limit");
rejects({ ...coaching, custom_rate: 10.005 }, /2 decimal/, "rate precision");
assert.equal(parseNewEntry({ ...coaching, custom_rate: null }, opts).customRate, null, "null rate means default rate");

// replacement_name only for Replacement.
assert.equal(parseNewEntry({ ...coaching, type: "Replacement", replacement_name: "Coach Tan" }, opts).replacementName, "Coach Tan");
assert.equal(parseNewEntry({ ...coaching, type: "Replacement" }, opts).replacementName, "");
rejects({ ...coaching, replacement_name: "Coach Tan" }, /only allowed on Replacement/, "replacement_name on coaching");

// --- Claims -------------------------------------------------------------
const claim = { date: "2026-12-02", type: "Claim", claim_cost: 14.5, notes: "Taxi to Anchor Green" };
{
  const entry = parseNewEntry(claim, opts);
  assert.equal(entry.schoolName, "Claims");
  assert.equal(entry.claimCost, 14.5);
  assert.equal(entry.claimNotes, "Taxi to Anchor Green");
  assert.equal(entry.hours, 0);
  assert.equal(entry.startTime, "");
  assert.equal(entry.customRate, null);
  assert.equal("claimImagePath" in entry, false, "new claims never carry proof fields");
}
rejects({ ...claim, claim_cost: undefined }, /claim_cost is required/, "claim needs cost");
rejects({ ...claim, claim_cost: 0 }, /greater than 0/, "claim cost positive");
rejects({ ...claim, claim_cost: 10000.01 }, /10000 or less/, "claim cost limit");
rejects({ ...claim, notes: "  " }, /notes are required/, "claim needs notes");
rejects({ ...claim, start_time: "10:00" }, /not allowed on Claim/, "claim has no time");
rejects({ ...claim, hours: 1 }, /not allowed on Claim/, "claim has no hours");
rejects({ ...claim, custom_rate: 20 }, /not allowed on Claim/, "claim has no rate");
rejects({ ...claim, school_name: "ACS" }, /not used for Claim/, "claim has no school");
assert.equal(parseNewEntry({ ...claim, school_name: "Claims" }, opts).schoolName, "Claims");
rejects({ ...claim, claim_proof_name: "r.jpg" }, /unknown field/, "no proof fields");
rejects({ ...claim, claim_image_path: "r2/x" }, /unknown field/, "no proof path");

// --- Events -------------------------------------------------------------
{
  const timed = parseNewEntry({ date: "2026-12-03", type: "Event", school_name: "Inter-school", start_time: "09:00", end_time: "12:00" }, opts);
  assert.equal(timed.hours, 3);
  assert.equal(timed.claimCost, null);
  const expense = parseNewEntry({ date: "2026-12-03", type: "Event", school_name: "Open", claim_cost: 45, notes: "Arbiter fee" }, opts);
  assert.equal(expense.hours, 0);
  assert.equal(expense.claimCost, 45);
  assert.equal(expense.schoolName, "Open");
  const notesOnly = parseNewEntry({ date: "2026-12-03", type: "Event", notes: "Helped at desk" }, opts);
  assert.equal(notesOnly.claimCost, null);
  assert.equal(notesOnly.claimNotes, "Helped at desk");
  // The mapping must classify them the same way after a round trip.
  for (const schema of ["iosColor", "web"]) {
    assert.equal(toEntry(toRow(expense, { employeeId: "u" }, schema)).claimCost, 45);
    assert.equal(toEntry(toRow(timed, { employeeId: "u" }, schema)).hours, 3);
  }
}
rejects({ date: "2026-12-03", type: "Event", claim_cost: 10, start_time: "09:00", hours: 1 }, /either timed/, "event cannot be both");
rejects({ date: "2026-12-03", type: "Event" }, /either timed/, "event must be one or the other");
rejects({ date: "2026-12-03", type: "Event", claim_cost: 0 }, /greater than 0/, "expense event cost positive");

// --- Dates --------------------------------------------------------------
rejects({ ...coaching, date: "2026-02-30" }, /real calendar date/, "impossible date");
rejects({ ...coaching, date: "1/12/2026" }, /real calendar date/, "wrong format");
rejects({ ...coaching, date: "2025-11-02" }, /between 2025-11-03 and 2027-04-07/, "too far back");
rejects({ ...coaching, date: "2027-04-08" }, /between/, "too far ahead");
assert.equal(parseNewEntry({ ...coaching, date: "2025-11-03" }, opts).date, "2025-11-03", "400 days back is inside");
assert.equal(parseNewEntry({ ...coaching, date: "2027-04-07" }, opts).date, "2027-04-07", "120 days ahead is inside");
// Singapore time: 2026-12-07T16:30Z is already 8 December in Singapore.
assert.equal(singaporeDateString(new Date("2026-12-07T16:30:00Z")), "2026-12-08");
assert.equal(resolveToday(new Date("2026-12-07T15:59:00Z")), "2026-12-07");
assert.equal(resolveToday(() => "2026-12-08"), "2026-12-08");

// --- Strictness and sanitising ------------------------------------------
for (const key of ["status", "submission_id", "employee_id", "created_by", "updated_by", "id", "claimProofDataUrl", "schoolName"]) {
  rejects({ ...coaching, [key]: "x" }, /unknown field/, `rejects ${key}`);
}
rejects({ ...coaching, type: "Lesson" }, /type/, "unknown type");
rejects({ ...coaching, type: "schoolCoaching" }, /type/, "aliases are not accepted from agents");
rejects({ ...coaching, calendar_color: "#123456" }, /calendar_color must be one of/, "colour outside palette");
assert.equal(parseNewEntry({ ...coaching, calendar_color: " #a0c5e3 " }, opts).calendarColor, "#A0C5E3");
assert.throws(() => parseNewEntry(null, opts), ValidationError);
assert.throws(() => parseNewEntry([coaching], opts), ValidationError);
{
  const entry = parseNewEntry({ ...coaching, school_name: "  Anchor\u0000 Green‮\n " }, opts);
  assert.equal(entry.schoolName, "Anchor Green", "control and bidi characters removed, trimmed");
  const notes = parseNewEntry({ ...claim, notes: "Line one\nLine two\u0007" }, opts);
  assert.equal(notes.claimNotes, "Line one Line two");
}
rejects({ ...coaching, school_name: "x".repeat(121) }, /120 characters/, "name length");
rejects({ ...claim, notes: "x".repeat(501) }, /500 characters/, "notes length");
assert.equal(parseNewEntry({ ...claim, notes: "x".repeat(500) }, opts).claimNotes.length, 500);

// --- Updates ------------------------------------------------------------
const existingTimed = toEntry({
  id: "11111111-1111-4111-8111-111111111111", employee_id: "u", status: "active", type: "Private", school_name: "Alex",
  date: "2026-12-01", start_time: "18:00", end_time: "19:30", hours: 1.5, custom_rate: 60, calendar_color: "#FFF689",
});
{
  const updated = parseEntryChanges({ hours: 2 }, existingTimed, opts);
  assert.equal(updated.id, existingTimed.id);
  assert.equal(updated.hours, 2);
  assert.equal(updated.endTime, "20:00", "end time follows the new duration");
  assert.equal(updated.customRate, 60, "custom rate survives unrelated edits");
  assert.equal(updated.calendarColor, "#FFF689");
  assert.equal(updated.status, "active");
}
assert.equal(parseEntryChanges({ end_time: "20:30" }, existingTimed, opts).hours, 2.5, "new end_time replaces the old duration");
assert.equal(parseEntryChanges({ start_time: "17:00" }, existingTimed, opts).endTime, "18:30", "moving start keeps duration");
assert.equal(parseEntryChanges({ custom_rate: null }, existingTimed, opts).customRate, null, "null clears the rate");
assert.equal(parseEntryChanges({ calendar_color: null }, existingTimed, opts).calendarColor, "");
assert.throws(() => parseEntryChanges({ hours: 30 }, existingTimed, opts), /between 0.25 and 16/, "merged entry is re-validated");
assert.throws(() => parseEntryChanges({ notes: "x" }, existingTimed, opts), /not allowed/);
assert.throws(() => parseEntryChanges({}, existingTimed, opts), /at least one/);
for (const key of ["status", "submission_id", "employee_id", "claim_image_url"]) {
  assert.throws(() => parseEntryChanges({ [key]: "x" }, existingTimed, opts), /unknown field/, `update rejects ${key}`);
}
{
  const asClaim = parseEntryChanges({ type: "Claim", claim_cost: 12, notes: "Parking" }, existingTimed, opts);
  assert.equal(asClaim.type, "Claim");
  assert.equal(asClaim.hours, 0);
  assert.equal(asClaim.customRate, null);
  assert.equal(asClaim.schoolName, "Claims");
}
const existingClaim = toEntry({
  id: "22222222-2222-4222-8222-222222222222", employee_id: "u", status: "active", type: "Claim", school_name: "Claims",
  date: "2026-12-02", notes: "Taxi", claim_amount_cents: 1450, claim_proof_name: "r.jpg", claim_image_url: "r2/u/2026-12/r.jpg",
});
{
  const updated = parseEntryChanges({ claim_cost: 16 }, existingClaim, opts);
  assert.equal(updated.claimCost, 16);
  assert.equal(updated.claimNotes, "Taxi");
  assert.equal(updated.claimImagePath, "r2/u/2026-12/r.jpg", "existing proof passes through untouched");
  assert.equal(updated.claimProofName, "r.jpg");
}
assert.throws(
  () => parseEntryChanges({ type: "School Coaching", school_name: "ACS", start_time: "10:00", hours: 1 }, existingClaim, opts),
  /receipt attached/,
  "a claim with a receipt cannot be turned into another type here"
);
assert.throws(() => parseEntryChanges({ notes: null }, existingClaim, opts), /notes are required/);
const existingExpense = toEntry({
  id: "33333333-3333-4333-8333-333333333333", type: "Event", school_name: "Open", date: "2026-12-03", notes: "Fee", claim_amount_cents: 4500,
});
{
  const timed = parseEntryChanges({ type: "Camp", start_time: "09:00", hours: 3, school_name: "Holiday Camp" }, existingExpense, opts);
  assert.equal(timed.claimCost, null);
  assert.equal(timed.hours, 3);
  const expense = parseEntryChanges({ notes: "Arbiter fee" }, existingExpense, opts);
  assert.equal(expense.claimCost, 45);
  assert.equal(expense.claimNotes, "Arbiter fee");
}

// --- Pay-affecting gaps found in security review ---------------------------
// A custom rate is paid on any type by the web app but only shown and offered on
// Private, so MCP only accepts it there.
rejects({ ...coaching, custom_rate: 500 }, /only be set on Private/, "no custom rate on School Coaching");
rejects({ ...coaching, type: "Camp", custom_rate: 500 }, /only be set on Private/, "no custom rate on Camp");
rejects(
  { date: "2026-12-01", type: "Event", school_name: "Open day", start_time: "09:00", hours: 2, custom_rate: 500 },
  /only be set on Private/,
  "no custom rate on a timed Event"
);
{
  // A rate already stored on another type (e.g. from an import) survives
  // unrelated edits, but cannot be changed or carried to a new type.
  const importedCoaching = toEntry({
    id: "22222222-2222-4222-8222-222222222222", employee_id: "u", status: "active", type: "School Coaching",
    school_name: "Anchor Green", date: "2026-12-01", start_time: "14:00", end_time: "16:00", hours: 2, custom_rate: 45,
  });
  assert.equal(parseEntryChanges({ school_name: "Anchor Green Pri" }, importedCoaching, opts).customRate, 45);
  assert.equal(parseEntryChanges({ custom_rate: null }, importedCoaching, opts).customRate, null);
  assert.equal(parseEntryChanges({ type: "Private" }, importedCoaching, opts).customRate, 45);
  for (const changes of [{ custom_rate: 900 }, { type: "Camp" }]) {
    assert.throws(
      () => parseEntryChanges(changes, importedCoaching, opts),
      (error) => error instanceof ValidationError && /only be set on Private/.test(error.message),
      JSON.stringify(changes)
    );
  }
  const privateEntry = toEntry({
    id: "33333333-3333-4333-8333-333333333333", employee_id: "u", status: "active", type: "Private",
    school_name: "Alex", date: "2026-12-01", start_time: "18:00", end_time: "19:00", hours: 1, custom_rate: 60,
  });
  assert.throws(
    () => parseEntryChanges({ type: "School Coaching" }, privateEntry, opts),
    (error) => error instanceof ValidationError && /only be set on Private/.test(error.message),
    "a Private rate cannot ride along to another type"
  );
  assert.equal(parseEntryChanges({ type: "School Coaching", custom_rate: null }, privateEntry, opts).customRate, null);
}

// The web app pays a "[EventCost:N]" style prefix in notes when the stored cost
// is zero; MCP must never store one.
for (const notes of [
  "[EventCost:999999.99] team lunch",
  "  [ClaimCost:50] taxi",
  "[entrycost: 12] x",
  "lunch [EventCost:999] hidden later",
]) {
  rejects({ date: "2026-12-01", type: "Event", notes }, /must not contain/, `event notes ${notes}`);
  rejects({ ...claim, notes }, /must not contain/, `claim notes ${notes}`);
}
rejects({ ...coaching, school_name: "[EventCost:5] School" }, /must not contain/, "tag in school name");
assert.equal(parseNewEntry({ ...claim, notes: "Taxi [receipt 12] to venue" }, opts).claimNotes, "Taxi [receipt 12] to venue");

console.log("mcp-entry-validation tests passed");
