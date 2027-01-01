/**
 * OPE-2037 web hardening, driven through the real Worker entry point:
 * security headers, CORS scope, the admin cross-site write guard, the
 * post-sign-in redirect, the __Host- session cookie, rate limits and the
 * search limit clamp.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { env, SELF, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import worker from '../../src/index';
import { createSession } from '../../src/services/session.service';
import { runMigrations, seedFaqData } from '../helpers/setup';
import type { Env } from '../../src/env';

const MOCK_AUTHOR = { 'X-Mock-User-Email': 'author@test.com', 'X-Mock-User-Role': 'admin' };

/** Call the Worker with env overrides (e.g. production mode, fake rate limiters). */
async function callWorker(url: string, init: RequestInit, overrides: Partial<Env>): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(url, init), { ...env, ...overrides } as Env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

const PROD: Partial<Env> = {
  ENVIRONMENT: 'production',
  OKTA_DOMAIN: 'example.okta.com',
  OKTA_CLIENT_ID: 'test-client',
  OKTA_CLIENT_SECRET: 'test-secret',
};

const denyAll = { limit: async () => ({ success: false }) } as unknown as RateLimit;

beforeAll(async () => {
  await runMigrations();
  await seedFaqData();
});

describe('security headers (OPE-2037)', () => {
  it('sends HSTS, nosniff, Referrer-Policy and X-Frame-Options on pages', async () => {
    const res = await SELF.fetch('http://localhost/');
    expect(res.headers.get('Strict-Transport-Security')).toBe('max-age=31536000; includeSubDomains');
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(res.headers.get('Referrer-Policy')).toBe('strict-origin-when-cross-origin');
    expect(res.headers.get('X-Frame-Options')).toBe('DENY');
  });

  it('enforces frame-ancestors and sends the page policy report-only by default', async () => {
    const res = await SELF.fetch('http://localhost/faq');
    expect(res.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'");
    const ro = res.headers.get('Content-Security-Policy-Report-Only') || '';
    expect(ro).toContain("script-src 'self'");
    expect(ro).toContain('https://fonts.googleapis.com');
    expect(ro).toContain('https://fonts.gstatic.com');
  });

  it('enforces the full page policy when CSP_MODE=enforce', async () => {
    const res = await callWorker('http://localhost/', {}, { CSP_MODE: 'enforce' });
    const csp = res.headers.get('Content-Security-Policy') || '';
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain('form-action');
    expect(res.headers.get('Content-Security-Policy-Report-Only')).toBeNull();
  });

  it('lists the Okta host in form-action so sign-out can redirect there', async () => {
    const res = await callWorker('http://localhost/', {}, { CSP_MODE: 'enforce', OKTA_DOMAIN: 'example.okta.com' });
    expect(res.headers.get('Content-Security-Policy')).toContain("form-action 'self' https://example.okta.com");
  });

  it('sends headers on the admin SPA routes and on JSON API responses', async () => {
    for (const path of ['/admin/', '/admin/faq/1', '/api/faq', '/api/admin/faq']) {
      const res = await SELF.fetch(`http://localhost${path}`);
      expect(res.headers.get('X-Frame-Options'), path).toBe('DENY');
      expect(res.headers.get('Content-Security-Policy'), path).toContain("frame-ancestors 'none'");
    }
  });

  it('sandboxes uploaded images so an SVG cannot run script on this origin', async () => {
    await env.IMAGES.put('images/test/evil.svg', '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', {
      httpMetadata: { contentType: 'image/svg+xml' },
    });
    const res = await SELF.fetch('http://localhost/images/test/evil.svg');
    expect(res.status).toBe(200);
    const csp = res.headers.get('Content-Security-Policy') || '';
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain('sandbox');
    await res.arrayBuffer();
  });
});

describe('CORS scope (OPE-2037)', () => {
  it('keeps Access-Control-Allow-Origin: * on the public read API', async () => {
    for (const path of ['/api/faq', '/api/faq/categories', '/api/glossary', '/api/glossary/terms-index']) {
      const res = await SELF.fetch(`http://localhost${path}`, { headers: { Origin: 'https://other.example' } });
      expect(res.headers.get('Access-Control-Allow-Origin'), path).toBe('*');
      await res.arrayBuffer();
    }
  });

  it('sends no CORS headers on the admin API, including preflights', async () => {
    const get = await SELF.fetch('http://localhost/api/admin/faq', {
      headers: { Origin: 'https://evil.example', ...MOCK_AUTHOR },
    });
    expect(get.headers.get('Access-Control-Allow-Origin')).toBeNull();
    await get.arrayBuffer();

    const preflight = await SELF.fetch('http://localhost/api/admin/faq', {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://evil.example',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type',
      },
    });
    expect(preflight.headers.get('Access-Control-Allow-Origin')).toBeNull();
    await preflight.arrayBuffer();
  });
});

