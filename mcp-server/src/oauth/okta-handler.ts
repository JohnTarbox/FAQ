/**
 * OAuth defaultHandler for workers-oauth-provider. Bridges claude.ai's OAuth
 * dance to Okta:
 *
 *   GET /            — server info (claude.ai probes this)
 *   GET /authorize   — parse + validate the provider's auth request (S256 PKCE
 *                      required), then show the consent page — or, if this
 *                      browser already approved this client + redirect URI,
 *                      go straight to Okta
 *   POST /authorize  — the consent form: CSRF-checked approve/deny. Approve
 *                      redirects to Okta; deny returns access_denied
 *   GET /callback    — check the Okta state belongs to this browser, exchange
 *                      the Okta code, verify the id_token, then
 *                      completeAuthorization() back to the client with props
 *
 * Registration is open (claude.ai's connector registers itself), so the
 * consent step is what stops a link to /authorize from silently handing a
 * signed-in user's grant to a client someone else registered (OPE-2036).
 *
 * The provider itself serves /token, /register and the /.well-known discovery
 * documents; those never reach this handler.
 */
import { Hono, type Context } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { verifyIdToken } from "../../../src/services/jwks.service";
import { buildOktaAuthUrl, exchangeOktaCode, type OktaConfig } from "./okta";
import {
  CSRF_COOKIE,
  CONSENT_SESSION_COOKIE,
  OKTA_STATE_COOKIE,
  PENDING_TTL,
  APPROVAL_TTL,
  consentPageHeaders,
  isApproved,
  pkceError,
  randomToken,
  rememberApproval,
  renderConsentPage,
  safeEqual,
  savePendingConsent,
  takePendingConsent,
  type AuthRequestLike,
} from "./consent";
import { resolveRole } from "../auth";
import type { Env, UserProps } from "../env";

type HandlerEnv = Env & { OAUTH_PROVIDER: OAuthHelpers };
type Ctx = Context<{ Bindings: HandlerEnv }>;
type AuthRequest = Awaited<ReturnType<OAuthHelpers["parseAuthRequest"]>>;

const app = new Hono<{ Bindings: HandlerEnv }>();

function oktaConfig(env: HandlerEnv, request: Request): OktaConfig {
  return {
    domain: env.OKTA_DOMAIN,
    clientId: env.OKTA_CLIENT_ID,
    clientSecret: env.OKTA_CLIENT_SECRET,
    redirectUri: new URL("/callback", request.url).toString(),
  };
}

const COOKIE_BASE = { path: "/", secure: true, httpOnly: true } as const;

/** Start the Okta login, binding its state to this browser for /callback. */
async function redirectToOkta(c: Ctx, oauthReqInfo: AuthRequest): Promise<Response> {
  const { url, state } = await buildOktaAuthUrl(c.env.OAUTH_KV, oktaConfig(c.env, c.req.raw), oauthReqInfo);
  // Lax, not Strict: Okta's redirect back to /callback is a cross-site
  // top-level GET navigation, which Lax cookies are sent on.
  setCookie(c, OKTA_STATE_COOKIE, state, { ...COOKIE_BASE, sameSite: "Lax", maxAge: PENDING_TTL });
  return c.redirect(url, 302);
}

/** Send the user back to the client with an OAuth error (used for Deny). */
function redirectWithError(c: Ctx, req: AuthRequestLike, error: string): Response {
  const target = new URL(req.redirectUri);
  target.searchParams.set("error", error);
  if (req.state) target.searchParams.set("state", req.state);
  return c.redirect(target.toString(), 302);
}

// Server info — claude.ai probes the root before starting OAuth.
app.get("/", (c) =>
  c.json({ name: "APRS FAQ & Glossary", version: "1.0.0", description: "FAQ/Glossary MCP server" })
);

// Step 1: validate the request, then ask the user to approve the client.
app.get("/authorize", async (c) => {
  let oauthReqInfo: AuthRequest;
  try {
    // Rejects unknown clients, unregistered redirect URIs and (with
    // allowPlainPKCE: false) code_challenge_method=plain or a missing method.
    oauthReqInfo = await c.env.OAUTH_PROVIDER.parseAuthRequest(c.req.raw);
  } catch (err) {
    return c.text(`Invalid authorization request: ${err instanceof Error ? err.message : "bad request"}`, 400);
  }
  if (!oauthReqInfo.clientId || !oauthReqInfo.redirectUri) {
    return c.text("Invalid authorization request", 400);
  }
  const pkce = pkceError(oauthReqInfo);
  if (pkce) return c.text(`Invalid authorization request: ${pkce}`, 400);

  const client = await c.env.OAUTH_PROVIDER.lookupClient(oauthReqInfo.clientId);
  if (!client) return c.text("Invalid authorization request: unknown client", 400);

  // Already approved in this browser for this exact client + redirect URI.
  const session = getCookie(c, CONSENT_SESSION_COOKIE);
  if (await isApproved(c.env.OAUTH_KV, session, oauthReqInfo.clientId, oauthReqInfo.redirectUri)) {
    return redirectToOkta(c, oauthReqInfo);
  }

  const csrf = randomToken();
  const consentId = await savePendingConsent(c.env.OAUTH_KV, { csrf, oauthReqInfo });
  // Strict: the approval POST is a same-origin form submit, so a cross-site
  // POST never carries this cookie.
  setCookie(c, CSRF_COOKIE, csrf, { ...COOKIE_BASE, sameSite: "Strict", maxAge: PENDING_TTL });
  const html = renderConsentPage({
    clientName: client.clientName,
    clientId: oauthReqInfo.clientId,
    redirectUri: oauthReqInfo.redirectUri,
    consentId,
    csrf,
  });
  return c.body(html, 200, consentPageHeaders(`https://${c.env.OKTA_DOMAIN}`));
});

