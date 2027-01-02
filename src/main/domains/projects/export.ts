import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, extname } from 'node:path';
import {
  blockChatMath,
  chatMathBlockStart,
  chatMathStart,
  inlineChatMath,
  resolveProjectRelativeHref,
} from '@tidehand/composer-kit';
import { Marked, type Tokens } from 'marked';
import markedCjkFriendly from 'marked-cjk-friendly';
import katex from 'katex';
import { HostError } from '../../../shared/host';
import type { ProjectRecord } from '../../../shared/projects';
import { isPathInExcludedSubdir, normalizeProjectRelPath } from '../../policy/project-scope';
import { resolveSafeProjectPath } from './files';
import { bundleProjectHtmlPreview } from './html-preview-bundle';
import { PROJECT_IMAGE_EXT_MIMES } from './media';

export const MAX_EXPORT_INLINE_IMAGE_BYTES = 16 * 1024 * 1024;
export const MAX_SINGLE_EXPORT_IMAGE_BYTES = 6 * 1024 * 1024;
export const MAX_EXPORT_MARKDOWN_BYTES = 10 * 1024 * 1024;

export function escapeExportHtml(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function escapeHtml(raw: string): string {
  return escapeExportHtml(raw);
}

function transformLineOutsideInlineCode(line: string, transformSegment: (segment: string) => string): string {
  let out = '';
  let segStart = 0;
  let idx = 0;

  while (idx < line.length) {
    if (line[idx] === '\\' && idx + 1 < line.length) {
      const nextCh = line[idx + 1];
      if (nextCh === '\\' || nextCh === '`') {
        idx += 2;
        continue;
      }
      idx += 1;
      continue;
    }

    if (line[idx] === '`') {
      let ticks = 1;
      while (idx + ticks < line.length && line[idx + ticks] === '`') ticks += 1;

      // CommonMark inline code spans close ONLY on a backtick run of exact length `ticks`.
      // Inside a code span, backslashes are literal and do not escape backticks.
      let closeStart = -1;
      let scan = idx + ticks;
      while (scan < line.length) {
        if (line[scan] === '`') {
          let run = 1;
          while (scan + run < line.length && line[scan + run] === '`') run += 1;
          if (run === ticks) {
            closeStart = scan;
            break;
          }
          scan += run;
        } else {
          scan += 1;
        }
      }

      if (idx > segStart) {
        out += transformSegment(line.slice(segStart, idx));
      }

      if (closeStart >= 0) {
        out += line.slice(idx, closeStart + ticks);
        idx = closeStart + ticks;
      } else {
        // Unmatched backtick run: emit only the delimiter run and continue scanning the rest of the line.
        out += line.slice(idx, idx + ticks);
        idx += ticks;
      }
      segStart = idx;
      continue;
    }

    idx += 1;
  }

  if (segStart < line.length) {
    out += transformSegment(line.slice(segStart));
  }
  return out;
}

/**
 * Transforms Markdown prose outside CommonMark fenced code blocks (`` ``` `` / `~~~`)
 * and inline code spans, respecting backtick info-string rules, backslash-escaped
 * backticks, and exact-length inline code delimiters.
 */
export function transformMarkdownOutsideCode(markdown: string, transformSegment: (segment: string) => string): string {
  const lines = markdown.split(/\r?\n/);
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;

  return lines
    .map((line) => {
      const fenceMatch = line.match(/^\s{0,3}(`{3,}|~{3,})/);
      if (fenceMatch?.[1]) {
        const ch = fenceMatch[1][0] as '`' | '~';
        const len = fenceMatch[1].length;
        const matchEnd = fenceMatch[0].length;
        if (!fenceChar) {
          // CommonMark: a backtick code fence info string cannot contain backticks.
          if (!(ch === '`' && line.slice(matchEnd).includes('`'))) {
            fenceChar = ch;
            fenceLen = len;
            return line;
          }
        } else if (fenceChar === ch && len >= fenceLen && line.slice(matchEnd).trim() === '') {
          fenceChar = null;
          fenceLen = 0;
          return line;
        }
      }
      if (fenceChar) return line;
      return transformLineOutsideInlineCode(line, transformSegment);
    })
    .join('\n');
}

/**
 * Replaces `[[target|label]]` / `[[target]]` wiki-links with styled bold labels while
 * preserving fenced code blocks (`` ``` `` / `~~~`) and inline code spans verbatim.
 */
export function replaceWikiLinksOutsideCodeFences(markdown: string, format: 'bold' | 'plain' = 'bold'): string {
  return transformMarkdownOutsideCode(markdown, (chunk) =>
    chunk.replace(/\[\[([^\]|\n]+?)(?:\|([^\]\n]+?))?\]\]/g, (_m, target: string, label?: string) => {
      const display = (label ?? target).trim();
      return format === 'plain' ? display : `**${display}**`;
    }),
  );
}

