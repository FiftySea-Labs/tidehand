/**
 * Zero-dependency clipboard HTML -> Clean GFM Markdown converter.
 * Works both in browser DOM (when `DOMParser` is available) and in pure string fallback mode,
 * sanitizing scripts/styles and preserving headings, bold/italic/strike, links, lists, tables,
 * blockquotes, and fenced code blocks.
 */

function decodeBasicEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (full, n: string) => {
      const cp = Number(n);
      return Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
    })
    .replace(/&#x([0-9a-f]+);/gi, (full, h: string) => {
      const cp = parseInt(h, 16);
      return Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
    });
}

function isSafeHttpUrl(href: string): boolean {
  return /^(?:https?:|mailto:|#)/i.test(href.trim());
}

/**
 * Heuristic check to determine whether clipboard HTML actually carries rich formatting
 * worth converting (rather than plain text wrapped in VS Code / terminal `<div><span>` styling).
 */
export function hasMeaningfulRichHtml(html: string): boolean {
  if (!html || html.length > 500_000) return false;
  // Skip IDE / code-editor syntax-colored clipboard snippets that should stay plain text.
  if (/meta[^>]+charset.*<div[^>]+style="[^"]*font-family:[^"]*mono/i.test(html)) return false;
  return /<(?:h[1-6]|strong|b|em|i|del|s|a\s+href|ul|ol|li|blockquote|pre|table|tr|th|td|hr|code)\b/i.test(html);
}

interface DomLikeNode {
  nodeType: number;
  nodeName: string;
  textContent: string | null;
  childNodes: ArrayLike<DomLikeNode>;
  getAttribute?: (name: string) => string | null;
}

function walkDomNode(node: DomLikeNode, listDepth = 0): string {
  // TEXT_NODE
  if (node.nodeType === 3) {
    return (node.textContent ?? '').replace(/\u00a0/g, ' ');
  }
  // Ignore non-element nodes (comments, etc.)
  if (node.nodeType !== 1) return '';

  const tag = node.nodeName.toLowerCase();
  if (
    tag === 'script' ||
    tag === 'style' ||
    tag === 'noscript' ||
    tag === 'meta' ||
    tag === 'head' ||
    tag === 'title'
  ) {
    return '';
  }

  const children = () =>
    Array.from(node.childNodes)
      .map((child) => walkDomNode(child, listDepth))
      .join('');

  if (/^h[1-6]$/.test(tag)) {
    const level = Number(tag[1]);
    const text = children().replace(/\s+/g, ' ').trim();
    return text ? `\n\n${'#'.repeat(level)} ${text}\n\n` : '';
  }

  if (tag === 'p') {
    const text = children().trim();
    return text ? `\n\n${text}\n\n` : '';
  }

  if (tag === 'br') return '\n';
  if (tag === 'hr') return '\n\n---\n\n';

  if (tag === 'strong' || tag === 'b') {
    const inner = children().trim();
    return inner ? `**${inner}**` : '';
  }
  if (tag === 'em' || tag === 'i') {
    const inner = children().trim();
    return inner ? `*${inner}*` : '';
  }
  if (tag === 'del' || tag === 's' || tag === 'strike') {
    const inner = children().trim();
    return inner ? `~~${inner}~~` : '';
  }
  if (tag === 'code') {
    const text = (node.textContent ?? '').replace(/\r?\n/g, ' ');
    if (!text) return '';
    return text.includes('`') ? `\`\` ${text} \`\`` : `\`${text}\``;
  }
  if (tag === 'pre') {
    const codeChild = Array.from(node.childNodes).find((c) => c.nodeType === 1 && c.nodeName.toLowerCase() === 'code');
    const cls = codeChild?.getAttribute?.('class') ?? node.getAttribute?.('class') ?? '';
    const langMatch = cls.match(/(?:language-|lang-)([a-zA-Z0-9_+-]+)/);
    const lang = langMatch?.[1] ?? '';
    const rawCode = (codeChild?.textContent ?? node.textContent ?? '').replace(/^\n+|\n+$/g, '');
    return rawCode ? `\n\n\`\`\`${lang}\n${rawCode}\n\`\`\`\n\n` : '';
  }

  if (tag === 'a') {
    const href = (node.getAttribute?.('href') ?? '').trim();
    const label = children().replace(/\s+/g, ' ').trim();
    if (!label) return '';
    if (!href || !isSafeHttpUrl(href)) return label;
    return `[${label}](${href})`;
  }

  if (tag === 'img') {
    const src = (node.getAttribute?.('src') ?? '').trim();
    const alt = (node.getAttribute?.('alt') ?? '').trim();
    if (!src || !isSafeHttpUrl(src)) return alt;
    return `![${alt}](${src})`;
  }

  if (tag === 'blockquote') {
    const inner = children().trim();
    if (!inner) return '';
    const quoted = inner
      .split(/\r?\n/)
      .map((line) => `> ${line}`)
      .join('\n');
    return `\n\n${quoted}\n\n`;
  }

  if (tag === 'ul' || tag === 'ol') {
    let idx = 1;
    const indent = '  '.repeat(listDepth);
    const items: string[] = [];
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType !== 1 || child.nodeName.toLowerCase() !== 'li') continue;
      const body = Array.from(child.childNodes)
        .map((sub) => walkDomNode(sub, listDepth + 1))
        .join('')
        .trim();
      if (!body) continue;
      const prefix = tag === 'ol' ? `${idx++}. ` : '- ';
      const lines = body.split('\n');
      items.push(`${indent}${prefix}${lines[0]}${lines.length > 1 ? `\n${lines.slice(1).join('\n')}` : ''}`);
    }
    return items.length > 0 ? `\n${items.join('\n')}\n` : '';
  }

  if (tag === 'table') {
    const rows: string[][] = [];
    const collectRows = (el: DomLikeNode) => {
      for (const child of Array.from(el.childNodes)) {
        if (child.nodeType !== 1) continue;
        const name = child.nodeName.toLowerCase();
        if (name === 'tr') {
          const cells = Array.from(child.childNodes)
            .filter((c) => c.nodeType === 1 && (c.nodeName.toLowerCase() === 'th' || c.nodeName.toLowerCase() === 'td'))
            .map((c) => walkDomNode(c, listDepth).replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim());
          if (cells.length > 0) rows.push(cells);
        } else if (name === 'thead' || name === 'tbody' || name === 'tfoot') {
          collectRows(child);
        }
      }
    };
    collectRows(node);
    if (rows.length === 0) return '';
    const colCount = Math.max(...rows.map((r) => r.length));
    const pad = (r: string[]) => Array.from({ length: colCount }, (_, i) => r[i] ?? '');
    const header = pad(rows[0]!);
    const delim = Array.from({ length: colCount }, () => ':---');
    const body = rows.slice(1).map(pad);
    const md = [
      `| ${header.join(' | ')} |`,
      `| ${delim.join(' | ')} |`,
      ...body.map((r) => `| ${r.join(' | ')} |`),
    ].join('\n');
    return `\n\n${md}\n\n`;
  }

  if (tag === 'div' || tag === 'section' || tag === 'article' || tag === 'main') {
    const inner = children().trim();
    return inner ? `\n${inner}\n` : '';
  }

  return children();
}

