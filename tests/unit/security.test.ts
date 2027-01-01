import { describe, it, expect } from 'vitest';
import { safeRedirectPath, clampInt, buildPageCsp, DEFAULT_AFTER_LOGIN } from '../../src/middleware/security';
import { readSessionId, buildSessionCookie, sessionCookieName } from '../../src/utils/session-cookie';

describe('safeRedirectPath (OPE-2037)', () => {
  it('keeps same-site paths', () => {
    for (const p of ['/admin/', '/admin/faq/12', '/admin/faq?x=1#y', '/']) {
      expect(safeRedirectPath(p)).toBe(p);
    }
  });

  it('refuses other sites and tricks that browsers resolve to another site', () => {
    const bad = [
      'https://evil.example',
      'http://evil.example/admin/',
      '//evil.example',
      '/\\evil.example',
      '\\\\evil.example',
      '/\t/evil.example',
      '/\n/evil.example',
      '/admin\\..\\\\evil.example',
      'javascript:alert(1)',
      'admin/faq',
      '',
      '/' + 'a'.repeat(3000),
    ];
    for (const p of bad) expect(safeRedirectPath(p), JSON.stringify(p)).toBe(DEFAULT_AFTER_LOGIN);
  });

  it('falls back for a missing value', () => {
    expect(safeRedirectPath(undefined)).toBe(DEFAULT_AFTER_LOGIN);
    expect(safeRedirectPath(null)).toBe(DEFAULT_AFTER_LOGIN);
  });
});

describe('clampInt (OPE-2037)', () => {
  it('clamps to the range and falls back on junk', () => {
    expect(clampInt('-1', 20, 1, 100)).toBe(1);
    expect(clampInt('0', 20, 1, 100)).toBe(1);
    expect(clampInt('5000', 20, 1, 100)).toBe(100);
    expect(clampInt('7.9', 20, 1, 100)).toBe(7);
    expect(clampInt(undefined, 20, 1, 100)).toBe(20);
    expect(clampInt('', 20, 1, 100)).toBe(20);
    expect(clampInt('abc', 20, 1, 100)).toBe(20);
    expect(clampInt('Infinity', 20, 1, 100)).toBe(20);
  });
});

describe('buildPageCsp (OPE-2037)', () => {
  it('allows no inline or eval script and no framing', () => {
    const csp = buildPageCsp('example.okta.com');
    const script = csp.split('; ').find((d) => d.startsWith('script-src'));
    expect(script).toBe("script-src 'self'");
    expect(csp).not.toContain('unsafe-eval');
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
  });
});

describe('session cookie helpers (OPE-2037)', () => {
  it('uses __Host- in production and the old name in local dev', () => {
    expect(sessionCookieName('production')).toBe('__Host-session_id');
    expect(sessionCookieName('development')).toBe('session_id');
  });

  it('builds a valid __Host- cookie (Secure, Path=/, no Domain)', () => {
    const c = buildSessionCookie('abc', 'production');
    expect(c.startsWith('__Host-session_id=abc;')).toBe(true);
    expect(c).toContain('Secure');
    expect(c).toContain('Path=/');
    expect(c).not.toMatch(/Domain=/i);
  });

  it('reads only the cookie for this environment', () => {
    expect(readSessionId('a=1; __Host-session_id=xyz; b=2', 'production')).toBe('xyz');
    expect(readSessionId('session_id=old', 'production')).toBeNull();
    expect(readSessionId('x__Host-session_id=nope', 'production')).toBeNull();
    expect(readSessionId('session_id=dev', 'development')).toBe('dev');
  });
});
