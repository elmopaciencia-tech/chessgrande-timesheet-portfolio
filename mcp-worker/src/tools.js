// MCP tool registration for the Chess Grande timesheet MCP server.
// Tools act only on the signed-in user's own active draft entries.
import { z } from "zod";
import { LIMITS } from "./config.js";
import {
  ValidationError,
  daysBetween,
  entryChangesSchema,
  isRealDate,
  newEntrySchema,
  parseEntryChanges,
  parseNewEntry,
  resolveToday,
} from "./entry-validation.js";
import { isUuid } from "./supabase-data.js";

export const NOT_FOUND_MESSAGE = "No editable draft with that id. It may not exist, may belong to someone else, or may already be submitted.";
const RATE_LIMIT_MESSAGE = "Too many timesheet requests in the last minute. Wait a minute and try again.";
const GENERIC_ERROR_MESSAGE = "Something went wrong talking to the timesheet. Try again shortly.";
const DRAFT_NOTE = "Entries are drafts. Submitting payroll and uploading claim receipts happen in the Chess Grande Timesheet web app.";
const CLAIM_RECEIPT_NOTE = "Claims added here still need a receipt attached in the web app before they can be submitted.";

function textResult(payload) {
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
}

function errorResult(message) {
  return { content: [{ type: "text", text: message }], isError: true };
}

function errorMessageFor(error) {
  if (!error) return GENERIC_ERROR_MESSAGE;
  if (error.name === "ValidationError" || error instanceof ValidationError) return error.message;
  if (error.name === "UpstreamAuthError") return error.message;
  if (error.name === "DraftRepoError") return error.message;
  return GENERIC_ERROR_MESSAGE;
}

function outcomeFor(error) {
  if (error?.name === "ValidationError") return "rejected";
  if (error?.name === "UpstreamAuthError") return "auth_error";
  return "error";
}

function round2(value) {
  return Math.round(Number(value) * 100) / 100;
}

function isCostEntry(entry) {
  return entry.type === "Claim"
    || (entry.type === "Event" && (Number(entry.claimCost) > 0 || String(entry.claimNotes || "").trim().length > 0));
}

// Agent-facing view of an entry. Claim proof is reduced to has_receipt; no
// receipt names, paths, signed URLs or data URLs ever leave the Worker.
export function publicEntry(entry) {
  const cost = isCostEntry(entry);
  const result = {
    id: entry.id,
    date: entry.date,
    type: entry.type,
    kind: cost ? "expense" : "timed",
    status: entry.status || "active",
  };
  if (entry.type !== "Claim" && entry.schoolName) result.school_name = entry.schoolName;
  if (cost) {
    result.notes = entry.claimNotes || "";
    result.claim_cost = entry.claimCost == null ? null : round2(entry.claimCost);
  } else {
    result.start_time = entry.startTime || "";
    result.end_time = entry.endTime || "";
    result.hours = round2(entry.hours || 0);
    if (entry.type === "Replacement") result.replacement_name = entry.replacementName || "";
    if (entry.customRate != null && Number(entry.customRate) > 0) result.custom_rate = round2(entry.customRate);
  }
  if (entry.calendarColor) result.calendar_color = entry.calendarColor;
  if (entry.type === "Claim") {
    result.has_receipt = Boolean(entry.claimImagePath || entry.claimProofDataUrl || entry.claimProofName);
  }
  return result;
}

function duplicateKey(entry) {
  const cost = isCostEntry(entry);
  return [
    entry.date,
    entry.type,
    String(entry.schoolName || "").trim().toLowerCase(),
    cost ? "" : String(entry.startTime || "").slice(0, 5),
    cost ? "" : Number(entry.hours || 0).toFixed(2),
    cost && entry.claimCost != null ? Number(entry.claimCost).toFixed(2) : "",
    cost ? String(entry.claimNotes || "").trim().toLowerCase() : "",
  ].join("|");
}

