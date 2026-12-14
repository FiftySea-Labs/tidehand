import { chatMathStart, inlineChatMath } from './chat-math';
import { latexToMathMl } from './latex-to-mathml';
import { renderMentionDisplayText } from './wire';

export interface ShareCardThemeColors {
  background: string;
  surfaceL2: string;
  userBubbleBg: string;
  userBubbleBorder: string;
  border: string;
  text: string;
  textSecondary: string;
  muted: string;
  accent: string;
  codeBg: string;
  codeText: string;
  isDark?: boolean;
}

export interface ShareCardAttachment {
  kind: 'image' | 'file';
  name: string;
  /** Optional embedded `data:image/...` URI; non-data URIs are never loaded in offline export. */
  dataUri?: string;
}

export interface ShareCardMessage {
  id: string;
  role: 'user' | 'assistant';
  senderName: string;
  text: string;
  createdAt?: number;
  attachments?: readonly ShareCardAttachment[];
}

export interface ShareMessageRow {
  message: ShareCardMessage;
  hasGapBefore: boolean;
}

export interface BuildConversationShareHtmlOptions {
  selectedMessages: readonly ShareCardMessage[];
  /** Ordered list of all shareable message IDs in the transcript for gap detection. */
  allShareableIds?: readonly string[];
  colors: ShareCardThemeColors;
  /** Logical CSS width in px (typically 390 on Mobile, 560 on Desktop). */
  width?: number;
  /** Product wordmark displayed in the Clasp Tide footer ('TideHand' or '搭把手'). */
  brandName?: string;
  /** Optional conversation or entity header shown quietly at the top of the card. */
  conversationTitle?: string;
  /** Optional formatted timestamp string shown beside the brand footer. */
  generatedAtLabel?: string;
}

export const SHARE_EXPORT_MAX_SOURCE_PIXELS = 12_000_000;
export const SHARE_EXPORT_MAX_OUTPUT_PIXELS = 12_000_000;

/**
 * Orders selected messages according to transcript order and annotates non-contiguous
 * gaps so the exported image inserts a calm ellipsis separator between omitted turns.
 */
export function buildShareMessageRows(
  selectedMessages: readonly ShareCardMessage[],
  allShareableIds?: readonly string[],
): ShareMessageRow[] {
  if (selectedMessages.length === 0) return [];
  if (!allShareableIds || allShareableIds.length === 0) {
    return selectedMessages.map((message) => ({ message, hasGapBefore: false }));
  }

  const indexById = new Map<string, number>();
  for (let i = 0; i < allShareableIds.length; i += 1) {
    indexById.set(allShareableIds[i]!, i);
  }

  const ordered = [...selectedMessages].sort((a, b) => {
    const ia = indexById.get(a.id);
    const ib = indexById.get(b.id);
    if (ia !== undefined && ib !== undefined) return ia - ib;
    if (ia !== undefined) return -1;
    if (ib !== undefined) return 1;
    return 0;
  });

  const rows: ShareMessageRow[] = [];
  let prevIdx: number | undefined;
  for (const message of ordered) {
    const idx = indexById.get(message.id);
    const hasGapBefore = prevIdx !== undefined && idx !== undefined && idx - prevIdx > 1;
    rows.push({ message, hasGapBefore });
    if (idx !== undefined) prevIdx = idx;
  }
  return rows;
}

export function buildConversationShareFilename(prefix = 'tidehand-share', now = new Date()): string {
  const pad2 = (n: number) => String(n).padStart(2, '0');
  const safePrefix =
    prefix
      .toLowerCase()
      .replace(/[^a-z0-9-_]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32) || 'tidehand-share';
  const stamp = [
    now.getFullYear(),
    pad2(now.getMonth() + 1),
    pad2(now.getDate()),
    '-',
    pad2(now.getHours()),
    pad2(now.getMinutes()),
  ].join('');
  return `${safePrefix}-${stamp}.png`;
}

// Strip XML 1.0 illegal control characters (e.g. ANSI ESC `\x1b`, NUL, form-feed)
// so XMLSerializer -> SVG `<foreignObject>` never fails XML parsing.
const XML_ILLEGAL_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g;

function stripXmlIllegalChars(value: string): string {
  return value.replace(XML_ILLEGAL_CONTROL_RE, '');
}

