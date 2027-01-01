/**
 * OPE-2034: suggestion answers are AI output built from third-party web text and
 * known-site URLs are stored data, so neither may reach the page unchecked.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import KnownSitesPage from '../src/pages/KnownSitesPage.vue';
import SuggestionsPage from '../src/pages/SuggestionsPage.vue';
import { renderAfter } from './render';

afterEach(() => vi.unstubAllGlobals());

describe('SuggestionsPage preview', () => {
  it('renders the answer through the sanitizer', async () => {
    const html = await renderAfter(SuggestionsPage, (page) => page.openPreview({
      id: 1,
      status: 'new',
      question: 'Q?',
      answer: '<p>Good <strong>text</strong></p><img src=x onerror=alert(1)><script>alert(2)</script><a href="javascript:alert(3)">link</a>',
      sourceUrl: 'https://www.aprs.org/',
      sourceTitle: 'Source',
    }));
    expect(html).toContain('<p>Good <strong>text</strong></p><img src="x"><a>link</a>');
    expect(html).not.toMatch(/onerror|<script|javascript:/);
  });
});

describe('KnownSitesPage', () => {
  it('links http(s) sites only and shows any other URL as text', async () => {
    const sites = [
      { id: 1, url: 'https://www.aprs.org/', isActive: true },
      { id: 2, url: 'javascript:alert(1)', isActive: true },
    ];
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify(sites)));
    const html = await renderAfter(KnownSitesPage, (page) => page.loadKnownSites());
    expect(html).toContain('href="https://www.aprs.org/"');
    expect(html).not.toContain('href="javascript:');
    expect(html).toMatch(/<span[^>]*>javascript:alert\(1\)<\/span>/);
  });
});
