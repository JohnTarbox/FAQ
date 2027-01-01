import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { logger } from 'hono/logger';
import type { Env } from './env';
import { faqRoutes } from './api/faq.routes';
import { glossaryRoutes } from './api/glossary.routes';
import { adminFaqRoutes } from './api/admin/faq.routes';
import { adminGlossaryRoutes } from './api/admin/glossary.routes';
import { adminCategoryRoutes } from './api/admin/categories.routes';
import { adminTagRoutes } from './api/admin/tags.routes';
import { adminImportRoutes } from './api/admin/import.routes';
import { adminImageRoutes } from './api/admin/images.routes';
import { adminNotificationRoutes } from './api/admin/notifications.routes';
import { adminAuditRoutes } from './api/admin/audit.routes';
import { adminSuggestionRoutes } from './api/admin/suggestions.routes';
import { authMiddleware } from './middleware/auth';
import { securityHeaders, adminWriteGuard, rateLimit } from './middleware/security';
import { authRoutes } from './api/auth.routes';
import { pageRoutes } from './pages/routes';
import { DiscoveryService } from './services/discovery.service';
import { UPLOAD_IMAGE_TYPES } from './utils/image-type';

export type AppEnv = { Bindings: Env; Variables: { userEmail: string; userRole: string } };

const app = new Hono<AppEnv>();

app.use('*', logger());
app.use('*', securityHeaders);

// CORS only on the public read API. The admin API is same-origin (the admin
// SPA is served from this host), so it sends no CORS headers at all.
for (const path of ['/api/faq', '/api/faq/*', '/api/glossary', '/api/glossary/*']) {
  app.use(path, cors());
}

// Per-IP rate limits: sign-in writes a KV entry per request; search hits D1 FTS.
app.use('/auth/*', rateLimit('AUTH_RATE_LIMITER'));
app.use('/api/faq/search', rateLimit('SEARCH_RATE_LIMITER'));
app.use('/api/glossary/search', rateLimit('SEARCH_RATE_LIMITER'));

// Public page routes (server-rendered HTML)
app.route('/', pageRoutes);

// Auth routes (no auth middleware — must be accessible pre-login)
app.route('/auth', authRoutes);

// Public API routes
app.route('/api/faq', faqRoutes);
app.route('/api/glossary', glossaryRoutes);

// Admin API routes (auth required). The cross-site write guard runs first.
app.use('/api/admin/*', adminWriteGuard);
app.use('/api/admin/*', authMiddleware);
app.route('/api/admin/faq', adminFaqRoutes);
app.route('/api/admin/glossary', adminGlossaryRoutes);
app.route('/api/admin/categories', adminCategoryRoutes);
app.route('/api/admin/tags', adminTagRoutes);
app.route('/api/admin/import', adminImportRoutes);
app.route('/api/admin/images', adminImageRoutes);
app.route('/api/admin/notifications', adminNotificationRoutes);
app.route('/api/admin/audit', adminAuditRoutes);
app.route('/api/admin/suggestions', adminSuggestionRoutes);

// Health check
app.get('/api/health', (c) => c.json({ status: 'ok', timestamp: new Date().toISOString() }));

// Public image serving from R2
app.get('/images/*', async (c) => {
  const key = c.req.path.slice(1); // strip leading slash → "images/..."
  const object = await c.env.IMAGES.get(key);
  if (!object) return c.notFound();

  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set('Cache-Control', 'public, max-age=31536000, immutable');
  headers.set('ETag', object.httpEtag);
  // Never let a stored object run as a page on this origin (OPE-2035).
  // Raster types render in <img> as before; anything else (e.g. an SVG
  // uploaded before SVG was refused) is downloaded, sandboxed, never sniffed.
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Content-Security-Policy', "default-src 'none'; sandbox");
  if (!Object.hasOwn(UPLOAD_IMAGE_TYPES, headers.get('Content-Type') ?? '')) {
    headers.set('Content-Type', 'application/octet-stream');
    headers.set('Content-Disposition', 'attachment');
  }

  return new Response(object.body, { headers });
});

// Admin SPA. wrangler.toml sends /admin and /admin/* (except /admin/assets/*)
// to this Worker first so the HTML shell gets the security headers above.
// Client-side routes (and /admin/ itself) get the SPA's index.html; any other
// real file under /admin/ is passed through from Workers Assets.
app.get('/admin', (c) => c.redirect('/admin/'));
app.get('/admin/*', async (c) => {
  if (c.req.path !== '/admin/') {
    const asset = await c.env.ASSETS.fetch(c.req.raw);
    if (asset.status !== 404) return asset;
  }
  // "/admin/" (not "/admin/index.html"): with the default auto-trailing-slash
  // HTML handling, index.html would answer with a redirect to /admin/.
  return c.env.ASSETS.fetch(new URL('/admin/', c.req.url));
});

async function handleScheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext) {
  const discovery = new DiscoveryService(env);
  ctx.waitUntil(discovery.runDiscovery('cron', 'cron'));
}

export default {
  fetch: app.fetch,
  scheduled: handleScheduled,
};
