/**
 * Allowlist HTML sanitizer for CMS content rendered server-side (OPE-2034).
 *
 * Content comes from admin/MCP authors and from AI suggestions built out of
 * third-party web text, so it is treated as untrusted. The previous regex
 * denylist was bypassable (`<img src=x/onerror=…>`, `<svg/onload=…>`,
 * unquoted `javascript:` hrefs, nested `<scr<script>ipt>`).
 *
 * How it works: the input is tokenized the way an HTML5 parser tokenizes it
 * (tag names end at whitespace, `/` or `>`; attribute values may be quoted or
 * unquoted), then rebuilt from scratch:
 *   - only allowlisted elements are emitted; all others are dropped (their text
 *     content is kept, except for raw-text elements like <script>/<style>,
 *     whose content is dropped too);
 *   - only allowlisted attributes are emitted, always double-quoted and
 *     re-escaped, so a value can never break out of its attribute;
 *   - URL attributes must be relative or use http, https, mailto or tel;
 *   - ids are kept on headings only, for in-page links, and not every name is
 *     allowed (see safeId);
 *   - comments, doctypes and processing instructions are dropped;
 *   - stray `<` / `>` in text are escaped;
 *   - open elements are closed at the end so content can't leak into the page.
 *
 * Every scan moves forward only, so time grows linearly with the input: answers
 * can be 50,000 characters and this runs on each public page view.
 *
 * Pure string code with no DOM, so it runs in a Cloudflare Worker and in the
 * admin app alike.
 */

const VOID_TAGS = new Set(['br', 'hr', 'img', 'col']);

/** Elements whose content is not markup; they are dropped together with their content. */
const RAW_TEXT_TAGS = new Set([
  'script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed',
  'noframes', 'noscript', 'template', 'plaintext',
]);

const GLOBAL_ATTRS = ['title', 'class', 'lang', 'dir'];

/** Allowed elements and the attributes each may carry (in addition to GLOBAL_ATTRS). */
const ALLOWED: Record<string, string[]> = {
  p: [], br: [], hr: [], div: [], span: [],
  h1: ['id'], h2: ['id'], h3: ['id'], h4: ['id'], h5: ['id'], h6: ['id'],
  strong: [], b: [], em: [], i: [], u: [], s: [], strike: [], del: [], ins: [],
  sub: [], sup: [], small: [], mark: [], abbr: [], cite: [],
  code: [], pre: [], kbd: [], samp: [],
  blockquote: ['cite'], q: ['cite'],
  ul: [], ol: ['start', 'type', 'reversed'], li: ['value'],
  dl: [], dt: [], dd: [],
  a: ['href', 'target', 'rel'],
  img: ['src', 'alt', 'width', 'height'],
  table: ['style'], caption: [], colgroup: ['span'], col: ['span', 'style'],
  thead: [], tbody: [], tfoot: [], tr: [],
  th: ['colspan', 'rowspan', 'colwidth', 'scope'],
  td: ['colspan', 'rowspan', 'colwidth'],
  figure: [], figcaption: [],
  details: ['open'], summary: [],
};

const URL_ATTRS = new Set(['href', 'src', 'cite']);
const NUMERIC_ATTRS = new Set(['colspan', 'rowspan', 'span', 'width', 'height']);
/** List numbering may count from below zero. */
const SIGNED_NUMERIC_ATTRS = new Set(['start', 'value']);
const BOOLEAN_ATTRS = new Set(['reversed', 'open']);
const ALLOWED_SCHEMES = new Set(['http', 'https', 'mailto', 'tel']);

/**
 * Named entities decoded inside attribute values: every one in the HTML standard
 * that stands for ASCII text, so a URL's scheme is always checked in plain form.
 * All others stand for non-ASCII text, which can't be part of a scheme; they are
 * kept as written (see ENTITY_MARK).
 */