function escapeHtml(value: string): string {
  return stripXmlIllegalChars(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeAttr(value: string): string {
  return escapeHtml(value).replace(/`/g, '&#96;');
}

function sanitizeCssValue(value: string): string {
  return stripXmlIllegalChars(value)
    .replace(/[;&'"<>{}\r\n]/g, '')
    .trim();
}

function renderInlineMarkdownHtml(raw: string): string {
  const resolved = renderMentionDisplayText(raw);

  const renderMathAndPlainSegment = (segment: string): string => {
    if (!segment) return '';
    let out = '';
    let cursor = 0;
    let scanOffset = 0;
    while (scanOffset < segment.length) {
      const relStart = chatMathStart(segment.slice(scanOffset));
      if (relStart === undefined) break;
      const absStart = scanOffset + relStart;
      const prevChar = absStart > 0 ? segment[absStart - 1] : undefined;
      const mathMatch = inlineChatMath(segment.slice(absStart), prevChar);
      if (!mathMatch) {
        scanOffset = absStart + 1;
        continue;
      }
      if (absStart > cursor) {
        out += formatInlineText(segment.slice(cursor, absStart));
      }
      try {
        const mml = stripXmlIllegalChars(latexToMathMl(mathMatch.tex, mathMatch.display ? 'block' : 'inline'));
        out += mathMatch.display
          ? `<div class="sh-math-block">${mml}</div>`
          : `<span class="sh-math-inline">${mml}</span>`;
      } catch {
        out += `<code class="sh-inline-code">${escapeHtml(mathMatch.tex)}</code>`;
      }
      cursor = absStart + mathMatch.raw.length;
      scanOffset = cursor;
    }
    if (cursor < segment.length) {
      out += formatInlineText(segment.slice(cursor));
    }
    return out;
  };

  // Extract inline code spans first so formatting and `$` signs inside backticks stay literal.
  const parts: string[] = [];
  const codeRe = /`([^`]+)`/g;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = codeRe.exec(resolved)) !== null) {
    if (match.index > last) {
      parts.push(renderMathAndPlainSegment(resolved.slice(last, match.index)));
    }
    parts.push(`<code class="sh-inline-code">${escapeHtml(match[1] ?? '')}</code>`);
    last = match.index + match[0].length;
  }
  if (last < resolved.length) {
    parts.push(renderMathAndPlainSegment(resolved.slice(last)));
  }
  return parts.join('');
}

function formatInlineText(segment: string): string {
  let html = escapeHtml(segment);
  // Markdown images ![alt](url) -> quiet alt chip/text (zero external image loads in offline PNG)
  html = html.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_m, alt: string) =>
    alt ? `<span class="sh-att-chip">${alt}</span>` : '',
  );
  // Markdown links [label](url) -> styled underlined label (no external navigation in static PNG)
  html = html.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label: string) => `<span class="sh-link">${label}</span>`);
  // Bold + italic ***text***
  html = html.replace(/\*\*\*([^*]+)\*\*\*/g, '<strong><em>$1</em></strong>');
  // Bold **text**
  html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  // Italic *text*
  html = html.replace(/(^|[\s(（])\*([^*\n]+)\*(?=[\s.,!?;:）)]|$)/g, '$1<em>$2</em>');
  // Strikethrough ~~text~~
  html = html.replace(/~~([^~]+)~~/g, '<del>$1</del>');
  return html;
}

function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|')) return false;
  const cells = trimmed
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());
  return cells.length >= 2 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

function splitTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());
}

/**
 * Self-contained, XSS-safe Markdown-to-HTML serializer tailored for static PNG share cards.
 * Supports headings, paragraphs, code fences, blockquotes, lists/tasks, GFM tables,
 * horizontal rules, inline styles, and MathML equations.
 */
