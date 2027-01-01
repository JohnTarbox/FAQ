import { Hono } from 'hono';
import type { AppEnv } from '../../index';
import { GlossaryService } from '../../services/glossary.service';
import { CacheService } from '../../services/cache.service';
import { requireRole, hasMinRole, type UserRole } from '../../middleware/auth';
import { validateBody, createGlossarySchema, updateGlossarySchema, createGlossaryCategorySchema } from '../../validation';

export const adminGlossaryRoutes = new Hono<AppEnv>();

function slugify(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

// GET /api/admin/glossary — list all terms
adminGlossaryRoutes.get('/', async (c) => {
  const svc = new GlossaryService(c.env.DB);
  const status = c.req.query('status') as 'draft' | 'published' | undefined;
  const categoryId = c.req.query('categoryId') ? Number(c.req.query('categoryId')) : undefined;
  const search = c.req.query('search');
  const page = Number(c.req.query('page')) || 1;

  const result = await svc.listAll({ status, categoryId, search, page });
  return c.json(result);
});

// GET /api/admin/glossary/:id
adminGlossaryRoutes.get('/:id', async (c) => {
  const id = Number(c.req.param('id'));
  const svc = new GlossaryService(c.env.DB);
  const term = await svc.getById(id);
  if (!term) return c.json({ error: 'Term not found' }, 404);
  return c.json(term);
});

// POST /api/admin/glossary — create new term
adminGlossaryRoutes.post('/', async (c) => {
  const parsed = await validateBody(c, createGlossarySchema);
  if (!parsed.success) return parsed.response;
  const body = parsed.data;
  const userEmail = c.get('userEmail');

  const svc = new GlossaryService(c.env.DB);
  const slug = body.slug || slugify(body.term);

  const term = await svc.create({
    term: body.term,
    slug,
    shortDefinition: body.shortDefinition,
    longDefinition: body.longDefinition,
    abbreviation: body.abbreviation,
    acronymExpansion: body.acronymExpansion,
    alternateNames: body.alternateNames,
    categoryId: body.categoryId,
    exampleUsage: body.exampleUsage,
    createdBy: userEmail,
  });

  if (body.relatedTermIds) {
    await svc.setRelatedTerms(term.id, body.relatedTermIds);
  }

  return c.json(term, 201);
});

// PUT /api/admin/glossary/:id — update term
adminGlossaryRoutes.put('/:id', async (c) => {
  const id = Number(c.req.param('id'));
  const parsed = await validateBody(c, updateGlossarySchema);
  if (!parsed.success) return parsed.response;
  const body = parsed.data;

  const svc = new GlossaryService(c.env.DB);
  const existing = await svc.getById(id);
  if (!existing) return c.json({ error: 'Term not found' }, 404);

  // Authors edit drafts only. Publishing/unpublishing, or any edit to a term
  // that is already live, needs a reviewer (OPE-2035).
  const changesStatus = body.status !== undefined && body.status !== existing.status;
  if ((changesStatus || existing.status === 'published') &&
      !hasMinRole(c.get('userRole') as UserRole, 'reviewer')) {
    return c.json({ error: 'Insufficient permissions' }, 403);
  }

  await svc.update(id, {
    term: body.term,
    slug: body.slug,
    shortDefinition: body.shortDefinition,
    longDefinition: body.longDefinition,
    abbreviation: body.abbreviation,
    acronymExpansion: body.acronymExpansion,
    alternateNames: body.alternateNames,
    categoryId: body.categoryId,
    exampleUsage: body.exampleUsage,
    status: body.status,
  });

  if (body.relatedTermIds) {
    await svc.setRelatedTerms(id, body.relatedTermIds);
  }

  const cache = new CacheService(c.env.CACHE);
  await cache.invalidateGlossary();

  return c.json({ success: true });
});

// DELETE /api/admin/glossary/:id
adminGlossaryRoutes.delete('/:id', requireRole('reviewer'), async (c) => {
  const id = Number(c.req.param('id'));
  const svc = new GlossaryService(c.env.DB);

  const existing = await svc.getById(id);
  if (!existing) return c.json({ error: 'Term not found' }, 404);

  await svc.deleteTerm(id);

  const cache = new CacheService(c.env.CACHE);
  await cache.invalidateGlossary();

  return c.json({ success: true });
});

// Glossary categories
adminGlossaryRoutes.get('/categories', async (c) => {
  const svc = new GlossaryService(c.env.DB);
  const categories = await svc.listCategories();
  return c.json(categories);
});

adminGlossaryRoutes.post('/categories', requireRole('admin'), async (c) => {
  const parsed = await validateBody(c, createGlossaryCategorySchema);
  if (!parsed.success) return parsed.response;
  const body = parsed.data;

  const svc = new GlossaryService(c.env.DB);
  const slug = body.slug || slugify(body.name);
  const category = await svc.createCategory(body.name, slug);
  return c.json(category, 201);
});

adminGlossaryRoutes.delete('/categories/:id', requireRole('admin'), async (c) => {
  const id = Number(c.req.param('id'));
  const svc = new GlossaryService(c.env.DB);
  await svc.deleteCategory(id);
  return c.json({ success: true });
});
