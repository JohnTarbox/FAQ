/**
 * Web hardening for the main Worker (OPE-2037): security response headers,
 * the cross-site write guard for /api/admin/*, per-IP rate limiting, and the
 * post-sign-in redirect check.
 */
import { createMiddleware } from 'hono/factory';
import type { AppEnv } from '../index';

// ============================================================
// Security headers + Content-Security-Policy
// ============================================================

/**
 * The page policy. It covers the public pages and the admin SPA alike; the two
 * need the same sources (see the OPE-2037 report for the inventory):
 *  - script-src 'self': the only scripts are same-origin files (the admin's
 *    Vite bundle and /glossary/widget.js). There are no inline scripts, so no
 *    nonce or hash is needed. JSON-LD blocks are data, not script, and CSP
 *    does not apply to them.
 *  - style-src 'unsafe-inline': the pages use <style> blocks and style=""
 *    attributes, the glossary widget and the Tiptap editor inject <style>
 *    elements at run time. Plus the Google Fonts stylesheet.
 *  - img-src https: data: blob: FAQ answers and suggestion previews can show
 *    images from other sites; the admin previews uploads as blob:/data: URLs.
 *  - form-action: the search forms post to this site; sign-out posts to
 *    /auth/logout, which redirects to Okta (browsers check form-action on that
 *    redirect, so the Okta host must be listed).
 */
export function buildPageCsp(oktaDomain: string | undefined): string {
  const formAction = ["'self'"];
  if (oktaDomain) formAction.push(`https://${oktaDomain}`);
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' data: https://fonts.gstatic.com",
    "img-src 'self' data: blob: https:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    `form-action ${formAction.join(' ')}`,
    "frame-ancestors 'none'",
  ].join('; ');
}

/**
 * Always enforced, even while the page policy is report-only: these directives
 * can't break a page (nothing embeds this site, uses <object>/<embed>, or sets
 * <base>), and frame-ancestors is ignored in a Report-Only header.
 */
export const ALWAYS_ENFORCED_CSP = "frame-ancestors 'none'; base-uri 'self'; object-src 'none'";

/**
 * Uploaded images are served from R2 under /images/*. An uploaded SVG opened
 * directly would otherwise run any script inside it on this origin.
 */
export const IMAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

/** Copy a response so its headers can be changed (fetched responses are immutable). */
function mutable(res: Response): Response {
  return new Response(res.body, res);
}

export const securityHeaders = createMiddleware<AppEnv>(async (c, next) => {
  await next();

  // WebSocket upgrades can't be re-wrapped; this Worker doesn't use them, but
  // don't break one if it ever appears.
  if (c.res.status === 101) return;

  const res = mutable(c.res);
  const h = res.headers;

  // Browsers ignore HSTS on plain-http responses (local dev), so it's safe to always send.
  h.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  h.set('X-Content-Type-Options', 'nosniff');
  h.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  h.set('X-Frame-Options', 'DENY');

  if (c.req.path.startsWith('/images/')) {
    h.set('Content-Security-Policy', IMAGE_CSP);
  } else {
    const policy = buildPageCsp(c.env.OKTA_DOMAIN);
    if (c.env.CSP_MODE === 'enforce') {
      h.set('Content-Security-Policy', policy);
    } else {
      // Report-only first (approved plan): browsers log violations in the
      // console without blocking anything. Flip CSP_MODE to "enforce" later.
      h.set('Content-Security-Policy', ALWAYS_ENFORCED_CSP);
      h.set('Content-Security-Policy-Report-Only', policy);
    }
  }

  c.res = res;
});

// ============================================================
// Cross-site write guard for /api/admin/*
// ============================================================

const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** Admin routes that take a file upload (multipart/form-data) instead of JSON. */
const MULTIPART_PATHS = new Set(['/api/admin/images/upload']);

function mediaType(contentType: string | undefined): string {
  return (contentType || '').split(';')[0].trim().toLowerCase();
}

/**
 * Whether the request carries a body, judged from its headers. `request.body`
 * can't be used: for a POST with no body browsers send Content-Length: 0, and
 * workerd exposes that as a non-null, empty stream.
 */
function announcesBody(headers: Headers): boolean {
  if (headers.has('Content-Type') || headers.has('Transfer-Encoding')) return true;
  const length = headers.get('Content-Length');
  return length !== null && length.trim() !== '0';
}