const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', AMP: '&', lt: '<', LT: '<', gt: '>', GT: '>', quot: '"', QUOT: '"', apos: "'",
  Tab: '\t', NewLine: '\n', colon: ':', sol: '/', bsol: '\\', num: '#', quest: '?',
  period: '.', comma: ',', semi: ';', excl: '!', percnt: '%', equals: '=', plus: '+',
  ast: '*', midast: '*', commat: '@', dollar: '$', Hat: '^', lowbar: '_', UnderBar: '_',
  grave: '`', DiacriticalGrave: '`', verbar: '|', vert: '|', VerticalLine: '|',
  lpar: '(', rpar: ')', lsqb: '[', lbrack: '[', rsqb: ']', rbrack: ']',
  lcub: '{', lbrace: '{', rcub: '}', rbrace: '}', fjlig: 'fj',
};

/**
 * Stands for the "&" of a named entity that is kept as written, between decoding
 * and escaping. Without it `caf&eacute;` would be escaped to `caf&amp;eacute;`.
 * U+FFFF is never a real character; it is removed from the input first, and a
 * numeric entity can't produce it, so content can't forge one.
 */
const ENTITY_MARK = '\uFFFF';

const hasOwn = (obj: object, key: string) => Object.prototype.hasOwnProperty.call(obj, key);

function decodeAttrEntities(value: string): string {
  return value.replace(/&(#[xX][0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]*);?/g, (match, body: string) => {
    if (body[0] === '#') {
      const hex = body[1] === 'x' || body[1] === 'X';
      const code = hex ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) || code === 0xffff) return '�';
      return String.fromCodePoint(code);
    }
    if (!match.endsWith(';')) return match;
    return hasOwn(NAMED_ENTITIES, body) ? NAMED_ENTITIES[body] : ENTITY_MARK + match.slice(1);
  });
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replaceAll(ENTITY_MARK, '&');
}

/** Trim C0 controls and spaces from both ends, as URL parsers do. */
function trimUrl(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) <= 0x20) start++;
  while (end > start && value.charCodeAt(end - 1) <= 0x20) end--;
  return value.slice(start, end);
}

/**
 * Return the URL (with tab/newline characters removed) if it is relative or
 * uses an allowed scheme (http, https, mailto, tel); otherwise null.
 */
export function safeUrl(value: string): string | null {
  // Browsers strip ASCII tab/CR/LF anywhere in a URL and trim C0 controls/space at the ends.
  const cleaned = trimUrl(value.replace(/[\t\n\r]/g, ''));
  if (/[\u0000-\u001f\u007f]/.test(cleaned)) return null;
  const scheme = /^([a-zA-Z][a-zA-Z0-9+.\-]*):/.exec(cleaned);
  if (scheme && !ALLOWED_SCHEMES.has(scheme[1].toLowerCase())) return null;
  return cleaned;
}

/** True only for absolute http(s) URLs (used for off-site source links). */
export function isHttpUrl(value: string | null | undefined): value is string {
  return typeof value === 'string' && /^https?:\/\//i.test(value);
}

/** Text of an HTML fragment for a description or preview. Not a sanitizer: escape the result. */
export function stripTags(html: string): string {
  return html.replace(/<[^<>]*>/g, '');
}

/** One-word names that `document` or a `<form>` already uses (Chromium 151, Firefox 153). */
const DOM_NAMES = new Set((
  'action after all anchors animate append applets attributes autocapitalize autocomplete autocorrect autofocus '
  + 'before blur body charset children clear click close closest constructor contains cookie dataset dir doctype '
  + 'domain draggable elements embeds encoding enctype evaluate focus fonts forms fullscreen head hidden id images '
  + 'implementation inert lang length links location matches method name nonce normalize open part plugins popover '
  + 'prefix prepend prerendering pseudo referrer rel remove reset role scripts scroll slot spellcheck style submit '
  + 'target timeline title translate url when write writeln'
).split(' '));

