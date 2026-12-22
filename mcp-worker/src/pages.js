// HTML pages for the MCP authorization flow: consent + sign-in, error, landing.
//
// Rules:
// - Every dynamic value goes through escapeHtml().
// - No scripts of any kind; the CSP forbids them.
// - No CSP `form-action` directive: the sign-in form's response redirects to
//   the MCP client's redirect_uri, and Chrome applies form-action to redirect
//   targets, which would break the flow.
// - Visual language follows DESIGN.md ("The Headmaster's Study").

export const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  "img-src data:",
  "frame-ancestors 'none'",
  "base-uri 'none'",
].join("; ");

export const SECURITY_HEADERS = Object.freeze({
  "Cache-Control": "no-store",
  Pragma: "no-cache",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": CONTENT_SECURITY_POLICY,
  "Cross-Origin-Opener-Policy": "same-origin",
});

const HTML_ESCAPES = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
  "`": "&#96;",
  "=": "&#61;",
};

export function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"'`=]/g, (char) => HTML_ESCAPES[char]);
}

// Client-supplied display text: drop control, zero-width and bidi-override
// characters (which can visually reorder a name), collapse whitespace, cap length.
export function cleanDisplayText(value, maxLength = 80) {
  const cleaned = String(value ?? "")
    .replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁠-⁩﻿]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const chars = Array.from(cleaned);
  return chars.length > maxLength ? `${chars.slice(0, maxLength).join("")}…` : cleaned;
}

function withSecurityHeaders(extraHeaders) {
  const headers = new Headers(SECURITY_HEADERS);
  if (extraHeaders) {
    new Headers(extraHeaders).forEach((value, name) => {
      if (name.toLowerCase() === "set-cookie") {
        headers.append(name, value);
      } else {
        headers.set(name, value);
      }
    });
  }
  return headers;
}

export function securityHeaders(extraHeaders) {
  return withSecurityHeaders(extraHeaders);
}

export function htmlResponse(html, { status = 200, headers } = {}) {
  const merged = withSecurityHeaders(headers);
  merged.set("Content-Type", "text/html; charset=utf-8");
  return new Response(html, { status, headers: merged });
}

export function redirectResponse(location, { status = 302, headers } = {}) {
  const merged = withSecurityHeaders(headers);
  merged.set("Location", location);
  return new Response(null, { status, headers: merged });
}