export function stripMarkdownFrontmatter(content: string): string {
  if (!content.startsWith('---\n') && !content.startsWith('---\r\n')) return content;
  const end = content.slice(3).match(/\r?\n---(?:\r?\n|$)/);
  if (!end || end.index === undefined) return content;
  return content.slice(3 + end.index + end[0].length);
}

function safeExportHref(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('#')) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:' || parsed.protocol === 'mailto:') {
      return parsed.href;
    }
  } catch {
    return null;
  }
  return null;
}

function stripFrontmatter(content: string): string {
  return stripMarkdownFrontmatter(content);
}

function renderKatexMathmlSafe(tex: string, raw: string, display: boolean): string {
  try {
    const rendered = katex.renderToString(tex, {
      displayMode: display,
      output: 'mathml',
      throwOnError: true,
      strict: 'ignore',
    });
    return display ? `<div class="math-block">${rendered}</div>` : `<span class="math-inline">${rendered}</span>`;
  } catch {
    return display ? `<pre><code>${escapeHtml(raw)}</code></pre>` : `<code>${escapeHtml(raw)}</code>`;
  }
}

/**
 * Renders a project Markdown document into a self-contained, zero-egress standalone HTML
 * document (safe for both `.html` file export and Electron offscreen `printToPDF`).
 *
 * Security invariants:
 * - Raw HTML in Markdown is escaped (zero script/XSS injection).
 * - Links allow only `https:`, `http:`, `mailto:`, and `#` fragments (blocking `javascript:` / `vbscript:`).
 * - External `http(s)://` images are never fetched during export (rendered as safe alt text).
 * - Project-relative images are strictly resolved via `resolveSafeProjectPath` + `excludedSubdirs`
 *   and embedded as bounded `data:` URIs (16 MiB total cap).
 * - Math is tokenized inside `marked` (skipping fenced code blocks) and rendered as native MathML
 *   so standalone exports need zero external font CDN requests and never duplicate visual/a11y math.
 */
