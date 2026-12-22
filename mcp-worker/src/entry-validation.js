// Input validation for MCP draft-entry tools.
// Converts agent input (snake_case keys) into browser-shape draft entries that
// entry-mapping.js toRow() accepts. Every rule here is deliberately stricter
// than the browser store: the agent is untrusted input.
import { z } from "zod";
import { CALENDAR_COLORS, ENTRY_TYPES, LIMITS, TIMED_TYPES, TIME_ZONE } from "./config.js";
import { addHoursToTime, normalizeCalendarColor } from "./entry-mapping.js";

export class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = "ValidationError";
  }
}

const ENTRY_KEYS = Object.freeze([
  "date",
  "type",
  "school_name",
  "start_time",
  "end_time",
  "hours",
  "replacement_name",
  "custom_rate",
  "notes",
  "claim_cost",
  "calendar_color",
]);

const DESCRIPTIONS = {
  date: "Work or expense date, YYYY-MM-DD (Singapore time).",
  type: "Entry type. Claim = reimbursement (needs claim_cost and notes). Event = timed work, or an expense when claim_cost/notes are given without times.",
  school_name: "School, student, camp or event name. Required for timed entries. Not used for Claim.",
  start_time: "Start time, 24-hour HH:MM. Required for timed entries.",
  end_time: "End time, 24-hour HH:MM (24:00 allowed). Give hours, end_time, or both (they must agree).",
  hours: "Hours worked, 0.25 to 16, at most 2 decimals.",
  replacement_name: "Name of the coach being replaced. Replacement entries only.",
  custom_rate: "Optional custom hourly rate in SGD (greater than 0). Private entries only.",
  notes: "Description of a Claim or expense Event. Not allowed on timed entries.",
  claim_cost: "Amount in SGD for a Claim or expense Event, greater than 0, at most 2 decimals.",
  calendar_color: `Optional calendar colour, one of: ${CALENDAR_COLORS.join(", ")}.`,
};

function optionalString(key) {
  return z.string().nullable().optional().describe(DESCRIPTIONS[key]);
}

function optionalNumber(key) {
  return z.number().nullable().optional().describe(DESCRIPTIONS[key]);
}

const FIELD_SHAPE = {
  school_name: optionalString("school_name"),
  start_time: optionalString("start_time"),
  end_time: optionalString("end_time"),
  hours: optionalNumber("hours"),
  replacement_name: optionalString("replacement_name"),
  custom_rate: optionalNumber("custom_rate"),
  notes: optionalString("notes"),
  claim_cost: optionalNumber("claim_cost"),
  calendar_color: optionalString("calendar_color"),
};

// Zod schema for one new entry. Strict: unknown keys (status, employee_id,
// submission_id, receipt fields, ...) are rejected.
export const newEntrySchema = z.strictObject({
  date: z.string().describe(DESCRIPTIONS.date),
  type: z.enum(ENTRY_TYPES).describe(DESCRIPTIONS.type),
  ...FIELD_SHAPE,
});

// Zod schema for changes to an existing entry. null clears an optional field.
export const entryChangesSchema = z.strictObject({
  date: z.string().optional().describe(DESCRIPTIONS.date),
  type: z.enum(ENTRY_TYPES).optional().describe(DESCRIPTIONS.type),
  ...FIELD_SHAPE,
});

const COST_ONLY_KEYS = ["notes", "claim_cost"];
const TIME_KEYS = ["start_time", "end_time", "hours", "custom_rate"];
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;

function formatIssues(error) {
  return error.issues
    .map((issue) => {
      if (issue.code === "unrecognized_keys") {
        return `unknown field(s) ${issue.keys.map((key) => `"${key}"`).join(", ")}; allowed fields are ${ENTRY_KEYS.join(", ")}`;
      }
      const where = issue.path.length ? `${issue.path.join(".")}: ` : "";
      return `${where}${issue.message}`;
    })
    .join("; ");
}

function parseWithSchema(schema, input) {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new ValidationError("Each entry must be an object.");
  }
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new ValidationError(formatIssues(result.error));
  }
  return result.data;
}

export function cleanText(value, maxLength, field) {
  if (value == null) return "";
  if (typeof value !== "string") throw new ValidationError(`${field} must be text.`);
  const cleaned = value
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\u0000-\u001F\u007F-\u009F​-‏‪-‮⁦-⁩﻿]/g, "")
    .trim();
  if (cleaned.length > maxLength) {
    throw new ValidationError(`${field} must be ${maxLength} characters or fewer (got ${cleaned.length}).`);
  }
  return cleaned;
}

function hasAtMostTwoDecimals(value) {
  return Math.abs(value * 100 - Math.round(value * 100)) < 1e-6;
}

