/**
 * Linear O(N) non-backtracking XML/XHTML scanning & single-pass entity decoding helpers
 * shared by the TideHand EPUB reader (`epub-reader.ts`).
 */

import { redactInlineSecrets } from '../policy/redact';

const PLAIN_TEXT_BLOCK_BREAK_TAGS: ReadonlySet<string> = new Set([
  'p',
  'div',
  'li',
  'tr',
  'blockquote',
  'section',
  'article',
  'header',
  'footer',
  'aside',
  'nav',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'dt',
  'dd',
  'pre',
  'hr',
]);

const NAMED_HTML_XML_ENTITIES: Readonly<Record<string, string>> = Object.freeze({
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  amp: '&',
  nbsp: '\u00a0',
  ensp: '\u2002',
  emsp: '\u2003',
  thinsp: '\u2009',
  shy: '',
  mdash: '\u2014',
  ndash: '\u2013',
  hellip: '\u2026',
  ldquo: '\u201c',
  rdquo: '\u201d',
  lsquo: '\u2018',
  rsquo: '\u2019',
  laquo: '\u00ab',
  raquo: '\u00bb',
  copy: '\u00a9',
  reg: '\u00ae',
  trade: '\u2122',
  times: '\u00d7',
  divide: '\u00f7',
  plusmn: '\u00b1',
  deg: '\u00b0',
  middot: '\u00b7',
  bull: '\u2022',
  sect: '\u00a7',
  para: '\u00b6',
  cent: '\u00a2',
  pound: '\u00a3',
  yen: '\u00a5',
  euro: '\u20ac',
  frac12: '\u00bd',
  frac14: '\u00bc',
  frac34: '\u00be',
  minus: '\u2212',
  rarr: '\u2192',
  larr: '\u2190',
  uarr: '\u2191',
  darr: '\u2193',
  harr: '\u2194',
  le: '\u2264',
  ge: '\u2265',
  ne: '\u2260',
  approx: '\u2248',
  infin: '\u221e',
});

export function capEpubText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return maxChars <= 1 ? value.slice(0, maxChars) : `${value.slice(0, maxChars - 1)}…`;
}

