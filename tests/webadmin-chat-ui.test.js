import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const html = fs.readFileSync(path.join(process.cwd(), "webadmin-dashboard.html"), "utf8");

function extractFunction(name) {
  const start = html.indexOf(`    function ${name}(`);
  assert.notEqual(start, -1, `expected to find function ${name}`);
  return html.slice(start, html.indexOf("\n    }\n", start) + 7);
}

const context = vm.createContext({});
vm.runInContext(extractFunction("parseChatBlocks"), context);
const parse = (text) => JSON.parse(JSON.stringify(context.parseChatBlocks(text)));

assert.deepEqual(parse("One\ntwo\n\nThree"), [
  { type: "p", text: "One\ntwo" },
  { type: "p", text: "Three" },
]);
assert.deepEqual(parse("## Steps\n1. First\n   - detail\n\n2. Second\n   more"), [
  { type: "heading", text: "Steps" },
  { type: "ol", start: 1, items: ["First\n• detail", "Second\nmore"] },
], "blank lines and nested points should not restart a numbered list");
assert.deepEqual(parse("- a\n* b\n\nAfter"), [
  { type: "ul", items: ["a", "b"] },
  { type: "p", text: "After" },
]);
assert.deepEqual(parse(""), []);

// Answers and document titles come from outside the page, so they stay text.
for (const name of ["parseChatBlocks", "appendChatInline", "renderChatError"]) {
  assert.doesNotMatch(extractFunction(name), /innerHTML/, name);
}
assert.deepEqual(
  extractFunction("renderChatAnswer").match(/innerHTML = .*/g),
  ['innerHTML = `${chatIcon("document")}<span></span>`;'],
  "only the fixed document icon may be inserted as HTML"
);
assert.match(html, /#webadminChatLauncher \{ position: fixed;/, "the launcher should outrank the shared relative button rule");
assert.match(html, /id="webadminChatSend" aria-label="Send message"/);

console.log("webadmin chat UI tests passed");
