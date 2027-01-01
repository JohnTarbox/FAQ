/**
 * Session cookie name and helpers (OPE-2037).
 *
 * In production the cookie is `__Host-session_id`: browsers only accept a
 * `__Host-` cookie that is Secure, Path=/ and has no Domain, so no other
 * *.aprs.works host can set or overwrite it. Local dev runs over plain http,
 * where a `__Host-` cookie would be refused, so it keeps the old name there.
 */
export const PROD_COOKIE = '__Host-session_id';
export const LEGACY_COOKIE = 'session_id';

export function sessionCookieName(environment: string | undefined): string {
  return environment === 'development' ? LEGACY_COOKIE : PROD_COOKIE;
}

/** Read the session id for this environment's cookie name (no fallback to the old name). */
export function readSessionId(cookieHeader: string | undefined, environment: string | undefined): string | null {
  if (!cookieHeader) return null;
  const name = sessionCookieName(environment);
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) {
      const value = part.slice(eq + 1).trim();
      return value || null;
    }
  }
  return null;
}

export function buildSessionCookie(sessionId: string, environment: string | undefined): string {
  const secure = environment !== 'development' ? '; Secure' : '';
  return `${sessionCookieName(environment)}=${sessionId}; HttpOnly; SameSite=Lax; Path=/${secure}; Max-Age=86400`;
}

export function buildClearSessionCookie(environment: string | undefined): string {
  const secure = environment !== 'development' ? '; Secure' : '';
  return `${sessionCookieName(environment)}=; HttpOnly; SameSite=Lax; Path=/${secure}; Max-Age=0`;
}

/** Expires the pre-OPE-2037 `session_id` cookie left in browsers from before the rename. */
export function buildClearLegacyCookie(environment: string | undefined): string {
  const secure = environment !== 'development' ? '; Secure' : '';
  return `${LEGACY_COOKIE}=; HttpOnly; SameSite=Lax; Path=/${secure}; Max-Age=0`;
}