function escapeCdataInterior(raw: string): string {
  return raw.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

/**
 * Single-pass XML + common HTML named & numeric entity decoder.
 * Never double-unescapes (e.g. `&#38;lt;` -> `&lt;`) and drops invalid Unicode code points safely.
 */
export function decodeXmlHtmlEntities(value: string): string {
  if (!value.includes('&')) return value;
  return value.replace(
    /&(?:#x([0-9a-fA-F]{1,8})|#(\d{1,10})|([a-zA-Z][a-zA-Z0-9]{1,15}));/g,
    (full, hex, dec, named) => {
      if (named) {
        const mapped = NAMED_HTML_XML_ENTITIES[named] ?? NAMED_HTML_XML_ENTITIES[named.toLowerCase()];
        return mapped !== undefined ? mapped : full;
      }
      const cp = hex ? Number.parseInt(hex, 16) : Number.parseInt(dec, 10);
      if (!Number.isInteger(cp) || cp < 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
        return '';
      }
      return String.fromCodePoint(cp);
    },
  );
}

export function isTagNameBoundary(ch: string | undefined): boolean {
  return !ch || ch === '>' || ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '/';
}

/**
 * Parses tag attributes linearly without regex backtracking into a null-prototype map.
 */
export function parseXmlAttrs(attrsStr: string): Record<string, string> {
  const out = Object.create(null) as Record<string, string>;
  const len = attrsStr.length;
  let i = 0;
  while (i < len) {
    while (i < len && /\s/.test(attrsStr[i]!)) i += 1;
    if (i >= len) break;
    const nameStart = i;
    while (i < len && !/[\s=/>]/.test(attrsStr[i]!)) i += 1;
    const name = attrsStr.slice(nameStart, i).toLowerCase();
    while (i < len && /\s/.test(attrsStr[i]!)) i += 1;
    if (!name || attrsStr[i] !== '=') {
      if (i === nameStart) i += 1;
      continue;
    }
    i += 1;
    while (i < len && /\s/.test(attrsStr[i]!)) i += 1;
    if (i >= len) break;
    const quote = attrsStr[i];
    if (quote === '"' || quote === "'") {
      i += 1;
      const valStart = i;
      const valEnd = attrsStr.indexOf(quote, i);
      if (valEnd < 0) break;
      out[name] = decodeXmlHtmlEntities(attrsStr.slice(valStart, valEnd));
      i = valEnd + 1;
    } else {
      const valStart = i;
      while (i < len && !/[\s/>]/.test(attrsStr[i]!)) i += 1;
      out[name] = decodeXmlHtmlEntities(attrsStr.slice(valStart, i));
    }
  }
  return out;
}

/**
 * Unwraps `<![CDATA[...]]>` safely and strips XML comments, processing instructions, and `<!DOCTYPE ...>` in O(N).
 */
export function stripXmlPrologAndComments(input: string): string {
  const parts: string[] = [];
  const len = input.length;
  let pos = 0;
  let copyFrom = 0;
  while (pos < len) {
    const lt = input.indexOf('<', pos);
    if (lt < 0) break;
    if (input.startsWith('<![CDATA[', lt)) {
      parts.push(input.slice(copyFrom, lt));
      const end = input.indexOf(']]>', lt + 9);
      const rawCdata = end < 0 ? input.slice(lt + 9) : input.slice(lt + 9, end);
      parts.push(escapeCdataInterior(rawCdata));
      pos = end < 0 ? len : end + 3;
      copyFrom = pos;
      continue;
    }
    if (input.startsWith('<!--', lt)) {
      parts.push(input.slice(copyFrom, lt));
      const end = input.indexOf('-->', lt + 4);
      if (end < 0) {
        copyFrom = len;
        break;
      }
      pos = end + 3;
      copyFrom = pos;
      continue;
    }
    if (input.startsWith('<?', lt)) {
      parts.push(input.slice(copyFrom, lt));
      const end = input.indexOf('?>', lt + 2);
      if (end < 0) {
        copyFrom = len;
        break;
      }
      pos = end + 2;
      copyFrom = pos;
      continue;
    }
    if (input.startsWith('<!DOCTYPE', lt) || input.startsWith('<!doctype', lt)) {
      parts.push(input.slice(copyFrom, lt));
      const end = input.indexOf('>', lt + 9);
      if (end < 0) {
        copyFrom = len;
        break;
      }
      pos = end + 1;
      copyFrom = pos;
      continue;
    }
    pos = lt + 1;
  }
  if (copyFrom < len) parts.push(input.slice(copyFrom));
  return parts.join('');
}

/**
 * Strips all occurrences of `<tagName>...</tagName>` (case-insensitive, O(N) linear scan).
 */
export function stripTagBlocksCI(xml: string, tagName: string): string {
  const lower = xml.toLowerCase();
  const openPrefix = `<${tagName.toLowerCase()}`;
  const closeTag = `</${tagName.toLowerCase()}>`;
  const parts: string[] = [];
  const len = xml.length;
  let pos = 0;
  let copyFrom = 0;

  while (pos < len) {
    const start = lower.indexOf(openPrefix, pos);
    if (start < 0) break;
    if (!isTagNameBoundary(lower[start + openPrefix.length])) {
      pos = start + openPrefix.length;
      continue;
    }
    const openEnd = lower.indexOf('>', start + openPrefix.length);
    if (openEnd < 0) {
      parts.push(xml.slice(copyFrom, start));
      copyFrom = len;
      break;
    }
    if (lower[openEnd - 1] === '/') {
      parts.push(xml.slice(copyFrom, start));
      pos = openEnd + 1;
      copyFrom = pos;
      continue;
    }
    let depth = 1;
    let cursor = openEnd + 1;
    while (depth > 0 && cursor < len) {
      const nextOpen = lower.indexOf(openPrefix, cursor);
      const nextClose = lower.indexOf(closeTag, cursor);
      if (nextClose < 0) {
        cursor = len;
        break;
      }
      if (nextOpen >= 0 && nextOpen < nextClose) {
        if (isTagNameBoundary(lower[nextOpen + openPrefix.length])) {
          const nestedEnd = lower.indexOf('>', nextOpen + openPrefix.length);
          if (nestedEnd < 0) {
            cursor = len;
            break;
          }
          if (lower[nestedEnd - 1] !== '/') depth += 1;
          cursor = nestedEnd + 1;
        } else {
          cursor = nextOpen + openPrefix.length;
        }
      } else {
        depth -= 1;
        cursor = nextClose + closeTag.length;
      }
    }
    parts.push(xml.slice(copyFrom, start));
    pos = cursor;
    copyFrom = cursor;
  }
  if (copyFrom < len) parts.push(xml.slice(copyFrom));
  return parts.join('');
}

/**
 * Extracts elements matching `tagName` (case-insensitive).
 */
export function findElementsCI(
  xml: string,
  tagName: string,
  options: { allowNested?: boolean; maxItems?: number } = {},
): Array<{ attrs: Record<string, string>; inner: string }> {
  const lower = xml.toLowerCase();
  const target = tagName.toLowerCase();
  const openPrefix = `<${target}`;
  const closeTag = `</${target}>`;
  const maxItems = options.maxItems ?? 10_000;
  const allowNested = options.allowNested === true;
  const out: Array<{ attrs: Record<string, string>; inner: string }> = [];
  const len = xml.length;
  let pos = 0;

  while (pos < len && out.length < maxItems) {
    const start = lower.indexOf(openPrefix, pos);
    if (start < 0) break;
    if (!isTagNameBoundary(lower[start + openPrefix.length])) {
      pos = start + openPrefix.length;
      continue;
    }
    const openEnd = lower.indexOf('>', start + openPrefix.length);
    if (openEnd < 0) break;
    const selfClosing = lower[openEnd - 1] === '/';
    const attrsRaw = xml.slice(start + openPrefix.length, selfClosing ? openEnd - 1 : openEnd);
    const attrs = parseXmlAttrs(attrsRaw);
    if (selfClosing) {
      out.push({ attrs, inner: '' });
      pos = openEnd + 1;
      continue;
    }
    if (!allowNested) {
      const closeIdx = lower.indexOf(closeTag, openEnd + 1);
      if (closeIdx < 0) break;
      out.push({ attrs, inner: xml.slice(openEnd + 1, closeIdx) });
      pos = closeIdx + closeTag.length;
      continue;
    }
    let depth = 1;
    let cursor = openEnd + 1;
    let matchedClose = -1;
    while (depth > 0 && cursor < len) {
      const nextOpen = lower.indexOf(openPrefix, cursor);
      const nextClose = lower.indexOf(closeTag, cursor);
      if (nextClose < 0) {
        cursor = len;
        break;
      }
      if (nextOpen >= 0 && nextOpen < nextClose) {
        if (isTagNameBoundary(lower[nextOpen + openPrefix.length])) {
          const nestedEnd = lower.indexOf('>', nextOpen + openPrefix.length);
          if (nestedEnd < 0) {
            cursor = len;
            break;
          }
          if (lower[nestedEnd - 1] !== '/') depth += 1;
          cursor = nestedEnd + 1;
        } else {
          cursor = nextOpen + openPrefix.length;
        }
      } else {
        depth -= 1;
        if (depth === 0) matchedClose = nextClose;
        cursor = nextClose + closeTag.length;
      }
    }
    if (matchedClose < 0) break;
    out.push({ attrs, inner: xml.slice(openEnd + 1, matchedClose) });
    pos = cursor;
  }

  return out;
}

/**
 * Strips all XML/HTML tags linearly in O(N), turning `<br>` into newlines, separating
 * closing block elements with spaces, unwrapping CDATA, and decoding entities once.
 */
export function extractPlainTextFromHtml(fragment: string, preserveWhitespace = false): string {
  const parts: string[] = [];
  const len = fragment.length;
  let pos = 0;
  while (pos < len) {
    const lt = fragment.indexOf('<', pos);
    if (lt < 0) {
      parts.push(fragment.slice(pos));
      break;
    }
    if (lt > pos) {
      parts.push(fragment.slice(pos, lt));
    }
    if (fragment.startsWith('<![CDATA[', lt)) {
      const end = fragment.indexOf(']]>', lt + 9);
      const rawCdata = end < 0 ? fragment.slice(lt + 9) : fragment.slice(lt + 9, end);
      parts.push(escapeCdataInterior(rawCdata));
      pos = end < 0 ? len : end + 3;
      continue;
    }
    const gt = fragment.indexOf('>', lt + 1);
    if (gt < 0) break;
    const tagRaw = fragment
      .slice(lt + 1, gt)
      .trim()
      .toLowerCase();
    if (tagRaw === 'br' || tagRaw === 'br/' || tagRaw.startsWith('br ')) {
      parts.push('\n');
    } else if (!preserveWhitespace && tagRaw) {
      const isClose = tagRaw.startsWith('/');
      const token = (isClose ? tagRaw.slice(1) : tagRaw).split(/[\s/]/)[0] ?? '';
      if (PLAIN_TEXT_BLOCK_BREAK_TAGS.has(token) && (isClose || token === 'hr')) {
        parts.push(' ');
      }
    }
    pos = gt + 1;
  }
  const decoded = decodeXmlHtmlEntities(parts.join(''));
  const redacted = redactInlineSecrets(decoded);
  if (preserveWhitespace) {
    return redacted.replace(/\r\n?/g, '\n').trim();
  }
  return redacted
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
