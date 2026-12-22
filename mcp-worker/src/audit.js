// Audit records for MCP tool calls. Records who did what to which entry ids,
// never entry contents (notes, amounts, names) or tokens.
const AUDIT_TTL_SECONDS = 180 * 24 * 60 * 60;
const MAX_IDS = 50;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_TOKEN = /^[A-Za-z0-9_.:-]{1,64}$/;

function safeToken(value, fallback = "") {
  const text = String(value ?? "");
  return SAFE_TOKEN.test(text) ? text : fallback;
}

function safeClientId(value) {
  const text = String(value ?? "").replace(/[^\x21-\x7E]/g, "");
  return text.slice(0, 200);
}

export function createAudit({ kv, log = (line) => console.log(line), errorLog = (line) => console.error(line), now = () => new Date(), uuid = () => crypto.randomUUID() } = {}) {
  async function record({ userId, clientId, tool, entryIds = [], count, outcome } = {}) {
    try {
      const at = now();
      const timestamp = at.toISOString();
      const ids = (Array.isArray(entryIds) ? entryIds : [])
        .filter((id) => typeof id === "string" && UUID_PATTERN.test(id))
        .slice(0, MAX_IDS);
      const safeUserId = typeof userId === "string" && UUID_PATTERN.test(userId) ? userId : "unknown";
      const entry = {
        type: "mcp_audit",
        at: timestamp,
        userId: safeUserId,
        clientId: safeClientId(clientId),
        tool: safeToken(tool, "unknown"),
        entryIds: ids,
        count: Number.isFinite(Number(count)) ? Math.max(0, Math.trunc(Number(count))) : ids.length,
        outcome: safeToken(outcome, "unknown"),
      };
      const line = JSON.stringify(entry);
      try {
        log(line);
      } catch (_error) {
        // Logging must never break the tool call.
      }
      if (kv && typeof kv.put === "function") {
        const key = `audit:${timestamp.slice(0, 10)}:${safeUserId}:${uuid()}`;
        await kv.put(key, line, { expirationTtl: AUDIT_TTL_SECONDS });
      }
      return entry;
    } catch (error) {
      try {
        errorLog(JSON.stringify({ type: "mcp_audit_failure", tool: safeToken(tool, "unknown"), error: String(error?.name || "Error") }));
      } catch (_logError) {
        // ignore
      }
      return null;
    }
  }

  return { record };
}
