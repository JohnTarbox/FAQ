/**
 * Role gates added by OPE-2035: glossary publishing / live edits and image
 * management need a reviewer; uploads are sniffed (no SVG); /images/* is served
 * so a stored file can never run as a page on this origin. Also: changing a live
 * FAQ's metadata needs a reviewer, public pages never show draft related terms,
 * and the older REST role guards each have a test.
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

const ADMIN = { 'X-Mock-User-Email': 'admin@test.com', 'X-Mock-User-Role': 'admin' };

function send(method: string, path: string, headers: Record<string, string>, body?: object) {
  return SELF.fetch(`http://localhost${path}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json', ...headers } : headers,
    body: body ? JSON.stringify(body) : undefined,
  });
}

async function insertRow(sql: string, ...args: unknown[]): Promise<number> {
  return (await env.DB.prepare(`${sql} RETURNING id`).bind(...args).first<{ id: number }>())!.id;
}

/** An FAQ with one version; `live` decides whether that version is published. */
async function insertFaq(slug: string, live: boolean) {
  const categoryId = await insertRow('INSERT INTO faq_categories (name, slug) VALUES (?, ?)', slug, `${slug}-cat`);
  const entryId = await insertRow(
    "INSERT INTO faq_entries (slug, category_id, is_featured, sort_order, created_by) VALUES (?, ?, 0, 5, 'admin@test.com')", slug, categoryId);
  const versionId = await insertRow(
    "INSERT INTO faq_versions (entry_id, version_number, question, answer, status, author_email) VALUES (?, 1, 'Q?', 'A', ?, 'other@test.com')",
    entryId, live ? 'published' : 'pending_review');
  if (live) await env.DB.prepare('UPDATE faq_entries SET live_version_id = ? WHERE id = ?').bind(versionId, entryId).run();
  const tagIds = [
    await insertRow('INSERT INTO faq_tags (name, slug) VALUES (?, ?)', slug, `${slug}-tag1`),
    await insertRow('INSERT INTO faq_tags (name, slug) VALUES (?, ?)', slug, `${slug}-tag2`),
  ];
  for (const tagId of tagIds) {
    await env.DB.prepare('INSERT INTO faq_entry_tags (entry_id, tag_id) VALUES (?, ?)').bind(entryId, tagId).run();
  }
  return { entryId, versionId, categoryId, tagIds };
}

async function faqState(entryId: number) {
  const entry = await env.DB.prepare('SELECT slug, category_id, is_featured, sort_order, live_version_id FROM faq_entries WHERE id = ?').bind(entryId).first();
  const tags = await env.DB.prepare('SELECT tag_id FROM faq_entry_tags WHERE entry_id = ? ORDER BY tag_id').bind(entryId).all<{ tag_id: number }>();
  return { ...entry, tags: tags.results.map((t) => t.tag_id) };
}

