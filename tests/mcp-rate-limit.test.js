import assert from "node:assert/strict";
import { createLimiter } from "../mcp-worker/src/rate-limit.js";

const quietLog = { error() {} };

// A fake Workers Rate Limiting binding: limit({ key }) -> { success }.
function fakeBinding(limit) {
  const counts = new Map();
  const calls = [];
  return {
    calls,
    async limit(options) {
      calls.push(options);
      const used = counts.get(options.key) || 0;
      if (used >= limit) return { success: false };
      counts.set(options.key, used + 1);
      return { success: true };
    },
  };
}

{
  const binding = fakeBinding(2);
  const limiter = createLimiter({ binding, log: quietLog });
  assert.equal(await limiter.allow("ip:1.2.3.4"), true);
  assert.equal(await limiter.allow("ip:1.2.3.4"), true);
  assert.equal(await limiter.allow("ip:1.2.3.4"), false, "third call over the limit");
  assert.equal(await limiter.allow("ip:5.6.7.8"), true, "keys are independent");
  assert.deepEqual(binding.calls[0], { key: "ip:1.2.3.4" }, "binding called with { key } only");
}

// Fails closed by default.
{
  const errors = [];
  const log = { error: (...args) => errors.push(args) };
  assert.equal(await createLimiter({ binding: undefined, log }).allow("k"), false, "missing binding denies");
  assert.ok(errors.length > 0, "missing binding is logged");

  const throwing = { async limit() { throw new Error("binding exploded"); } };
  assert.equal(await createLimiter({ binding: throwing, log: quietLog }).allow("k"), false, "thrown error denies");

  const weird = { async limit() { return { ok: true }; } };
  assert.equal(await createLimiter({ binding: weird, log: quietLog }).allow("k"), false, "unexpected result denies");

  const notAFunction = { limit: "nope" };
  assert.equal(await createLimiter({ binding: notAFunction, log: quietLog }).allow("k"), false);
}

// Explicit fail-open only when asked.
{
  const throwing = { async limit() { throw new Error("binding exploded"); } };
  assert.equal(await createLimiter({ binding: throwing, failOpen: true, log: quietLog }).allow("k"), true);
  assert.equal(await createLimiter({ binding: undefined, failOpen: true, log: quietLog }).allow("k"), true);
}

// Invalid keys are refused without touching the binding.
{
  const binding = fakeBinding(100);
  const limiter = createLimiter({ binding, log: quietLog });
  assert.equal(await limiter.allow(""), false);
  assert.equal(await limiter.allow(undefined), false);
  assert.equal(await limiter.allow("x".repeat(600)), false);
  assert.equal(binding.calls.length, 0);
}

console.log("mcp rate limit checks passed");