const STYLES = `
:root {
  color-scheme: light;
  --forest: oklch(43.5% 0.076 177);
  --forest-deep: oklch(36.8% 0.066 177);
  --forest-wash: oklch(91.4% 0.028 175);
  --ember: oklch(57.5% 0.108 44);
  --ember-wash: oklch(92.6% 0.03 44);
  --focus: oklch(66% 0.104 44);
  --danger: #b42318;
  --ink: oklch(25.6% 0.028 178);
  --ink-soft: oklch(39.8% 0.02 178);
  --muted: oklch(52.4% 0.018 178);
  --line: oklch(84.8% 0.012 178);
  --line-strong: oklch(76.8% 0.018 178);
  --paper: oklch(95.6% 0.015 96);
  --surface: oklch(98.5% 0.008 96);
  --surface-strong: oklch(99.1% 0.006 96);
  --surface-muted: oklch(96.8% 0.012 96);
  --shadow-sm: 0 8px 18px rgba(61, 52, 36, 0.06);
  --shadow-md: 0 14px 32px rgba(61, 52, 36, 0.08);
  --font-body: "Avenir Next", "Segoe UI", system-ui, sans-serif;
  --font-display: Geist, Aptos, "Avenir Next", "Segoe UI", system-ui, sans-serif;
  --ease: cubic-bezier(0.22, 1, 0.36, 1);
}
* { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; }
body {
  margin: 0;
  min-height: 100vh;
  background: var(--paper);
  color: var(--ink);
  font-family: var(--font-body);
  font-size: 1rem;
  line-height: 1.45;
  padding: 32px 16px 48px;
}
main {
  width: min(600px, 100%);
  margin: 0 auto;
  background: linear-gradient(180deg, var(--surface-strong), var(--surface));
  border: 1px solid var(--line);
  border-radius: 28px;
  box-shadow: var(--shadow-sm);
  padding: 28px 24px;
}
.brand { display: flex; align-items: center; gap: 10px; margin-bottom: 18px; }
.brand svg { width: 28px; height: 28px; flex: none; color: var(--forest); }
.brand svg .accent { stroke: var(--ember); }
.label {
  font-size: 0.68rem;
  font-weight: 700;
  letter-spacing: 0.12em;
  text-transform: uppercase;
  color: var(--ink-soft);
}
h1 {
  font-family: var(--font-display);
  font-weight: 650;
  font-size: clamp(1.45rem, 4.6vw, 1.8rem);
  line-height: 1.15;
  margin: 0 0 10px;
  overflow-wrap: anywhere;
}
h2 { font-size: 1rem; font-weight: 700; line-height: 1.2; margin: 0 0 10px; }
p { margin: 0 0 12px; }
.lead { color: var(--ink-soft); }
.panel {
  background: var(--surface-muted);
  border: 1px solid var(--line);
  border-radius: 18px;
  padding: 16px 18px;
  margin: 18px 0;
}
.facts { display: grid; gap: 12px; margin: 0; }
.facts div { display: grid; gap: 2px; }
.facts dt { font-size: 0.68rem; font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase; color: var(--muted); }
.facts dd { margin: 0; font-weight: 700; overflow-wrap: anywhere; }
.facts .note { display: block; font-weight: 400; font-size: 0.86rem; color: var(--muted); }
.warning {
  border-color: color-mix(in oklch, var(--ember) 45%, var(--line));
  background: var(--ember-wash);
}
.scope { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; margin: 18px 0; }
.scope section { border: 1px solid var(--line); border-radius: 18px; padding: 16px; background: var(--surface-strong); }
.scope ul { margin: 0; padding-left: 1.1rem; }
.scope li { margin: 0 0 6px; }
.scope li:last-child { margin-bottom: 0; }
.can h2 { color: var(--forest); }
.cannot h2 { color: var(--ink-soft); }
.alert {
  border: 1px solid color-mix(in oklch, var(--danger) 55%, var(--line));
  background: color-mix(in oklch, var(--danger) 8%, var(--surface-strong));
  color: var(--danger);
  border-radius: 16px;
  padding: 12px 14px;
  margin: 0 0 16px;
  font-weight: 600;
}
form { margin: 0; }
.field { display: grid; gap: 6px; margin-bottom: 14px; }
.field label { font-size: 0.68rem; font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase; color: var(--ink-soft); }
input[type="email"], input[type="password"] {
  width: 100%;
  min-height: 52px;
  padding: 12px 14px;
  font: inherit;
  color: var(--ink);
  background: var(--surface-strong);
  border: 1px solid var(--line-strong);
  border-radius: 16px;
  transition: border-color 180ms var(--ease), box-shadow 180ms var(--ease);
}
input:focus { outline: none; border-color: var(--focus); box-shadow: 0 0 0 4px color-mix(in oklch, var(--focus) 18%, transparent); }
button {
  width: 100%;
  min-height: 48px;
  padding: 12px 22px;
  font: inherit;
  font-weight: 700;
  border-radius: 999px;
  cursor: pointer;
  transition: transform 180ms var(--ease), box-shadow 180ms var(--ease), background 180ms var(--ease);
}
button:focus-visible { outline: 3px solid var(--focus); outline-offset: 3px; }
.primary { background: var(--forest); color: var(--surface-strong); border: 1px solid var(--forest); box-shadow: var(--shadow-sm); }
.primary:hover { background: var(--forest-deep); transform: translateY(-1px); box-shadow: var(--shadow-md); }
.secondary { background: var(--surface-strong); color: var(--forest); border: 1px solid color-mix(in oklch, var(--forest) 35%, var(--line)); }
.secondary:hover { background: var(--forest-wash); transform: translateY(-1px); }
.ghost { background: transparent; color: var(--ink-soft); border: 1px solid var(--line); }
.ghost:hover { background: var(--surface-muted); }
.divider { display: flex; align-items: center; gap: 12px; margin: 16px 0; color: var(--muted); font-size: 0.86rem; }
.divider::before, .divider::after { content: ""; flex: 1; height: 1px; background: var(--line); }
.stack { display: grid; gap: 12px; margin-top: 12px; }
.fine { font-size: 0.86rem; color: var(--muted); margin-top: 16px; }
code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.92em; overflow-wrap: anywhere; background: var(--forest-wash); padding: 2px 6px; border-radius: 8px; }
@media (max-width: 560px) {
  body { padding: 16px 16px 32px; }
  main { padding: 22px 18px; border-radius: 24px; }
  .scope { grid-template-columns: 1fr; }
}
@media (prefers-reduced-motion: reduce) {
  * { transition: none !important; }
  button:hover { transform: none !important; }
}
`;

const BRAND_MARK = `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4.5" width="18" height="16" rx="3.5"/><path d="M3 9.5h18M8 2.8v3.4M16 2.8v3.4"/><path class="accent" d="M8 14h3M8 17h6"/></svg>`;