/**
 * Rejects state-changing admin calls that come from another site. The session
 * cookie alone can't tell a real admin click from a forged request, so:
 *  1. Origin (or, when a browser leaves it out, Sec-Fetch-Site) must be this
 *     site. Browsers always send one of them on a cross-site POST/PUT/DELETE;
 *     a request with neither is not from a browser and carries no cookie
 *     the user didn't choose to send.
 *  2. A body must be application/json (or multipart/form-data on the upload
 *     route). A cross-site <form> can only send urlencoded, multipart or
 *     text/plain, and a cross-site fetch() with JSON needs a CORS preflight,
 *     which the admin API no longer answers.
 */
export const adminWriteGuard = createMiddleware<AppEnv>(async (c, next) => {
  if (!UNSAFE_METHODS.has(c.req.method)) return next();

  const expectedOrigin = new URL(c.req.url).origin;
  const origin = c.req.header('Origin');
  if (origin !== undefined) {
    if (origin !== expectedOrigin) {
      return c.json({ error: 'Cross-site request rejected' }, 403);
    }
  } else {
    const site = c.req.header('Sec-Fetch-Site');
    if (site !== undefined && site !== 'same-origin') {
      return c.json({ error: 'Cross-site request rejected' }, 403);
    }
  }

  const type = mediaType(c.req.header('Content-Type'));
  if (announcesBody(c.req.raw.headers)) {
    const allowed = type === 'application/json'
      || (type === 'multipart/form-data' && MULTIPART_PATHS.has(c.req.path));
    if (!allowed) {
      return c.json({ error: 'Content-Type must be application/json' }, 415);
    }
  }

  return next();
});

// ============================================================
// Rate limiting (Workers Rate Limiting binding)
// ============================================================

/** Minimal shape of the Cloudflare rate-limit binding. */
export interface RateLimiter {
  limit(opts: { key: string }): Promise<{ success: boolean }>;
}

type LimiterName = 'AUTH_RATE_LIMITER' | 'SEARCH_RATE_LIMITER';

/**
 * Per-client-IP limit. A missing binding (local dev, tests) disables limiting
 * rather than failing requests.
 */
export function rateLimit(binding: LimiterName) {
  return createMiddleware<AppEnv>(async (c, next) => {
    const limiter = c.env[binding] as RateLimiter | undefined;
    if (!limiter) return next();
    const key = c.req.header('CF-Connecting-IP') || 'unknown';
    const { success } = await limiter.limit({ key });
    if (!success) {
      c.header('Retry-After', '60');
      return c.json({ error: 'Too many requests. Please wait a minute and try again.' }, 429);
    }
    return next();
  });
}

// ============================================================
// Input clamps and the post-sign-in redirect
// ============================================================

/** Parse an integer query value and clamp it to [min, max]; bad input → fallback. */
export function clampInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const n = Number(raw);
  if (raw === undefined || raw.trim() === '' || !Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

export const DEFAULT_AFTER_LOGIN = '/admin/';

/**
 * Only same-site paths are allowed after sign-in: it must start with a single
 * "/", and "//host" or "/\host" (which browsers treat as another site) are
 * refused. Anything else falls back to the admin home.
 */
export function safeRedirectPath(value: string | undefined | null): string {
  if (!value || typeof value !== 'string') return DEFAULT_AFTER_LOGIN;
  if (value.length > 2048) return DEFAULT_AFTER_LOGIN;
  if (!value.startsWith('/')) return DEFAULT_AFTER_LOGIN;
  if (value.startsWith('//') || value.startsWith('/\\')) return DEFAULT_AFTER_LOGIN;
  // Control characters (tabs/newlines are stripped by URL parsers, so "/\t/evil"
  // would become "//evil") and backslashes anywhere are refused outright.
  if (/[\u0000-\u001f\u007f\\]/.test(value)) return DEFAULT_AFTER_LOGIN;
  // Final check: resolving against a placeholder origin must stay on it.
  try {
    const base = 'https://same-site.invalid';
    if (new URL(value, base).origin !== base) return DEFAULT_AFTER_LOGIN;
  } catch {
    return DEFAULT_AFTER_LOGIN;
  }
  return value;
}
