import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const worker = fs.readFileSync(
  path.join(root, "cloudflare-worker", "claim-proof-worker.js"),
  "utf8"
);

assert.equal(
  fs.existsSync(path.join(root, "chess-timesheet-2.html")),
  false,
  "the vulnerable legacy page must remain removed"
);
for (const testFile of fs.readdirSync(path.join(root, "tests"))) {
  if (!testFile.endsWith(".test.js")) continue;
  if (testFile === "security-regressions.test.js") continue;
  const source = fs.readFileSync(path.join(root, "tests", testFile), "utf8");
  assert.doesNotMatch(source, /chess-timesheet-2\.html/);
}

assert.match(worker, /ALLOWED_UPLOAD_CONTENT_TYPES/);
assert.match(worker, /Only supported image files can be uploaded/);
assert.match(worker, /X-Content-Type-Options", "nosniff"/);
assert.doesNotMatch(
  worker,
  /OpenRouter \$\{response\.status\}: \$\{text\.slice/,
  "third-party response bodies must not be disclosed to clients"
);
console.log("security regression tests passed");