describe('Live FAQ metadata needs a reviewer (OPE-2035)', () => {
  beforeAll(async () => {
    await runMigrations();
  });

  it('author cannot change any metadata of a live FAQ (403, nothing written)', async () => {
    const faq = await insertFaq('live-meta-author', true);
    const otherCategory = await insertRow("INSERT INTO faq_categories (name, slug) VALUES ('Other', 'live-meta-other')");
    const before = await faqState(faq.entryId);
    const changes: object[] = [
      { slug: 'hijacked' },
      { isFeatured: true },
      { sortOrder: 0 },
      { categoryId: otherCategory },
      { tagIds: [] },
      { tagIds: [faq.tagIds[0]] },
      // One real change among unchanged values is enough.
      { categoryId: faq.categoryId, isFeatured: false, sortOrder: 6 },
    ];
    for (const change of changes) {
      const res = await send('PUT', `/api/admin/faq/${faq.entryId}`, AUTHOR, change);
      expect(res.status, JSON.stringify(change)).toBe(403);
      expect(((await res.json()) as { error: string }).error).toContain('reviewer');
      expect(await faqState(faq.entryId), JSON.stringify(change)).toEqual(before);
    }
  });

  it('author can still save a draft of a live FAQ: the page resends the same metadata', async () => {
    const faq = await insertFaq('live-meta-resend', true);
    const before = await faqState(faq.entryId);
    const version = await send('POST', `/api/admin/faq/${faq.entryId}/version`, AUTHOR, { question: 'Q2?', answer: 'A2' });
    expect(version.status).toBe(201);
    await version.arrayBuffer();
    for (const same of [
      { categoryId: faq.categoryId, isFeatured: false, sortOrder: 5 }, // what FaqEditPage sends
      { slug: 'live-meta-resend', tagIds: [...faq.tagIds].reverse() }, // tag order is not a change
    ]) {
      const res = await send('PUT', `/api/admin/faq/${faq.entryId}`, AUTHOR, same);
      expect(res.status, JSON.stringify(same)).toBe(200);
      await res.arrayBuffer();
    }
    expect(await faqState(faq.entryId)).toEqual(before);
  });

  it('author can change the metadata of an FAQ that is not live', async () => {
    const faq = await insertFaq('draft-meta-author', false);
    const res = await send('PUT', `/api/admin/faq/${faq.entryId}`, AUTHOR, { slug: 'draft-meta-new', isFeatured: true, sortOrder: 1, tagIds: [] });
    expect(res.status).toBe(200);
    await res.arrayBuffer();
    expect(await faqState(faq.entryId)).toMatchObject({ slug: 'draft-meta-new', is_featured: 1, sort_order: 1, tags: [] });
  });

  it('reviewer can change the metadata of a live FAQ', async () => {
    const faq = await insertFaq('live-meta-reviewer', true);
    const res = await send('PUT', `/api/admin/faq/${faq.entryId}`, REVIEWER, { isFeatured: true, sortOrder: 1, tagIds: [faq.tagIds[1]] });
    expect(res.status).toBe(200);
    await res.arrayBuffer();
    expect(await faqState(faq.entryId)).toMatchObject({ is_featured: 1, sort_order: 1, tags: [faq.tagIds[1]] });
  });
});

describe('Related terms: drafts stay out of public reads (OPE-2035)', () => {
  let mainId: number;
  beforeAll(async () => {
    await runMigrations();
    mainId = await insertTerm('rel-main', 'published');
    const live = await insertTerm('rel-live', 'published');
    const draft = await insertTerm('rel-secret-draft', 'draft');
    for (const id of [live, draft]) {
      await env.DB.prepare('INSERT INTO term_relationships (term_id, related_term_id) VALUES (?, ?)').bind(mainId, id).run();
    }
  });

  it('the public API and page list only published related terms', async () => {
    for (const path of ['/api/glossary/rel-main', '/glossary/rel-main']) {
      const body = await (await SELF.fetch(`http://localhost${path}`)).text();
      expect(body, path).toContain('rel-live');
      expect(body, path).not.toContain('rel-secret-draft');
    }
  });

  it('a term cached before this fix is not served from the cache', async () => {
    await env.CACHE.put('faq-glossary:glossary:detail:rel-main', JSON.stringify({
      term: 'rel-main', slug: 'rel-main', relatedTerms: [{ term: 'rel-secret-draft', slug: 'rel-secret-draft', shortDefinition: 'Original.' }],
    }));
    const body = await (await SELF.fetch('http://localhost/api/glossary/rel-main')).text();
    expect(body).not.toContain('rel-secret-draft');
  });

  it('the admin editor still gets every related term', async () => {
    const res = await send('GET', `/api/admin/glossary/${mainId}`, AUTHOR);
    const body = await res.json() as { relatedTerms: Array<{ slug: string }> };
    expect(body.relatedTerms.map((t) => t.slug).sort()).toEqual(['rel-live', 'rel-secret-draft']);
  });
});

