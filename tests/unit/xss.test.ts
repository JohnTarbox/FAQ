/**
 * OPE-2034: stored-XSS payloads from the audit, plus the formatting the
 * allowlist sanitizer must keep. Each payload is checked at the sanitizer and,
 * where the finding was proven on a page, through the real page component.
 */
import { describe, it, expect } from 'vitest';
import { jsx } from 'hono/jsx';
import { sanitizeHtml, safeUrl, isHttpUrl, stripTags } from '../../src/utils/sanitize';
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

describe('sanitizeHtml: named entities in attributes', () => {
  it('keeps them as written instead of escaping them again', () => {
    for (const html of [
      '<img src="/a.png" alt="caf&eacute; &mdash; 5&nbsp;W &copy; &notin;">',
      '<a href="/caf&eacute;?a=1&amp;b=2" title="&lt;N0CALL&gt; &amp; co">x</a>',
      '<p title="&amp;eacute; is how you write it">x</p>',
    ]) {
      const out = sanitizeHtml(html);
      expect(out).toBe(html);
      expect(sanitizeHtml(out)).toBe(out);
    }
  });

  // Every named character reference in the HTML standard that stands for ASCII
  // text. Any of them could help spell a scheme, so each must be decoded before
  // the scheme check. All others give non-ASCII text, which no scheme can contain.
  const ASCII_ENTITIES = ('AMP DiacriticalGrave GT Hat LT NewLine QUOT Tab UnderBar VerticalLine amp apos ast bsol colon comma '
    + 'commat dollar equals excl fjlig grave gt lbrace lbrack lcub lowbar lpar lsqb lt midast num percnt period plus quest quot '
    + 'rbrace rbrack rcub rpar rsqb semi sol verbar vert').split(' ');

  it('no named entity can smuggle a script URL', () => {
    for (const e of [...ASCII_ENTITIES, 'nbsp', 'eacute', 'ZeroWidthSpace', 'nosuchentity']) {
      for (const url of [`&${e};javascript:alert(1)`, `java&${e};script:alert(1)`, `javascript&${e};alert(1)`, `javascript&${e};:alert(1)`, `&#106;avascript&${e};&#58;alert(1)`]) {
        const out = sanitizeHtml(`<a href="${url}">x</a>`);
        expectInert(out);
        // None of the ASCII ones may reach the browser as an entity it would decode.
        if (ASCII_ENTITIES.includes(e) && !['amp', 'lt', 'gt', 'quot'].includes(e)) expect(out, url).not.toContain(`&${e};`);
      }
    }
    for (const url of ['javascript&colon;alert(1)', 'java&Tab;script&colon;alert(1)', 'java&NewLine;script:alert(1)', '&Tab;javascript:alert(1)']) {
      expect(sanitizeHtml(`<a href="${url}">x</a>`), url).toBe('<a>x</a>');
    }
  });

  it('an escaped ampersand does not turn into an entity', () => {
    expect(sanitizeHtml('<a href="java&amp;Tab;script:alert(1)">x</a>')).toBe('<a href="java&amp;Tab;script:alert(1)">x</a>');
    expect(sanitizeHtml('<a href="javascript&amp;colon;alert(1)">x</a>')).toBe('<a href="javascript&amp;colon;alert(1)">x</a>');
  });

  it('the internal marker cannot be injected', () => {
    for (const marker of ['\u{ffff}', '&#xffff;', '&#65535;', '\x00']) {
      expect(sanitizeHtml(`<a href="javascript${marker}colon;alert(1)">x</a>`)).not.toMatch(/&colon;/);
    }
  });
});