function roundTo2(value) {
  return Math.round(value * 100) / 100;
}

// --- Dates --------------------------------------------------------------

export function singaporeDateString(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const get = (type) => parts.find((part) => part.type === type)?.value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}

// Accepts a YYYY-MM-DD string, a Date, or a function returning either.
export function resolveToday(today) {
  const value = typeof today === "function" ? today() : today;
  if (value instanceof Date) return singaporeDateString(value);
  if (typeof value === "string" && isRealDate(value)) return value;
  if (value == null) return singaporeDateString(new Date());
  throw new Error("today must be a YYYY-MM-DD string or a Date.");
}

export function isRealDate(value) {
  const match = DATE_PATTERN.exec(String(value || ""));
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

export function addDays(dateString, days) {
  const [year, month, day] = dateString.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + days));
  return date.toISOString().slice(0, 10);
}

export function daysBetween(fromDate, toDate) {
  const toUtc = (value) => {
    const [year, month, day] = value.split("-").map(Number);
    return Date.UTC(year, month - 1, day);
  };
  return Math.round((toUtc(toDate) - toUtc(fromDate)) / 86400000);
}

function validateDate(value, today) {
  if (typeof value !== "string" || !isRealDate(value)) {
    throw new ValidationError("date must be a real calendar date in YYYY-MM-DD format.");
  }
  const earliest = addDays(today, -LIMITS.maxDaysBack);
  const latest = addDays(today, LIMITS.maxDaysAhead);
  if (value < earliest || value > latest) {
    throw new ValidationError(
      `date must be between ${earliest} and ${latest} (${LIMITS.maxDaysBack} days back to ${LIMITS.maxDaysAhead} days ahead of today, ${today}, Singapore time).`
    );
  }
  return value;
}

function parseTimeToMinutes(value, field, { allowMidnightEnd = false } = {}) {
  if (typeof value !== "string") throw new ValidationError(`${field} must be HH:MM text.`);
  const trimmed = value.trim();
  if (allowMidnightEnd && (trimmed === "24:00" || trimmed === "00:00")) return 24 * 60;
  const match = TIME_PATTERN.exec(trimmed);
  if (!match) throw new ValidationError(`${field} must be a 24-hour time in HH:MM format, e.g. 14:30.`);
  return Number(match[1]) * 60 + Number(match[2]);
}

function minutesToClock(totalMinutes) {
  const normalized = totalMinutes % (24 * 60);
  return `${String(Math.floor(normalized / 60)).padStart(2, "0")}:${String(normalized % 60).padStart(2, "0")}`;
}

function present(fields, key) {
  const value = fields[key];
  if (value == null) return false;
  if (typeof value === "string") return value.trim().length > 0;
  return true;
}

function rejectKeys(fields, keys, reason) {
  const found = keys.filter((key) => present(fields, key));
  if (found.length) {
    throw new ValidationError(`${found.join(", ")} ${found.length === 1 ? "is" : "are"} not allowed ${reason}.`);
  }
}

function validateMoney(value, field, max) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new ValidationError(`${field} must be a number.`);
  }
  if (!(value > 0)) throw new ValidationError(`${field} must be greater than 0.`);
  if (value > max) throw new ValidationError(`${field} must be ${max} or less.`);
  if (!hasAtMostTwoDecimals(value)) throw new ValidationError(`${field} must have at most 2 decimal places.`);
  return roundTo2(value);
}

// --- Entry construction -------------------------------------------------