describe('Older REST role guards (OPE-2035)', () => {
  beforeAll(async () => {
    await runMigrations();
  });
  const count = async (sql: string, ...args: unknown[]) =>
    (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${sql}`).bind(...args).first<{ n: number }>())!.n;

  it('FAQ delete needs a reviewer', async () => {
    const { entryId } = await insertFaq('guard-delete', true);
    expect((await send('DELETE', `/api/admin/faq/${entryId}`, AUTHOR)).status).toBe(403);
    expect(await count('faq_entries WHERE id = ?', entryId)).toBe(1);
    expect((await send('DELETE', `/api/admin/faq/${entryId}`, REVIEWER)).status).toBe(200);
    expect(await count('faq_entries WHERE id = ?', entryId)).toBe(0);
  });

  it('FAQ approve needs a reviewer', async () => {
    const { entryId, versionId } = await insertFaq('guard-approve', false);
    expect((await send('POST', `/api/admin/faq/version/${versionId}/approve`, AUTHOR)).status).toBe(403);
    expect((await faqState(entryId)) as { live_version_id?: number | null }).toMatchObject({ live_version_id: null });
    expect((await send('POST', `/api/admin/faq/version/${versionId}/approve`, REVIEWER)).status).toBe(200);
    expect((await faqState(entryId)) as { live_version_id?: number | null }).toMatchObject({ live_version_id: versionId });
  });

  it('tag create needs a reviewer', async () => {
    const body = { name: 'Guard', slug: 'guard-tag' };
    expect((await send('POST', '/api/admin/tags', AUTHOR, body)).status).toBe(403);
    expect(await count("faq_tags WHERE slug = 'guard-tag'")).toBe(0);
    expect((await send('POST', '/api/admin/tags', REVIEWER, body)).status).toBe(201);
  });

  it('FAQ category create needs an admin', async () => {
    const body = { name: 'Guard', slug: 'guard-category' };
    for (const who of [AUTHOR, REVIEWER]) expect((await send('POST', '/api/admin/categories', who, body)).status).toBe(403);
    expect(await count("faq_categories WHERE slug = 'guard-category'")).toBe(0);
    expect((await send('POST', '/api/admin/categories', ADMIN, body)).status).toBe(201);
  });

  it('glossary category create needs an admin', async () => {
    const body = { name: 'Guard', slug: 'guard-gcategory' };
    for (const who of [AUTHOR, REVIEWER]) expect((await send('POST', '/api/admin/glossary/categories', who, body)).status).toBe(403);
    expect(await count("glossary_categories WHERE slug = 'guard-gcategory'")).toBe(0);
    expect((await send('POST', '/api/admin/glossary/categories', ADMIN, body)).status).toBe(201);
  });

  it('suggestion accept needs a reviewer', async () => {
    const id = await insertRow(
      "INSERT INTO faq_suggestions (question, answer, source_type, batch_id) VALUES ('Guard accept?', 'A', 'web', 'b')");
    const status = async () => (await env.DB.prepare('SELECT status FROM faq_suggestions WHERE id = ?').bind(id).first<{ status: string }>())!.status;
    expect((await send('POST', `/api/admin/suggestions/${id}/accept`, AUTHOR, {})).status).toBe(403);
    expect(await status()).toBe('new');
    expect((await send('POST', `/api/admin/suggestions/${id}/accept`, REVIEWER, {})).status).toBe(200);
    expect(await status()).toBe('accepted');
  });

  it('glossary import needs an admin', async () => {
    const body = { items: [{ term: 'Guard import', slug: 'guard-import', shortDefinition: 'S' }] };
    for (const who of [AUTHOR, REVIEWER]) expect((await send('POST', '/api/admin/import/glossary', who, body)).status).toBe(403);
    expect(await count("glossary_terms WHERE slug = 'guard-import'")).toBe(0);
    expect((await send('POST', '/api/admin/import/glossary', ADMIN, body)).status).toBe(200);
    expect(await count("glossary_terms WHERE slug = 'guard-import'")).toBe(1);
  });
});