describe('admin cross-site write guard (OPE-2037)', () => {
  const body = JSON.stringify({ question: 'Guard test?', answer: '<p>x</p>' });

  it('rejects a write whose Origin is another site', async () => {
    const res = await SELF.fetch('http://localhost/api/admin/faq', {
      method: 'POST',
      headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json', ...MOCK_AUTHOR },
      body,
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Cross-site request rejected' });
  });

  it('rejects Origin: null (sandboxed/opaque origins)', async () => {
    const res = await SELF.fetch('http://localhost/api/admin/faq', {
      method: 'POST',
      headers: { Origin: 'null', 'Content-Type': 'application/json', ...MOCK_AUTHOR },
      body,
    });
    expect(res.status).toBe(403);
    await res.arrayBuffer();
  });

  it('rejects a write with no Origin whose Sec-Fetch-Site is not same-origin', async () => {
    const res = await SELF.fetch('http://localhost/api/admin/faq', {
      method: 'POST',
      headers: { 'Sec-Fetch-Site': 'same-site', 'Content-Type': 'application/json', ...MOCK_AUTHOR },
      body,
    });
    expect(res.status).toBe(403);
    await res.arrayBuffer();
  });

  it('rejects text/plain and form-encoded bodies (what a cross-site <form> can send)', async () => {
    for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x']) {
      const res = await SELF.fetch('http://localhost/api/admin/faq', {
        method: 'POST',
        headers: { Origin: 'http://localhost', 'Content-Type': type, ...MOCK_AUTHOR },
        body,
      });
      expect(res.status, type).toBe(415);
      await res.arrayBuffer();
    }
  });

  it('rejects a body with no Content-Type', async () => {
    const res = await SELF.fetch('http://localhost/api/admin/faq', {
      method: 'POST',
      headers: { Origin: 'http://localhost', ...MOCK_AUTHOR },
      body: new Blob([body]).stream(),
      // @ts-expect-error duplex is required by some runtimes for stream bodies
      duplex: 'half',
    });
    expect(res.status).toBe(415);
    await res.arrayBuffer();
  });

  it('allows a same-origin JSON write', async () => {
    const res = await SELF.fetch('http://localhost/api/admin/faq', {
      method: 'POST',
      headers: { Origin: 'http://localhost', 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json; charset=utf-8', ...MOCK_AUTHOR },
      body: JSON.stringify({ question: 'Same-origin guard test?', answer: '<p>ok</p>', slug: 'guard-same-origin' }),
    });
    expect(res.status).toBe(201);
    await res.arrayBuffer();
  });

  it('allows multipart only on the image upload route', async () => {
    const form = new FormData();
    form.set('folder', 'faq');
    const res = await SELF.fetch('http://localhost/api/admin/images/upload', {
      method: 'POST',
      headers: { Origin: 'http://localhost', ...MOCK_AUTHOR },
      body: form,
    });
    // Past the guard: the route itself answers (no file → 400), not 415.
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'No file provided' });
  });

  /**
   * What a browser sends for fetch(url, { method: 'POST' }) with no body:
   * Content-Length: 0 and no Content-Type, which workerd exposes as a non-null,
   * empty body stream.
   */
  function bodyless(path: string, method: string, headers: Record<string, string> = {}) {
    const req = new Request(`http://localhost${path}`, {
      method,
      headers: { Origin: 'http://localhost', 'Sec-Fetch-Site': 'same-origin', 'Content-Length': '0', ...MOCK_AUTHOR, ...headers },
      body: new Uint8Array(0),
    });
    expect(req.body).not.toBeNull();
    expect(req.headers.get('Content-Type')).toBeNull();
    return callWorker(req.url, req, {});
  }

  it('allows the admin buttons that POST with no body (Content-Length: 0)', async () => {
    const read = await bodyless('/api/admin/notifications/read-all', 'POST');
    expect(read.status).toBe(200);
    await read.arrayBuffer();
    // Reaches the route, which answers 400 "Version not found", not 415.
    const submit = await bodyless('/api/admin/faq/version/999999/submit', 'POST');
    expect(await submit.json()).toEqual({ error: 'Version not found' });
    const approve = await bodyless('/api/admin/faq/version/999999/approve', 'POST');
    expect(await approve.json()).toEqual({ error: 'Version not found' });
  });

  it('allows a DELETE with no body (Content-Length: 0)', async () => {
    const res = await bodyless('/api/admin/tags/999999', 'DELETE');
    expect(res.status).toBe(200);
    await res.arrayBuffer();
  });

  it('still refuses a body-less write from another site', async () => {
    for (const method of ['POST', 'DELETE']) {
      const res = await bodyless('/api/admin/notifications/read-all', method, { Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' });
      expect(res.status, method).toBe(403);
      await res.arrayBuffer();
    }
  });

  it('refuses a cross-site form post, by Origin and, without one, by Sec-Fetch-Site', async () => {
    for (const from of [{ Origin: 'https://evil.example' }, { Origin: 'null' }, { 'Sec-Fetch-Site': 'cross-site' }] as Record<string, string>[]) {
      const res = await SELF.fetch('http://localhost/api/admin/tags', {
        method: 'POST',
        headers: { ...from, 'Content-Type': 'application/x-www-form-urlencoded', ...MOCK_AUTHOR },
        body: 'name=forged',
      });
      expect(res.status).toBe(403);
      await res.arrayBuffer();
    }
  });

  it('refuses a body announced by Content-Length or Transfer-Encoding with no Content-Type', async () => {
    for (const announced of [{ 'Content-Length': '2' }, { 'Transfer-Encoding': 'chunked' }] as Record<string, string>[]) {
      const req = new Request('http://localhost/api/admin/tags', {
        method: 'POST',
        headers: { Origin: 'http://localhost', ...announced, ...MOCK_AUTHOR },
        body: new TextEncoder().encode('{}'),
      });
      const res = await callWorker(req.url, req, {});
      expect(res.status).toBe(415);
      await res.arrayBuffer();
    }
  });

  it('allows a bodiless same-origin DELETE', async () => {
    const res = await SELF.fetch('http://localhost/api/admin/tags/999999', {
      method: 'DELETE',
      headers: { Origin: 'http://localhost', ...MOCK_AUTHOR },
    });
    expect([403, 415]).not.toContain(res.status);
    await res.arrayBuffer();
  });
});

describe('post-sign-in redirect (OPE-2037)', () => {
  async function storedRedirect(redirect: string): Promise<string | undefined> {
    const res = await callWorker(`https://faq.test/auth/login?redirect=${encodeURIComponent(redirect)}`, {}, PROD);
    expect(res.status).toBe(302);
    const state = new URL(res.headers.get('Location')!).searchParams.get('state');
    const raw = await env.CACHE.get(`pkce:${state}`);
    return (JSON.parse(raw!) as { redirectAfterLogin?: string }).redirectAfterLogin;
  }

  it('stores a same-site path unchanged', async () => {
    expect(await storedRedirect('/admin/faq/12?tab=1')).toBe('/admin/faq/12?tab=1');
  });

  it('replaces another site with the admin home', async () => {
    expect(await storedRedirect('https://evil.example/phish')).toBe('/admin/');
    expect(await storedRedirect('//evil.example/phish')).toBe('/admin/');
    expect(await storedRedirect('/\\evil.example/phish')).toBe('/admin/');
  });
});

describe('Okta error text is not echoed (OPE-2037)', () => {
  it('returns a generic message for an error callback', async () => {
    const res = await callWorker(
      'https://faq.test/auth/callback?error=access_denied&error_description=Call%20555-0100%20to%20verify',
      {},
      PROD,
    );
    expect(res.status).toBe(401);
    const text = await res.text();
    expect(text).not.toContain('555-0100');
    expect(text).toBe('Sign-in was not completed. Please try again.');
  });
});

describe('__Host- session cookie (OPE-2037)', () => {
  let sessionId: string;

  beforeAll(async () => {
    sessionId = await createSession(env.CACHE, { email: 'cookie@test.com', role: 'admin', groups: ['CMS-Admins'] });
  });

  it('accepts the session from __Host-session_id in production', async () => {
    const res = await callWorker('https://faq.test/auth/me', { headers: { Cookie: `__Host-session_id=${sessionId}` } }, PROD);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { email: string }).email).toBe('cookie@test.com');
  });

  it('no longer accepts the old session_id name in production', async () => {
    const me = await callWorker('https://faq.test/auth/me', { headers: { Cookie: `session_id=${sessionId}` } }, PROD);
    expect(me.status).toBe(401);
    await me.arrayBuffer();
    const admin = await callWorker('https://faq.test/api/admin/faq', { headers: { Cookie: `session_id=${sessionId}` } }, PROD);
    expect(admin.status).toBe(401);
    await admin.arrayBuffer();
  });

  it('admin API accepts the __Host- cookie', async () => {
    const res = await callWorker('https://faq.test/api/admin/faq', { headers: { Cookie: `__Host-session_id=${sessionId}` } }, PROD);
    expect(res.status).toBe(200);
    await res.arrayBuffer();
  });

  it('logout clears the __Host- cookie and the old one', async () => {
    const s2 = await createSession(env.CACHE, { email: 'bye@test.com', role: 'author', groups: [] });
    const res = await callWorker('https://faq.test/auth/logout', {
      method: 'POST',
      headers: { Cookie: `__Host-session_id=${s2}` },
    }, PROD);
    expect(res.status).toBe(302);
    const cookies: string[] = (res.headers as unknown as { getSetCookie(): string[] }).getSetCookie();
    expect(cookies.some((c) => c.startsWith('__Host-session_id=;') && c.includes('Secure') && c.includes('Path=/') && c.includes('Max-Age=0'))).toBe(true);
    expect(cookies.some((c) => c.startsWith('session_id=;') && c.includes('Max-Age=0'))).toBe(true);
    expect(await env.CACHE.get(`session:${s2}`)).toBeNull();
  });
});

