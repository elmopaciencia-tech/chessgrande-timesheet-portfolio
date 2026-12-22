// defaultHandler for OAuthProvider: the MCP authorization UI.
//
// Routes:
//   GET  /               landing page
//   GET  /authorize      validate the OAuth request, show consent + sign-in
//   POST /login          email + password sign-in (or decision=cancel)
//   POST /login/google   start Supabase Google sign-in with PKCE
//   GET  /callback       Supabase Google sign-in result
//   anything else        404
//
// Env bindings / vars:
//   OAUTH_PROVIDER        helpers injected by OAuthProvider
//   OAUTH_KV              KV namespace (also used for pending:<hash> records)
//   SUPABASE_URL          https://<project>.supabase.co
//   SUPABASE_ANON_KEY     publishable key
//   ALLOWED_REDIRECT_URIS optional comma-separated extra redirect URIs
//   LOGIN_IP_LIMITER      Rate Limiting binding, keyed by client IP
//   LOGIN_EMAIL_LIMITER   Rate Limiting binding, keyed by hashed email
//
// Supabase tokens only ever go into completeAuthorization() props. They are
// never placed in a URL, a page, a log line or an error message.

import { isAllowedRedirectUri, isLoopbackRedirectUri, redirectHostForDisplay } from "./redirect-allowlist.js";
import {
  passwordSignIn,
  exchangePkceCode,
  buildGoogleAuthorizeUrl,
  createCodeVerifier,
  SupabaseAuthError,
  AUTH_ERROR_MESSAGES,
} from "./supabase-auth.js";
import {
  createPendingAuth,
  readPendingAuth,
  savePendingAuth,
  deletePendingAuth,
  consumePendingAuth,
  clearPendingCookie,
} from "./pending-auth.js";
import {
  htmlResponse,
  redirectResponse,
  renderConsentPage,
  renderErrorPage,
  renderLandingPage,
} from "./pages.js";
import { createLimiter } from "./rate-limit.js";

export const GRANTED_SCOPES = Object.freeze(["drafts"]);
const MAX_FORM_BYTES = 16 * 1024;
const MAX_PASSWORD_ATTEMPTS_PER_PAGE = 8;
const EMAIL_PATTERN = /^[^\s@]{1,64}@[^\s@]{1,253}$/;
const SUPABASE_CODE_PATTERN = /^[A-Za-z0-9._~-]{8,512}$/;

const MESSAGES = {
  expired: {
    title: "This sign-in page has expired",
    message:
      "The page was open too long, was already used, or was opened in a different browser. Go back to your app and start connecting again.",
  },
  redirectNotAllowed: {
    title: "This app can't be connected",
    message:
      "The app asked to send your sign-in somewhere that isn't on Chess Grande's approved list, so nothing was sent. If you think this app should work, tell a manager which app you were using.",
  },
  badRequest: {
    title: "This connection request isn't valid",
    message: "The app sent an incomplete or invalid request. Go back to your app and try connecting again.",
  },
  clientUnverifiable: {
    title: "This app couldn't be checked",
    message: "We couldn't confirm which app is asking. Go back to your app and try again in a few minutes.",
  },
  googleFailed: {
    title: "Google sign-in didn't finish",
    message: "Google sign-in could not be completed. Go back to your app and start connecting again.",
  },
  tooManyTries: {
    title: "Too many sign-in attempts",
    message: "This page has had too many wrong attempts. Go back to your app and start connecting again.",
  },
  crossSite: {
    title: "This request was blocked",
    message: "The sign-in form was sent from another website. Go back to your app and start connecting again.",
  },
  server: {
    title: "Something went wrong",
    message: "The connection could not be completed. Go back to your app and try again in a few minutes.",
  },
  notFound: {
    title: "Page not found",
    message: "There is nothing at this address.",
  },
};