export function renderShareMarkdownHtml(markdown: string): string {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const htmlBlocks: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? '';
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Fenced code block
    const fenceMatch = /^(`{3,}|~{3,})([^\n]*)$/.exec(trimmed);
    if (fenceMatch) {
      const fence = fenceMatch[1]!;
      const fenceChar = fence[0]!;
      const closeFenceRe = new RegExp(`^\\${fenceChar}{${fence.length},}\\s*$`);
      const lang = (fenceMatch[2] ?? '').trim().split(/\s+/)[0] ?? '';
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length) {
        const cur = lines[i] ?? '';
        if (closeFenceRe.test(cur.trim())) {
          i += 1;
          break;
        }
        codeLines.push(cur);
        i += 1;
      }
      const headerHtml = lang ? `<div class="sh-code-head">${escapeHtml(lang)}</div>` : '';
      htmlBlocks.push(
        `<div class="sh-code-card">${headerHtml}<pre class="sh-code-pre"><code>${escapeHtml(codeLines.join('\n'))}</code></pre></div>`,
      );
      continue;
    }

    // Display math fence $$ ... $$
    if (trimmed === '$$' || trimmed === '\\[') {
      const endTok = trimmed === '$$' ? '$$' : '\\]';
      const mathLines: string[] = [];
      i += 1;
      while (i < lines.length && (lines[i] ?? '').trim() !== endTok) {
        mathLines.push(lines[i] ?? '');
        i += 1;
      }
      if (i < lines.length) i += 1;
      const expr = mathLines.join('\n').trim();
      try {
        htmlBlocks.push(`<div class="sh-math-block">${latexToMathMl(expr, 'block')}</div>`);
      } catch {
        htmlBlocks.push(`<pre class="sh-code-pre"><code>${escapeHtml(expr)}</code></pre>`);
      }
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      htmlBlocks.push('<hr class="sh-hr" />');
      i += 1;
      continue;
    }

    // Heading
    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      htmlBlocks.push(`<h${level} class="sh-h sh-h${level}">${renderInlineMarkdownHtml(headingMatch[2]!)}</h${level}>`);
      i += 1;
      continue;
    }

    // GFM table
    if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1] ?? '')) {
      const headers = splitTableRow(line);
      i += 2;
      const bodyRows: string[][] = [];
      while (i < lines.length) {
        const rowLine = (lines[i] ?? '').trim();
        if (!rowLine?.includes('|')) break;
        bodyRows.push(splitTableRow(rowLine));
        i += 1;
      }
      const thHtml = headers.map((h) => `<th>${renderInlineMarkdownHtml(h)}</th>`).join('');
      const trHtml = bodyRows
        .map(
          (row) =>
            `<tr>${headers.map((_, colIdx) => `<td>${renderInlineMarkdownHtml(row[colIdx] ?? '')}</td>`).join('')}</tr>`,
        )
        .join('');
      htmlBlocks.push(
        `<div class="sh-table-card"><table class="sh-table"><thead><tr>${thHtml}</tr></thead><tbody>${trHtml}</tbody></table></div>`,
      );
      continue;
    }

    // Blockquote
    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && (lines[i] ?? '').trim().startsWith('>')) {
        quoteLines.push((lines[i] ?? '').trim().replace(/^>\s?/, ''));
        i += 1;
      }
      htmlBlocks.push(
        `<blockquote class="sh-quote">${quoteLines.map((ql) => renderInlineMarkdownHtml(ql)).join('<br />')}</blockquote>`,
      );
      continue;
    }

    // Lists (unordered / ordered / task list)
    const listItemMatch = /^(\s*)([-*+]|\d+\.)\s+(.*)$/.exec(line);
    if (listItemMatch) {
      const ordered = /^\d+\.$/.test(listItemMatch[2]!);
      const itemsHtml: string[] = [];
      while (i < lines.length) {
        const curLine = lines[i] ?? '';
        const m = /^(\s*)([-*+]|\d+\.)\s+(.*)$/.exec(curLine);
        if (!m) break;
        const itemOrdered = /^\d+\.$/.test(m[2]!);
        if (itemOrdered !== ordered) break;
        const indentPx = Math.min(3, Math.floor((m[1]?.length ?? 0) / 2)) * 14;
        const body = m[3] ?? '';
        const taskMatch = /^\[( |x|X)\]\s+(.*)$/.exec(body);
        if (taskMatch) {
          const checked = taskMatch[1]!.toLowerCase() === 'x';
          itemsHtml.push(
            `<li class="sh-li sh-task-li" style="margin-left:${indentPx}px"><span class="sh-task-box${checked ? ' is-checked' : ''}">${checked ? '✓' : ''}</span><span class="sh-li-text${checked ? ' is-done' : ''}">${renderInlineMarkdownHtml(taskMatch[2] ?? '')}</span></li>`,
          );
        } else {
          const marker = ordered ? escapeHtml(m[2]!) : '•';
          itemsHtml.push(
            `<li class="sh-li" style="margin-left:${indentPx}px"><span class="sh-li-marker">${marker}</span><span class="sh-li-text">${renderInlineMarkdownHtml(body)}</span></li>`,
          );
        }
        i += 1;
      }
      htmlBlocks.push(`<ul class="sh-list">${itemsHtml.join('')}</ul>`);
      continue;
    }

    // Paragraph (coalesce contiguous plain lines)
    const paraLines: string[] = [];
    while (i < lines.length) {
      const cur = lines[i] ?? '';
      const curTrim = cur.trim();
      if (
        !curTrim ||
        /^(`{3,}|~{3,})/.test(curTrim) ||
        curTrim === '$$' ||
        curTrim === '\\[' ||
        /^#{1,6}\s+/.test(curTrim) ||
        curTrim.startsWith('>') ||
        /^(\s*)([-*+]|\d+\.)\s+/.test(cur) ||
        /^(-{3,}|\*{3,}|_{3,})$/.test(curTrim) ||
        (curTrim.includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1] ?? ''))
      ) {
        break;
      }
      paraLines.push(cur);
      i += 1;
    }
    if (paraLines.length > 0) {
      htmlBlocks.push(`<p class="sh-p">${paraLines.map((pl) => renderInlineMarkdownHtml(pl)).join('<br />')}</p>`);
    } else {
      i += 1;
    }
  }

  return htmlBlocks.join('');
}

