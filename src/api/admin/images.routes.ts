import { Hono } from 'hono';
import type { AppEnv } from '../../index';
import { ImageService } from '../../services/image.service';
import { requireRole } from '../../middleware/auth';
import { sniffImageType, UPLOAD_IMAGE_TYPES } from '../../utils/image-type';

export const adminImageRoutes = new Hono<AppEnv>();

// Images are managed by reviewers and admins only (OPE-2035). An author can
// still reference an existing image by URL in a draft.
adminImageRoutes.use('*', requireRole('reviewer'));

// POST /api/admin/images/upload
adminImageRoutes.post('/upload', async (c) => {
  const formData = await c.req.formData();
  const file = formData.get('file') as File | null;
  const folder = (formData.get('folder') as string) || 'faq';

  if (!file) return c.json({ error: 'No file provided' }, 400);

  const maxSize = 10 * 1024 * 1024; // 10MB
  if (file.size > maxSize) {
    return c.json({ error: 'File too large. Maximum: 10MB' }, 400);
  }

  // Trust the bytes, not the declared type. SVG is not accepted (OPE-2035).
  const bytes = new Uint8Array(await file.arrayBuffer());
  const contentType = sniffImageType(bytes);
  if (!contentType) {
    return c.json({ error: 'Invalid file type. Allowed: JPEG, PNG, WebP, GIF' }, 400);
  }

  const svc = new ImageService(c.env.IMAGES);
  const validFolder = folder === 'glossary' ? 'glossary' : 'faq';
  const path = ImageService.generatePath(`upload.${UPLOAD_IMAGE_TYPES[contentType]}`, validFolder);
  const url = await svc.upload(new Blob([bytes], { type: contentType }), path, contentType);

  return c.json({ url, path, contentType, size: file.size }, 201);
});

// GET /api/admin/images — list uploaded images
adminImageRoutes.get('/', async (c) => {
  const svc = new ImageService(c.env.IMAGES);
  const folder = c.req.query('folder') || 'images/';
  const cursor = c.req.query('cursor');
  const result = await svc.list(folder, 50, cursor);
  return c.json(result);
});

// DELETE /api/admin/images/:key — delete image
adminImageRoutes.delete('/*', async (c) => {
  const key = c.req.path.replace('/api/admin/images/', '');
  if (!key) return c.json({ error: 'Image key is required' }, 400);

  const svc = new ImageService(c.env.IMAGES);
  await svc.delete(key);
  return c.json({ success: true });
});