function errorPage(kind, status, extraHeaders) {
  const { title, message } = MESSAGES[kind] || MESSAGES.server;
  return htmlResponse(renderErrorPage({ title, message }), { status, headers: extraHeaders });
}

function isNamedError(error, name) {
  return Boolean(error) && typeof error === "object" && error.name === name;
}

// Same construction as the library's authorizationErrorRedirect(), which cannot
// be imported here because the library imports `cloudflare:workers` (unavailable
// under Node tests). Only ever called with a request the library validated and
// whose redirect URI passed our allowlist.
export function buildErrorRedirect(oauthReq, code, description) {
  const redirect = new URL(oauthReq.redirectUri);
  for (const key of ["error", "error_description", "error_uri", "state", "iss"]) {
    redirect.searchParams.delete(key);
  }
  redirect.searchParams.set("error", code);
  if (description) redirect.searchParams.set("error_description", description);
  if (oauthReq.state) redirect.searchParams.set("state", oauthReq.state);
  if (oauthReq.issuer) redirect.searchParams.set("iss", oauthReq.issuer);
  return redirect.href;
}

function sameDestination(redirectTo, redirectUri) {
  try {
    const a = new URL(redirectTo);
    const b = new URL(redirectUri);
    return a.protocol === b.protocol && a.host === b.host && a.pathname === b.pathname && !a.username && !a.password && !a.hash;
  } catch {
    return false;
  }
}

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function clientIp(request) {
  const ip = request.headers.get("CF-Connecting-IP") || "";
  return /^[0-9a-fA-F:.]{2,64}$/.test(ip) ? ip : "unknown";
}

function isCrossSitePost(request, url) {
  const fetchSite = request.headers.get("Sec-Fetch-Site");
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    return true;
  }
  const origin = request.headers.get("Origin");
  // With Referrer-Policy: no-referrer, browsers may send `Origin: null` for our
  // own form posts; the cookie + CSRF token check still applies.
  if (origin && origin !== "null" && origin !== url.origin) {
    return true;
  }
  return false;
}

async function readForm(request) {
  const contentType = (request.headers.get("Content-Type") || "").toLowerCase();
  if (!contentType.startsWith("application/x-www-form-urlencoded")) {
    return null;
  }
  const declared = Number(request.headers.get("Content-Length") || "0");
  if (declared > MAX_FORM_BYTES) {
    return null;
  }
  const text = await request.text();
  if (text.length > MAX_FORM_BYTES) {
    return null;
  }
  return new URLSearchParams(text);
}

function formValue(form, name, maxLength) {
  const value = form.get(name);
  if (typeof value !== "string" || value.length > maxLength) {
    return "";
  }
  return value;
}

