// tokenExchangeCallback for OAuthProvider (@cloudflare/workers-oauth-provider 1.4.0).
//
// Grant props (set by auth-handler.js through completeAuthorization):
//   { userId, email, supabaseAccessToken, supabaseRefreshToken, supabaseExpiresAt }
// supabaseExpiresAt is a Unix time in seconds.
//
// What it does:
// - authorization_code: keeps the props, and caps the MCP access token's TTL at
//   the Supabase access token's remaining life. If that life is already too short
//   to issue a token (KV minimum is 60 s), it refreshes Supabase first.
// - refresh_token: always refreshes the Supabase session, stores the rotated
//   Supabase tokens in the grant (`newProps`), and caps the MCP access TTL at the
//   new Supabase token's remaining life.
// - Access tokens get props *without* the Supabase refresh token
//   (`accessTokenProps`); only the grant keeps it. The api handler therefore sees
//   { userId, email, supabaseAccessToken, supabaseExpiresAt }.
//
// Failure handling (library semantics, see docs/advanced-configuration.md):
// - Supabase rejects the refresh token, or returns a different user: throw
//   OAuthError("invalid_grant"). The library then revokes this grant and its
//   tokens, so the MCP client must send the user through sign-in again.
// - Supabase is down, times out, or rate limits: throw
//   OAuthError("temporarily_unavailable"). The exchange fails, but the grant is
//   kept so a later retry can succeed.
//
// The "client retries with the previous refresh token" case: the library keeps
// the immediately previous MCP refresh token valid until its replacement is
// used, and when a refresh rotated the props it re-wraps the grant's key for the
// presented token. So a retry with the previous token receives the *latest*
// grant props, including the newest Supabase refresh token, and this callback
// simply refreshes from whatever props it is given. It keeps no state of its own
// between calls, which is what makes the retry safe. If a previous refresh
// rotated the Supabase token but the grant write then failed, the grant still
// holds the consumed Supabase token; Supabase accepts its reuse only within its
// short reuse interval, after which it is rejected and the grant is revoked
// (invalid_grant) — failing closed, the user signs in again.
//
// The OAuthError class must be the library's own (it is matched with
// `instanceof`), so it is injected: index.js passes the import from
// "@cloudflare/workers-oauth-provider". This module does not import the library
// because the library imports `cloudflare:workers`, which Node tests lack.

import { refreshSession, SupabaseAuthError } from "./supabase-auth.js";

const KV_MIN_TTL_SECONDS = 60;
const DEFAULT_MAX_ACCESS_TOKEN_TTL = 1800;
const DEFAULT_CLOCK_SKEW_SECONDS = 60;

function accessTokenPropsFrom(props) {
  const { supabaseRefreshToken: _omit, ...rest } = props;
  return rest;
}

function hasSessionProps(props) {
  return (
    props &&
    typeof props === "object" &&
    typeof props.userId === "string" &&
    props.userId.length > 0 &&
    typeof props.supabaseAccessToken === "string" &&
    props.supabaseAccessToken.length > 0 &&
    Number.isFinite(Number(props.supabaseExpiresAt))
  );
}

export function createTokenExchangeCallback({
  OAuthError,
  fetch: fetchImpl = (input, init) => fetch(input, init),
  now = Date.now,
  maxAccessTokenTTL = DEFAULT_MAX_ACCESS_TOKEN_TTL,
  clockSkewSeconds = DEFAULT_CLOCK_SKEW_SECONDS,
  log = console,
} = {}) {
  if (typeof OAuthError !== "function") {
    throw new TypeError("createTokenExchangeCallback needs the library's OAuthError class.");
  }

  function invalidGrant() {
    return new OAuthError("invalid_grant", {
      description: "The sign-in for this connection has ended. Please connect again.",
    });
  }

  function unavailable() {
    return new OAuthError("temporarily_unavailable", {
      description: "Sign-in is temporarily unavailable. Please try again shortly.",
      statusCode: 503,
      headers: { "Retry-After": "30" },
    });
  }

  // Seconds the MCP access token may live: no longer than the configured TTL
  // and no longer than the Supabase token (minus clock skew). null if under the
  // KV minimum.
  function ttlFor(supabaseExpiresAt) {
    const remaining = Math.floor(Number(supabaseExpiresAt) - now() / 1000 - clockSkewSeconds);
    const ttl = Math.min(maxAccessTokenTTL, remaining);
    return ttl >= KV_MIN_TTL_SECONDS ? ttl : null;
  }

  async function refreshedProps(props, env) {
    if (typeof props.supabaseRefreshToken !== "string" || !props.supabaseRefreshToken) {
      throw invalidGrant();
    }
    let session;
    try {
      session = await refreshSession({
        supabaseUrl: env?.SUPABASE_URL,
        apiKey: env?.SUPABASE_ANON_KEY,
        refreshToken: props.supabaseRefreshToken,
        fetch: fetchImpl,
        now,
      });
    } catch (error) {
      const terminal = error instanceof SupabaseAuthError && error.isTerminal;
      try {
        log?.warn?.(
          JSON.stringify({
            event: "mcp_upstream_refresh_failed",
            userId: props.userId,
            reason: error instanceof SupabaseAuthError ? error.kind : "error",
            upstreamCode: error?.upstreamCode || "",
          })
        );
      } catch {
        // ignore logging failures
      }
      throw terminal ? invalidGrant() : unavailable();
    }
    if (session.user.id !== String(props.userId).toLowerCase()) {
      // The refresh token resolved to a different account: never continue.
      throw invalidGrant();
    }
    return {
      ...props,
      email: session.user.email ?? props.email ?? null,
      supabaseAccessToken: session.accessToken,
      supabaseRefreshToken: session.refreshToken,
      supabaseExpiresAt: session.expiresAt,
    };
  }

  async function withRefresh(props, env) {
    const newProps = await refreshedProps(props, env);
    const accessTokenTTL = ttlFor(newProps.supabaseExpiresAt);
    if (accessTokenTTL === null) {
      // Supabase issued a token too short-lived to cover even the minimum.
      throw unavailable();
    }
    return { newProps, accessTokenProps: accessTokenPropsFrom(newProps), accessTokenTTL };
  }

  return async function tokenExchangeCallback(options) {
    const { grantType, props, env } = options || {};

    if (grantType === "authorization_code") {
      if (!hasSessionProps(props)) {
        throw invalidGrant();
      }
      const accessTokenTTL = ttlFor(props.supabaseExpiresAt);
      if (accessTokenTTL === null) {
        return withRefresh(props, env);
      }
      return { accessTokenProps: accessTokenPropsFrom(props), accessTokenTTL };
    }

    if (grantType === "refresh_token") {
      if (!hasSessionProps(props)) {
        throw invalidGrant();
      }
      return withRefresh(props, env);
    }

    // Token exchange (RFC 8693) is not enabled for this server; anything else
    // keeps the library's defaults, which cannot outlive the subject token.
    return undefined;
  };
}
