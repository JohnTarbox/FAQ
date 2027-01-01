/**
 * OPE-2035: the admin pages must say so when the API refuses an author, and an
 * author's draft save must go through.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import ImagePickerModal from '../src/components/ImagePickerModal.vue';
import FaqEditPage from '../src/pages/FaqEditPage.vue';
import ImagesPage from '../src/pages/ImagesPage.vue';
import { renderAfter } from './render';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
afterEach(() => vi.unstubAllGlobals());

for (const [name, component] of [['ImagePickerModal', ImagePickerModal], ['ImagesPage', ImagesPage]] as const) {
  describe(name, () => {
    it('says a reviewer is needed on a 403, not that there are no images', async () => {
      vi.stubGlobal('fetch', async () => json({ error: 'Insufficient permissions' }, 403));
      const html = await renderAfter(component, (page) => page.load());
      expect(html).toContain('needs a reviewer');
      expect(html).not.toContain('No images uploaded yet');
      expect(html).not.toContain('type="file"');
    });

    it('shows any other error as it is', async () => {
      vi.stubGlobal('fetch', async () => json({ error: 'R2 is down' }, 500));
      const html = await renderAfter(component, (page) => page.load());
      expect(html).toContain('R2 is down');
      expect(html).not.toContain('No images uploaded yet');
    });

    it('still says there are no images when the list is empty', async () => {
      vi.stubGlobal('fetch', async () => json({ items: [] }));
      const html = await renderAfter(component, (page) => page.load());
      expect(html).toContain('No images uploaded yet');
      expect(html).toContain('type="file"');
    });
  });
}

describe('FaqEditPage draft save', () => {
  const faq = { id: 1, categoryId: null, isFeatured: false, sortOrder: 0, latestVersion: { id: 2, status: 'draft', question: 'Q?' } };

  it('leaves out the category of an FAQ that has none (the API refuses null)', async () => {
    const puts: any[] = [];
    vi.stubGlobal('fetch', async (_url: string, opts: RequestInit = {}) => {
      if (opts.method === 'PUT') puts.push(JSON.parse(String(opts.body)));
      return json(faq);
    });
    await renderAfter(FaqEditPage, async (page) => {
      page.categoryId.value = faq.categoryId; // as onMounted does
      await page.handleSave();
    });
    expect(puts).toEqual([{ isFeatured: false, sortOrder: 0 }]);
  });

  it('keeps showing why a metadata change was refused', async () => {
    vi.stubGlobal('fetch', async (_url: string, opts: RequestInit = {}) =>
      opts.method === 'PUT' ? json({ error: 'This needs a reviewer.' }, 403) : json(faq));
    const html = await renderAfter(FaqEditPage, (page) => page.handleSave());
    expect(html).toContain('This needs a reviewer.');
  });
});
