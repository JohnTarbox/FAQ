/**
 * Role gates added by OPE-2035: glossary publishing / live edits and image
 * management need a reviewer; uploads are sniffed (no SVG); /images/* is served
 * so a stored file can never run as a page on this origin.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { env, SELF } from 'cloudflare:test';
import { runMigrations } from '../helpers/setup';

const AUTHOR = { 'X-Mock-User-Email': 'author@test.com', 'X-Mock-User-Role': 'author' };
const REVIEWER = { 'X-Mock-User-Email': 'reviewer@test.com', 'X-Mock-User-Role': 'reviewer' };

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52]);
const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(document.domain)</script></svg>');

async function insertTerm(slug: string, status: 'draft' | 'published'): Promise<number> {
  const row = await env.DB.prepare(
    "INSERT INTO glossary_terms (term, slug, short_definition, status, created_by) VALUES (?, ?, 'Original.', ?, 'admin@test.com') RETURNING id"
  ).bind(slug, slug, status).first<{ id: number }>();
  return row!.id;
}

async function termRow(id: number) {
  return env.DB.prepare('SELECT status, short_definition FROM glossary_terms WHERE id = ?')
    .bind(id).first<{ status: string; short_definition: string }>();
}

function putTerm(id: number, headers: Record<string, string>, body: object) {
  return SELF.fetch(`http://localhost/api/admin/glossary/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

function upload(headers: Record<string, string>, bytes: Uint8Array, type: string, name: string) {
  const form = new FormData();
  form.append('file', new File([bytes], name, { type }));
  form.append('folder', 'faq');
  return SELF.fetch('http://localhost/api/admin/images/upload', { method: 'POST', headers, body: form });
}

describe('Glossary PUT role gate (OPE-2035)', () => {
  beforeAll(async () => {
    await runMigrations();
  });

  it('author cannot publish a draft term (403, still draft)', async () => {
    const id = await insertTerm('roles-author-publish', 'draft');
    const res = await putTerm(id, AUTHOR, { status: 'published' });
    expect(res.status).toBe(403);
    expect((await termRow(id))!.status).toBe('draft');
  });

  it('author cannot edit a published term (403, text unchanged)', async () => {
    const id = await insertTerm('roles-author-live-edit', 'published');
    const res = await putTerm(id, AUTHOR, { shortDefinition: 'Defaced.' });
    expect(res.status).toBe(403);
    expect((await termRow(id))!.short_definition).toBe('Original.');
  });

  it('author can still edit a draft term (status unchanged)', async () => {
    const id = await insertTerm('roles-author-draft-edit', 'draft');
    const res = await putTerm(id, AUTHOR, { shortDefinition: 'Improved.', status: 'draft' });
    expect(res.status).toBe(200);
    expect(await termRow(id)).toEqual({ status: 'draft', short_definition: 'Improved.' });
  });

  it('reviewer can publish a draft term', async () => {
    const id = await insertTerm('roles-reviewer-publish', 'draft');
    const res = await putTerm(id, REVIEWER, { status: 'published' });
    expect(res.status).toBe(200);
    expect((await termRow(id))!.status).toBe('published');
  });
});

describe('Image routes role gate (OPE-2035)', () => {
  it('author cannot upload an image (403)', async () => {
    const res = await upload(AUTHOR, PNG, 'image/png', 'a.png');
    expect(res.status).toBe(403);
  });

  it('author cannot list images (403)', async () => {
    const res = await SELF.fetch('http://localhost/api/admin/images?folder=images/', { headers: AUTHOR });
    expect(res.status).toBe(403);
  });

  it('author cannot delete an image (403, object kept)', async () => {
    await env.IMAGES.put('images/faq/roles-keep.png', PNG, { httpMetadata: { contentType: 'image/png' } });
    const res = await SELF.fetch('http://localhost/api/admin/images/images/faq/roles-keep.png', {
      method: 'DELETE',
      headers: AUTHOR,
    });
    expect(res.status).toBe(403);
    expect(await env.IMAGES.head('images/faq/roles-keep.png')).not.toBeNull();
  });

  it('reviewer can upload a PNG; stored type and extension come from the bytes', async () => {
    const res = await upload(REVIEWER, PNG, 'image/png', 'evil.html');
    expect(res.status).toBe(201);
    const body = await res.json() as { url: string; contentType: string };
    expect(body.contentType).toBe('image/png');
    expect(body.url).toMatch(/^\/images\/faq\/.+\.png$/);
  });

  it('reviewer can list and delete images', async () => {
    const list = await SELF.fetch('http://localhost/api/admin/images?folder=images/', { headers: REVIEWER });
    expect(list.status).toBe(200);
    const del = await SELF.fetch('http://localhost/api/admin/images/images/faq/roles-keep.png', {
      method: 'DELETE',
      headers: REVIEWER,
    });
    expect(del.status).toBe(200);
  });

  it('SVG upload is refused, even by a reviewer', async () => {
    const res = await upload(REVIEWER, SVG, 'image/svg+xml', 'x.svg');
    expect(res.status).toBe(400);
  });

  it('SVG bytes declared as image/png are refused (type is sniffed)', async () => {
    const res = await upload(REVIEWER, SVG, 'image/png', 'x.png');
    expect(res.status).toBe(400);
  });
});

describe('Public /images/* serving headers (OPE-2035)', () => {
  it('a stored SVG is served as a sandboxed download, never as an SVG document', async () => {
    await env.IMAGES.put('images/faq/legacy.svg', SVG, { httpMetadata: { contentType: 'image/svg+xml' } });
    const res = await SELF.fetch('http://localhost/images/faq/legacy.svg');
    await res.arrayBuffer();
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('application/octet-stream');
    expect(res.headers.get('Content-Disposition')).toBe('attachment');
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(res.headers.get('Content-Security-Policy')).toContain('sandbox');
  });

  it('a PNG is still served inline as image/png, with nosniff', async () => {
    await env.IMAGES.put('images/faq/inline.png', PNG, { httpMetadata: { contentType: 'image/png' } });
    const res = await SELF.fetch('http://localhost/images/faq/inline.png');
    await res.arrayBuffer();
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('image/png');
    expect(res.headers.get('Content-Disposition')).toBeNull();
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
  });
});