function layout({ title, body }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex, nofollow">
<title>${escapeHtml(title)}</title>
<style>${STYLES}</style>
</head>
<body>
<main>
<div class="brand">${BRAND_MARK}<span class="label">Chess Grande Timesheet</span></div>
${body}
</main>
</body>
</html>`;
}

// Consent and sign-in page.
// options:
//   clientName          self-declared client name (from registration)
//   redirectHost        host the authorization will be sent to
//   redirectIsLoopback  true for http://localhost / 127.0.0.1 redirects
//   csrfToken           pending-auth CSRF token for the hidden form fields
//   email               email to prefill after a failed attempt
//   error               message to show (already user-safe)
//   googleEnabled       show the Google button (default true)
export function renderConsentPage({
  clientName,
  redirectHost,
  redirectIsLoopback = false,
  csrfToken,
  email = "",
  error = "",
  googleEnabled = true,
} = {}) {
  const name = cleanDisplayText(clientName) || "An unnamed app";
  const host = cleanDisplayText(redirectHost, 120) || "an unknown address";
  const csrf = escapeHtml(csrfToken);

  const loopbackWarning = redirectIsLoopback
    ? `<div class="panel warning" role="note">
  <p><strong>This sends access to a program on this computer.</strong></p>
  <p>Any program on this computer could be the one listening. Continue only if you just started connecting from an app you trust, such as a desktop AI app.</p>
</div>`
    : "";

  const errorBanner = error ? `<div class="alert" role="alert">${escapeHtml(error)}</div>` : "";

  const googleForm = googleEnabled
    ? `<div class="divider">or</div>
<form method="post" action="/login/google">
  <input type="hidden" name="csrf" value="${csrf}">
  <button class="secondary" type="submit">Continue with Google and allow</button>
</form>`
    : "";

  const body = `<h1>Allow ${escapeHtml(name)} to work with your timesheet drafts?</h1>
<p class="lead">An app wants to connect to your Chess Grande Timesheet account. Sign in below only if you want it to.</p>

<div class="panel">
  <dl class="facts">
    <div><dt>App asking</dt><dd>${escapeHtml(name)}<span class="note">This name was supplied by the app itself and has not been checked.</span></dd></div>
    <div><dt>Access will be sent to</dt><dd>${escapeHtml(host)}</dd></div>
  </dl>
</div>
${loopbackWarning}
<div class="scope">
  <section class="can">
    <h2>It will be able to</h2>
    <ul>
      <li>See your email address</li>
      <li>Read your own timesheet entries</li>
      <li>Add, change and delete your own <strong>draft</strong> entries (ones you have not submitted)</li>
      <li>Read your Quick Add templates</li>
    </ul>
  </section>
  <section class="cannot">
    <h2>It will not be able to</h2>
    <ul>
      <li>Submit your timesheet or mark anything as paid</li>
      <li>See pay settings, your profile or bank details</li>
      <li>See or upload receipts</li>
      <li>See or change anyone else's entries, even if you are a manager</li>
    </ul>
  </section>
</div>

<p class="fine">Only continue if you started connecting this app yourself just now. Nothing is paid until you submit it yourself in the timesheet web app, so check new drafts there before you submit.</p>

${errorBanner}
<form method="post" action="/login">
  <input type="hidden" name="csrf" value="${csrf}">
  <div class="field">
    <label for="email">Email</label>
    <input id="email" name="email" type="email" autocomplete="username" required maxlength="254" value="${escapeHtml(email)}">
  </div>
  <div class="field">
    <label for="password">Password</label>
    <input id="password" name="password" type="password" autocomplete="current-password" required maxlength="1024">
  </div>
  <button class="primary" type="submit">Sign in and allow</button>
</form>
${googleForm}
<div class="stack">
  <form method="post" action="/login">
    <input type="hidden" name="csrf" value="${csrf}">
    <input type="hidden" name="decision" value="cancel">
    <button class="ghost" type="submit">Cancel, don't connect</button>
  </form>
</div>`;

  return layout({ title: `Allow ${name}? · Chess Grande Timesheet`, body });
}

export function renderErrorPage({
  title = "This sign-in can't continue",
  message = "Something went wrong. Go back to your app and start connecting again.",
} = {}) {
  const body = `<h1>${escapeHtml(title)}</h1>
<p class="lead">${escapeHtml(message)}</p>
<p class="fine">You can close this tab. Your timesheet has not been changed.</p>`;
  return layout({ title: `${title} · Chess Grande Timesheet`, body });
}

export function renderLandingPage({ mcpUrl = "" } = {}) {
  const body = `<h1>Timesheet connector for AI apps</h1>
<p class="lead">This service lets a Chess Grande staff member's AI app read and edit that person's own draft timesheet entries, after they sign in and allow it.</p>
${mcpUrl ? `<div class="panel"><dl class="facts"><div><dt>Connector address</dt><dd><code>${escapeHtml(mcpUrl)}</code></dd></div></dl></div>` : ""}
<p class="fine">Submitting timesheets, receipts and pay are handled only in the Chess Grande Timesheet web app.</p>`;
  return layout({ title: "Timesheet connector · Chess Grande Timesheet", body });
}