export function renderProjectMarkdownFragmentHtml(params: {
  project: ProjectRecord;
  relPath: string;
  markdownBody: string;
  excludedSubdirs?: readonly string[];
  imageBudget?: { embeddedBytes: number };
}): string {
  const { project, relPath, excludedSubdirs } = params;
  const budget = params.imageBudget ?? { embeddedBytes: 0 };

  const parser = new Marked();
  parser.use(markedCjkFriendly());
  parser.use({
    gfm: true,
    breaks: false,
    extensions: [
      {
        name: 'exportMathBlock',
        level: 'block',
        start(src: string) {
          return chatMathBlockStart(src);
        },
        tokenizer(src: string) {
          const match = blockChatMath(src);
          if (!match) return undefined;
          return {
            type: 'exportMathBlock',
            raw: match.raw,
            text: match.tex,
            display: true,
          };
        },
        renderer(token) {
          return renderKatexMathmlSafe(String(token.text ?? ''), String(token.raw ?? ''), true);
        },
      },
      {
        name: 'exportMathInline',
        level: 'inline',
        start(src: string) {
          return chatMathStart(src);
        },
        tokenizer(src: string) {
          const match = inlineChatMath(src);
          if (!match) return undefined;
          return {
            type: 'exportMathInline',
            raw: match.raw,
            text: match.tex,
            display: match.display,
          };
        },
        renderer(token) {
          return renderKatexMathmlSafe(
            String(token.text ?? ''),
            String(token.raw ?? ''),
            Boolean((token as { display?: boolean }).display),
          );
        },
      },
    ],
    renderer: {
      html(token: Tokens.HTML | Tokens.Tag) {
        return escapeHtml(token.text);
      },
      link(token: Tokens.Link) {
        const inner = this.parser.parseInline(token.tokens);
        const safe = safeExportHref(token.href);
        if (!safe) return `<span>${inner}</span>`;
        const titleAttr = token.title ? ` title="${escapeHtml(token.title)}"` : '';
        return `<a href="${escapeHtml(safe)}"${titleAttr}>${inner}</a>`;
      },
      image(token: Tokens.Image) {
        const rawHref = (token.href ?? '').trim();
        const alt = token.text ?? '';
        if (!rawHref) return `<span>${escapeHtml(alt)}</span>`;
        if (/^data:image\/(?:png|jpeg|jpg|webp|gif|avif);base64,/i.test(rawHref)) {
          return `<figure><img src="${escapeHtml(rawHref)}" alt="${escapeHtml(alt)}" />${alt ? `<figcaption>${escapeHtml(alt)}</figcaption>` : ''}</figure>`;
        }
        if (/^https?:\/\//i.test(rawHref)) {
          return `<span class="ext-img-placeholder">[Image: ${escapeHtml(alt || rawHref)}]</span>`;
        }
        const normalizedRel = resolveProjectRelativeHref(relPath, rawHref);
        if (!normalizedRel) return `<span>${escapeHtml(alt)}</span>`;
        if (
          excludedSubdirs &&
          excludedSubdirs.length > 0 &&
          isPathInExcludedSubdir(project.rootPath, normalizedRel, excludedSubdirs)
        ) {
          return `<span>${escapeHtml(alt)}</span>`;
        }
        try {
          const resolved = resolveSafeProjectPath(project.rootPath, normalizedRel, { mustExist: true });
          if (isPathInExcludedSubdir(resolved.realRoot, resolved.absPath, excludedSubdirs)) {
            return `<span>${escapeHtml(alt)}</span>`;
          }
          const ext = extname(resolved.absPath).toLowerCase();
          const mime = PROJECT_IMAGE_EXT_MIMES[ext];
          if (!mime || !existsSync(resolved.absPath)) return `<span>${escapeHtml(alt)}</span>`;
          const st = statSync(resolved.absPath);
          if (
            !st.isFile() ||
            st.size === 0 ||
            st.size > MAX_SINGLE_EXPORT_IMAGE_BYTES ||
            budget.embeddedBytes + st.size > MAX_EXPORT_INLINE_IMAGE_BYTES
          ) {
            return `<span>${escapeHtml(alt || basename(resolved.absPath))}</span>`;
          }
          const bytes = readFileSync(resolved.absPath);
          budget.embeddedBytes += bytes.byteLength;
          const dataUrl = `data:${mime};base64,${bytes.toString('base64')}`;
          return `<figure><img src="${dataUrl}" alt="${escapeHtml(alt)}" />${alt ? `<figcaption>${escapeHtml(alt)}</figcaption>` : ''}</figure>`;
        } catch {
          return `<span>${escapeHtml(alt)}</span>`;
        }
      },
    },
  });

  // Convert [[wiki-links]] outside code fences and inline code into clean styled labels before rendering.
  const normalizedBody = replaceWikiLinksOutsideCodeFences(params.markdownBody, 'bold');
  return String(parser.parse(normalizedBody));
}