export function createDefaultHandler({
  fetch: fetchImpl = (input, init) => fetch(input, init),
  now = Date.now,
  log = console,
  createLimiter: createLimiterImpl = createLimiter,
} = {}) {
  function logEvent(event, details = {}) {
    try {
      log?.log?.(JSON.stringify({ event, ...details }));
    } catch {
      // Logging must never break sign-in.
    }
  }

  function isAllowed(uri, env) {
    return isAllowedRedirectUri(uri, env.ALLOWED_REDIRECT_URIS);
  }

  function consentResponse(pending, { error = "", email = "", status = 200, setCookie } = {}) {
    const { display = {}, csrfToken } = pending.record;
    const headers = setCookie ? { "Set-Cookie": setCookie } : undefined;
    return htmlResponse(
      renderConsentPage({
        clientName: display.clientName,
        redirectHost: display.redirectHost,
        redirectIsLoopback: display.redirectIsLoopback,
        csrfToken,
        email,
        error,
      }),
      { status, headers }
    );
  }

  async function finishAuthorization(env, oauthReq, session, signInMethod) {
    if (!isAllowed(oauthReq.redirectUri, env)) {
      return errorPage("redirectNotAllowed", 400, { "Set-Cookie": clearPendingCookie() });
    }
    const { user } = session;
    let redirectTo;
    try {
      ({ redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
        request: oauthReq,
        userId: user.id,
        metadata: { signInMethod, authorizedAt: new Date(now()).toISOString() },
        scope: [...GRANTED_SCOPES],
        props: {
          userId: user.id,
          email: user.email,
          supabaseAccessToken: session.accessToken,
          supabaseRefreshToken: session.refreshToken,
          supabaseExpiresAt: session.expiresAt,
        },
      }));
    } catch (error) {
      logEvent("mcp_authorize_complete_failed", { error: error?.name || "Error" });
      const kind = isNamedError(error, "CimdFetchError") ? "clientUnverifiable" : isNamedError(error, "AuthorizationError") ? "badRequest" : "server";
      return errorPage(kind, kind === "server" ? 500 : 400, { "Set-Cookie": clearPendingCookie() });
    }
    if (typeof redirectTo !== "string" || !sameDestination(redirectTo, oauthReq.redirectUri)) {
      logEvent("mcp_authorize_redirect_mismatch", {});
      return errorPage("server", 500, { "Set-Cookie": clearPendingCookie() });
    }
    logEvent("mcp_authorize_granted", { userId: user.id, clientId: oauthReq.clientId, signInMethod });
    return redirectResponse(redirectTo, { headers: { "Set-Cookie": clearPendingCookie() } });
  }

  async function handleAuthorize(request, env) {
    let oauthReq;
    try {
      oauthReq = await env.OAUTH_PROVIDER.parseAuthRequest(request);
    } catch (error) {
      if (isNamedError(error, "AuthorizationError")) {
        // The library sets redirectTo only once the client and its exact
        // registered redirect URI are validated. We additionally require our
        // allowlist before redirecting anywhere.
        if (
          typeof error.redirectTo === "string" &&
          typeof error.redirectUri === "string" &&
          isAllowed(error.redirectUri, env) &&
          sameDestination(error.redirectTo, error.redirectUri)
        ) {
          return redirectResponse(error.redirectTo);
        }
        return errorPage("badRequest", 400);
      }
      if (isNamedError(error, "CimdFetchError")) {
        return errorPage("clientUnverifiable", 400);
      }
      logEvent("mcp_authorize_parse_failed", { error: error?.name || "Error" });
      return errorPage("server", 500);
    }

    if (!oauthReq || typeof oauthReq.redirectUri !== "string" || !isAllowed(oauthReq.redirectUri, env)) {
      return errorPage("redirectNotAllowed", 400);
    }

    let client;
    try {
      client = await env.OAUTH_PROVIDER.lookupClient(oauthReq.clientId);
    } catch (error) {
      if (isNamedError(error, "CimdFetchError")) {
        return errorPage("clientUnverifiable", 400);
      }
      logEvent("mcp_authorize_lookup_failed", { error: error?.name || "Error" });
      return errorPage("server", 500);
    }
    if (!client) {
      return errorPage("badRequest", 400);
    }

    const pending = await createPendingAuth(
      env.OAUTH_KV,
      {
        oauthReq,
        display: {
          clientName: typeof client.clientName === "string" ? client.clientName.slice(0, 200) : "",
          redirectHost: redirectHostForDisplay(oauthReq.redirectUri),
          redirectIsLoopback: isLoopbackRedirectUri(oauthReq.redirectUri),
        },
      },
      { now }
    );
    return consentResponse(pending, { setCookie: pending.setCookie });
  }

  async function handlePasswordLogin(request, env, url) {
    if (isCrossSitePost(request, url)) {
      return errorPage("crossSite", 403);
    }
    const form = await readForm(request);
    if (!form) {
      return errorPage("badRequest", 400);
    }
    const csrfToken = formValue(form, "csrf", 128);

    if (formValue(form, "decision", 16) === "cancel") {
      const pending = await consumePendingAuth(env.OAUTH_KV, request, { csrfToken, now });
      if (!pending) {
        return errorPage("expired", 400, { "Set-Cookie": clearPendingCookie() });
      }
      const { oauthReq } = pending.record;
      if (!isAllowed(oauthReq.redirectUri, env)) {
        return errorPage("redirectNotAllowed", 400, { "Set-Cookie": clearPendingCookie() });
      }
      return redirectResponse(buildErrorRedirect(oauthReq, "access_denied", "The user declined the connection."), {
        headers: { "Set-Cookie": clearPendingCookie() },
      });
    }

    const pending = await readPendingAuth(env.OAUTH_KV, request, { csrfToken, expectStage: "consent", now });
    if (!pending) {
      return errorPage("expired", 400, { "Set-Cookie": clearPendingCookie() });
    }

    const email = formValue(form, "email", 254).trim();
    const password = formValue(form, "password", 1024);
    if (!EMAIL_PATTERN.test(email) || !password) {
      return consentResponse(pending, { email, status: 400, error: "Enter your email and password." });
    }

    const ipLimiter = createLimiterImpl({ binding: env.LOGIN_IP_LIMITER, log });
    const emailLimiter = createLimiterImpl({ binding: env.LOGIN_EMAIL_LIMITER, log });
    const ipAllowed = await ipLimiter.allow(`login-ip:${clientIp(request)}`);
    const emailAllowed = ipAllowed && (await emailLimiter.allow(`login-email:${await sha256Hex(email.toLowerCase())}`));
    if (!ipAllowed || !emailAllowed) {
      logEvent("mcp_login_rate_limited", { by: ipAllowed ? "email" : "ip" });
      return consentResponse(pending, { email, status: 429, error: AUTH_ERROR_MESSAGES.rate_limited });
    }

    let session;
    try {
      session = await passwordSignIn({
        supabaseUrl: env.SUPABASE_URL,
        apiKey: env.SUPABASE_ANON_KEY,
        email,
        password,
        fetch: fetchImpl,
        now,
      });
    } catch (error) {
      const kind = error instanceof SupabaseAuthError ? error.kind : "unavailable";
      logEvent("mcp_login_failed", { method: "password", reason: kind, upstreamCode: error?.upstreamCode || "" });
      const record = { ...pending.record, attempts: (pending.record.attempts || 0) + 1 };
      if (record.attempts >= MAX_PASSWORD_ATTEMPTS_PER_PAGE) {
        await deletePendingAuth(env.OAUTH_KV, pending.id);
        return errorPage("tooManyTries", 429, { "Set-Cookie": clearPendingCookie() });
      }
      await savePendingAuth(env.OAUTH_KV, pending.id, record, { now });
      const status = kind === "rate_limited" ? 429 : kind === "invalid_credentials" ? 401 : 503;
      const message = error instanceof SupabaseAuthError ? error.message : AUTH_ERROR_MESSAGES.unavailable;
      return consentResponse({ ...pending, record }, { email, status, error: message });
    }

    // Single use: the pending record is gone before the grant is created.
    const consumed = await consumePendingAuth(env.OAUTH_KV, request, { csrfToken, expectStage: "consent", now });
    if (!consumed) {
      return errorPage("expired", 400, { "Set-Cookie": clearPendingCookie() });
    }
    return finishAuthorization(env, consumed.record.oauthReq, session, "password");
  }

  async function handleGoogleStart(request, env, url) {
    if (isCrossSitePost(request, url)) {
      return errorPage("crossSite", 403);
    }
    const form = await readForm(request);
    if (!form) {
      return errorPage("badRequest", 400);
    }
    const csrfToken = formValue(form, "csrf", 128);
    const pending = await readPendingAuth(env.OAUTH_KV, request, { csrfToken, expectStage: "consent", now });
    if (!pending) {
      return errorPage("expired", 400, { "Set-Cookie": clearPendingCookie() });
    }

    const ipLimiter = createLimiterImpl({ binding: env.LOGIN_IP_LIMITER, log });
    if (!(await ipLimiter.allow(`login-ip:${clientIp(request)}`))) {
      logEvent("mcp_login_rate_limited", { by: "ip", method: "google" });
      return consentResponse(pending, { status: 429, error: AUTH_ERROR_MESSAGES.rate_limited });
    }

    const codeVerifier = createCodeVerifier();
    let authorizeUrl;
    try {
      ({ url: authorizeUrl } = await buildGoogleAuthorizeUrl({
        supabaseUrl: env.SUPABASE_URL,
        redirectTo: `${url.origin}/callback`,
        codeVerifier,
      }));
    } catch {
      return errorPage("server", 500);
    }
    // The verifier stays server-side in the encrypted pending record.
    await savePendingAuth(env.OAUTH_KV, pending.id, { ...pending.record, stage: "google", codeVerifier }, { now });
    return redirectResponse(authorizeUrl, { status: 303 });
  }

  async function handleCallback(request, env, url) {
    // Bound by the cookie (no CSRF token can survive the round trip through
    // Supabase) and by PKCE. Consumed immediately: one callback per record.
    const pending = await consumePendingAuth(env.OAUTH_KV, request, {
      allowWithoutCsrf: true,
      expectStage: "google",
      now,
    });
    if (!pending || typeof pending.record.codeVerifier !== "string") {
      return errorPage("expired", 400, { "Set-Cookie": clearPendingCookie() });
    }
    const { oauthReq, codeVerifier } = pending.record;
    if (!isAllowed(oauthReq.redirectUri, env)) {
      return errorPage("redirectNotAllowed", 400, { "Set-Cookie": clearPendingCookie() });
    }

    const code = url.searchParams.get("code") || "";
    if (url.searchParams.has("error") || !code) {
      logEvent("mcp_login_failed", { method: "google", reason: "upstream_error" });
      return redirectResponse(buildErrorRedirect(oauthReq, "access_denied", "Google sign-in was not completed."), {
        headers: { "Set-Cookie": clearPendingCookie() },
      });
    }
    if (!SUPABASE_CODE_PATTERN.test(code)) {
      return errorPage("googleFailed", 400, { "Set-Cookie": clearPendingCookie() });
    }

    let session;
    try {
      session = await exchangePkceCode({
        supabaseUrl: env.SUPABASE_URL,
        apiKey: env.SUPABASE_ANON_KEY,
        authCode: code,
        codeVerifier,
        fetch: fetchImpl,
        now,
      });
    } catch (error) {
      logEvent("mcp_login_failed", {
        method: "google",
        reason: error instanceof SupabaseAuthError ? error.kind : "unavailable",
        upstreamCode: error?.upstreamCode || "",
      });
      return errorPage("googleFailed", 400, { "Set-Cookie": clearPendingCookie() });
    }
    return finishAuthorization(env, oauthReq, session, "google");
  }

  return {
    async fetch(request, env) {
      const url = new URL(request.url);
      const { pathname } = url;
      const method = request.method;
      try {
        if (pathname === "/" && method === "GET") {
          return htmlResponse(renderLandingPage({ mcpUrl: `${url.origin}/mcp` }));
        }
        if (pathname === "/authorize" && method === "GET") {
          return await handleAuthorize(request, env);
        }
        if (pathname === "/login" && method === "POST") {
          return await handlePasswordLogin(request, env, url);
        }
        if (pathname === "/login/google" && method === "POST") {
          return await handleGoogleStart(request, env, url);
        }
        if (pathname === "/callback" && method === "GET") {
          return await handleCallback(request, env, url);
        }
        return errorPage("notFound", 404);
      } catch (error) {
        logEvent("mcp_auth_handler_error", { path: pathname, error: error?.name || "Error" });
        return errorPage("server", 500);
      }
    },
  };
}

export const defaultHandler = createDefaultHandler();
export default defaultHandler;
