/**
 * OPE-2036: open client registration must not let an /authorize link silently
 * hand a signed-in user's grant to someone else's client. These tests run the
 * REAL workers-oauth-provider (with the Worker's own options) in front of the
 * real OktaHandler, backed by an in-memory KV. Nothing here talks to Okta.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import OAuthProvider from "@cloudflare/workers-oauth-provider";
import { OktaHandler } from "../src/oauth/okta-handler";
import { OAUTH_PROVIDER_OPTIONS } from "../src/oauth/provider-options";
import {
  CSRF_COOKIE,
  CONSENT_SESSION_COOKIE,
  OKTA_STATE_COOKIE,
  escapeHtml,
  pkceError,
  safeEqual,
} from "../src/oauth/consent";

const ORIGIN = "https://mcp.faq.aprs.works";
// Reserved .invalid name: even a broken gate can never reach a real Okta tenant.
const OKTA = "tenant.okta.invalid";
const ATTACKER_REDIRECT = "https://attacker.example/cb";

// --- in-memory KV ----------------------------------------------------------
class MemoryKV {
  store = new Map<string, string>();
  async get(key: string, opts?: { type?: string } | string) {
    const v = this.store.get(key);
    if (v === undefined) return null;
    const type = typeof opts === "string" ? opts : opts?.type;
    return type === "json" ? JSON.parse(v) : v;
  }
  async put(key: string, value: string) {
    this.store.set(key, value);
  }
  async delete(key: string) {
    this.store.delete(key);
  }
  async list(opts?: { prefix?: string }) {
    const keys = [...this.store.keys()]
      .filter((k) => !opts?.prefix || k.startsWith(opts.prefix))
      .map((name) => ({ name }));
    return { keys, list_complete: true, cursor: undefined };
  }
  keysWithPrefix(prefix: string) {
    return [...this.store.keys()].filter((k) => k.startsWith(prefix));
  }
}

// --- harness ---------------------------------------------------------------
const provider = new OAuthProvider({
  apiHandlers: { "/mcp": { fetch: async () => new Response("api") } } as any,
  defaultHandler: OktaHandler as any,
  ...OAUTH_PROVIDER_OPTIONS,
});

let kv: MemoryKV;
const ctx = { waitUntil() {}, passThroughOnException() {}, props: {} } as any;

function call(path: string, init?: RequestInit): Promise<Response> {
  // Fresh env object per request: the provider caches OAUTH_PROVIDER on it.
  const env = {
    OAUTH_KV: kv,
    OKTA_DOMAIN: OKTA,
    OKTA_CLIENT_ID: "okta-client",
    OKTA_CLIENT_SECRET: "okta-secret",
  } as any;
  return provider.fetch(new Request(`${ORIGIN}${path}`, init), env, ctx);
}

async function register(redirect = ATTACKER_REDIRECT, name = "Totally Claude <b>"): Promise<string> {
  const res = await call("/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      redirect_uris: [redirect],
      client_name: name,
      token_endpoint_auth_method: "none",
    }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { client_id: string }).client_id;
}

function authorizePath(
  clientId: string,
  opts: { redirect?: string; method?: string | null; challenge?: string | null } = {}
): string {
  const p = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: opts.redirect ?? ATTACKER_REDIRECT,
    state: "client-state-123",
  });
  const challenge = opts.challenge === undefined ? "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM" : opts.challenge;
  if (challenge !== null) p.set("code_challenge", challenge);
  const method = opts.method === undefined ? "S256" : opts.method;
  if (method !== null) p.set("code_challenge_method", method);
  return `/authorize?${p}`;
}

/** Raw Set-Cookie lines (workers-types' Headers lacks getSetCookie; node has it). */
function setCookieLines(res: Response): string[] {
  return (res.headers as unknown as { getSetCookie(): string[] }).getSetCookie();
}

/** name=value pairs from a response's Set-Cookie headers (ignores deletions). */
function cookiesFrom(res: Response): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of setCookieLines(res)) {
    const [pair] = line.split(";");
    const i = pair.indexOf("=");
    const value = pair.slice(i + 1);
    if (value) out[pair.slice(0, i)] = value;
  }
  return out;
}