function hourTotals(entries) {
  const byType = {};
  let total = 0;
  for (const entry of entries) {
    if (isCostEntry(entry)) continue;
    const hours = Number(entry.hours) || 0;
    byType[entry.type] = round2((byType[entry.type] || 0) + hours);
    total += hours;
  }
  return { hours_by_type: byType, total_hours: round2(total) };
}

function lastDayOfMonth(month) {
  const [year, monthNumber] = month.split("-").map(Number);
  const day = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
  return `${month}-${String(day).padStart(2, "0")}`;
}

function resolveRange({ month, from, to }) {
  if (month != null) {
    if (from != null || to != null) throw new ValidationError("Give either month or from/to, not both.");
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new ValidationError("month must be YYYY-MM, e.g. 2026-11.");
    return { from: `${month}-01`, to: lastDayOfMonth(month) };
  }
  if (from == null || to == null) throw new ValidationError("Give month (YYYY-MM), or both from and to (YYYY-MM-DD).");
  if (!isRealDate(from) || !isRealDate(to)) throw new ValidationError("from and to must be real dates in YYYY-MM-DD format.");
  if (from > to) throw new ValidationError("from must be on or before to.");
  const days = daysBetween(from, to) + 1;
  if (days > LIMITS.maxRangeDays) {
    throw new ValidationError(`The range is ${days} days; the maximum is ${LIMITS.maxRangeDays}. Split it into smaller ranges.`);
  }
  return { from, to };
}

const emptyInput = z.strictObject({});