/**
 * A heading id that is safe to keep, or null. An element's id also becomes a
 * property of `window` ("DOM clobbering"), so an id must not pass for something a
 * script reads:
 *  - a name with a hyphen (most slugs) can't be a script variable or a DOM property;
 *  - otherwise camelCase names, event handler names and the one-word names
 *    `document` and forms use are refused.
 * Headings can't add properties to `document` or a form in any case; only
 * elements such as img and input do, and those never keep an id.
 */
function safeId(value: string): string | null {
  if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,99}$/.test(value)) return null;
  if (value.includes('-')) return value;
  if (/^[a-z].*[A-Z]/.test(value) || /^on[a-z]{3,}$/i.test(value) || DOM_NAMES.has(value.toLowerCase())) return null;
  return value;
}

function cleanAttr(tag: string, name: string, rawValue: string): string | null {
  const value = decodeAttrEntities(rawValue);
  if (URL_ATTRS.has(name)) return safeUrl(value);
  if (NUMERIC_ATTRS.has(name)) return /^\s*\d{1,6}\s*$/.test(value) ? value.trim() : null;
  if (SIGNED_NUMERIC_ATTRS.has(name)) return /^\s*-?\d{1,6}\s*$/.test(value) ? value.trim() : null;
  if (BOOLEAN_ATTRS.has(name)) return '';
  switch (name) {
    case 'id': return safeId(value);
    case 'colwidth': return /^\d{1,5}(,\d{1,5})*$/.test(value) ? value : null;
    case 'target': return value === '_blank' ? value : null;
    case 'rel': return /^[a-zA-Z\s]*$/.test(value) ? value : null;
    case 'type': return /^[1aAiI]$/.test(value) ? value : null;
    case 'scope': return /^(row|col|rowgroup|colgroup)$/i.test(value) ? value : null;
    case 'dir': return /^(ltr|rtl|auto)$/i.test(value) ? value : null;
    // Only the column widths TipTap's resizable tables write, e.g. "min-width: 75px" / "width: 120px;"
    case 'style':
      return (tag === 'table' || tag === 'col') && /^\s*(min-)?width:\s*\d{1,5}(\.\d+)?px;?\s*$/i.test(value)
        ? value.trim()
        : null;
    default: return value;
  }
}

interface Attr { name: string; value: string }

const isWs = (ch: string | undefined) => ch === ' ' || ch === '\t' || ch === '\n' || ch === '\f' || ch === '\r';
const isAlpha = (ch: string | undefined) => ch !== undefined && /[a-zA-Z]/.test(ch);

/**
 * Parse attributes starting at `i` (just after the tag name) up to and including
 * the closing `>`, following the HTML5 tokenizer. Returns the index after `>`,
 * or -1 if the input ends first (a browser drops such a tag too).
 */
function parseAttrs(html: string, i: number, attrs: Attr[]): number {
  const n = html.length;
  while (i < n) {
    const ch = html[i];
    if (isWs(ch) || ch === '/') { i++; continue; }
    if (ch === '>') return i + 1;
    // Attribute name: the first char may be '=' (HTML5 quirk); then up to ws, '/', '>' or '='.
    let start = i;
    i++;
    while (i < n && !isWs(html[i]) && html[i] !== '/' && html[i] !== '>' && html[i] !== '=') i++;
    const name = html.slice(start, i).toLowerCase();
    while (i < n && isWs(html[i])) i++;
    if (html[i] !== '=') { attrs.push({ name, value: '' }); continue; }
    i++;
    while (i < n && isWs(html[i])) i++;
    if (i >= n) return -1;
    const q = html[i];
    let value: string;
    if (q === '"' || q === "'") {
      const end = html.indexOf(q, i + 1);
      if (end === -1) return -1;
      value = html.slice(i + 1, end);
      i = end + 1;
    } else if (q === '>') {
      value = '';
    } else {
      start = i;
      while (i < n && !isWs(html[i]) && html[i] !== '>') i++;
      value = html.slice(start, i);
    }
    attrs.push({ name, value });
  }
  return -1;
}

