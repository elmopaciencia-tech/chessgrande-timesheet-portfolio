import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const html = fs.readFileSync(path.join(process.cwd(), "webadmin-dashboard.html"), "utf8");
const worker = fs.readFileSync(path.join(process.cwd(), "cloudflare-worker", "claim-proof-worker.js"), "utf8");

[
  'id="openRouterSettingsPanel"',
  'id="openRouterChatModelInput"',
  'id="openRouterImportModelInput"',
  'id="openRouterSettingsStatus"',
  'id="saveOpenRouterSettingsButton"',
  'id="resetOpenRouterSettingsButton"',
  "loadOpenRouterSettings",
  "saveOpenRouterSettings",
  "/api/openrouter-settings",
  "chatModel",
  "importModel",
].forEach((snippet) => {
  assert.ok(html.includes(snippet), `webadmin dashboard should include ${snippet}`);
});

// A failed load must leave the fields locked, or Save would clear stored models.
assert.match(html, /id="openRouterChatModelInput"[^>]*disabled>/);
assert.match(html, /id="openRouterImportModelInput"[^>]*disabled>/);
assert.match(
  html,
  /if \(!openRouterSettings\) \{\s*loadOpenRouterSettings\(\);\s*return;/,
  "submitting before the settings load should retry the load instead of saving"
);
const modelIdPattern = html.match(/return !value \|\| (\/.*\/i)\.test\(value\);/)?.[1];
assert.ok(modelIdPattern, "model IDs should be checked before saving");
const isModelId = new RegExp(modelIdPattern.slice(1, -2), "i");
["openai/gpt-4.1-mini", "meta-llama/llama-3.3-70b-instruct:free"].forEach((id) => assert.match(id, isModelId));
["gpt-5", "openai/", "openai/gpt 5", "https://openrouter.ai/openai/gpt-5"].forEach((id) => assert.doesNotMatch(id, isModelId));

[
  'pathname === "/api/openrouter-settings"',
  "handleGetOpenRouterSettings(request, env)",
  "handleSaveOpenRouterSettings(request, env)",
  "requireWebadminProfile(request, env)",
  "OPENROUTER_SETTINGS_KEY",
  "getOpenRouterSettings(env)",
  "saveOpenRouterSettings(env, settings)",
  "resolveOpenRouterChatModel(env)",
  "resolveOpenRouterImportModel(env)",
  "model: await resolveOpenRouterImportModel(env)",
  "model: await resolveOpenRouterChatModel(env)",
].forEach((snippet) => {
  assert.ok(worker.includes(snippet), `Worker should include ${snippet}`);
});

assert.match(
  worker,
  /if \(request\.method === "GET" && pathname === "\/api\/openrouter-settings"\)/,
  "Worker should route GET /api/openrouter-settings"
);
assert.match(
  worker,
  /if \(request\.method === "POST" && pathname === "\/api\/openrouter-settings"\)/,
  "Worker should route POST /api/openrouter-settings"
);
assert.match(
  worker,
  /String\(profile\?\.role \|\| ""\)\.toLowerCase\(\) !== "webadmin"/,
  "OpenRouter settings route should be webadmin-only"
);

console.log("webadmin OpenRouter settings checks passed");
