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
 *   - URL attributes must be relative or use http, https or mailto;
 *   - comments, doctypes and processing instructions are dropped;
 *   - stray `<` / `>` in text are escaped;
 *   - open elements are closed at the end so content can't leak into the page.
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
  h1: [], h2: [], h3: [], h4: [], h5: [], h6: [],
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
};

const URL_ATTRS = new Set(['href', 'src', 'cite']);
const NUMERIC_ATTRS = new Set(['colspan', 'rowspan', 'span', 'start', 'value', 'width', 'height']);
const ALLOWED_SCHEMES = new Set(['http', 'https', 'mailto']);

/** Named entities decoded inside attribute values. Anything else stays literal (and is re-escaped). */
const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  colon: ':', Tab: '\t', NewLine: '\n', sol: '/', lpar: '(', rpar: ')',
  period: '.', comma: ',', excl: '!', num: '#', percnt: '%', quest: '?',
  equals: '=', plus: '+', semi: ';', bsol: '\\', grave: '`', lowbar: '_',
};

const hasOwn = (obj: object, key: string) => Object.prototype.hasOwnProperty.call(obj, key);

function decodeAttrEntities(value: string): string {
  return value.replace(/&(#[xX][0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]*);?/g, (match, body: string) => {
    if (body[0] === '#') {
      const hex = body[1] === 'x' || body[1] === 'X';
      const code = hex ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return '�';
      return String.fromCodePoint(code);
    }
    if (!match.endsWith(';')) return match;
    return hasOwn(NAMED_ENTITIES, body) ? NAMED_ENTITIES[body] : match;
  });
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Return the URL (with tab/newline characters removed) if it is relative or
 * uses an allowed scheme (http, https, mailto); otherwise null.
 */
export function safeUrl(value: string): string | null {
  // Browsers strip ASCII tab/CR/LF anywhere in a URL and trim C0 controls/space at the ends.
  const cleaned = value.replace(/[\t\n\r]/g, '').replace(/^[\u0000- ]+|[\u0000- ]+$/g, '');
  if (/[\u0000-\u001f\u007f]/.test(cleaned)) return null;
  const scheme = /^([a-zA-Z][a-zA-Z0-9+.\-]*):/.exec(cleaned);
  if (scheme && !ALLOWED_SCHEMES.has(scheme[1].toLowerCase())) return null;
  return cleaned;
}

/** True only for absolute http(s) URLs (used for off-site source links). */
export function isHttpUrl(value: string | null | undefined): value is string {
  return typeof value === 'string' && /^https?:\/\//i.test(value);
}

function cleanAttr(tag: string, name: string, rawValue: string): string | null {
  const value = decodeAttrEntities(rawValue);
  if (URL_ATTRS.has(name)) return safeUrl(value);
  if (NUMERIC_ATTRS.has(name)) return /^\s*\d{1,6}\s*$/.test(value) ? value.trim() : null;
  switch (name) {
    case 'colwidth': return /^\d{1,5}(,\d{1,5})*$/.test(value) ? value : null;
    case 'target': return value === '_blank' ? value : null;
    case 'rel': return /^[a-zA-Z\s]*$/.test(value) ? value : null;
    case 'type': return /^[1aAiI]$/.test(value) ? value : null;
    case 'reversed': return '';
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
    out += name === 'reversed' ? ' reversed' : ` ${name}="${escapeAttr(clean)}"`;
  }
  if (tag === 'a') {
    const tokens = new Set(rel.toLowerCase().split(/\s+/).filter(Boolean));
    if (blankTarget) { tokens.add('noopener'); tokens.add('noreferrer'); }
    if (tokens.size > 0) out += ` rel="${[...tokens].join(' ')}"`;
  }
  return out + '>';
}

export function sanitizeHtml(html: string): string {
  const input = String(html ?? '').replace(/\u0000/g, '');
  const n = input.length;
  const stack: string[] = [];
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
      const idx = stack.lastIndexOf(tag);
      if (idx === -1) continue; // stray or disallowed end tag
      while (stack.length > idx) out += `</${stack.pop()}>`;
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
    if (!VOID_TAGS.has(tag)) stack.push(tag);
  }

  while (stack.length > 0) out += `</${stack.pop()}>`;
  return out;
}