// Step 2: the consent form. Only a same-origin POST carrying the CSRF token
// minted for this page (in both the form and the cookie) may continue.
app.post("/authorize", async (c) => {
  const origin = c.req.header("Origin");
  if (origin && origin !== new URL(c.req.url).origin) {
    return c.text("Cross-site approval refused", 403);
  }
  let form: FormData;
  try {
    form = await c.req.raw.formData();
  } catch {
    return c.text("Invalid approval form", 400);
  }
  const consentId = String(form.get("consent_id") ?? "");
  const formCsrf = String(form.get("csrf_token") ?? "");
  const action = String(form.get("action") ?? "");

  const pending = await takePendingConsent(c.env.OAUTH_KV, consentId);
  if (!pending) return c.text("This approval page has expired. Start the connection again.", 400);

  const cookieCsrf = getCookie(c, CSRF_COOKIE);
  deleteCookie(c, CSRF_COOKIE, { path: "/", secure: true });
  if (!safeEqual(formCsrf, pending.csrf) || !safeEqual(cookieCsrf, pending.csrf)) {
    return c.text("Approval could not be verified (CSRF check failed). Start the connection again.", 403);
  }

  const req = pending.oauthReqInfo as AuthRequest;
  if (action !== "approve") return redirectWithError(c, req, "access_denied");

  let session = getCookie(c, CONSENT_SESSION_COOKIE);
  if (!session || !/^[0-9a-f]{64}$/.test(session)) session = randomToken();
  await rememberApproval(c.env.OAUTH_KV, session, req.clientId, req.redirectUri);
  setCookie(c, CONSENT_SESSION_COOKIE, session, { ...COOKIE_BASE, sameSite: "Lax", maxAge: APPROVAL_TTL });

  return redirectToOkta(c, req);
});

// Okta redirects here after login. Verify identity, then hand a fresh
// authorization code back to claude.ai via completeAuthorization().
app.get("/callback", async (c) => {
  const code = c.req.query("code");
  const state = c.req.query("state");
  const oktaError = c.req.query("error");
  if (oktaError) {
    return c.text(`Okta returned an error: ${oktaError} ${c.req.query("error_description") ?? ""}`, 400);
  }
  if (!code || !state) {
    return c.text("Missing code or state from Okta", 400);
  }
  // The state must be the one this browser started after approving consent.
  // Without this, someone could approve their own client, then send a victim
  // the resulting Okta link and skip the victim's consent entirely.
  const browserState = getCookie(c, OKTA_STATE_COOKIE);
  deleteCookie(c, OKTA_STATE_COOKIE, { path: "/", secure: true });
  if (!safeEqual(browserState, state)) {
    return c.text("This sign-in was not started in this browser. Start the connection again.", 400);
  }

  let tokens: { id_token: string };
  let oauthReqInfo: unknown;
  try {
    const result = await exchangeOktaCode(c.env.OAUTH_KV, oktaConfig(c.env, c.req.raw), code, state);
    tokens = result.tokens;
    oauthReqInfo = result.oauthReqInfo;
  } catch (err) {
    return c.text(
      `Sign-in failed: ${err instanceof Error ? err.message : "token exchange error"}`,
      400
    );
  }

  let payload;
  try {
    payload = await verifyIdToken(c.env.OAUTH_KV, tokens.id_token, c.env.OKTA_CLIENT_ID, c.env.OKTA_DOMAIN);
  } catch (err) {
    return c.text(`Could not verify your identity: ${err instanceof Error ? err.message : "invalid token"}`, 400);
  }

  const groups = Array.isArray(payload.groups) ? payload.groups : [];
  const props: UserProps = {
    email: payload.email,
    role: resolveRole(groups),
    groups,
  };

  const { redirectTo } = await c.env.OAUTH_PROVIDER.completeAuthorization({
    request: oauthReqInfo as Parameters<OAuthHelpers["completeAuthorization"]>[0]["request"],
    userId: payload.email,
    scope: (oauthReqInfo as { scope?: string[] }).scope ?? [],
    props,
    metadata: {},
  });

  return c.redirect(redirectTo, 302);
});

export { app as OktaHandler };