describe('rate limits (OPE-2037)', () => {
  it('returns 429 on /auth/* when the auth limiter says no', async () => {
    const res = await callWorker('https://faq.test/auth/login', {}, { ...PROD, AUTH_RATE_LIMITER: denyAll });
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('60');
    await res.arrayBuffer();
  });

  it('returns 429 on both search endpoints when the search limiter says no', async () => {
    for (const path of ['/api/faq/search?q=aprs', '/api/glossary/search?q=aprs']) {
      const res = await callWorker(`https://faq.test${path}`, {}, { SEARCH_RATE_LIMITER: denyAll });
      expect(res.status, path).toBe(429);
      await res.arrayBuffer();
    }
  });

  it('keys the limit on the client IP', async () => {
    const keys: string[] = [];
    const spy = { limit: async ({ key }: { key: string }) => { keys.push(key); return { success: true }; } } as unknown as RateLimit;
    const res = await callWorker('https://faq.test/api/faq/search?q=aprs', { headers: { 'CF-Connecting-IP': '203.0.113.7' } }, { SEARCH_RATE_LIMITER: spy });
    expect(res.status).toBe(200);
    await res.arrayBuffer();
    expect(keys).toEqual(['203.0.113.7']);
  });

  it('does not limit the rest of the site', async () => {
    const res = await callWorker('https://faq.test/api/faq', {}, { AUTH_RATE_LIMITER: denyAll, SEARCH_RATE_LIMITER: denyAll });
    expect(res.status).toBe(200);
    await res.arrayBuffer();
  });
});