function fallbackRegexHtmlToMarkdown(html: string): string {
  let out = html
    .replace(/<(script|style|noscript|head)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(
      /<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi,
      (_m, lvl, inner) => `\n\n${'#'.repeat(Number(lvl))} ${inner.trim()}\n\n`,
    )
    .replace(/<pre[^>]*><code[^>]*>([\s\S]*?)<\/code><\/pre>/gi, (_m, code) => `\n\n\`\`\`\n${code.trim()}\n\`\`\`\n\n`)
    .replace(/<(?:strong|b)[^>]*>([\s\S]*?)<\/(?:strong|b)>/gi, '**$1**')
    .replace(/<(?:em|i)[^>]*>([\s\S]*?)<\/(?:em|i)>/gi, '*$1*')
    .replace(/<(?:del|s|strike)[^>]*>([\s\S]*?)<\/(?:del|s|strike)>/gi, '~~$1~~')
    .replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, '`$1`')
    .replace(/<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, label: string) =>
      isSafeHttpUrl(href) ? `[${label.trim()}](${href})` : label.trim(),
    )
    .replace(
      /<blockquote[^>]*>([\s\S]*?)<\/blockquote>/gi,
      (_m, inner: string) =>
        `\n\n${inner
          .trim()
          .split(/\r?\n/)
          .map((l) => `> ${l}`)
          .join('\n')}\n\n`,
    )
    .replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, '\n- $1')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<hr\s*\/?>/gi, '\n\n---\n\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<[^>]+>/g, '');
  out = decodeBasicEntities(out);
  return out
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Converts clipboard HTML into clean GFM Markdown.
 * Uses `DOMParser` in browser/Electron renderers and a deterministic regex fallback in Node/Mobile.
 */
export function convertHtmlToMarkdown(html: string): string {
  if (!html.trim()) return '';
  if (typeof DOMParser !== 'undefined') {
    try {
      const parser = new DOMParser();
      const doc = parser.parseFromString(html, 'text/html');
      const body = doc.body as unknown as DomLikeNode | null;
      if (body) {
        return walkDomNode(body)
          .replace(/[ \t]+\n/g, '\n')
          .replace(/\n{3,}/g, '\n\n')
          .trim();
      }
    } catch {
      // Fall through to string converter.
    }
  }
  return fallbackRegexHtmlToMarkdown(html);
}
