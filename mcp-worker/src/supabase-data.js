// PostgREST repository for the signed-in user's own draft timesheet entries.
// Every request uses the user's own Supabase access token, so row-level
// security remains the authority. On top of RLS, every query is pinned to
// employee_id = session user, and every write to status = active, so manager
// and webadmin logins get no cross-employee reach through MCP.
import {
  CLAIM_PROOF_COLUMNS,
  SCHEMA_PRIORITY,
  getSelectColumns,
  isIosSchema,
  isMissingColumnError,
  normalizeCalendarColor,
  normalizeNumber,
  normalizeTime,
  toEntry,
  toRow,
} from "./entry-mapping.js";

const DRAFT_TABLE = "draft_timesheet_entries";
const TEMPLATE_TABLE = "quick_add_templates";
export const LIST_ROW_LIMIT = 1000;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export class UpstreamAuthError extends Error {
  constructor(message = "Your Chess Grande sign-in has expired. Reconnect the timesheet connector and sign in again.") {
    super(message);
    this.name = "UpstreamAuthError";
  }
}

export class DraftRepoError extends Error {
  constructor(message, { status = 0, code = "" } = {}) {
    super(message);
    this.name = "DraftRepoError";
    this.status = status;
    this.code = code;
  }
}

export function isUuid(value) {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

function assertUuid(value, label) {
  if (!isUuid(value)) throw new DraftRepoError(`Invalid ${label}.`);
  return value.toLowerCase();
}

// Column-shape cache per isolate, keyed by Supabase project URL.
const schemaCache = new Map();

export function resetSchemaCache() {
  schemaCache.clear();
}

function stripProofColumns(row) {
  for (const column of CLAIM_PROOF_COLUMNS) delete row[column];
  return row;
}

function toTemplate(row) {
  return {
    id: row.id,
    schoolName: row.school_name || "",
    weekday: Number.isInteger(Number(row.weekday)) ? Number(row.weekday) : 0,
    startTime: normalizeTime(row.start_time),
    hours: normalizeNumber(row.hours),
    calendarColor: normalizeCalendarColor(row.calendar_color),
  };
}

export function createDraftRepo({ supabaseUrl, apiKey, accessToken, userId, fetch: fetchImpl }) {
  if (!supabaseUrl || !apiKey || !accessToken) throw new Error("createDraftRepo needs supabaseUrl, apiKey and accessToken.");
  if (typeof fetchImpl !== "function") throw new Error("createDraftRepo needs a fetch implementation.");
  const uid = assertUuid(userId, "user id");
  const baseUrl = `${String(supabaseUrl).replace(/\/+$/, "")}/rest/v1`;
  const cacheKey = baseUrl;

  function schemaAttempts() {
    const active = schemaCache.get(cacheKey);
    if (!active) return [...SCHEMA_PRIORITY];
    return [active, ...SCHEMA_PRIORITY.filter((schema) => schema !== active)];
  }

  function buildUrl(table, params) {
    const search = params
      .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
      .join("&");
    return `${baseUrl}/${table}?${search}`;
  }

  async function request(method, url, { body, returnRows = true } = {}) {
    const headers = {
      apikey: apiKey,
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
    };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (method !== "GET" && returnRows) headers.Prefer = "return=representation";

    let response;
    try {
      response = await fetchImpl(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (_error) {
      throw new DraftRepoError("Could not reach the timesheet database. Try again shortly.");
    }

    if (response.status === 401) {
      throw new UpstreamAuthError();
    }

    let payload = null;
    const text = await response.text().catch(() => "");
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch (_error) {
        payload = null;
      }
    }

    if (!response.ok) {
      const code = payload && typeof payload.code === "string" ? payload.code : "";
      const message = payload && typeof payload.message === "string" ? payload.message : "";
      if (/jwt|token/i.test(message) && /expired|invalid/i.test(message)) {
        throw new UpstreamAuthError();
      }
      const error = new DraftRepoError("The timesheet database rejected the request.", {
        status: response.status,
        code,
      });
      // Kept only for missing-column detection; never shown to callers.
      Object.defineProperty(error, "upstreamMessage", { value: message, enumerable: false });
      throw error;
    }
    return Array.isArray(payload) ? payload : payload == null ? [] : [payload];
  }

  function isMissingColumn(error) {
    return error instanceof DraftRepoError
      && isMissingColumnError({ code: error.code, message: error.upstreamMessage || "" });
  }

  async function withSchemaFallback(run, failureMessage) {
    let lastError = null;
    for (const schema of schemaAttempts()) {
      try {
        const result = await run(schema);
        schemaCache.set(cacheKey, schema);
        return result;
      } catch (error) {
        lastError = error;
        if (!isMissingColumn(error)) break;
      }
    }
    if (lastError instanceof UpstreamAuthError) throw lastError;
    if (lastError instanceof DraftRepoError && lastError.message !== "The timesheet database rejected the request.") {
      throw lastError;
    }
    throw new DraftRepoError(failureMessage, { status: lastError?.status, code: lastError?.code });
  }

  function ownActiveFilters(idFilter) {
    return [idFilter, ["employee_id", `eq.${uid}`], ["status", "eq.active"]];
  }

  function rowForWrite(entry, schema) {
    const row = toRow(
      { ...entry, employeeId: uid, createdBy: uid, updatedBy: uid, status: "active" },
      { employeeId: uid, createdBy: uid, updatedBy: uid },
      schema
    );
    row.employee_id = uid;
    row.updated_by = uid;
    row.status = "active";
    delete row.submission_id;
    return stripProofColumns(row);
  }

  async function listEntries({ from, to, includeSubmitted = false } = {}) {
    if (from != null && !DATE_PATTERN.test(from)) throw new DraftRepoError("Invalid from date.");
    if (to != null && !DATE_PATTERN.test(to)) throw new DraftRepoError("Invalid to date.");
    return withSchemaFallback(async (schema) => {
      const params = [
        ["select", getSelectColumns(schema)],
        ["employee_id", `eq.${uid}`],
      ];
      if (!includeSubmitted) params.push(["status", "eq.active"]);
      if (from) params.push(["date", `gte.${from}`]);
      if (to) params.push(["date", `lte.${to}`]);
      const timeColumn = isIosSchema(schema) ? "start_time_minutes" : "start_time";
      params.push(["order", `date.asc,${timeColumn}.asc`]);
      params.push(["limit", String(LIST_ROW_LIMIT)]);
      const rows = await request("GET", buildUrl(DRAFT_TABLE, params));
      return rows.map((row) => toEntry(row));
    }, "Could not load draft timesheet entries.");
  }

  async function insertEntries(entries) {
    if (!Array.isArray(entries) || !entries.length) return [];
    return withSchemaFallback(async (schema) => {
      const rows = entries.map((entry) => {
        const row = rowForWrite(entry, schema);
        row.created_by = uid;
        return row;
      });
      const result = await request("POST", buildUrl(DRAFT_TABLE, [["select", getSelectColumns(schema)]]), { body: rows });
      return result.map((row) => toEntry(row));
    }, "Could not save draft timesheet entries.");
  }

  async function getActiveEntry(id) {
    if (!isUuid(id)) return null;
    const rows = await withSchemaFallback(async (schema) => request(
      "GET",
      buildUrl(DRAFT_TABLE, [["select", getSelectColumns(schema)], ...ownActiveFilters(["id", `eq.${id.toLowerCase()}`])])
    ), "Could not load the draft entry.");
    return rows.length ? toEntry(rows[0]) : null;
  }

  // Returns the updated entry, or null when no own active draft matched.
  async function updateEntry(id, entry) {
    if (!isUuid(id)) return null;
    const rows = await withSchemaFallback(async (schema) => {
      const row = rowForWrite(entry, schema);
      delete row.created_by;
      return request(
        "PATCH",
        buildUrl(DRAFT_TABLE, [...ownActiveFilters(["id", `eq.${id.toLowerCase()}`]), ["select", getSelectColumns(schema)]]),
        { body: row }
      );
    }, "Could not update the draft entry.");
    return rows.length ? toEntry(rows[0]) : null;
  }

  // Deletes own active drafts; returns the entries actually deleted.
  async function deleteEntries(ids) {
    if (!Array.isArray(ids) || !ids.length) return [];
    const cleanIds = [...new Set(ids.map((id) => assertUuid(id, "entry id")))];
    return withSchemaFallback(async (schema) => {
      const rows = await request(
        "DELETE",
        buildUrl(DRAFT_TABLE, [
          ...ownActiveFilters(["id", `in.(${cleanIds.join(",")})`]),
          ["select", getSelectColumns(schema)],
        ])
      );
      return rows.map((row) => toEntry(row));
    }, "Could not delete draft entries.");
  }

  async function listQuickAddTemplates() {
    const attempts = [
      "id,school_name,weekday,start_time,hours,calendar_color",
      "id,school_name,weekday,start_time,hours",
    ];
    let lastError = null;
    for (const columns of attempts) {
      try {
        const rows = await request("GET", buildUrl(TEMPLATE_TABLE, [
          ["select", columns],
          ["employee_id", `eq.${uid}`],
          ["order", "weekday.asc,start_time.asc"],
        ]));
        return rows.map(toTemplate);
      } catch (error) {
        lastError = error;
        if (!isMissingColumn(error)) break;
      }
    }
    if (lastError instanceof UpstreamAuthError) throw lastError;
    throw new DraftRepoError("Could not load quick-add templates.", { status: lastError?.status, code: lastError?.code });
  }

  return {
    userId: uid,
    listEntries,
    insertEntries,
    getActiveEntry,
    updateEntry,
    deleteEntries,
    listQuickAddTemplates,
  };
}