function buildMessageCardHtml(message: ShareCardMessage): string {
  const attachments = message.attachments ?? [];
  const attachmentsHtml =
    attachments.length > 0
      ? `<div class="sh-attachments">${attachments
          .map((att) => {
            if (att.kind === 'image' && att.dataUri?.startsWith('data:image/')) {
              return `<img class="sh-att-img" src="${escapeAttr(att.dataUri)}" alt="${escapeAttr(att.name)}" />`;
            }
            return `<span class="sh-att-chip">${escapeHtml(att.name)}</span>`;
          })
          .join('')}</div>`
      : '';

  if (message.role === 'user') {
    const cleanText = renderMentionDisplayText(message.text).trim();
    const textHtml = cleanText
      ? `<div class="sh-user-text">${escapeHtml(cleanText).replace(/\n/g, '<br />')}</div>`
      : '';
    return `<article class="sh-msg sh-msg-user"><div class="sh-user-bubble">${attachmentsHtml}${textHtml}</div></article>`;
  }

  const bodyHtml = message.text.trim()
    ? `<div class="sh-assistant-body">${renderShareMarkdownHtml(message.text)}</div>`
    : '';
  const senderHtml = message.senderName.trim()
    ? `<div class="sh-assistant-sender">${escapeHtml(message.senderName.trim())}</div>`
    : '';
  return `<article class="sh-msg sh-msg-assistant">${senderHtml}${bodyHtml}${attachmentsHtml}</article>`;
}

function buildClaspTideSvgMarkup(accentColor: string, neutralColor: string): string {
  const c1 = escapeAttr(sanitizeCssValue(accentColor));
  const c2 = escapeAttr(sanitizeCssValue(neutralColor));
  return `<svg class="sh-brand-mark" width="18" height="18" viewBox="0 0 1024 1024" fill="none" xmlns="http://www.w3.org/2000/svg"><g fill="none" stroke-width="88" stroke-linecap="round" stroke-linejoin="round"><path d="M 272 592 L 272 432 A 160 160 0 0 1 592 432 L 592 592" stroke="${c1}"/><path d="M 752 432 L 752 592 A 160 160 0 0 1 432 592 L 432 432" stroke="${c2}"/></g></svg>`;
}