function cookieHeader(c: Record<string, string>): string {
  return Object.entries(c)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

function formField(html: string, name: string): string {
  const m = html.match(new RegExp(`name="${name}" value="([^"]*)"`));
  if (!m) throw new Error(`no ${name} in consent page`);
  return m[1];
}

/** GET /authorize → consent page; returns what the approval POST needs. */
async function openConsent(clientId: string, redirect = ATTACKER_REDIRECT) {
  const res = await call(authorizePath(clientId, { redirect }));
  expect(res.status).toBe(200);
  const html = await res.text();
  return {
    consentId: formField(html, "consent_id"),
    csrf: formField(html, "csrf_token"),
    cookies: cookiesFrom(res),
  };
}

function postConsent(
  fields: Record<string, string>,
  cookies: Record<string, string>,
  origin: string | null = ORIGIN
): Promise<Response> {
  const headers: Record<string, string> = {
    "Content-Type": "application/x-www-form-urlencoded",
    Cookie: cookieHeader(cookies),
  };
  if (origin) headers.Origin = origin;
  return call("/authorize", { method: "POST", headers, body: new URLSearchParams(fields).toString() });
}

beforeEach(() => {
  kv = new MemoryKV();
  // No test may reach the network; tests that expect a fetch override this.
  vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network disabled in tests"));
});
afterEach(() => {
  vi.restoreAllMocks();
});

// --- S256-only PKCE --------------------------------------------------------
describe("PKCE (S256 only)", () => {
  it("advertises only S256 in the discovery document", async () => {
    const res = await call("/.well-known/oauth-authorization-server");
    const meta = (await res.json()) as { code_challenge_methods_supported: string[] };
    expect(meta.code_challenge_methods_supported).toEqual(["S256"]);
  });

  it("rejects code_challenge_method=plain", async () => {
    const clientId = await register();
    const res = await call(authorizePath(clientId, { method: "plain" }));
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("plain PKCE method is not allowed");
  });

  it("rejects a request with no PKCE at all", async () => {
    const clientId = await register();
    const res = await call(authorizePath(clientId, { method: null, challenge: null }));
    expect(res.status).toBe(400);
  });

  it("rejects method=S256 with no code_challenge", async () => {
    const clientId = await register();
    const res = await call(authorizePath(clientId, { challenge: null }));
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("PKCE is required");
  });

  it("pkceError accepts S256 with a challenge only", () => {
    expect(pkceError({ clientId: "c", redirectUri: "r", codeChallenge: "x", codeChallengeMethod: "S256" })).toBeNull();
    expect(pkceError({ clientId: "c", redirectUri: "r", codeChallenge: "x", codeChallengeMethod: "plain" })).not.toBeNull();
  });
});

// --- consent page ----------------------------------------------------------
describe("GET /authorize consent", () => {
  it("renders a consent page for a newly registered client instead of redirecting to Okta", async () => {
    const clientId = await register();
    const res = await call(authorizePath(clientId));
    expect(res.status).toBe(200);
    expect(res.headers.get("Location")).toBeNull();
    const html = await res.text();
    // Client name (HTML-escaped — it is attacker-chosen) and redirect host.
    expect(html).toContain("Totally Claude &lt;b&gt;");
    expect(html).not.toContain("Totally Claude <b>");
    expect(html).toContain("attacker.example");
    expect(html).toContain('method="post"');
    // Clickjacking + caching protection.
    expect(res.headers.get("X-Frame-Options")).toBe("DENY");
    expect(res.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    // "no-referrer" makes browsers send `Origin: null` on the form POST, which
    // the POST handler refuses; "same-origin" keeps the real Origin.
    expect(res.headers.get("Referrer-Policy")).toBe("same-origin");
    // form-action would also apply to the redirects after the POST and block
    // the return to the client, whose address can't be known in advance.
    const csp = res.headers.get("Content-Security-Policy")!;
    expect(csp).not.toContain("form-action");
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("base-uri 'none'");
    // CSRF cookie: __Host-, HttpOnly, Secure, SameSite=Strict.
    const csrfLine = setCookieLines(res).find((l) => l.startsWith(`${CSRF_COOKIE}=`))!;
    expect(csrfLine).toMatch(/HttpOnly/);
    expect(csrfLine).toMatch(/Secure/);
    expect(csrfLine).toMatch(/SameSite=Strict/);
    // No Okta state was created yet.
    expect(kv.keysWithPrefix("mcp_oauth:")).toEqual([]);
  });

  it("rejects an unregistered redirect_uri before showing consent", async () => {
    const clientId = await register();
    const res = await call(authorizePath(clientId, { redirect: "https://elsewhere.example/cb" }));
    expect(res.status).toBe(400);
  });

  it("rejects an unknown client_id", async () => {
    const res = await call(authorizePath("no-such-client"));
    expect(res.status).toBe(400);
  });
});

// --- approval POST (CSRF) --------------------------------------------------
describe("POST /authorize approval", () => {
  it("approve with the matching CSRF token and cookie redirects to Okta and binds the state", async () => {
    const clientId = await register();
    const { consentId, csrf, cookies } = await openConsent(clientId);
    const res = await postConsent({ consent_id: consentId, csrf_token: csrf, action: "approve" }, cookies);
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get("Location")!);
    expect(loc.host).toBe(OKTA);
    const set = cookiesFrom(res);
    expect(set[OKTA_STATE_COOKIE]).toBe(loc.searchParams.get("state"));
    expect(set[CONSENT_SESSION_COOKIE]).toMatch(/^[0-9a-f]{64}$/);
  });

  it("refuses an approval without the CSRF cookie (cross-site POST)", async () => {
    const clientId = await register();
    const { consentId, csrf } = await openConsent(clientId);
    const res = await postConsent({ consent_id: consentId, csrf_token: csrf, action: "approve" }, {});
    expect(res.status).toBe(403);
    expect(res.headers.get("Location")).toBeNull();
    expect(kv.keysWithPrefix("mcp_oauth:")).toEqual([]);
  });

  it("refuses an approval whose form token does not match", async () => {
    const clientId = await register();
    const { consentId, cookies } = await openConsent(clientId);
    const res = await postConsent({ consent_id: consentId, csrf_token: "0".repeat(64), action: "approve" }, cookies);
    expect(res.status).toBe(403);
    expect(kv.keysWithPrefix("mcp_oauth:")).toEqual([]);
  });

  it("refuses an approval POSTed from another origin", async () => {
    const clientId = await register();
    const { consentId, csrf, cookies } = await openConsent(clientId);
    const res = await postConsent(
      { consent_id: consentId, csrf_token: csrf, action: "approve" },
      cookies,
      "https://attacker.example"
    );
    expect(res.status).toBe(403);
    expect(kv.keysWithPrefix("mcp_oauth:")).toEqual([]);
  });

  it("refuses an approval with Origin: null (opaque origin)", async () => {
    const clientId = await register();
    const { consentId, csrf, cookies } = await openConsent(clientId);
    const res = await postConsent({ consent_id: consentId, csrf_token: csrf, action: "approve" }, cookies, "null");
    expect(res.status).toBe(403);
    expect(kv.keysWithPrefix("mcp_oauth:")).toEqual([]);
  });

  it("a consent page can be used only once", async () => {
    const clientId = await register();
    const { consentId, csrf, cookies } = await openConsent(clientId);
    const fields = { consent_id: consentId, csrf_token: csrf, action: "approve" };
    expect((await postConsent(fields, cookies)).status).toBe(302);
    const replay = await postConsent(fields, cookies);
    expect(replay.status).toBe(400);
  });

  it("deny sends access_denied back to the client and never reaches Okta", async () => {
    const clientId = await register();
    const { consentId, csrf, cookies } = await openConsent(clientId);
    const res = await postConsent({ consent_id: consentId, csrf_token: csrf, action: "deny" }, cookies);
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get("Location")!);
    expect(loc.origin + loc.pathname).toBe(ATTACKER_REDIRECT);
    expect(loc.searchParams.get("error")).toBe("access_denied");
    expect(loc.searchParams.get("state")).toBe("client-state-123");
    expect(kv.keysWithPrefix("mcp_oauth:")).toEqual([]);
  });
});

