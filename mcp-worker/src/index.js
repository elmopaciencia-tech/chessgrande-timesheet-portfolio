// Chess Grande Timesheet MCP server: Worker entry point.
//
// Wiring:
// - @cloudflare/workers-oauth-provider is the OAuth authorization server and
//   guards /mcp. MCP clients only ever hold tokens issued by it.
// - auth-handler.js (defaultHandler) signs the staff member in to Supabase and
//   stores the Supabase session in the grant's encrypted props.
// - token-exchange.js keeps the Supabase session fresh on refresh_token grants
//   and strips the Supabase refresh token from access-token props.
// - The /mcp api handler below turns ctx.props into a PostgREST repository that
//   acts as the signed-in user, and serves a fresh stateless MCP server per
//   request (no session ids, JSON responses).
//
// Bindings and vars (see mcp-worker/wrangler.toml):
//   OAUTH_KV, AUDIT_KV                         KV namespaces
//   LOGIN_IP_LIMITER, LOGIN_EMAIL_LIMITER      Rate Limiting (sign-in)
//   MCP_READ_LIMITER, MCP_WRITE_LIMITER        Rate Limiting (tool calls, per user)
//   PUBLIC_MCP_URL                             canonical https URL of /mcp
//   SUPABASE_URL, SUPABASE_ANON_KEY            public client configuration
//   ALLOWED_REDIRECT_URIS                      optional extra redirect URIs
//
// The OAuthProvider constructor requires `resourceMetadata.resource`, which
// comes from the PUBLIC_MCP_URL var, so the provider is built lazily on the
// first request (when `env` is available) and cached per isolate, keyed by that
// URL. OAuthProvider is a plain class whose `fetch(request, env, ctx)` is the
// whole Worker surface, so delegating to it from our own default export is
// equivalent to exporting the instance.

import { OAuthProvider, OAuthError, insufficientScope } from "@cloudflare/workers-oauth-provider";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/cfworker";
import { createDefaultHandler, GRANTED_SCOPES } from "./auth-handler.js";
import { createTokenExchangeCallback } from "./token-exchange.js";
import { createDraftRepo, isUuid } from "./supabase-data.js";
import { createAudit } from "./audit.js";
import { createLimiter } from "./rate-limit.js";
import { registerTools } from "./tools.js";

export const SERVER_NAME = "chessgrande-timesheet";
export const SERVER_VERSION = "1.0.0";
export const ACCESS_TOKEN_TTL_SECONDS = 1800;
export const REFRESH_TOKEN_TTL_SECONDS = 2592000;
const MCP_PATH = "/mcp";
const SERVER_INSTRUCTIONS =
  "Reads and edits the signed-in staff member's own draft entries in the Chess Grande Timesheet. " +
  "Entries are drafts: submitting payroll and attaching claim receipts happen in the web app.";

const lazyGlobalFetch = (input, init) => fetch(input, init);

function jsonResponse(status, payload, headers = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers },
  });
}

function canonicalMcpUrl(env) {
  const raw = typeof env?.PUBLIC_MCP_URL === "string" ? env.PUBLIC_MCP_URL.trim() : "";
  if (!raw) throw new Error("PUBLIC_MCP_URL is not configured.");
  return raw;
}

function resourceMetadataUrl(mcpUrl) {
  try {
    const url = new URL(mcpUrl);
    return `${url.origin}/.well-known/oauth-protected-resource${url.pathname === "/" ? "" : url.pathname}`;
  } catch {
    return "";
  }
}

// 401 for a request that reached the api handler without usable props. The
// provider has already authenticated the bearer token, so this only happens if
// a grant's props are malformed or the Supabase session has run out; either way
// the client must refresh or sign in again. Never fall through to the tools.
function unauthorized(env, description) {
  let challenge = `Bearer realm="OAuth", error="invalid_token", error_description="${description}"`;
  try {
    const metadata = resourceMetadataUrl(canonicalMcpUrl(env));
    if (metadata) challenge += `, resource_metadata="${metadata}"`;
  } catch {
    // Missing configuration: still refuse.
  }
  return jsonResponse(401, { error: "invalid_token", error_description: description }, { "WWW-Authenticate": challenge });
}

// Returns the validated session from ctx.props, or null.
export function sessionFromProps(props, nowMs = Date.now()) {
  if (!props || typeof props !== "object") return null;
  const { userId, email, supabaseAccessToken, supabaseExpiresAt } = props;
  if (!isUuid(userId)) return null;
  if (typeof supabaseAccessToken !== "string" || !supabaseAccessToken || supabaseAccessToken.length > 8192) return null;
  if (email != null && typeof email !== "string") return null;
  const expiresAt = Number(supabaseExpiresAt);
  if (!Number.isFinite(expiresAt)) return null;
  if (expiresAt * 1000 <= nowMs) return { expired: true };
  return {
    expired: false,
    userId: userId.toLowerCase(),
    email: email || "",
    supabaseAccessToken,
  };
}

function hasDraftsScope(auth) {
  // ctx.auth is set by OAuthProvider for every token it validates. Grants are
  // always issued with ["drafts"] (auth-handler.js); refuse anything narrower.
  if (!auth || !Array.isArray(auth.scope)) return false;
  return GRANTED_SCOPES.every((scope) => auth.scope.includes(scope));
}

function cleanClientId(auth) {
  const value = typeof auth?.clientId === "string" ? auth.clientId : "";
  return value || "unknown";
}