describe('sanitizeHtml: content the allowlist must not lose', () => {
  const kept = [
    '<h2 id="getting-started">Start</h2><p><a href="#getting-started">Jump</a></p>',
    '<h3 id="setup">Setup</h3><h4 id="Step_2">Two</h4>',
    '<a href="tel:+12075550100">call</a>',
    '<details open><summary>More</summary><p>Body</p></details><details><summary>s</summary></details>',
    '<ol start="-3"><li value="-1">x</li></ol>',
  ];
  for (const html of kept) {
    it(`keeps ${html.slice(0, 50)}`, () => expect(sanitizeHtml(html)).toBe(html));
  }

  it('drops heading ids that name a document, form or object property', () => {
    for (const id of ['location', 'cookie', 'forms', 'body', 'title', 'action', 'submit', 'elements', 'constructor', 'getElementById', 'innerHTML', 'URL', 'Cookie', 'onclick']) {
      expect(sanitizeHtml(`<h2 id="${id}">x</h2>`), id).toBe('<h2>x</h2>');
    }
  });

  it('drops heading ids outside the safe characters, and ids on other elements', () => {
    for (const id of ['', '1a', '_x', '__proto__', 'a b', 'a.b', 'a[b]', 'a:b', 'a&quot;b', 'caf&eacute;', 'x'.repeat(101)]) {
      expect(sanitizeHtml(`<h2 id="${id}">x</h2>`), id).toBe('<h2>x</h2>');
    }
    expect(sanitizeHtml('<p id="setup-x">a</p><a id="setup-x">b</a><img id="setup-x" src="/a.png">')).toBe('<p>a</p><a>b</a><img src="/a.png">');
  });

  it('drops a start or value that is not a plain integer', () => {
    for (const v of ['--1', '-', '1.5', '+1', '1e3', '-9999999']) {
      expect(sanitizeHtml(`<ol start="${v}"><li value="${v}">x</li></ol>`), v).toBe('<ol><li>x</li></ol>');
    }
    expect(sanitizeHtml('<img src="/a.png" width="-5">')).toBe('<img src="/a.png">');
  });
});

describe('sanitizeHtml: style on tables', () => {
  it('refuses anything but a single pixel width', () => {
    for (const style of [
      'color:red',
      'background:url(https://evil.example/x)',
      'width:100px;background:url(//evil.example/x)',
      'width:100px;position:fixed;top:0',
      'position:fixed;width:100px',
      'width:expression(alert(1))',
      'width:calc(100px)',
      'width:100%',
      'width:-5px',
      'width:100px/**/;color:red',
      'width:100px&semi;color:red',
      'width&colon;100px;color&colon;red',
      '--x:1',
    ]) {
      expect(sanitizeHtml(`<table style="${style}"><colgroup><col style="${style}"></colgroup></table>`), style)
        .toBe('<table><colgroup><col></colgroup></table>');
    }
    // Other elements get no style at all, not even a width.
    expect(sanitizeHtml('<p style="width:100px">x</p><div style="width:100px">y</div>')).toBe('<p>x</p><div>y</div>');
  });
});

describe('long inputs take linear time', () => {
  // Each shape is built to make one scan restart or backtrack. At this size the
  // quadratic versions took seconds; linear work takes a few milliseconds.
  const N = 200_000;
  const fill = (s: string, n = N) => s.repeat(Math.floor(n / s.length));
  const shapes: Record<string, string> = {
    'spaces inside a URL': `<a href="a${fill(' ')}b">x</a>`,
    'control characters inside a URL': `<a href="a${fill('&#1;')}b">x</a>`,
    'open tags then stray end tags': fill('<b>', N / 2) + fill('</i>', N / 2),
    'nested tags closed in order': fill('<b>', N / 2) + fill('</b>', N / 2),
    'only <': fill('<'),
    'unfinished tags': fill('<a '),
    'unfinished comments': fill('<!--'),
    'unfinished quotes': fill('<p a="'),
    'script pairs': fill('<script></script>'),
    'near-miss script end': '<script>' + fill('</scrip') + '</script>',
    'many attributes': `<p ${fill('a ')}>`,
    'many distinct attributes': `<p ${Array.from({ length: N / 8 }, (_, i) => `a${i}`).join(' ')}>`,
    'ampersands': `<a title="${fill('&')}">`,
    'digits in an entity': `<a title="&#${fill('9')};">`,
    'spaces in a number': `<td colspan="${fill(' ')}x">`,
    'spaces in a style': `<table style="width:1px${fill(' ')}x">`,
    'spaces in rel': `<a rel="${fill(' ')}1">`,
    'colwidth list': `<td colwidth="${fill('1,')}x">`,
    'heading id': `<h2 id="${fill('a')}!">`,
  };
  for (const [name, html] of Object.entries(shapes)) {
    it(`sanitizeHtml: ${name}`, () => { sanitizeHtml(html); }, 1000);
  }
  it('safeUrl: spaces inside a URL', () => { safeUrl(`a${fill(' ')}b`); }, 1000);
  it('stripTags: only <', () => {
    expect(stripTags(fill('<'))).toBe(fill('<'));
    expect(stripTags('<p class="x">Hi <b>there</b></p>')).toBe('Hi there');
  }, 1000);
});

describe('safeUrl / isHttpUrl', () => {
  it('allows relative, http, https, mailto and tel', () => {
    for (const u of ['tel:+12075550100', '/a', 'a/b', '#x', '?q=1', '//cdn.example.org/x', 'http://a', 'HTTPS://a', 'mailto:a@b.c']) {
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