function buildExportBridgeScript(): string {
  return `<script>
(function () {
  var MAX_SOURCE_PIXELS = ${SHARE_EXPORT_MAX_SOURCE_PIXELS};
  var MAX_OUTPUT_PIXELS = ${SHARE_EXPORT_MAX_OUTPUT_PIXELS};

  function post(payload) {
    try {
      if (window.ReactNativeWebView && typeof window.ReactNativeWebView.postMessage === 'function') {
        window.ReactNativeWebView.postMessage(JSON.stringify(payload));
        return;
      }
      if (window.parent && window.parent !== window && typeof window.parent.postMessage === 'function') {
        window.parent.postMessage(payload, '*');
      }
    } catch (_) {}
  }

  function waitForImages() {
    var imgs = Array.prototype.slice.call(document.images || []);
    return Promise.all(imgs.map(function (img) {
      var ready = img.complete
        ? Promise.resolve()
        : new Promise(function (resolve) {
            img.addEventListener('load', resolve, { once: true });
            img.addEventListener('error', resolve, { once: true });
          });
      return ready.then(function () {
        return img.decode ? img.decode().catch(function () {}) : undefined;
      });
    }));
  }

  function waitForFonts() {
    if (!document.fonts || !document.fonts.ready) return Promise.resolve();
    return Promise.resolve(document.fonts.ready).catch(function () {});
  }

  function scrubExternalImages(stage) {
    Array.prototype.slice.call(stage.querySelectorAll('img')).forEach(function (img) {
      var src = img.getAttribute('src') || '';
      if (src.indexOf('data:') !== 0) {
        img.replaceWith(document.createTextNode(img.getAttribute('alt') || ''));
      }
    });
  }

  function encodeUtf8Base64(str) {
    var bytes = new TextEncoder().encode(str);
    var chunks = [];
    var step = 0x8000;
    for (var i = 0; i < bytes.length; i += step) {
      chunks.push(String.fromCharCode.apply(null, Array.prototype.slice.call(bytes, i, i + step)));
    }
    return btoa(chunks.join(''));
  }

  window.__tidehandShareExportPng = function (id, scale) {
    var stage = document.getElementById('th-share-stage');
    if (!stage) {
      post({ type: 'tidehand-share-export', id: id, ok: false, error: 'stage-not-found' });
      return;
    }
    scrubExternalImages(stage);
    waitForImages().then(waitForFonts).then(function () {
      var rect = stage.getBoundingClientRect();
      var width = Math.max(stage.scrollWidth, Math.ceil(rect.width), 320);
      var height = Math.max(stage.scrollHeight, Math.ceil(rect.height), 120);
      if (width * height > MAX_SOURCE_PIXELS) {
        throw new Error('SHARE_CONTENT_TOO_LARGE');
      }
      var requestedScale = Math.max(Number(scale) || 2, 0.5);
      var maxScale = Math.sqrt(MAX_OUTPUT_PIXELS / Math.max(1, width * height));
      var effectiveScale = Math.min(requestedScale, maxScale);
      var outW = Math.max(1, Math.ceil(width * effectiveScale));
      var outH = Math.max(1, Math.ceil(height * effectiveScale));
      var styles = Array.prototype.map.call(document.querySelectorAll('style'), function (s) {
        return (s.textContent || '').replace(/]]>/g, ']]]]><![CDATA[>');
      }).join('\\n');
      var rawBg = (stage.getAttribute('data-bg') || '#ffffff').replace(/[;&'"<>{}\\r\\n]/g, '').trim() || '#ffffff';
      var xmlBg = rawBg.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
      var markup = new XMLSerializer()
        .serializeToString(stage)
        .replace(/[\\u0000-\\u0008\\u000B\\u000C\\u000E-\\u001F\\uFFFE\\uFFFF]/g, '');
      var svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + outW + '" height="' + outH + '" viewBox="0 0 ' + width + ' ' + height + '">' +
        '<foreignObject x="0" y="0" width="' + width + '" height="' + height + '"><div xmlns="http://www.w3.org/1999/xhtml" style="width:' + width + 'px;background:' + xmlBg + '"><style><![CDATA[' + styles + ']]></style>' + markup + '</div></foreignObject></svg>';
      var img = new Image();
      img.onload = function () {
        try {
          var canvas = document.createElement('canvas');
          canvas.width = outW;
          canvas.height = outH;
          var ctx = canvas.getContext('2d');
          if (!ctx) throw new Error('canvas-context-missing');
          ctx.fillStyle = rawBg;
          ctx.fillRect(0, 0, outW, outH);
          ctx.drawImage(img, 0, 0, outW, outH);
          var dataUrl = canvas.toDataURL('image/png');
          post({
            type: 'tidehand-share-export',
            id: id,
            ok: true,
            width: outW,
            height: outH,
            base64: dataUrl.slice('data:image/png;base64,'.length)
          });
        } catch (err) {
          post({ type: 'tidehand-share-export', id: id, ok: false, error: String(err && err.message || err) });
        }
      };
      img.onerror = function () {
        post({ type: 'tidehand-share-export', id: id, ok: false, error: 'svg-decode-failed' });
      };
      img.src = 'data:image/svg+xml;base64,' + encodeUtf8Base64(svg);
    }).catch(function (err) {
      post({ type: 'tidehand-share-export', id: id, ok: false, error: String(err && err.message || err) });
    });
  };

  window.addEventListener('message', function (ev) {
    var data = ev && ev.data;
    if (data && data.type === 'tidehand-share-request' && typeof data.id === 'string') {
      window.__tidehandShareExportPng(data.id, data.scale || 2);
    }
  });

  post({ type: 'tidehand-share-ready' });
})();
</script>`;
}

