import assert from "node:assert/strict";
import {
  isAllowedRedirectUri,
  parseExtraAllowed,
  redirectHostForDisplay,
  isLoopbackRedirectUri,
} from "../mcp-worker/src/redirect-allowlist.js";

const allowed = [
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback",
  "https://chatgpt.com/connector_platform_oauth_redirect",
  "http://localhost:6274/oauth/callback",
  "http://localhost:33418/callback",
  "http://127.0.0.1:53682/callback",
  "http://127.0.0.1/callback",
  "http://localhost:8080/oauth/callback?client=desktop",
];
for (const uri of allowed) {
  assert.equal(isAllowedRedirectUri(uri, ""), true, `should allow ${uri}`);
}

const rejected = [
  // Look-alikes named in the plan.
  "https://claude.ai.evil.com/api/mcp/auth_callback",
  "https://claude.ai@evil.com/api/mcp/auth_callback",
  "http://claude.ai/api/mcp/auth_callback",
  "https://evil.com/?https://claude.ai/api/mcp/auth_callback",
  "http://localhost.evil.com/callback",
  "http://localhost.evil.com:8080/callback",
  // Userinfo, fragments, queries and path changes on built-ins.
  "https://user:pass@claude.ai/api/mcp/auth_callback",
  "https://claude.ai/api/mcp/auth_callback#frag",
  "https://claude.ai/api/mcp/auth_callback?next=https://evil.com",
  "https://claude.ai/api/mcp/auth_callback/",
  "https://claude.ai/api/mcp/auth_callback/../../evil",
  "https://claude.ai/api/mcp/../mcp/auth_callback",
  "https://claude.ai/api/mcp/auth_callback%2F..",
  "https://claude.ai:8443/api/mcp/auth_callback",
  "https://claude.ai:443/api/mcp/auth_callback",
  "HTTPS://CLAUDE.AI/api/mcp/auth_callback",
  "https://CLAUDE.ai/api/mcp/auth_callback",
  "https://www.claude.ai/api/mcp/auth_callback",
  "https://chatgpt.com.evil.com/connector_platform_oauth_redirect",
  "https://evil-chatgpt.com/connector_platform_oauth_redirect",
  // Parser tricks.
  "https://claude.ai\\@evil.com/api/mcp/auth_callback",
  "https:\\\\claude.ai/api/mcp/auth_callback",
  " https://claude.ai/api/mcp/auth_callback",
  "https://claude.ai/api/mcp/auth_callback ",
  "https://claude.ai/api/mcp/auth\tcallback",
  "https://claude.ai/api/mcp/auth_callback\n",
  "https://claude.ai%2eevil.com/api/mcp/auth_callback",
  "//claude.ai/api/mcp/auth_callback",
  "claude.ai/api/mcp/auth_callback",
  "/api/mcp/auth_callback",
  // Loopback edge cases.
  "https://localhost:3000/callback",
  "http://localhost:3000",
  "http://user@localhost:3000/callback",
  "http://localhost:3000/callback#x",
  "http://127.0.0.2:3000/callback",
  "http://0.0.0.0:3000/callback",
  "http://[::1]:3000/callback",
  "http://2130706433/callback",
  "http://127.1/callback",
  // Other schemes and garbage.
  "javascript:alert(1)",
  "data:text/html,hi",
  "cursor://anysphere.cursor-mcp/oauth/callback",
  "ftp://claude.ai/api/mcp/auth_callback",
  "",
  "not a url",
  null,
  undefined,
  42,
  {},
  ["https://claude.ai/api/mcp/auth_callback"],
  `https://claude.ai/api/mcp/auth_callback${"a".repeat(3000)}`,
];
for (const uri of rejected) {
  assert.equal(isAllowedRedirectUri(uri, ""), false, `should reject ${JSON.stringify(uri)}`);
}

// Extra URIs from ALLOWED_REDIRECT_URIS: exact match only.
const extra = " https://example.org/oauth/callback , http://example.net/cb, https://bad.example/cb#x, javascript:alert(1),, https://Upper.Example/cb ";
assert.deepEqual(parseExtraAllowed(extra), ["https://example.org/oauth/callback"]);
assert.equal(isAllowedRedirectUri("https://example.org/oauth/callback", extra), true);
assert.equal(isAllowedRedirectUri("https://example.org/oauth/callback/", extra), false);
assert.equal(isAllowedRedirectUri("https://example.org/oauth/callback?x=1", extra), false);
assert.equal(isAllowedRedirectUri("https://example.org/oauth", extra), false);
assert.equal(isAllowedRedirectUri("https://sub.example.org/oauth/callback", extra), false);
assert.equal(isAllowedRedirectUri("http://example.net/cb", extra), false, "non-loopback http extra is ignored");
assert.equal(isAllowedRedirectUri("https://example.org/oauth/callback", ""), false);
assert.equal(isAllowedRedirectUri("https://example.org/oauth/callback", undefined), false);
assert.equal(isAllowedRedirectUri("https://example.org/oauth/callback", ["https://example.org/oauth/callback"]), true);

// Display helpers.
assert.equal(redirectHostForDisplay("https://claude.ai/api/mcp/auth_callback"), "claude.ai");
assert.equal(redirectHostForDisplay("http://localhost:6274/oauth/callback"), "localhost:6274");
assert.equal(redirectHostForDisplay("not a url"), "");
assert.equal(isLoopbackRedirectUri("http://127.0.0.1:53682/callback"), true);
assert.equal(isLoopbackRedirectUri("https://claude.ai/api/mcp/auth_callback"), false);

console.log("mcp redirect allowlist checks passed");