export function createApiHandler({ fetch: fetchImpl = lazyGlobalFetch, now = Date.now, log = console } = {}) {
  return {
    async fetch(request, env, ctx) {
      const session = sessionFromProps(ctx?.props, now());
      if (!session) {
        return unauthorized(env, "The connection is missing its sign-in. Connect again.");
      }
      if (session.expired) {
        return unauthorized(env, "The sign-in has expired. Refresh or connect again.");
      }
      if (!hasDraftsScope(ctx?.auth)) {
        if (ctx?.auth && Array.isArray(ctx.auth.scope)) {
          return insufficientScope(ctx.auth, [...GRANTED_SCOPES]);
        }
        return unauthorized(env, "The connection is missing its sign-in. Connect again.");
      }

      // Stateless server: no standalone SSE stream (GET) and no sessions to
      // delete (DELETE). The spec allows 405 for both.
      if (request.method !== "POST") {
        return jsonResponse(
          405,
          { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null },
          { Allow: "POST" }
        );
      }

      let repo;
      try {
        repo = createDraftRepo({
          supabaseUrl: env.SUPABASE_URL,
          apiKey: env.SUPABASE_ANON_KEY,
          accessToken: session.supabaseAccessToken,
          userId: session.userId,
          fetch: fetchImpl,
        });
      } catch (error) {
        log?.error?.(JSON.stringify({ event: "mcp_repo_config_error", error: error?.name || "Error" }));
        return jsonResponse(500, { jsonrpc: "2.0", error: { code: -32603, message: "Server is not configured." }, id: null });
      }

      // Per-user limits; createLimiter fails closed, so a broken or missing
      // binding refuses the call.
      const readLimiter = createLimiter({ binding: env.MCP_READ_LIMITER, log });
      const writeLimiter = createLimiter({ binding: env.MCP_WRITE_LIMITER, log });
      const limits = {
        async allow(kind) {
          if (kind === "read") return readLimiter.allow(`mcp-read:${session.userId}`);
          if (kind === "write") return writeLimiter.allow(`mcp-write:${session.userId}`);
          return false;
        },
      };

      const audit = createAudit({ kv: env.AUDIT_KV });
      const server = new McpServer(
        { name: SERVER_NAME, version: SERVER_VERSION },
        { jsonSchemaValidator: new CfWorkerJsonSchemaValidator(), instructions: SERVER_INSTRUCTIONS }
      );
      registerTools(server, {
        repo,
        audit,
        limits,
        user: { id: session.userId, email: session.email },
        clientId: cleanClientId(ctx?.auth),
        today: undefined,
      });

      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      try {
        await server.connect(transport);
        // In JSON mode the response is complete when this resolves.
        return await transport.handleRequest(request);
      } catch (error) {
        log?.error?.(JSON.stringify({ event: "mcp_request_failed", error: error?.name || "Error" }));
        return jsonResponse(500, { jsonrpc: "2.0", error: { code: -32603, message: "Internal error." }, id: null });
      } finally {
        try {
          await server.close();
        } catch {
          // ignore
        }
      }
    },
  };
}

// Registered clients that are never used expire instead of piling up in KV.
const CLIENT_REGISTRATION_TTL_SECONDS = 90 * 24 * 60 * 60;

export function createProvider(env, { fetch: fetchImpl = lazyGlobalFetch, now = Date.now, log = console } = {}) {
  return new OAuthProvider({
    apiRoute: MCP_PATH,
    apiHandler: createApiHandler({ fetch: fetchImpl, now, log }),
    defaultHandler: createDefaultHandler({ fetch: fetchImpl, now, log }),
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/token",
    clientRegistrationEndpoint: "/register",
    clientRegistrationTTL: CLIENT_REGISTRATION_TTL_SECONDS,
    scopesSupported: [...GRANTED_SCOPES],
    requiredScopes: [...GRANTED_SCOPES],
    accessTokenTTL: ACCESS_TOKEN_TTL_SECONDS,
    refreshTokenTTL: REFRESH_TOKEN_TTL_SECONDS,
    resourceMetadata: {
      resource: canonicalMcpUrl(env),
      resource_name: "Chess Grande Timesheet drafts",
    },
    tokenExchangeCallback: createTokenExchangeCallback({ OAuthError, fetch: fetchImpl, now, log }),
  });
}

// One provider per isolate, rebuilt only if PUBLIC_MCP_URL changes.
let cachedProvider = null;
let cachedResource = "";

function providerFor(env) {
  const resource = canonicalMcpUrl(env);
  if (!cachedProvider || cachedResource !== resource) {
    cachedProvider = createProvider(env);
    cachedResource = resource;
  }
  return cachedProvider;
}

export default {
  async fetch(request, env, ctx) {
    let provider;
    try {
      provider = providerFor(env);
    } catch (error) {
      console.error(JSON.stringify({ event: "mcp_provider_config_error", error: error?.message || "Error" }));
      return jsonResponse(500, { error: "server_error", error_description: "The server is not configured." });
    }
    // /register and /authorize write to KV before anyone has signed in, so they
    // are throttled per IP first. Fails closed, like the other limiters.
    const { pathname } = new URL(request.url);
    if (pathname === "/register" || pathname === "/authorize") {
      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      const limiter = createLimiter({ binding: env.PUBLIC_IP_LIMITER, log: console });
      if (!(await limiter.allow(`public-ip:${ip}`))) {
        return jsonResponse(429, {
          error: "temporarily_unavailable",
          error_description: "Too many requests. Wait a minute and try again.",
        });
      }
    }
    return provider.fetch(request, env, ctx);
  },
};