// The web app reads a "[ClaimCost:N]" / "[EventCost:N]" / "[EntryCost:N]" prefix in
// notes as the amount to pay when the stored cost is zero. Notes written through
// MCP must never carry one, or an entry could pay an amount no tool output shows.
const COST_PREFIX_PATTERN = /\[\s*(?:ClaimCost|EventCost|EntryCost)\s*:/i;

function buildEntry(rawFields, today, { grandfatheredRate = null } = {}) {
  const fields = { ...rawFields };
  const date = validateDate(fields.date, today);
  const type = fields.type;
  if (!ENTRY_TYPES.includes(type)) {
    throw new ValidationError(`type must be one of ${ENTRY_TYPES.join(", ")}.`);
  }

  let calendarColor = "";
  if (present(fields, "calendar_color")) {
    calendarColor = normalizeCalendarColor(fields.calendar_color);
    if (!calendarColor) {
      throw new ValidationError(`calendar_color must be one of ${CALENDAR_COLORS.join(", ")}.`);
    }
  }

  const schoolName = cleanText(fields.school_name, LIMITS.maxNameLength, "school_name");
  const notes = cleanText(fields.notes, LIMITS.maxNotesLength, "notes");
  const replacementName = cleanText(fields.replacement_name, LIMITS.maxNameLength, "replacement_name");
  for (const [label, value] of [["notes", notes], ["school_name", schoolName], ["replacement_name", replacementName]]) {
    if (COST_PREFIX_PATTERN.test(value)) {
      throw new ValidationError(
        `${label} must not contain a [ClaimCost:], [EventCost:] or [EntryCost:] tag; put the amount in claim_cost. If this entry already has one, edit it in the web app.`
      );
    }
  }

  if (replacementName && type !== "Replacement") {
    throw new ValidationError("replacement_name is only allowed on Replacement entries.");
  }

  const hasCostPayload = fields.claim_cost != null || notes.length > 0;
  const isEventExpense = type === "Event" && hasCostPayload;

  if (type === "Claim" || isEventExpense) {
    rejectKeys(
      fields,
      TIME_KEYS,
      type === "Claim"
        ? "on Claim entries (claims have no times, hours or rate)"
        : "on an expense Event; an Event is either timed (school_name, start_time, hours/end_time) or an expense (claim_cost and/or notes), not both"
    );
    let claimCost = null;
    if (type === "Claim") {
      if (schoolName && schoolName.toLowerCase() !== "claims") {
        throw new ValidationError("school_name is not used for Claim entries; describe the claim in notes.");
      }
      if (fields.claim_cost == null) throw new ValidationError("claim_cost is required for a Claim.");
      if (!notes) throw new ValidationError("notes are required for a Claim (what the expense was for).");
    }
    if (fields.claim_cost != null) {
      claimCost = validateMoney(fields.claim_cost, "claim_cost", LIMITS.maxClaimCost);
    }
    return {
      date,
      type,
      schoolName: type === "Claim" ? "Claims" : schoolName,
      startTime: "",
      endTime: "",
      hours: 0,
      replacementName: "",
      customRate: null,
      claimNotes: notes,
      claimCost,
      calendarColor,
      status: "active",
    };
  }

  // Timed work: School Coaching, Replacement, Private, Camp, timed Event.
  if (!TIMED_TYPES.includes(type) && type !== "Event") {
    throw new ValidationError(`Unsupported type ${type}.`);
  }
  rejectKeys(fields, COST_ONLY_KEYS, `on ${type} entries (notes and claim_cost are only for Claim or expense Event entries)`);
  if (type === "Event" && !present(fields, "start_time") && fields.hours == null && !present(fields, "end_time")) {
    throw new ValidationError(
      "An Event is either timed (school_name, start_time, and hours and/or end_time) or an expense (claim_cost and/or notes, no times)."
    );
  }
  if (!schoolName) throw new ValidationError(`school_name is required for ${type} entries.`);
  if (!present(fields, "start_time")) throw new ValidationError(`start_time (HH:MM) is required for ${type} entries.`);
  const startMinutes = parseTimeToMinutes(fields.start_time, "start_time");

  const hasHours = fields.hours != null;
  const hasEnd = present(fields, "end_time");
  if (!hasHours && !hasEnd) {
    throw new ValidationError(`Give hours or end_time (or both) for ${type} entries.`);
  }

  let durationMinutes;
  let hours;
  if (hasHours) {
    if (typeof fields.hours !== "number" || !Number.isFinite(fields.hours)) {
      throw new ValidationError("hours must be a number.");
    }
    if (!hasAtMostTwoDecimals(fields.hours)) {
      throw new ValidationError("hours must have at most 2 decimal places; give end_time instead for odd minutes.");
    }
    hours = roundTo2(fields.hours);
    durationMinutes = Math.round(hours * 60);
  }
  let endMinutes = null;
  if (hasEnd) {
    endMinutes = parseTimeToMinutes(fields.end_time, "end_time", { allowMidnightEnd: true });
    if (endMinutes <= startMinutes) {
      throw new ValidationError("end_time must be after start_time on the same day (entries cannot cross midnight).");
    }
    const endDuration = endMinutes - startMinutes;
    if (hasHours && endDuration !== durationMinutes) {
      throw new ValidationError(
        `hours (${hours}) and end_time (${fields.end_time.trim()}) disagree: ${fields.start_time.trim()} to ${fields.end_time.trim()} is ${roundTo2(endDuration / 60)} hours.`
      );
    }
    if (!hasHours) {
      durationMinutes = endDuration;
      hours = roundTo2(endDuration / 60);
    }
  }
  if (hours < LIMITS.minHours || hours > LIMITS.maxHours) {
    throw new ValidationError(`hours must be between ${LIMITS.minHours} and ${LIMITS.maxHours}.`);
  }
  if (startMinutes + durationMinutes > 24 * 60) {
    throw new ValidationError("The entry must end by 24:00 on the same day.");
  }

  let customRate = null;
  if (fields.custom_rate != null) {
    customRate = validateMoney(fields.custom_rate, "custom_rate", LIMITS.maxCustomRate);
    // The web app only offers a custom rate on Private entries, but pays one on
    // any type without showing it. Match the composer: Private only. A rate
    // already stored on another type (e.g. from an import) may stay as it is.
    if (type !== "Private" && customRate !== grandfatheredRate) {
      throw new ValidationError("custom_rate can only be set on Private entries.");
    }
  }

  const startTime = minutesToClock(startMinutes);
  const endTime = endMinutes != null ? minutesToClock(endMinutes) : addHoursToTime(startTime, hours);

  return {
    date,
    type,
    schoolName,
    startTime,
    endTime,
    hours,
    replacementName: type === "Replacement" ? replacementName : "",
    customRate,
    claimNotes: "",
    claimCost: null,
    calendarColor,
    status: "active",
  };
}

export function parseNewEntry(input, { today } = {}) {
  const fields = parseWithSchema(newEntrySchema, input);
  return buildEntry(fields, resolveToday(today));
}

function isCostEntry(entry) {
  return entry.type === "Claim"
    || (entry.type === "Event" && (Number(entry.claimCost) > 0 || String(entry.claimNotes || "").trim().length > 0));
}

// Existing browser-shape entry -> input-shape fields for merging.
function entryToFields(entry) {
  const fields = { date: entry.date, type: entry.type };
  if (entry.calendarColor) fields.calendar_color = entry.calendarColor;
  if (isCostEntry(entry)) {
    if (entry.type !== "Claim" && entry.schoolName) fields.school_name = entry.schoolName;
    if (entry.claimNotes) fields.notes = entry.claimNotes;
    if (entry.claimCost != null && Number(entry.claimCost) > 0) fields.claim_cost = Number(entry.claimCost);
    return fields;
  }
  if (entry.schoolName) fields.school_name = entry.schoolName;
  if (entry.startTime) fields.start_time = entry.startTime;
  if (entry.hours != null && Number(entry.hours) > 0) fields.hours = Number(entry.hours);
  if (entry.type === "Replacement" && entry.replacementName) fields.replacement_name = entry.replacementName;
  if (entry.customRate != null && Number(entry.customRate) > 0) fields.custom_rate = Number(entry.customRate);
  return fields;
}

function hasReceipt(entry) {
  return Boolean(entry?.claimImagePath || entry?.claimProofDataUrl || entry?.claimProofName);
}

export function parseEntryChanges(input, existingEntry, { today } = {}) {
  if (!existingEntry || typeof existingEntry !== "object") {
    throw new ValidationError("No editable draft with that id.");
  }
  const changes = parseWithSchema(entryChangesSchema, input);
  const changedKeys = Object.keys(changes).filter((key) => changes[key] !== undefined);
  if (!changedKeys.length) {
    throw new ValidationError(`changes must include at least one of ${ENTRY_KEYS.join(", ")}.`);
  }

  const merged = entryToFields(existingEntry);
  const newType = changes.type ?? existingEntry.type;
  if (newType !== existingEntry.type) {
    if (existingEntry.type === "Claim" && hasReceipt(existingEntry)) {
      throw new ValidationError("This claim has a receipt attached; change its type in the web app instead.");
    }
    if (newType === "Claim") {
      for (const key of ["school_name", ...TIME_KEYS, "replacement_name"]) delete merged[key];
    } else if (TIMED_TYPES.includes(newType)) {
      for (const key of COST_ONLY_KEYS) delete merged[key];
      if (existingEntry.type === "Claim" || isCostEntry(existingEntry)) delete merged.school_name;
    }
    if (newType !== "Replacement") delete merged.replacement_name;
  }
  // Keep hours and end_time consistent: a new end_time replaces the stored
  // duration, and a new duration replaces any derived end time.
  if (changes.end_time != null && changes.hours === undefined) delete merged.hours;

  for (const key of changedKeys) {
    if (changes[key] === null) delete merged[key];
    else merged[key] = changes[key];
  }

  const keepsStoredRate = changes.custom_rate === undefined && newType === existingEntry.type;
  const entry = buildEntry(merged, resolveToday(today), {
    grandfatheredRate: keepsStoredRate && existingEntry.customRate != null ? Number(existingEntry.customRate) : null,
  });
  return {
    ...entry,
    id: existingEntry.id,
    // Claim-proof references pass through untouched; the repository never writes them.
    claimProofName: existingEntry.claimProofName || "",
    claimImagePath: existingEntry.claimImagePath || "",
    claimProofDataUrl: existingEntry.claimProofDataUrl || "",
  };
}
