// Port of the row <-> entry mapping in draft-timesheet-store.js.
// Behaviour must stay identical to the browser store; tests/mcp-entry-mapping.test.js
// loads the real browser file and compares outputs. Do not "improve" this file
// without changing the browser store in the same way.
import { CALENDAR_COLORS } from "./config.js";

const COMMON_COLUMNS_HEAD = [
  "id",
  "employee_id",
  "created_by",
  "updated_by",
  "submission_id",
  "status",
  "school_name",
  "date",
  "type",
  "start_time",
  "end_time",
];

const iosSelectColumns = [
  ...COMMON_COLUMNS_HEAD,
  "start_time_minutes",
  "hours",
  "replacement_name",
  "custom_rate",
  "notes",
  "repeats_weekly",
  "repeat_until",
  "claim_amount_cents",
  "claim_proof_name",
  "claim_image_url",
  "created_at",
  "updated_at",
].join(",");

const iosColorSelectColumns = [
  ...COMMON_COLUMNS_HEAD,
  "start_time_minutes",
  "hours",
  "replacement_name",
  "custom_rate",
  "notes",
  "repeats_weekly",
  "repeat_until",
  "claim_amount_cents",
  "claim_proof_name",
  "claim_image_url",
  "calendar_color",
  "created_at",
  "updated_at",
].join(",");

const webSelectColumns = [
  ...COMMON_COLUMNS_HEAD,
  "hours",
  "replacement_name",
  "custom_rate",
  "claim_notes",
  "claim_cost",
  "claim_proof_name",
  "claim_image_path",
  "claim_proof_data_url",
  "created_at",
  "updated_at",
].join(",");

const webColorSelectColumns = [
  ...COMMON_COLUMNS_HEAD,
  "hours",
  "replacement_name",
  "custom_rate",
  "claim_notes",
  "claim_cost",
  "claim_proof_name",
  "claim_image_path",
  "claim_proof_data_url",
  "calendar_color",
  "created_at",
  "updated_at",
].join(",");

export const SCHEMA_PRIORITY = Object.freeze(["iosColor", "webColor", "ios", "web"]);

// Columns that hold claim-proof references. The MCP server never writes them.
export const CLAIM_PROOF_COLUMNS = Object.freeze([
  "claim_proof_name",
  "claim_image_url",
  "claim_image_path",
  "claim_proof_data_url",
]);

const calendarColorSet = new Set(CALENDAR_COLORS);

export function normalizeTime(value) {
  if (!value) return "";
  return String(value).slice(0, 5);
}

export function normalizeType(value) {
  switch (value) {
    case "schoolCoaching":
    case "School Coaching":
    case "Coaching":
      return "School Coaching";
    case "replacement":
    case "Replacement":
      return "Replacement";
    case "claim":
    case "Claim":
      return "Claim";
    case "event":
    case "Event":
      return "Event";
    case "private":
    case "Private":
      return "Private";
    case "camp":
    case "Camp":
      return "Camp";
    default:
      return value || "School Coaching";
  }
}

export function normalizeCalendarColor(value) {
  const normalized = String(value || "").trim().toUpperCase();
  return calendarColorSet.has(normalized) ? normalized : "";
}

