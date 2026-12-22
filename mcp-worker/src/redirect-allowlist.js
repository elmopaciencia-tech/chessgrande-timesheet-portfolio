// Redirect URI allowlist for MCP clients.
//
// An authorization request only proceeds when its redirect_uri is on this list.
// The OAuth provider library already checks that the URI was registered by the
// client; this list additionally limits *which* destinations any client may use,
// because dynamic client registration lets anyone register any https URI.
//
// Rules:
// - The URI must be a string that is already in canonical WHATWG URL form
//   (`new URL(uri).href === uri`). This rejects whitespace, backslashes, dot
//   segments, percent-encoding tricks, upper-case hosts and anything else the
//   URL parser would silently rewrite.
// - No userinfo, no fragment.
// - Built-in hosted callbacks match exactly on scheme, host, port and path, with
//   no query string.
// - Loopback callbacks (`http://localhost:<port>/<path>` and
//   `http://127.0.0.1:<port>/<path>`) are allowed for desktop clients (RFC 8252).
// - `extraAllowed` (from the ALLOWED_REDIRECT_URIS var, comma-separated) adds
//   exact URIs. Each extra entry must itself be canonical and https (or loopback
//   http); anything else in the var is ignored.

export const BUILT_IN_REDIRECT_URIS = Object.freeze([
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback",
  "https://chatgpt.com/connector_platform_oauth_redirect",
]);

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1"]);
const MAX_REDIRECT_URI_LENGTH = 2048;

function parseCanonicalUrl(uri) {
  if (typeof uri !== "string" || !uri || uri.length > MAX_REDIRECT_URI_LENGTH) {
    return null;
  }
  // Reject any control character or whitespace outright; the URL parser strips
  // some of them (tab, newline) silently.
  if (/[\u0000- \u007f-\u009f\\]/.test(uri)) {
    return null;
  }
  let url;
  try {
    url = new URL(uri);
  } catch {
    return null;
  }
  if (url.href !== uri) {
    return null;
  }
  if (url.username || url.password || url.hash || uri.includes("#") || uri.includes("@")) {
    return null;
  }
  return url;
}

function isLoopbackRedirect(url) {
  return url.protocol === "http:" && LOOPBACK_HOSTNAMES.has(url.hostname);
}

function isAcceptableExtra(url) {
  return url.protocol === "https:" || isLoopbackRedirect(url);
}

export function parseExtraAllowed(extraAllowed) {
  let list = [];
  if (Array.isArray(extraAllowed)) {
    list = extraAllowed;
  } else if (typeof extraAllowed === "string") {
    list = extraAllowed.split(",");
  }
  const result = [];
  for (const raw of list) {
    const entry = typeof raw === "string" ? raw.trim() : "";
    if (!entry) continue;
    const url = parseCanonicalUrl(entry);
    if (!url || !isAcceptableExtra(url)) continue;
    result.push(entry);
  }
  return result;
}

export function isAllowedRedirectUri(uri, extraAllowed) {
  const url = parseCanonicalUrl(uri);
  if (!url) {
    return false;
  }

  if (BUILT_IN_REDIRECT_URIS.includes(uri)) {
    // Canonical form plus exact string equality covers scheme, host, port, path
    // and the absence of a query string.
    return true;
  }

  if (isLoopbackRedirect(url)) {
    // Any port and path on the loopback interface (RFC 8252 §7.3). A query is
    // tolerated; userinfo and fragments were rejected above.
    return url.pathname.startsWith("/");
  }

  return parseExtraAllowed(extraAllowed).includes(uri);
}

export function redirectHostForDisplay(uri) {
  const url = parseCanonicalUrl(uri);
  return url ? url.host : "";
}

export function isLoopbackRedirectUri(uri) {
  const url = parseCanonicalUrl(uri);
  return Boolean(url && isLoopbackRedirect(url));
}