describe('search limit clamp (OPE-2037)', () => {
  beforeAll(async () => {
    const cat = await env.DB.prepare("SELECT id FROM faq_categories WHERE slug = 'tickets-pricing'").first<{ id: number }>();
    for (const n of [1, 2, 3]) {
      const slug = `clamp-test-${n}`;
      await env.DB.prepare(
        "INSERT OR IGNORE INTO faq_entries (slug, category_id, is_featured, sort_order, created_by) VALUES (?, ?, 0, 0, 'admin@test.com')"
      ).bind(slug, cat!.id).run();
      const entry = await env.DB.prepare('SELECT id FROM faq_entries WHERE slug = ?').bind(slug).first<{ id: number }>();
      await env.DB.prepare(
        "INSERT OR IGNORE INTO faq_versions (entry_id, version_number, question, answer, status, author_email, published_at) VALUES (?, 1, ?, '<p>zebraclamp answer</p>', 'published', 'admin@test.com', datetime('now'))"
      ).bind(entry!.id, `Zebraclamp question ${n}?`).run();
      const version = await env.DB.prepare('SELECT id FROM faq_versions WHERE entry_id = ? AND version_number = 1').bind(entry!.id).first<{ id: number }>();
      await env.DB.prepare('UPDATE faq_entries SET live_version_id = ? WHERE id = ?').bind(version!.id, entry!.id).run();
    }
  });

  async function count(query: string): Promise<number> {
    const res = await SELF.fetch(`http://localhost/api/faq/search?q=zebraclamp${query}`);
    expect(res.status).toBe(200);
    return ((await res.json()) as { results: unknown[] }).results.length;
  }

  it('finds all three rows with the default limit', async () => {
    expect(await count('')).toBe(3);
  });

  it('treats limit=-1 (SQLite "no limit") and limit=0 as 1', async () => {
    expect(await count('&limit=-1')).toBe(1);
    expect(await count('&limit=0')).toBe(1);
  });

  it('honours an in-range limit and a negative offset becomes 0', async () => {
    expect(await count('&limit=2')).toBe(2);
    expect(await count('&limit=2&offset=-5')).toBe(2);
  });
});
