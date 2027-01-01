import { Hono } from 'hono';
import type { AppEnv } from '../index';
import { getAuthorizationUrl, handleCallback, getLogoutUrl, type OktaConfig } from '../services/okta.service';
import { verifyIdToken } from '../services/jwks.service';
import { createSession, getSession, deleteSession } from '../services/session.service';
import { resolveRole } from '../middleware/auth';
import { safeRedirectPath } from '../middleware/security';
import {
  readSessionId,
  buildSessionCookie,
  buildClearSessionCookie,
  buildClearLegacyCookie,
} from '../utils/session-cookie';

export const authRoutes = new Hono<AppEnv>();

function getOktaConfig(env: { OKTA_DOMAIN: string; OKTA_CLIENT_ID: string; OKTA_CLIENT_SECRET: string }, reqUrl: string): OktaConfig {
  const url = new URL(reqUrl);
  return {
    domain: env.OKTA_DOMAIN,
    clientId: env.OKTA_CLIENT_ID,
    clientSecret: env.OKTA_CLIENT_SECRET,
    redirectUri: `${url.origin}/auth/callback`,
  };
}

/** Set-Cookie headers: the session cookie, plus expiring the pre-rename one in production. */
function cookieHeaders(value: string, env: string): Headers {
  const headers = new Headers();
  headers.append('Set-Cookie', value);
  if (env !== 'development') headers.append('Set-Cookie', buildClearLegacyCookie(env));
  return headers;
}

async function fetchOktaGroups(domain: string, apiToken: string, userId: string): Promise<string[]> {
  try {
    const res = await fetch(`https://${domain}/api/v1/users/${userId}/groups`, {
      headers: { Authorization: `SSWS ${apiToken}` },
    });
    if (!res.ok) {
      console.error(`Failed to fetch Okta groups: ${res.status} ${await res.text()}`);
      return [];
    }
    const allGroups = (await res.json()) as Array<{ profile: { name: string } }>;
    return allGroups.map((g) => g.profile.name).filter((name) => name.startsWith('CMS-'));
  } catch (err) {
    console.error('Error fetching Okta groups:', err);
    return [];
  }
}

// GET /auth/login — redirect to Okta
authRoutes.get('/login', async (c) => {
  if (c.env.ENVIRONMENT === 'development') {
    return c.redirect('/admin/');
  }

  // Only a same-site path may be stored as the post-sign-in destination.
  const redirect = safeRedirectPath(c.req.query('redirect'));
  const config = getOktaConfig(c.env, c.req.url);
  const authUrl = await getAuthorizationUrl(c.env.CACHE, config, redirect);
  return c.redirect(authUrl);
});

// GET /auth/callback — exchange code for tokens, create session
authRoutes.get('/callback', async (c) => {
  const code = c.req.query('code');
  const state = c.req.query('state');
  const error = c.req.query('error');

  if (error) {
    // Don't echo Okta's (or an attacker's) text back; log it instead.
    console.error('Okta returned an error:', error, c.req.query('error_description') || '');
    return c.text('Sign-in was not completed. Please try again.', 401);
  }

  if (!code || !state) {
    return c.text('Missing code or state parameter', 400);
  }

  try {
    const config = getOktaConfig(c.env, c.req.url);

    const { tokens, redirectAfterLogin } = await handleCallback(c.env.CACHE, config, code, state);

    const payload = await verifyIdToken(
      c.env.CACHE,
      tokens.id_token,
      config.clientId,
      config.domain
    );

    // Fetch user's groups via Okta REST API using API token
    // (Org AS access tokens lack permission to call management APIs)
    const groups = await fetchOktaGroups(config.domain, c.env.OKTA_API_TOKEN, payload.sub);
    const role = resolveRole(groups);

    const sessionId = await createSession(c.env.CACHE, {
      email: payload.email,
      role,
      groups,
      idToken: tokens.id_token,
    });

    // Re-checked here too, in case a destination was stored before this check existed.
    const destination = safeRedirectPath(redirectAfterLogin);
    const headers = cookieHeaders(buildSessionCookie(sessionId, c.env.ENVIRONMENT), c.env.ENVIRONMENT);
    headers.set('Location', destination);
    return new Response(null, { status: 302, headers });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    console.error('Auth callback error:', message);
    return c.text('Sign-in failed. Please try again.', 401);
  }
});

// POST /auth/logout — destroy session, redirect to Okta logout
authRoutes.post('/logout', async (c) => {
  const sessionId = readSessionId(c.req.header('Cookie'), c.env.ENVIRONMENT);

  let idToken: string | undefined;
  if (sessionId) {
    const session = await getSession(c.env.CACHE, sessionId);
    idToken = session?.idToken;
    await deleteSession(c.env.CACHE, sessionId);
  }

  const url = new URL(c.req.url);

  const headers = cookieHeaders(buildClearSessionCookie(c.env.ENVIRONMENT), c.env.ENVIRONMENT);

  if (c.env.ENVIRONMENT === 'development') {
    headers.set('Location', '/');
    return new Response(null, { status: 302, headers });
  }

  const config = getOktaConfig(c.env, c.req.url);
  headers.set('Location', getLogoutUrl(config, url.origin, idToken));
  return new Response(null, { status: 302, headers });
});

// GET /auth/me — return current user from session
authRoutes.get('/me', async (c) => {
  if (c.env.ENVIRONMENT === 'development') {
    return c.json({
      email: 'admin@dev.local',
      role: 'admin',
      groups: ['CMS-Admins'],
    });
  }

  const sessionId = readSessionId(c.req.header('Cookie'), c.env.ENVIRONMENT);
  if (!sessionId) {
    return c.json({ error: 'Not authenticated' }, 401);
  }

  const session = await getSession(c.env.CACHE, sessionId);
  if (!session) {
    return c.json({ error: 'Session expired' }, 401);
  }

  return c.json({ email: session.email, role: session.role, groups: session.groups || [] });
});