function renderStartTag(tag: string, attrs: Attr[]): string {
  const allowed = ALLOWED[tag];
  const seen = new Set<string>();
  let out = '<' + tag;
  let blankTarget = false;
  let rel = '';
  for (const { name, value } of attrs) {
    if (seen.has(name)) continue; // browsers keep the first occurrence
    seen.add(name);
    if (!allowed.includes(name) && !GLOBAL_ATTRS.includes(name)) continue;
    const clean = cleanAttr(tag, name, value);
    if (clean === null) continue;
    if (name === 'rel') { rel = clean; continue; }
    if (name === 'target') blankTarget = true;
    out += BOOLEAN_ATTRS.has(name) ? ` ${name}` : ` ${name}="${escapeAttr(clean)}"`;
  }
  if (tag === 'a') {
    const tokens = new Set(rel.toLowerCase().split(/\s+/).filter(Boolean));
    if (blankTarget) { tokens.add('noopener'); tokens.add('noreferrer'); }
    if (tokens.size > 0) out += ` rel="${[...tokens].join(' ')}"`;
  }
  return out + '>';
}

export function sanitizeHtml(html: string): string {
  const input = String(html ?? '').replace(/[\u0000\uFFFF]/g, '');
  const n = input.length;
  const stack: string[] = [];
  // How many of each tag are open, so a stray end tag doesn't search the stack.
  const openCount = new Map<string, number>();
  const closeLast = () => {
    const tag = stack.pop()!;
    openCount.set(tag, openCount.get(tag)! - 1);
    out += `</${tag}>`;
    return tag;
  };
  let out = '';
  let i = 0;

  while (i < n) {
    const lt = input.indexOf('<', i);
    const textEnd = lt === -1 ? n : lt;
    if (textEnd > i) out += input.slice(i, textEnd).replace(/>/g, '&gt;');
    if (lt === -1) break;
    i = lt;
    const next = input[i + 1];

    // Comment: drop through the next "-->" (or to the end if unterminated).
    if (input.startsWith('<!--', i)) {
      const end = input.indexOf('-->', i + 4);
      i = end === -1 ? n : end + 3;
      continue;
    }
    // Doctype, CDATA, processing instruction, "</ x>" bogus comment: drop through '>'.
    if (next === '!' || next === '?' || (next === '/' && input[i + 2] !== undefined && !isAlpha(input[i + 2]))) {
      const end = input.indexOf('>', i + 2);
      i = end === -1 ? n : end + 1;
      continue;
    }

    const isEnd = next === '/';
    const nameStart = i + (isEnd ? 2 : 1);
    if (!isAlpha(input[nameStart])) {
      // Not a tag: a literal '<'.
      out += '&lt;';
      i++;
      continue;
    }
    let j = nameStart;
    while (j < n && !isWs(input[j]) && input[j] !== '/' && input[j] !== '>') j++;
    const tag = input.slice(nameStart, j).toLowerCase();
    const attrs: Attr[] = [];
    const after = parseAttrs(input, j, attrs);
    if (after === -1) break; // unterminated tag: dropped, as a browser would
    i = after;

    if (isEnd) {
      if (!openCount.get(tag)) continue; // stray or disallowed end tag
      while (closeLast() !== tag); // also closes anything left open inside it
      continue;
    }

    if (RAW_TEXT_TAGS.has(tag)) {
      if (tag === 'plaintext') { i = n; continue; }
      const close = new RegExp(`</${tag}[\\t\\n\\f\\r />]`, 'i').exec(input.slice(i));
      if (!close) { i = n; continue; }
      const gt = input.indexOf('>', i + close.index);
      i = gt === -1 ? n : gt + 1;
      continue;
    }

    if (!hasOwn(ALLOWED, tag)) continue;
    out += renderStartTag(tag, attrs);
    if (!VOID_TAGS.has(tag)) {
      stack.push(tag);
      openCount.set(tag, (openCount.get(tag) ?? 0) + 1);
    }
  }

  while (stack.length > 0) closeLast();
  return out;
}