export function registerTools(server, { repo, audit, limits, user, clientId, today } = {}) {
  const userId = user?.id || repo?.userId || "";

  async function allowed(kind) {
    if (!limits || typeof limits.allow !== "function") return true;
    try {
      return Boolean(await limits.allow(kind));
    } catch (_error) {
      return false;
    }
  }

  async function writeAudit(tool, { entryIds = [], count, outcome }) {
    if (!audit || typeof audit.record !== "function") return;
    try {
      await audit.record({ userId, clientId, tool, entryIds, count: count ?? entryIds.length, outcome });
    } catch (_error) {
      // createAudit already swallows and logs failures; never fail the tool.
    }
  }

  function readTool(name, config, handler) {
    server.registerTool(name, {
      ...config,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false, ...(config.annotations || {}) },
    }, async (args) => {
      if (!(await allowed("read"))) return errorResult(RATE_LIMIT_MESSAGE);
      try {
        return await handler(args || {});
      } catch (error) {
        return errorResult(errorMessageFor(error));
      }
    });
  }

  function writeTool(name, config, handler) {
    server.registerTool(name, {
      ...config,
      annotations: { readOnlyHint: false, openWorldHint: false, ...(config.annotations || {}) },
    }, async (args) => {
      if (!(await allowed("write"))) {
        await writeAudit(name, { outcome: "rate_limited", count: 0 });
        return errorResult(RATE_LIMIT_MESSAGE);
      }
      try {
        const { result, audit: auditInfo } = await handler(args || {});
        await writeAudit(name, auditInfo);
        return result;
      } catch (error) {
        await writeAudit(name, { outcome: outcomeFor(error), count: 0 });
        return errorResult(errorMessageFor(error));
      }
    });
  }

  readTool("get_my_account", {
    title: "Who am I signed in as",
    description: `Returns the Chess Grande Timesheet account this connector is signed in as (email and user id). ${DRAFT_NOTE}`,
    inputSchema: emptyInput,
  }, async () => textResult({
    email: user?.email || "",
    user_id: userId,
    access: "Read and edit your own unsubmitted draft timesheet entries only.",
  }));

  readTool("list_entries", {
    title: "List my draft timesheet entries",
    description: `Lists your own draft timesheet entries for a month (YYYY-MM) or a from/to date range of at most ${LIMITS.maxRangeDays} days, with hour totals by type. Only active (editable) drafts are returned unless include_submitted is true. Claims show has_receipt only. ${DRAFT_NOTE}`,
    inputSchema: z.strictObject({
      month: z.string().optional().describe("Month to list, YYYY-MM. Use this or from/to."),
      from: z.string().optional().describe("First date, YYYY-MM-DD."),
      to: z.string().optional().describe("Last date, YYYY-MM-DD."),
      include_submitted: z.boolean().optional().describe("Also include drafts already submitted for payroll (read-only)."),
    }),
  }, async (args) => {
    const range = resolveRange(args);
    const entries = await repo.listEntries({ ...range, includeSubmitted: Boolean(args.include_submitted) });
    const payload = {
      from: range.from,
      to: range.to,
      entry_count: entries.length,
      ...hourTotals(entries),
      entries: entries.map(publicEntry),
      note: DRAFT_NOTE,
    };
    if (entries.length >= 1000) payload.truncated = true;
    return textResult(payload);
  });

  writeTool("add_entries", {
    title: "Add draft timesheet entries",
    description: `Adds 1 to ${LIMITS.maxBatch} draft entries to your own timesheet. Every entry is validated first; if any entry is invalid nothing is saved and the errors are listed per entry. Entries identical to an existing active draft (or to another entry in the same call) are skipped, so retrying is safe. Timed entries need school_name, start_time and hours and/or end_time; Claims need claim_cost and notes; an Event is either timed or an expense. A positive custom_rate on a Private entry is kept as your rate for that entry; other types use your normal rate. ${DRAFT_NOTE} ${CLAIM_RECEIPT_NOTE}`,
    inputSchema: z.strictObject({
      entries: z.array(newEntrySchema).min(1).max(LIMITS.maxBatch).describe("Entries to add."),
    }),
    annotations: { destructiveHint: false, idempotentHint: true },
  }, async ({ entries: inputs }) => {
    if (!Array.isArray(inputs) || inputs.length < 1 || inputs.length > LIMITS.maxBatch) {
      throw new ValidationError(`entries must contain 1 to ${LIMITS.maxBatch} items.`);
    }
    const todayString = resolveToday(today);
    const parsed = [];
    const errors = [];
    inputs.forEach((input, index) => {
      try {
        parsed.push(parseNewEntry(input, { today: todayString }));
      } catch (error) {
        if (error?.name !== "ValidationError") throw error;
        errors.push(`Entry ${index + 1}: ${error.message}`);
      }
    });
    if (errors.length) {
      return {
        result: errorResult(`Nothing was saved. Fix these entries and send the whole batch again:\n${errors.join("\n")}`),
        audit: { outcome: "rejected", count: 0 },
      };
    }

    const dates = parsed.map((entry) => entry.date).sort();
    const existing = await repo.listEntries({ from: dates[0], to: dates[dates.length - 1], includeSubmitted: false });
    const seen = new Map(existing.map((entry) => [duplicateKey(entry), entry.id]));
    const toInsert = [];
    const skipped = [];
    parsed.forEach((entry, index) => {
      const key = duplicateKey(entry);
      if (seen.has(key)) {
        const existingId = seen.get(key);
        skipped.push({
          entry: index + 1,
          reason: existingId ? "identical to an existing draft" : "identical to an earlier entry in this call",
          ...(existingId ? { existing_id: existingId } : {}),
        });
        return;
      }
      seen.set(key, null);
      toInsert.push(entry);
    });

    const inserted = toInsert.length ? await repo.insertEntries(toInsert) : [];
    const addedClaims = inserted.some((entry) => entry.type === "Claim");
    return {
      result: textResult({
        added: inserted.map(publicEntry),
        skipped_duplicates: skipped,
        note: addedClaims ? `${DRAFT_NOTE} ${CLAIM_RECEIPT_NOTE}` : DRAFT_NOTE,
      }),
      audit: {
        outcome: inserted.length ? "ok" : "duplicates_only",
        entryIds: inserted.map((entry) => entry.id),
        count: inserted.length,
      },
    };
  });

  writeTool("update_entry", {
    title: "Edit one draft timesheet entry",
    description: `Changes fields of one of your own active (unsubmitted) draft entries. Give the entry id and only the fields to change; set a field to null to clear it. The merged entry is re-validated as a whole. Submitted entries cannot be changed. ${DRAFT_NOTE}`,
    inputSchema: z.strictObject({
      id: z.string().describe("Draft entry id from list_entries."),
      changes: entryChangesSchema.describe("Fields to change."),
    }),
    annotations: { destructiveHint: true, idempotentHint: true },
  }, async ({ id, changes }) => {
    if (!isUuid(id)) {
      return { result: errorResult(NOT_FOUND_MESSAGE), audit: { outcome: "not_found", count: 0 } };
    }
    const existing = await repo.getActiveEntry(id);
    if (!existing) {
      return { result: errorResult(NOT_FOUND_MESSAGE), audit: { outcome: "not_found", entryIds: [id], count: 0 } };
    }
    const entry = parseEntryChanges(changes, existing, { today: resolveToday(today) });
    const updated = await repo.updateEntry(id, entry);
    if (!updated) {
      return { result: errorResult(NOT_FOUND_MESSAGE), audit: { outcome: "not_found", entryIds: [id], count: 0 } };
    }
    const needsReceipt = updated.type === "Claim" && !publicEntry(updated).has_receipt;
    return {
      result: textResult({
        updated: publicEntry(updated),
        note: needsReceipt ? `${DRAFT_NOTE} ${CLAIM_RECEIPT_NOTE}` : DRAFT_NOTE,
      }),
      audit: { outcome: "ok", entryIds: [updated.id], count: 1 },
    };
  });

  writeTool("delete_entries", {
    title: "Delete draft timesheet entries",
    description: `Deletes 1 to ${LIMITS.maxBatch} of your own active (unsubmitted) draft entries by id and returns the deleted entries so they can be re-added. Submitted entries cannot be deleted. A deleted claim's receipt is not kept; re-added claims need a receipt attached again in the web app. ${DRAFT_NOTE}`,
    inputSchema: z.strictObject({
      ids: z.array(z.string()).min(1).max(LIMITS.maxBatch).describe("Draft entry ids from list_entries."),
    }),
    annotations: { destructiveHint: true, idempotentHint: true },
  }, async ({ ids }) => {
    const unique = [...new Set(ids.map((id) => String(id).toLowerCase()))];
    const validIds = unique.filter(isUuid);
    const deleted = validIds.length ? await repo.deleteEntries(validIds) : [];
    const deletedIds = new Set(deleted.map((entry) => String(entry.id).toLowerCase()));
    const notDeleted = unique.filter((id) => !deletedIds.has(id));
    return {
      result: textResult({
        deleted: deleted.map(publicEntry),
        not_deleted: notDeleted.map((id) => ({ id, reason: NOT_FOUND_MESSAGE })),
        note: DRAFT_NOTE,
      }),
      audit: {
        outcome: deleted.length ? (notDeleted.length ? "partial" : "ok") : "not_found",
        entryIds: deleted.map((entry) => entry.id),
        count: deleted.length,
      },
    };
  });

  readTool("list_quick_add_templates", {
    title: "List my quick-add templates",
    description: "Lists your own quick-add session templates (school, weekday 0=Sunday..6=Saturday, start time, hours, colour). Useful for adding routine School Coaching entries with add_entries.",
    inputSchema: emptyInput,
  }, async () => {
    const templates = await repo.listQuickAddTemplates();
    return textResult({
      templates: templates.map((template) => ({
        id: template.id,
        school_name: template.schoolName,
        weekday: template.weekday,
        start_time: template.startTime,
        hours: template.hours,
        ...(template.calendarColor ? { calendar_color: template.calendarColor } : {}),
      })),
    });
  });
}