export function wrapProjectExportStandaloneHtml(title: string, bodyHtml: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline';" />
  <title>${escapeHtml(title)}</title>
  <style>
    @page { size: A4; margin: 18mm 16mm; }
    * { box-sizing: border-box; }
    body {
      margin: 0 auto;
      max-width: 780px;
      padding: 28px 24px 48px;
      font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", "Segoe UI", sans-serif;
      font-size: 14.5px;
      line-height: 1.72;
      color: #181818;
      background: #ffffff;
    }
    h1, h2, h3, h4, h5, h6 { line-height: 1.3; margin: 1.35em 0 0.55em; font-weight: 700; page-break-after: avoid; }
    h1 { font-size: 1.8em; border-bottom: 1px solid #e6e2dc; padding-bottom: 0.3em; }
    h2 { font-size: 1.42em; }
    h3 { font-size: 1.18em; }
    p { margin: 0 0 0.9em; }
    a { color: #c23e28; text-decoration: underline; }
    blockquote {
      margin: 1em 0;
      padding: 4px 0 4px 14px;
      border-left: 3px solid #dedad4;
      color: #55524e;
    }
    code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, monospace;
      font-size: 0.9em;
      background: #f5f3f0;
      padding: 1px 5px;
      border-radius: 4px;
    }
    pre {
      background: #f6f4f0;
      border: 1px solid #e6e2dc;
      border-radius: 10px;
      padding: 12px 14px;
      overflow-x: auto;
      page-break-inside: avoid;
    }
    pre code { background: none; padding: 0; }
    table {
      width: 100%;
      border-collapse: collapse;
      margin: 1em 0;
      font-variant-numeric: tabular-nums;
      page-break-inside: avoid;
    }
    th, td {
      border: 1px solid #dedad4;
      padding: 7px 10px;
      text-align: left;
      vertical-align: top;
    }
    th { background: #f5f3f0; font-weight: 600; }
    figure { margin: 1.1em 0; text-align: center; page-break-inside: avoid; }
    figure img { max-width: 100%; max-height: 520px; border-radius: 8px; }
    figcaption { font-size: 12px; color: #6a6a6a; margin-top: 6px; }
    hr { border: 0; border-top: 1px solid #e6e2dc; margin: 1.5em 0; }
    .math-block { margin: 1em 0; text-align: center; overflow-x: auto; font-size: 1.12em; }
    .math-inline { font-size: 1.04em; }
    .ext-img-placeholder { color: #6a6a6a; font-size: 12.5px; }
    .compile-toc { margin: 1.2em 0 2em; padding: 14px 18px; background: #f8f6f2; border: 1px solid #e6e2dc; border-radius: 10px; }
    .compile-toc h2 { margin-top: 0; font-size: 1.15em; }
    .compile-toc ol { margin: 0.5em 0 0; padding-left: 1.4em; }
    .compile-toc li { margin: 0.25em 0; }
    .compile-page-break { page-break-before: always; break-before: page; height: 0; }
  </style>
</head>
<body>
${bodyHtml}
</body>
</html>`;
}

export function buildProjectMarkdownExportHtml(params: {
  project: ProjectRecord;
  relPath: string;
  content: string;
  excludedSubdirs?: readonly string[];
}): { title: string; html: string; suggestedBaseName: string } {
  const { project, relPath, excludedSubdirs } = params;
  if (Buffer.byteLength(params.content, 'utf8') > MAX_EXPORT_MARKDOWN_BYTES) {
    throw new HostError('FILE_TOO_LARGE', { maxBytes: MAX_EXPORT_MARKDOWN_BYTES });
  }
  const body = stripFrontmatter(params.content);
  const title = basename(relPath).replace(/\.(md|markdown)$/i, '') || 'Document';
  const rendered = renderProjectMarkdownFragmentHtml({
    project,
    relPath,
    markdownBody: body,
    excludedSubdirs,
  });
  const standaloneHtml = wrapProjectExportStandaloneHtml(title, rendered);

  const safeStem =
    title
      .replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 64) || 'document';
  return {
    title,
    html: standaloneHtml,
    suggestedBaseName: safeStem,
  };
}

/**
 * Loads a project Markdown or HTML file safely (enforcing `resolveSafeProjectPath` + `excludedSubdirs`)
 * and builds standalone zero-egress HTML for `.html` or `.pdf` export.
 */
export function buildProjectExportHtmlFromDisk(params: {
  project: ProjectRecord;
  relPath: string;
  overrideContent?: string;
  excludedSubdirs?: readonly string[];
}): { title: string; html: string; suggestedBaseName: string; relPath: string } {
  if (
    params.excludedSubdirs &&
    params.excludedSubdirs.length > 0 &&
    isPathInExcludedSubdir(params.project.rootPath, params.relPath, params.excludedSubdirs)
  ) {
    throw new HostError('FILE_NOT_FOUND', { relPath: normalizeProjectRelPath(params.relPath) });
  }
  const { realRoot, relPath, absPath } = resolveSafeProjectPath(params.project.rootPath, params.relPath, {
    mustExist: params.overrideContent === undefined,
  });
  if (isPathInExcludedSubdir(realRoot, absPath, params.excludedSubdirs)) {
    throw new HostError('FILE_NOT_FOUND', { relPath });
  }
  const ext = extname(relPath).toLowerCase();
  if (ext === '.html' || ext === '.htm') {
    const bundled = bundleProjectHtmlPreview(params.project, relPath, {
      draftHtml: params.overrideContent,
      isRemote: false,
      excludedSubdirs: params.excludedSubdirs,
      maxSingleAssetBytes: MAX_SINGLE_EXPORT_IMAGE_BYTES,
      maxTotalBytes: 24 * 1024 * 1024,
      maxInlinedAssets: 64,
    });
    const titleMatch = bundled.html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const extractedTitle = titleMatch?.[1]?.replace(/\s+/g, ' ').trim();
    const fallbackStem = basename(relPath).replace(/\.html?$/i, '') || 'document';
    const title = extractedTitle || fallbackStem;
    const safeStem =
      fallbackStem
        .replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 64) || 'document';
    return {
      title,
      html: bundled.html,
      suggestedBaseName: safeStem,
      relPath,
    };
  }
  const content = typeof params.overrideContent === 'string' ? params.overrideContent : readFileSync(absPath, 'utf8');
  if (Buffer.byteLength(content, 'utf8') > MAX_EXPORT_MARKDOWN_BYTES) {
    throw new HostError('FILE_TOO_LARGE', { maxBytes: MAX_EXPORT_MARKDOWN_BYTES });
  }
  const built = buildProjectMarkdownExportHtml({
    project: params.project,
    relPath,
    content,
    excludedSubdirs: params.excludedSubdirs,
  });
  return { ...built, relPath };
}
