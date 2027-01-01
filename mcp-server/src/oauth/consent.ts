/**
 * Consent gate for the MCP OAuth bridge (OPE-2036).
 *
 * Client registration (/register) is open so claude.ai's connector can
 * register itself. That means anyone can register a client with their own
 * redirect URI, so /authorize must never hand a signed-in Okta user's grant to
 * a client the user has not approved. This module holds the pieces the handler
 * uses to put an explicit, CSRF-protected approval step in front of Okta:
 *
 *   - S256-only PKCE check (plain and missing PKCE are refused)
 *   - a one-time pending-consent record in KV (the parsed auth request + the
 *     CSRF token minted for that page)
 *   - a per-browser "already approved" record, keyed by client_id AND
 *     redirect_uri, so a connection the user approved does not ask every time
 *   - the consent page HTML (client-supplied values are HTML-escaped)
 *
 * Kept free of Workers-only imports so it can be unit-tested under node.
 */

/** Cookie holding the CSRF token for the consent form currently shown. */
export const CSRF_COOKIE = "__Host-mcp_consent_csrf";
/** Random per-browser id under which approved clients are remembered in KV. */
export const CONSENT_SESSION_COOKIE = "__Host-mcp_consent";
/** The Okta `state` this browser started; /callback refuses any other state. */
export const OKTA_STATE_COOKIE = "__Host-mcp_okta_state";

const PENDING_PREFIX = "mcp_consent_pending:";
const APPROVED_PREFIX = "mcp_consent_ok:";

/** How long the consent page stays valid (matches the Okta state TTL). */
export const PENDING_TTL = 60 * 10;
/** How long an approval is remembered in this browser. */
export const APPROVAL_TTL = 60 * 60 * 24 * 30;

export interface AuthRequestLike {
  clientId: string;
  redirectUri: string;
  state?: string;
  codeChallenge?: string;
  codeChallengeMethod?: string;
}

export interface PendingConsent {
  csrf: string;
  oauthReqInfo: AuthRequestLike;
}

export function randomToken(bytes = 32): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Constant-time string comparison (both sides are our own hex tokens). */
export function safeEqual(a: string | undefined | null, b: string | undefined | null): boolean {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * S256 PKCE is required. The provider library already rejects
 * code_challenge_method=plain (allowPlainPKCE: false) and treats a missing
 * method as plain, but a request could still send method=S256 with no
 * challenge at all, so check both here. Returns an error message or null.
 */
export function pkceError(req: AuthRequestLike): string | null {
  if (!req.codeChallenge) return "PKCE is required: send a code_challenge with code_challenge_method=S256.";
  if (req.codeChallengeMethod !== "S256") return "Only the S256 PKCE method is allowed.";
  return null;
}

export async function savePendingConsent(kv: KVNamespace, pending: PendingConsent): Promise<string> {
  const id = randomToken(16);
  await kv.put(`${PENDING_PREFIX}${id}`, JSON.stringify(pending), { expirationTtl: PENDING_TTL });
  return id;
}

/** Reads and deletes a pending consent record (single use). */
export async function takePendingConsent(kv: KVNamespace, id: string): Promise<PendingConsent | null> {
  if (!/^[0-9a-f]{32}$/.test(id)) return null;
  const key = `${PENDING_PREFIX}${id}`;
  const raw = await kv.get(key);
  if (!raw) return null;
  await kv.delete(key);
  return JSON.parse(raw) as PendingConsent;
}

async function approvalKey(sessionId: string, clientId: string, redirectUri: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${clientId}\n${redirectUri}`)
  );
  const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  return `${APPROVED_PREFIX}${sessionId}:${hex}`;
}

export async function isApproved(
  kv: KVNamespace,
  sessionId: string | undefined,
  clientId: string,
  redirectUri: string
): Promise<boolean> {
  if (!sessionId || !/^[0-9a-f]{64}$/.test(sessionId)) return false;
  return (await kv.get(await approvalKey(sessionId, clientId, redirectUri))) !== null;
}

export async function rememberApproval(
  kv: KVNamespace,
  sessionId: string,
  clientId: string,
  redirectUri: string
): Promise<void> {
  await kv.put(await approvalKey(sessionId, clientId, redirectUri), "1", { expirationTtl: APPROVAL_TTL });
}

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Host of the redirect URI, for display. Falls back to the raw value. */
export function redirectHost(redirectUri: string): string {
  try {
    return new URL(redirectUri).host || redirectUri;
  } catch {
    return redirectUri;
  }
}

/**
 * Security headers for the consent page.
 *  - No form-action: browsers apply it to every redirect after the POST, so it
 *    would block the final return to the client (any registered address). The
 *    page has no scripts and escapes client-supplied values, so its one form
 *    can only post to /authorize.
 *  - Referrer-Policy same-origin, not no-referrer: under no-referrer browsers
 *    send `Origin: null` on the form POST and the same-origin check refuses it.
 *    Nothing is sent to other sites either way.
 */
export function consentPageHeaders(): Record<string, string> {
  return {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
    "Referrer-Policy": "same-origin",
  };
}

export function renderConsentPage(opts: {
  clientName: string | undefined;
  clientId: string;
  redirectUri: string;
  consentId: string;
  csrf: string;
}): string {
  const name = escapeHtml(opts.clientName?.trim() || "An unnamed application");
  const host = escapeHtml(redirectHost(opts.redirectUri));
  const uri = escapeHtml(opts.redirectUri);
  const clientId = escapeHtml(opts.clientId);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Approve access to APRS FAQ &amp; Glossary</title>
<style>
  body { font-family: system-ui, sans-serif; max-width: 34rem; margin: 3rem auto; padding: 0 1rem; color: #1a1a1a; }
  .box { border: 1px solid #ccc; border-radius: 8px; padding: 1.25rem 1.5rem; }
  .host { font-family: ui-monospace, monospace; font-weight: bold; word-break: break-all; }
  .muted { color: #555; font-size: 0.9rem; word-break: break-all; }
  .warn { background: #fff4e5; border-left: 4px solid #e68a00; padding: 0.6rem 0.8rem; }
  button { font-size: 1rem; padding: 0.55rem 1.2rem; margin-right: 0.6rem; border-radius: 6px; cursor: pointer; }
  button[value=approve] { background: #1f5fbf; color: #fff; border: 1px solid #1f5fbf; }
  button[value=deny] { background: #fff; border: 1px solid #999; }
</style>
</head>
<body>
<div class="box">
  <h1>Approve access?</h1>
  <p><strong>${name}</strong> wants to use the APRS FAQ &amp; Glossary as you. After you sign in with Okta,
  it will be able to read and <strong>change</strong> FAQ and glossary content under your name.</p>
  <p>You will be sent back to:<br><span class="host">${host}</span></p>
  <p class="muted">Full return address: ${uri}<br>Client ID: ${clientId}</p>
  <p class="warn">The application chose its own name. Approve only if you just started connecting this
  application yourself (for example, adding the connector in Claude) and you recognise the address above.
  If you did not, click Deny.</p>
  <form method="post" action="/authorize">
    <input type="hidden" name="consent_id" value="${escapeHtml(opts.consentId)}">
    <input type="hidden" name="csrf_token" value="${escapeHtml(opts.csrf)}">
    <button type="submit" name="action" value="approve">Approve</button>
    <button type="submit" name="action" value="deny">Deny</button>
  </form>
</div>
</body>
</html>`;
}