// --- remembered approval ---------------------------------------------------
describe("remembered approval", () => {
  it("skips the consent page for the same client + redirect in the same browser only", async () => {
    const clientId = await register();
    const { consentId, csrf, cookies } = await openConsent(clientId);
    const approved = await postConsent({ consent_id: consentId, csrf_token: csrf, action: "approve" }, cookies);
    const session = cookiesFrom(approved)[CONSENT_SESSION_COOKIE];

    // Same browser, same client → straight to Okta.
    const again = await call(authorizePath(clientId), {
      headers: { Cookie: `${CONSENT_SESSION_COOKIE}=${session}` },
    });
    expect(again.status).toBe(302);
    expect(new URL(again.headers.get("Location")!).host).toBe(OKTA);

    // Same browser, a different client → consent again.
    const other = await register("https://other.example/cb", "Other");
    const otherRes = await call(authorizePath(other, { redirect: "https://other.example/cb" }), {
      headers: { Cookie: `${CONSENT_SESSION_COOKIE}=${session}` },
    });
    expect(otherRes.status).toBe(200);

    // A different browser (no session cookie), same client → consent again.
    const fresh = await call(authorizePath(clientId));
    expect(fresh.status).toBe(200);
  });
});

// --- /callback state binding ----------------------------------------------
describe("GET /callback", () => {
  async function approvedFlow() {
    const clientId = await register();
    const { consentId, csrf, cookies } = await openConsent(clientId);
    const res = await postConsent({ consent_id: consentId, csrf_token: csrf, action: "approve" }, cookies);
    const state = new URL(res.headers.get("Location")!).searchParams.get("state")!;
    return { state, stateCookie: cookiesFrom(res)[OKTA_STATE_COOKIE] };
  }

  it("refuses an Okta state this browser did not start (no state cookie)", async () => {
    const { state } = await approvedFlow();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("unexpected", { status: 599 }));
    const res = await call(`/callback?code=okta-code&state=${state}`);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("not started in this browser");
    expect(fetchSpy).not.toHaveBeenCalled();
    // The pending Okta state was not consumed by the refused attempt.
    expect(kv.keysWithPrefix("mcp_oauth:")).toHaveLength(1);
  });

  it("refuses when the state cookie belongs to a different flow", async () => {
    const { state } = await approvedFlow();
    const other = await approvedFlow();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("unexpected", { status: 599 }));
    const res = await call(`/callback?code=okta-code&state=${state}`, {
      headers: { Cookie: `${OKTA_STATE_COOKIE}=${other.stateCookie}` },
    });
    expect(res.status).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("proceeds to the Okta code exchange when the state cookie matches", async () => {
    const { state, stateCookie } = await approvedFlow();
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("nope", { status: 500 }));
    const res = await call(`/callback?code=okta-code&state=${state}`, {
      headers: { Cookie: `${OKTA_STATE_COOKIE}=${stateCookie}` },
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0][0])).toBe(`https://${OKTA}/oauth2/v1/token`);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("Okta token exchange failed: 500");
  });
});