/**
 * Builds a strict-CSP, offline standalone HTML document representing selected
 * conversation turns styled with TideHand's editorial visual tokens and Clasp Tide
 * brand footer, ready for 2x PNG rasterization on both Desktop and Mobile.
 */
export function buildConversationShareHtml(options: BuildConversationShareHtmlOptions): string {
  const width = Math.max(320, Math.min(720, Math.round(options.width ?? 420)));
  const c = options.colors;
  const bg = sanitizeCssValue(c.background);
  const surfaceL2 = sanitizeCssValue(c.surfaceL2);
  const userBg = sanitizeCssValue(c.userBubbleBg);
  const userBorder = sanitizeCssValue(c.userBubbleBorder);
  const border = sanitizeCssValue(c.border);
  const text = sanitizeCssValue(c.text);
  const textSecondary = sanitizeCssValue(c.textSecondary);
  const muted = sanitizeCssValue(c.muted);
  const accent = sanitizeCssValue(c.accent);
  const codeBg = sanitizeCssValue(c.codeBg);
  const codeText = sanitizeCssValue(c.codeText);
  const brandName = options.brandName?.trim() || 'TideHand';

  const rows = buildShareMessageRows(options.selectedMessages, options.allShareableIds);
  const bodyMarkup = rows
    .map(
      (row) =>
        `${row.hasGapBefore ? '<div class="sh-gap" aria-hidden="true"><span></span><span></span><span></span></div>' : ''}${buildMessageCardHtml(row.message)}`,
    )
    .join('');

  const headerHtml = options.conversationTitle?.trim()
    ? `<header class="sh-header"><div class="sh-title">${escapeHtml(options.conversationTitle.trim())}</div></header>`
    : '';
  const metaHtml = options.generatedAtLabel?.trim()
    ? `<span class="sh-footer-meta">${escapeHtml(options.generatedAtLabel.trim())}</span>`
    : '';

  const fontStack =
    '-apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC","Hiragino Sans GB","Microsoft YaHei",system-ui,sans-serif';
  const css = `
*{box-sizing:border-box;}
html,body{margin:0;padding:0;background:${bg};color:${text};font-family:${fontStack};-webkit-font-smoothing:antialiased;}
.sh-stage{width:${width}px;padding:24px 22px 20px;background:${bg};color:${text};font-family:${fontStack};-webkit-font-smoothing:antialiased;display:flex;flex-direction:column;gap:16px;}
.sh-header{padding-bottom:10px;border-bottom:1px solid ${border};}
.sh-title{font-size:13px;font-weight:600;color:${textSecondary};letter-spacing:-0.01em;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.sh-messages{display:flex;flex-direction:column;gap:18px;}
.sh-gap{display:flex;align-items:center;justify-content:center;gap:5px;padding:2px 0;}
.sh-gap span{width:4px;height:4px;border-radius:999px;background:${muted};opacity:0.45;}
.sh-msg{display:flex;flex-direction:column;gap:6px;min-width:0;}
.sh-msg-user{align-items:flex-end;}
.sh-user-bubble{max-width:84%;padding:10px 15px;border-radius:18px;background:${userBg};border:1px solid ${userBorder};color:${text};font-size:14.5px;line-height:1.58;word-break:break-word;overflow-wrap:break-word;}
.sh-user-text{white-space:normal;}
.sh-msg-assistant{align-items:stretch;}
.sh-assistant-sender{font-size:12.5px;font-weight:600;color:${textSecondary};margin-bottom:2px;}
.sh-assistant-body{display:flex;flex-direction:column;gap:10px;font-size:14.5px;line-height:1.66;color:${text};word-break:break-word;overflow-wrap:break-word;}
.sh-p{margin:0;}
.sh-h{margin:4px 0 0;font-weight:700;line-height:1.35;color:${text};}
.sh-h1{font-size:19px;}.sh-h2{font-size:17px;}.sh-h3{font-size:15.5px;}.sh-h4,.sh-h5,.sh-h6{font-size:14.5px;font-weight:600;}
.sh-inline-code{font-family:ui-monospace,"SF Mono",Menlo,Consolas,monospace;font-size:12.5px;padding:1px 5px;border-radius:5px;background:${codeBg};color:${codeText};}
.sh-link{color:${text};text-decoration:underline;text-decoration-color:${border};text-underline-offset:2px;}
.sh-code-card{border-radius:12px;border:1px solid ${border};background:${codeBg};overflow:hidden;}
.sh-code-head{padding:6px 12px;font-size:11px;font-weight:600;color:${muted};border-bottom:1px solid ${border};text-transform:lowercase;}
.sh-code-pre{margin:0;padding:10px 12px;font-family:ui-monospace,"SF Mono",Menlo,Consolas,monospace;font-size:12px;line-height:1.55;color:${codeText};white-space:pre-wrap;word-break:break-word;}
.sh-quote{margin:0;padding:8px 12px;border-left:2px solid ${border};background:${surfaceL2};border-radius:0 8px 8px 0;color:${textSecondary};font-size:14px;line-height:1.58;}
.sh-list{margin:0;padding:0;list-style:none;display:flex;flex-direction:column;gap:6px;}
.sh-li{display:flex;align-items:flex-start;gap:7px;}
.sh-li-marker{flex:none;color:${muted};font-variant-numeric:tabular-nums;min-width:14px;}
.sh-li-text{flex:1;min-width:0;}
.sh-li-text.is-done{color:${muted};text-decoration:line-through;}
.sh-task-box{flex:none;width:14px;height:14px;margin-top:4px;border-radius:4px;border:1px solid ${border};display:inline-flex;align-items:center;justify-content:center;font-size:10px;font-weight:700;color:${bg};}
.sh-task-box.is-checked{background:${accent};border-color:${accent};}
.sh-hr{border:none;height:1px;background:${border};margin:4px 0;}
.sh-table-card{border-radius:12px;border:1px solid ${border};background:${surfaceL2};overflow:hidden;}
.sh-table{width:100%;border-collapse:collapse;font-size:12.5px;line-height:1.48;font-variant-numeric:tabular-nums;}
.sh-table th,.sh-table td{padding:7px 10px;text-align:left;vertical-align:top;border-bottom:1px solid ${border};word-break:break-word;}
.sh-table th{font-weight:600;color:${text};background:${codeBg};}
.sh-table td{color:${textSecondary};}
.sh-table tr:last-child td{border-bottom:none;}
.sh-math-block{padding:10px 12px;border-radius:12px;border:1px solid ${border};background:${surfaceL2};text-align:center;overflow:hidden;}
.sh-math-inline{font-size:1.05em;}
.sh-attachments{display:flex;flex-wrap:wrap;gap:6px;margin-top:2px;}
.sh-att-img{max-width:100%;max-height:320px;border-radius:12px;border:1px solid ${border};display:block;object-fit:contain;}
.sh-att-chip{display:inline-flex;align-items:center;padding:4px 10px;border-radius:999px;border:1px solid ${border};background:${surfaceL2};color:${textSecondary};font-size:12px;}
.sh-footer{margin-top:6px;padding-top:14px;border-top:1px solid ${border};display:flex;align-items:center;justify-content:space-between;gap:12px;}
.sh-brand{display:inline-flex;align-items:center;gap:7px;}
.sh-brand-mark{flex:none;display:block;}
.sh-brand-name{font-size:13px;font-weight:600;letter-spacing:-0.01em;color:${text};}
.sh-footer-meta{font-size:11.5px;color:${muted};font-variant-numeric:tabular-nums;}
`;

  return [
    '<!doctype html>',
    '<html>',
    '<head>',
    '<meta charset="utf-8" />',
    '<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no" />',
    "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; font-src data:; object-src 'none'; base-uri 'none'; form-action 'none';\" />",
    `<style id="th-share-style">${css}</style>`,
    '</head>',
    '<body>',
    `<main id="th-share-stage" class="sh-stage" data-bg="${escapeAttr(bg)}">`,
    headerHtml,
    `<section class="sh-messages">${bodyMarkup}</section>`,
    `<footer class="sh-footer"><div class="sh-brand">${buildClaspTideSvgMarkup(accent, text)}<span class="sh-brand-name">${escapeHtml(brandName)}</span></div>${metaHtml}</footer>`,
    '</main>',
    buildExportBridgeScript(),
    '</body>',
    '</html>',
  ].join('');
}
