import assert from "node:assert/strict";
import { createAudit } from "../mcp-worker/src/audit.js";

const USER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ENTRY = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

function memoryKv() {
  const puts = [];
  return {
    puts,
    async put(key, value, options) {
      puts.push({ key, value, options });
    },
  };
}

{
  const kv = memoryKv();
  const lines = [];
  const audit = createAudit({
    kv,
    log: (line) => lines.push(line),
    now: () => new Date("2026-12-08T03:04:05.000Z"),
    uuid: () => "11111111-2222-4333-8444-555555555555",
  });
  const record = await audit.record({
    userId: USER,
    clientId: "claude-client",
    tool: "add_entries",
    entryIds: [ENTRY, "not-an-id"],
    count: 1,
    outcome: "ok",
    // Extra fields a careless caller might pass must not be stored.
    notes: "secret notes",
    claimCost: 123.45,
    accessToken: "token-xyz",
  });
  assert.equal(record.tool, "add_entries");
  assert.equal(lines.length, 1, "one console line");
  assert.equal(kv.puts.length, 1, "one KV record");
  const put = kv.puts[0];
  assert.equal(put.key, `audit:2026-12-08:${USER}:11111111-2222-4333-8444-555555555555`);
  assert.equal(put.options.expirationTtl, 180 * 24 * 60 * 60);
  const stored = JSON.parse(put.value);
  assert.deepEqual(stored, {
    type: "mcp_audit",
    at: "2026-12-08T03:04:05.000Z",
    userId: USER,
    clientId: "claude-client",
    tool: "add_entries",
    entryIds: [ENTRY],
    count: 1,
    outcome: "ok",
  });
  assert.equal(lines[0], put.value);
  for (const secret of ["secret notes", "123.45", "token-xyz"]) {
    assert.equal(put.value.includes(secret), false, `audit never stores ${secret}`);
  }
}

// A KV failure is logged but never thrown.
{
  const errors = [];
  const audit = createAudit({
    kv: { async put() { throw new Error("KV down"); } },
    log: () => {},
    errorLog: (line) => errors.push(line),
  });
  const result = await audit.record({ userId: USER, tool: "delete_entries", entryIds: [ENTRY], outcome: "ok" });
  assert.equal(result, null);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /mcp_audit_failure/);
}

// Hostile values are neutralised; the real crypto.randomUUID default works.
{
  const kv = memoryKv();
  const audit = createAudit({ kv, log: () => {} });
  await audit.record({ userId: "../../etc", clientId: "evil\nclient\u0000", tool: "x y", entryIds: "nope", outcome: "ok\n" });
  const stored = JSON.parse(kv.puts[0].value);
  assert.equal(stored.userId, "unknown");
  assert.equal(stored.clientId, "evilclient");
  assert.equal(stored.tool, "unknown");
  assert.equal(stored.outcome, "unknown");
  assert.deepEqual(stored.entryIds, []);
  assert.match(kv.puts[0].key, /^audit:\d{4}-\d{2}-\d{2}:unknown:[0-9a-f-]{36}$/);
}

// Works without KV (logs only).
{
  const lines = [];
  const audit = createAudit({ log: (line) => lines.push(line) });
  await audit.record({ userId: USER, tool: "update_entry", entryIds: [ENTRY], outcome: "ok" });
  assert.equal(lines.length, 1);
}

console.log("mcp-audit tests passed");