export function normalizeNumber(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function toMinutes(value) {
  const [hours = 0, minutes = 0] = String(value || "0:00").split(":").map(Number);
  return (Number.isFinite(hours) ? hours : 0) * 60 + (Number.isFinite(minutes) ? minutes : 0);
}

export function minutesToTime(value) {
  const totalMinutes = Math.max(0, normalizeNumber(value));
  const hours = Math.floor(totalMinutes / 60) % 24;
  const minutes = totalMinutes % 60;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
}

export function addHoursToTime(startTime, hoursWorked) {
  if (!startTime) return "";
  return minutesToTime(toMinutes(startTime) + Math.round(normalizeNumber(hoursWorked) * 60));
}

export function hasEventCostPayload(entry) {
  return normalizeType(entry?.type) === "Event"
    && (
      normalizeNumber(entry?.claimCost, 0) > 0
      || String(entry?.claimNotes || "").trim().length > 0
    );
}

function getFileNameFromPath(value) {
  if (!value) return "";
  try {
    const parsed = new URL(value);
    return decodeURIComponent(parsed.pathname.split("/").filter(Boolean).pop() || "");
  } catch (_error) {
    return String(value).split("/").filter(Boolean).pop() || "";
  }
}

export function isMissingColumnError(error) {
  const message = String(error?.message || "");
  return error?.code === "42703"
    || error?.code === "PGRST204"
    || (message.includes("column") && message.includes("does not exist"))
    || message.includes("Could not find")
    || message.includes("schema cache");
}

export function getSelectColumns(schema) {
  switch (schema) {
    case "iosColor":
      return iosColorSelectColumns;
    case "webColor":
      return webColorSelectColumns;
    case "ios":
      return iosSelectColumns;
    default:
      return webSelectColumns;
  }
}

export function isIosSchema(schema) {
  return schema === "ios" || schema === "iosColor";
}

export function supportsCalendarColor(schema) {
  return schema === "iosColor" || schema === "webColor";
}

export function toEntry(row) {
  const type = normalizeType(row.type);
  const isClaim = type === "Claim";
  const claimImageUrl = row.claim_image_url || row.claim_image_path || row.claim_proof_data_url || "";
  const claimAmountCents = row.claim_amount_cents == null
    ? Math.round(normalizeNumber(row.claim_cost) * 100)
    : normalizeNumber(row.claim_amount_cents);
  const claimNotes = row.notes || row.claim_notes || "";
  const isEventCost = type === "Event" && (claimAmountCents > 0 || String(claimNotes).trim().length > 0);
  const isCostEntry = isClaim || isEventCost;
  const startTime = isCostEntry ? "" : normalizeTime(row.start_time) || minutesToTime(row.start_time_minutes);
  const endTime = isCostEntry ? "" : normalizeTime(row.end_time) || addHoursToTime(startTime, row.hours);
  return {
    id: row.id,
    employeeId: row.employee_id,
    createdBy: row.created_by || "",
    updatedBy: row.updated_by || "",
    submissionId: row.submission_id || "",
    status: row.status || "active",
    schoolName: isClaim ? "Claims" : row.school_name || "",
    date: row.date || "",
    type,
    startTime,
    endTime,
    hours: isCostEntry ? 0 : normalizeNumber(row.hours),
    replacementName: row.replacement_name || "",
    customRate: row.custom_rate == null ? null : normalizeNumber(row.custom_rate),
    claimNotes: isCostEntry ? claimNotes : "",
    claimCost: isCostEntry ? claimAmountCents / 100 : null,
    claimProofName: isClaim ? row.claim_proof_name || getFileNameFromPath(claimImageUrl) : "",
    claimImagePath: isClaim ? claimImageUrl : "",
    claimProofDataUrl: isClaim && /^https?:|^data:/i.test(claimImageUrl) ? claimImageUrl : "",
    calendarColor: normalizeCalendarColor(row.calendar_color),
    createdAt: row.created_at || "",
    updatedAt: row.updated_at || "",
  };
}

// The browser defaults `schema` to its cached active schema, else "ios".
// This port has no hidden state, so the default is "ios".
export function toRow(entry, context = {}, schema = "ios") {
  const type = normalizeType(entry.type);
  const isClaim = type === "Claim";
  const isEventCost = hasEventCostPayload({ ...entry, type });
  const isCostEntry = isClaim || isEventCost;
  const calendarColor = normalizeCalendarColor(entry.calendarColor);
  if (isIosSchema(schema)) {
    const row = {
      employee_id: context.employeeId || entry.employeeId,
      created_by: context.createdBy || entry.createdBy || undefined,
      updated_by: context.updatedBy || entry.updatedBy || undefined,
      status: entry.status || "active",
      school_name: isClaim ? "Claims" : entry.schoolName || "",
      replacement_name: type === "Replacement" ? entry.replacementName || null : null,
      date: entry.date,
      type,
      start_time: isCostEntry ? null : entry.startTime || null,
      end_time: isCostEntry ? null : entry.endTime || null,
      start_time_minutes: isCostEntry ? 0 : toMinutes(entry.startTime),
      hours: isCostEntry ? 0 : normalizeNumber(entry.hours),
      notes: isCostEntry ? entry.claimNotes || null : null,
      custom_rate: isCostEntry ? null : entry.customRate != null ? normalizeNumber(entry.customRate) : null,
      repeats_weekly: false,
      repeat_until: null,
      claim_amount_cents: isCostEntry && entry.claimCost != null ? Math.round(normalizeNumber(entry.claimCost) * 100) : 0,
      claim_proof_name: isClaim ? entry.claimProofName || null : null,
      claim_image_url: isClaim ? entry.claimImagePath || entry.claimProofDataUrl || null : null,
    };
    if (supportsCalendarColor(schema)) {
      row.calendar_color = calendarColor || null;
    }
    return row;
  }

  const row = {
    employee_id: context.employeeId || entry.employeeId,
    created_by: context.createdBy || entry.createdBy || undefined,
    updated_by: context.updatedBy || entry.updatedBy || undefined,
    status: entry.status || "active",
    school_name: isClaim ? "Claims" : entry.schoolName || "",
    date: entry.date,
    type,
    start_time: isCostEntry ? null : entry.startTime || null,
    end_time: isCostEntry ? null : entry.endTime || null,
    hours: isCostEntry ? 0 : normalizeNumber(entry.hours),
    replacement_name: type === "Replacement" ? entry.replacementName || null : null,
    custom_rate: isCostEntry ? null : entry.customRate != null ? normalizeNumber(entry.customRate) : null,
    claim_notes: isCostEntry ? entry.claimNotes || null : entry.claimNotes || null,
    claim_cost: isCostEntry && entry.claimCost != null ? normalizeNumber(entry.claimCost) : null,
    claim_proof_name: isClaim ? entry.claimProofName || null : null,
    claim_image_path: isClaim ? entry.claimImagePath || null : null,
    claim_proof_data_url: isClaim ? entry.claimProofDataUrl || null : null,
  };
  if (supportsCalendarColor(schema)) {
    row.calendar_color = calendarColor || null;
  }
  return row;
}
