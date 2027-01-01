/**
 * OPE-2034: stored-XSS payloads from the audit, plus the formatting the
 * allowlist sanitizer must keep. Each payload is checked at the sanitizer and,
 * where the finding was proven on a page, through the real page component.
 */
import { describe, it, expect } from 'vitest';
import { jsx } from 'hono/jsx';
import { sanitizeHtml, safeUrl, isHttpUrl } from '../../src/utils/sanitize';
import { jsonLdString } from '../../src/components/Layout';
import { FaqDetailPage } from '../../src/pages/faq-detail';
import { GlossaryDetailPage } from '../../src/pages/glossary-detail';
import {
  createFaqSchema,
  createFaqVersionSchema,
  createKnownSiteSchema,
  updateKnownSiteSchema,
} from '../../src/validation';

/** No live script vector survives: no event-handler attribute, no script-ish tag, no javascript: URL. */
function expectInert(html: string) {
  // Handlers are only live outside quoted values (the sanitizer always double-quotes).
  const unquoted = html.replace(/"[^"]*"/g, '""');
  expect(unquoted).not.toMatch(/<[^>]*[\s/"']on[a-z]+\s*=/i);
  expect(html).not.toMatch(/<\s*(script|svg|math|iframe|object|embed|meta|base|style|link|form)\b/i);
  expect(html).not.toMatch(/(href|src)\s*=\s*"?\s*javascript:/i);
}

function renderFaq(answer: string, extra: Record<string, unknown> = {}) {
  return String(jsx(FaqDetailPage as any, { question: 'Q?', answer, slug: 'q', tags: [], ...extra }));
}

function renderGlossary(fields: Record<string, unknown>) {
  return String(jsx(GlossaryDetailPage as any, { term: 'T', slug: 't', shortDefinition: 'S', relatedTerms: [], ...fields }));
}

const AUDIT_PAYLOADS: Array<[string, string, string]> = [
  // [name, input, exact expected sanitizer output]
  ['img with slash-separated onerror', '<img src=x/onerror=alert(1)>', '<img src="x/onerror=alert(1)">'],
  ['svg onload', '<svg/onload=alert(1)>', ''],
  ['unquoted javascript: href', '<a href=javascript:alert(1)>x</a>', '<a>x</a>'],
  ['nested script tag', '<scr<script></script>ipt>alert(1)</script>', 'ipt&gt;alert(1)'],
];

describe('sanitizeHtml: audit payloads (OPE-2034 finding 1)', () => {
  for (const [name, input, expected] of AUDIT_PAYLOADS) {
    it(`neutralizes ${name}`, () => {
      const out = sanitizeHtml(input);
      expect(out).toBe(expected);
      expectInert(out);
    });

    it(`FaqDetailPage renders ${name} inert`, () => {
      const page = renderFaq(`<p>before</p>${input}<p>after</p>`);
      expect(page).toContain('<p>before</p>');
      expect(page).toContain('<p>after</p>');
      const answer = page.slice(page.indexOf('<div class="answer">'), page.indexOf('<a href="/faq" class="back-link">'));
      expectInert(answer);
    });

    it(`GlossaryDetailPage renders ${name} inert`, () => {
      const page = renderGlossary({ longDefinition: input, exampleUsage: input });
      const body = page.slice(page.indexOf('<div class="short-def-box">'), page.indexOf('<footer'));
      expectInert(body);
    });
  }
});

describe('sanitizeHtml: other bypass shapes', () => {
  const cases: Array<[string, string]> = [
    ['entity-encoded scheme', '<a href="jav&#x61;script:alert(1)">x</a>'],
    ['&colon; scheme', '<a href="javascript&colon;alert(1)">x</a>'],
    ['tab inside scheme', '<a href="java\tscript:alert(1)">x</a>'],
    ['leading space + mixed case', '<a href=" JaVaScRiPt:alert(1)">x</a>'],
    ['data: URL', '<a href="data:text/html,<script>alert(1)</script>">x</a>'],
    ['vbscript', '<img src="vbscript:msgbox(1)">'],
    ['quoted handler with no space before it', '<img src="x"onerror="alert(1)">'],
    ['uppercase handler', '<IMG SRC=x ONERROR=alert(1)>'],
    ['math/style/meta/base', '<math><mi xlink:href="javascript:alert(1)">x</mi></math><style>*{}</style><meta http-equiv="refresh" content="0;url=javascript:alert(1)"><base href="javascript:/">'],
    ['attribute breaking out of quotes', '<a title="a&quot; onmouseover=&quot;alert(1)">x</a>'],
    ['comment hiding a tag', '<!--><img src=x onerror=alert(1)>-->'],
    ['unterminated tag at end', '<img src=x onerror=alert(1)'],
  ];
  for (const [name, input] of cases) {
    it(`neutralizes ${name}`, () => expectInert(sanitizeHtml(input)));
  }

  it('keeps attribute values inside their quotes', () => {
    expect(sanitizeHtml('<a title="a&quot; onmouseover=&quot;alert(1)">x</a>'))
      .toBe('<a title="a&quot; onmouseover=&quot;alert(1)">x</a>');
  });

  it('drops script and style content, not just the tags', () => {
    expect(sanitizeHtml('<p>a</p><script>alert(1)</script><style>p{}</style><p>b</p>')).toBe('<p>a</p><p>b</p>');
  });

  it('closes elements left open so content cannot leak into the page', () => {
    expect(sanitizeHtml('<p><strong>open')).toBe('<p><strong>open</strong></p>');
    expect(sanitizeHtml('text</div></div><p>x')).toBe('text<p>x</p>');
  });
});

describe('sanitizeHtml: formatting that must survive', () => {
  const kept = [
    '<p>Hello <strong>world</strong> and <em>you</em></p>',
    '<ul><li>one</li><li>two</li></ul><ol start="3"><li>three</li></ol>',
    '<h2>Heading</h2><h3>Sub</h3><blockquote><p>quote</p></blockquote><hr>',
    '<pre><code class="language-js">let a = 1;</code></pre>',
    '<a href="/faq/park-hours">internal</a>',
    '<a href="https://www.aprs.org/">site</a> <a href="mailto:info@example.org">mail</a>',
    '<a href="#section">anchor</a>',
    '<img src="/api/images/abc.jpg" alt="Radio">',
    '<img src="https://example.com/a.png" alt="x" width="300" height="200">',
    '<table style="min-width: 75px"><colgroup><col style="min-width: 25px"></colgroup><tbody><tr><th colspan="1" rowspan="1"><p>H</p></th></tr><tr><td colspan="1" rowspan="1" colwidth="150"><p>C</p></td></tr></tbody></table>',
    'A &amp; B &lt;tag&gt; &mdash; caf&eacute;<br>next',
  ];
  for (const html of kept) {
    it(`keeps ${html.slice(0, 50)}`, () => expect(sanitizeHtml(html)).toBe(html));
  }

  it('adds noopener noreferrer to target=_blank links', () => {
    expect(sanitizeHtml('<a target="_blank" rel="nofollow" href="https://x.org">x</a>'))
      .toBe('<a target="_blank" href="https://x.org" rel="nofollow noopener noreferrer">x</a>');
  });

  it('drops disallowed attributes but keeps the element and its text', () => {
    expect(sanitizeHtml('<p id="x" style="color:red" data-x="1">t</p>')).toBe('<p>t</p>');
  });

  it('escapes a stray < in text', () => {
    expect(sanitizeHtml('1 < 2 and 3 > 2')).toBe('1 &lt; 2 and 3 &gt; 2');
  });
});

describe('safeUrl / isHttpUrl', () => {
  it('allows relative, http, https and mailto', () => {
    for (const u of ['/a', 'a/b', '#x', '?q=1', '//cdn.example.org/x', 'http://a', 'HTTPS://a', 'mailto:a@b.c']) {
      expect(safeUrl(u)).not.toBeNull();
    }
  });
  it('rejects other schemes', () => {
    for (const u of ['javascript:alert(1)', 'data:text/html,x', 'vbscript:x', 'file:///etc/passwd', 'java\u0000script:x']) {
      expect(safeUrl(u)).toBeNull();
    }
  });
  it('isHttpUrl only accepts absolute http(s)', () => {
    expect(isHttpUrl('https://a.org')).toBe(true);
    expect(isHttpUrl('http://a.org')).toBe(true);
    expect(isHttpUrl('javascript:alert(1)')).toBe(false);
    expect(isHttpUrl('/relative')).toBe(false);
    expect(isHttpUrl(null)).toBe(false);
  });
});

describe('JSON-LD cannot close its <script> (OPE-2034 finding 2)', () => {
  const payload = 'x</script><script>alert(1)</script>';

  it('jsonLdString escapes < > & and still parses to the same data', () => {
    const data = { name: payload, q: 'a & b > c' };
    const out = jsonLdString(data);
    expect(out).not.toContain('<');
    expect(out).not.toContain('>');
    expect(JSON.parse(out)).toEqual(data);
  });

  it('FaqDetailPage: a question containing </script> stays inside the JSON-LD', () => {
    const page = renderFaq('<p>a</p>', { question: payload });
    const head = page.slice(0, page.indexOf('</head>'));
    expect(head.match(/<script/gi)?.length).toBe(1);
    expect(head).not.toContain('<script>alert(1)');
  });

  it('GlossaryDetailPage: a term containing </script> stays inside the JSON-LD', () => {
    const page = renderGlossary({ term: payload, shortDefinition: payload });
    const head = page.slice(0, page.indexOf('</head>'));
    expect(head.match(/<script/gi)?.length).toBe(1);
    expect(head).not.toContain('<script>alert(1)');
  });
});

describe('http(s)-only URLs (OPE-2034 finding 3)', () => {
  const base = { question: 'Q', answer: 'A' };

  it('createFaqSchema rejects a javascript: sourceUrl', () => {
    expect(createFaqSchema.safeParse({ ...base, sourceUrl: 'javascript:alert(1)' }).success).toBe(false);
  });
  it('createFaqVersionSchema rejects a javascript: sourceUrl', () => {
    expect(createFaqVersionSchema.safeParse({ ...base, sourceUrl: 'javascript:alert(1)' }).success).toBe(false);
  });
  it('FAQ schemas still accept https, http and blank sourceUrl', () => {
    for (const sourceUrl of ['https://www.aprs.org/', 'http://example.com/x', '']) {
      expect(createFaqSchema.safeParse({ ...base, sourceUrl }).success).toBe(true);
      expect(createFaqVersionSchema.safeParse({ ...base, sourceUrl }).success).toBe(true);
    }
  });
  it('known-site schemas reject non-http(s) URLs', () => {
    for (const url of ['javascript:alert(1)', 'file:///etc/passwd', 'ftp://example.com/']) {
      expect(createKnownSiteSchema.safeParse({ url }).success).toBe(false);
      expect(updateKnownSiteSchema.safeParse({ url }).success).toBe(false);
    }
    expect(createKnownSiteSchema.safeParse({ url: 'https://www.aprs.org/' }).success).toBe(true);
    expect(updateKnownSiteSchema.safeParse({ url: 'https://www.aprs.org/' }).success).toBe(true);
  });
  it('FaqDetailPage does not link a stored javascript: sourceUrl', () => {
    const page = renderFaq('<p>a</p>', { sourceUrl: 'javascript:alert(1)', sourceTitle: 'Src' });
    expect(page).not.toContain('javascript:');
    const ok = renderFaq('<p>a</p>', { sourceUrl: 'https://www.aprs.org/', sourceTitle: 'Src' });
    expect(ok).toContain('href="https://www.aprs.org/"');
  });
});