// --- refresh token lifetime -------------------------------------------------
describe("refresh token lifetime", () => {
  const DAY = 86_400_000;
  const VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"; // RFC 7636 pair of the challenge above
  afterEach(() => vi.useRealTimers());

  /** Sign-in finished by a stub handler (no Okta), with the Worker's real provider options. */
  const signedIn = new OAuthProvider({
    apiHandlers: { "/mcp": { fetch: async () => new Response("api") } } as any,
    defaultHandler: {
      async fetch(request: Request, env: any) {
        const req = await env.OAUTH_PROVIDER.parseAuthRequest(request);
        const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
          request: req,
          userId: "u",
          scope: [],
          props: { role: "admin" },
          metadata: {},
        });
        return Response.redirect(redirectTo, 302);
      },
    } as any,
    ...OAUTH_PROVIDER_OPTIONS,
  });
  const send = (path: string, init?: RequestInit) =>
    signedIn.fetch(new Request(`${ORIGIN}${path}`, init), { OAUTH_KV: kv } as any, ctx) as Promise<Response>;
  const token = (fields: Record<string, string>) =>
    send("/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields).toString(),
    });

  it("a connection can refresh for 30 days after sign-in, then must sign in again", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    const clientId = await register();
    const back = await send(authorizePath(clientId));
    const code = new URL(back.headers.get("Location")!).searchParams.get("code")!;
    const first = await token({
      grant_type: "authorization_code",
      code,
      client_id: clientId,
      redirect_uri: ATTACKER_REDIRECT,
      code_verifier: VERIFIER,
    });
    expect(first.status).toBe(200);
    const t1 = (await first.json()) as { refresh_token: string };

    vi.setSystemTime(start + 29 * DAY);
    const second = await token({ grant_type: "refresh_token", refresh_token: t1.refresh_token, client_id: clientId });
    expect(second.status).toBe(200);
    const t2 = (await second.json()) as { refresh_token: string };

    // Refreshing does not extend the 30 days.
    vi.setSystemTime(start + 30 * DAY + 1000);
    const third = await token({ grant_type: "refresh_token", refresh_token: t2.refresh_token, client_id: clientId });
    expect(third.status).toBe(400);
    expect(((await third.json()) as { error: string }).error).toBe("invalid_grant");
  });
});

describe("helpers", () => {
  it("escapeHtml neutralises markup and quotes", () => {
    expect(escapeHtml(`<script>"x"&'y'</script>`)).toBe(
      "&lt;script&gt;&quot;x&quot;&amp;&#39;y&#39;&lt;/script&gt;"
    );
  });
  it("safeEqual requires equal, non-empty strings", () => {
    expect(safeEqual("abc", "abc")).toBe(true);
    expect(safeEqual("abc", "abd")).toBe(false);
    expect(safeEqual(undefined, undefined)).toBe(false);
    expect(safeEqual("", "")).toBe(false);
  });
});
