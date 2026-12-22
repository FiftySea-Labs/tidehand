/**
 * Pure-JS zero-dependency EPUB 3 writer using `fflate` `zipSync` and `Marked.lexer` AST.
 *
 * Strictly satisfies EPUB 3.0 / OCF packaging requirements (Apple Books, Calibre, Kindle):
 * - First ZIP entry is `'mimetype'` stored uncompressed (`level: 0`, exact 20 bytes
 *   `application/epub+zip`, no trailing newline).
 * - Renders chapters directly from `Marked.lexer` AST into strict valid XHTML5
 *   (self-closing `<br/>`/`<hr/>`/`<img/>`, XML-only entities, escaped raw HTML).
 * - Packages safe project-relative local images into `OEBPS/images/` while enforcing
 *   `resolveSafeProjectPath`, `excludedSubdirs`, and the 16 MiB total image budget.
 * - Emits both EPUB 3 `OEBPS/nav.xhtml` and EPUB 2 compatibility `OEBPS/toc.ncx`.
 */

import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, extname } from 'node:path';
import { resolveProjectRelativeHref } from '@tidehand/composer-kit';
import { strToU8, zipSync, type Zippable } from 'fflate';
import { Marked, type Token, type Tokens } from 'marked';
import markedCjkFriendly from 'marked-cjk-friendly';
import type { ProjectRecord } from '../../shared/projects';
import { isPathInExcludedSubdir } from '../policy/project-scope';
import {
  MAX_EXPORT_INLINE_IMAGE_BYTES,
  MAX_SINGLE_EXPORT_IMAGE_BYTES,
  replaceWikiLinksOutsideCodeFences,
} from './projects/export';
import { resolveSafeProjectPath } from './projects/files';
import { PROJECT_IMAGE_EXT_MIMES } from './projects/media';

const EPUB_MIMETYPE = 'application/epub+zip';

export interface EpubWriterChapterInput {
  relPath?: string;
  title: string;
  markdown: string;
}

export interface BuildEpubOptions {
  title: string;
  author?: string;
  language?: string;
  includeToc?: boolean;
  chapters: readonly EpubWriterChapterInput[];
  /** Optional project context for safely packaging local relative images into `OEBPS/images/`. */
  project?: ProjectRecord;
  excludedSubdirs?: readonly string[];
}

interface PackagedImage {
  id: string;
  fileName: string; // e.g. `images/img-1.png`
  mimeType: string;
  bytes: Uint8Array;
}

// Strip characters illegal in XML 1.0 (preserving TAB 0x09, LF 0x0A, CR 0x0D).
// eslint-disable-next-line no-control-regex
const ILLEGAL_XML_1_0_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g;

function escapeXml(raw: string): string {
  return raw
    .replace(ILLEGAL_XML_1_0_CHARS_RE, '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function safeEpubHref(raw: string | null | undefined): string | null {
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

function detectLanguage(title: string, chapters: readonly EpubWriterChapterInput[]): string {
  const sample = `${title} ${chapters
    .slice(0, 3)
    .map((c) => c.title)
    .join(' ')}`;
  return /[\u4e00-\u9fff]/.test(sample) ? 'zh-CN' : 'en';
}

interface ImageCollector {
  collect: (chapterRelPath: string | undefined, rawHref: string) => PackagedImage | undefined;
  list: () => readonly PackagedImage[];
}

function createImageCollector(
  project: ProjectRecord | undefined,
  excludedSubdirs: readonly string[] | undefined,
): ImageCollector {
  const byAbsPath = new Map<string, PackagedImage>();
  const images: PackagedImage[] = [];
  let totalBytes = 0;

  return {
    collect(chapterRelPath, rawHref) {
      if (!project || !chapterRelPath) return undefined;
      const trimmed = rawHref.trim();
      if (!trimmed || /^(?:https?:|data:|#|mailto:)/i.test(trimmed)) return undefined;
      const normalizedRel = resolveProjectRelativeHref(chapterRelPath, trimmed);
      if (!normalizedRel) return undefined;
      if (
        excludedSubdirs &&
        excludedSubdirs.length > 0 &&
        isPathInExcludedSubdir(project.rootPath, normalizedRel, excludedSubdirs)
      ) {
        return undefined;
      }
      try {
        const resolved = resolveSafeProjectPath(project.rootPath, normalizedRel, { mustExist: true });
        if (isPathInExcludedSubdir(resolved.realRoot, resolved.absPath, excludedSubdirs)) {
          return undefined;
        }
        const cached = byAbsPath.get(resolved.absPath);
        if (cached) return cached;
        const ext = extname(resolved.absPath).toLowerCase();
        const mimeType = PROJECT_IMAGE_EXT_MIMES[ext];
        if (!mimeType || !existsSync(resolved.absPath)) return undefined;
        const st = statSync(resolved.absPath);
        if (
          !st.isFile() ||
          st.size === 0 ||
          st.size > MAX_SINGLE_EXPORT_IMAGE_BYTES ||
          totalBytes + st.size > MAX_EXPORT_INLINE_IMAGE_BYTES
        ) {
          return undefined;
        }
        const bytes = new Uint8Array(readFileSync(resolved.absPath));
        totalBytes += bytes.byteLength;
        const idx = images.length + 1;
        const safeExt = ext === '.jpeg' ? '.jpg' : ext;
        const entry: PackagedImage = {
          id: `img-${idx}`,
          fileName: `images/img-${idx}${safeExt}`,
          mimeType,
          bytes,
        };
        byAbsPath.set(resolved.absPath, entry);
        images.push(entry);
        return entry;
      } catch {
        return undefined;
      }
    },
    list: () => images,
  };
}

function renderInlineTokensXhtml(
  tokens: readonly Token[] | undefined,
  chapterRelPath: string | undefined,
  images: ImageCollector,
): string {
  if (!tokens || tokens.length === 0) return '';
  const parts: string[] = [];
  for (const token of tokens) {
    switch (token.type) {
      case 'text': {
        const t = token as Tokens.Text;
        if (t.tokens && t.tokens.length > 0) {
          parts.push(renderInlineTokensXhtml(t.tokens, chapterRelPath, images));
        } else {
          parts.push(escapeXml(t.text));
        }
        break;
      }
      case 'escape':
        parts.push(escapeXml((token as Tokens.Escape).text));
        break;
      case 'strong':
        parts.push(
          `<strong>${renderInlineTokensXhtml((token as Tokens.Strong).tokens, chapterRelPath, images)}</strong>`,
        );
        break;
      case 'em':
        parts.push(`<em>${renderInlineTokensXhtml((token as Tokens.Em).tokens, chapterRelPath, images)}</em>`);
        break;
      case 'del':
        parts.push(`<del>${renderInlineTokensXhtml((token as Tokens.Del).tokens, chapterRelPath, images)}</del>`);
        break;
      case 'codespan':
        parts.push(`<code>${escapeXml((token as Tokens.Codespan).text)}</code>`);
        break;
      case 'br':
        parts.push('<br/>');
        break;
      case 'link': {
        const link = token as Tokens.Link;
        const inner = renderInlineTokensXhtml(link.tokens, chapterRelPath, images);
        const safe = safeEpubHref(link.href);
        if (!safe) {
          parts.push(`<span>${inner}</span>`);
        } else {
          const titleAttr = link.title ? ` title="${escapeXml(link.title)}"` : '';
          parts.push(`<a href="${escapeXml(safe)}"${titleAttr}>${inner}</a>`);
        }
        break;
      }
      case 'image': {
        const img = token as Tokens.Image;
        const alt = img.text ?? '';
        const packaged = images.collect(chapterRelPath, img.href ?? '');
        if (packaged) {
          parts.push(`<img src="${escapeXml(packaged.fileName)}" alt="${escapeXml(alt)}"/>`);
        } else {
          const label = alt || basename((img.href ?? '').trim()) || 'image';
          parts.push(`<span class="img-fallback">[Image: ${escapeXml(label)}]</span>`);
        }
        break;
      }
      case 'html':
        parts.push(escapeXml((token as Tokens.HTML).text));
        break;
      default: {
        const raw = 'text' in token && typeof token.text === 'string' ? token.text : (token.raw ?? '');
        if (raw) parts.push(escapeXml(raw));
        break;
      }
    }
  }
  return parts.join('');
}

function renderBlockTokensXhtml(
  tokens: readonly Token[] | undefined,
  chapterRelPath: string | undefined,
  images: ImageCollector,
): string {
  if (!tokens || tokens.length === 0) return '';
  const parts: string[] = [];

  for (const token of tokens) {
    switch (token.type) {
      case 'space':
        break;
      case 'heading': {
        const h = token as Tokens.Heading;
        const depth = Math.max(1, Math.min(6, h.depth));
        parts.push(`<h${depth}>${renderInlineTokensXhtml(h.tokens, chapterRelPath, images)}</h${depth}>`);
        break;
      }
      case 'paragraph': {
        const p = token as Tokens.Paragraph;
        const inner = renderInlineTokensXhtml(p.tokens, chapterRelPath, images);
        if (inner.trim()) parts.push(`<p>${inner}</p>`);
        break;
      }
      case 'text': {
        const t = token as Tokens.Text;
        const inner =
          t.tokens && t.tokens.length > 0
            ? renderInlineTokensXhtml(t.tokens, chapterRelPath, images)
            : escapeXml(t.text);
        if (inner.trim()) parts.push(`<p>${inner}</p>`);
        break;
      }
      case 'blockquote': {
        const bq = token as Tokens.Blockquote;
        parts.push(`<blockquote>${renderBlockTokensXhtml(bq.tokens, chapterRelPath, images)}</blockquote>`);
        break;
      }
      case 'list': {
        const list = token as Tokens.List;
        const tag = list.ordered ? 'ol' : 'ul';
        const items = list.items
          .map((item) => {
            const inner = renderBlockTokensXhtml(item.tokens, chapterRelPath, images);
            return `<li>${inner}</li>`;
          })
          .join('\n');
        parts.push(`<${tag}>\n${items}\n</${tag}>`);
        break;
      }
      case 'code': {
        const code = token as Tokens.Code;
        parts.push(`<pre><code>${escapeXml(code.text)}</code></pre>`);
        break;
      }
      case 'hr':
        parts.push('<hr/>');
        break;
      case 'table': {
        const tbl = token as Tokens.Table;
        const thead = tbl.header
          .map((cell) => `<th>${renderInlineTokensXhtml(cell.tokens, chapterRelPath, images)}</th>`)
          .join('');
        const tbody = tbl.rows
          .map(
            (row) =>
              `<tr>${row.map((cell) => `<td>${renderInlineTokensXhtml(cell.tokens, chapterRelPath, images)}</td>`).join('')}</tr>`,
          )
          .join('\n');
        parts.push(`<table>\n<thead><tr>${thead}</tr></thead>\n<tbody>\n${tbody}\n</tbody>\n</table>`);
        break;
      }
      case 'html': {
        const htmlTok = token as Tokens.HTML;
        const trimmed = htmlTok.text.trim();
        if (trimmed) parts.push(`<p>${escapeXml(trimmed)}</p>`);
        break;
      }
      default: {
        const raw = 'text' in token && typeof token.text === 'string' ? token.text : '';
        if (raw.trim()) parts.push(`<p>${escapeXml(raw.trim())}</p>`);
        break;
      }
    }
  }
  return parts.join('\n');
}

function wrapChapterXhtml(title: string, language: string, bodyXhtml: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="${escapeXml(language)}" lang="${escapeXml(language)}">
<head>
  <meta charset="utf-8"/>
  <title>${escapeXml(title)}</title>
  <link rel="stylesheet" type="text/css" href="styles.css"/>
</head>
<body>
${bodyXhtml}
</body>
</html>
`;
}

const EPUB_STYLES_CSS = `body {
  margin: 1.2em 1.4em;
  font-family: Georgia, "Songti SC", "Noto Serif CJK SC", serif;
  line-height: 1.72;
  color: #1c1a17;
}
h1, h2, h3, h4, h5, h6 {
  font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", sans-serif;
  line-height: 1.3;
  margin: 1.35em 0 0.55em;
  page-break-after: avoid;
}
h1 { font-size: 1.65em; border-bottom: 1px solid #dfd9cf; padding-bottom: 0.25em; }
p { margin: 0 0 0.85em; }
blockquote { margin: 1em 0; padding: 0.2em 0 0.2em 1em; border-left: 3px solid #d4cdc2; color: #544f48; }
code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.9em; }
pre { background: #f6f3ed; padding: 0.8em 1em; overflow-x: auto; white-space: pre-wrap; }
table { width: 100%; border-collapse: collapse; margin: 1em 0; }
th, td { border: 1px solid #d8d2c8; padding: 0.4em 0.6em; text-align: left; vertical-align: top; }
th { background: #f3efe8; font-weight: 600; }
img { max-width: 100%; height: auto; }
hr { border: 0; border-top: 1px solid #dfd9cf; margin: 1.4em 0; }
.img-fallback { color: #6e685f; font-size: 0.9em; }
`;

export function buildEpubBytes(options: BuildEpubOptions): Uint8Array {
  const bookTitle = options.title.trim() || 'Compiled Manuscript';
  const author = (options.author ?? '').trim() || 'TideHand';
  const language = options.language?.trim() || detectLanguage(bookTitle, options.chapters);
  const bookUid = `urn:uuid:${randomUUID()}`;
  const modifiedIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

  const lexerInstance = new Marked();
  lexerInstance.use(markedCjkFriendly());
  lexerInstance.use({ gfm: true, breaks: false });

  const imageCollector = createImageCollector(options.project, options.excludedSubdirs);

  const chapterEntries: Array<{
    id: string;
    fileName: string;
    title: string;
    xhtml: string;
  }> = [];

  options.chapters.forEach((ch, idx) => {
    const num = String(idx + 1).padStart(3, '0');
    const id = `ch-${num}`;
    const fileName = `${id}.xhtml`;
    const normalizedMd = replaceWikiLinksOutsideCodeFences(ch.markdown, 'bold');
    const tokens = lexerInstance.lexer(normalizedMd);
    const hasLeadingH1 = tokens.some((tok) => tok.type === 'heading' && (tok as Tokens.Heading).depth === 1);
    const renderedBody = renderBlockTokensXhtml(tokens, ch.relPath, imageCollector);
    const bodyXhtml = hasLeadingH1 ? renderedBody : `<h1>${escapeXml(ch.title)}</h1>\n${renderedBody}`;
    chapterEntries.push({
      id,
      fileName,
      title: ch.title,
      xhtml: wrapChapterXhtml(ch.title, language, bodyXhtml),
    });
  });

  const navItemsXml = chapterEntries
    .map((ch) => `      <li><a href="${escapeXml(ch.fileName)}">${escapeXml(ch.title)}</a></li>`)
    .join('\n');

  const navXhtml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="${escapeXml(language)}" lang="${escapeXml(language)}">
<head>
  <meta charset="utf-8"/>
  <title>${escapeXml(bookTitle)}</title>
  <link rel="stylesheet" type="text/css" href="styles.css"/>
</head>
<body>
  <nav epub:type="toc" id="toc">
    <h1>${escapeXml(bookTitle)}</h1>
    <ol>
${navItemsXml}
    </ol>
  </nav>
</body>
</html>
`;

  const ncxPointsXml = chapterEntries
    .map(
      (ch, idx) => `    <navPoint id="navPoint-${idx + 1}" playOrder="${idx + 1}">
      <navLabel><text>${escapeXml(ch.title)}</text></navLabel>
      <content src="${escapeXml(ch.fileName)}"/>
    </navPoint>`,
    )
    .join('\n');

  const tocNcx = `<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head>
    <meta name="dtb:uid" content="${escapeXml(bookUid)}"/>
    <meta name="dtb:depth" content="1"/>
    <meta name="dtb:totalPageCount" content="0"/>
    <meta name="dtb:maxPageNumber" content="0"/>
  </head>
  <docTitle><text>${escapeXml(bookTitle)}</text></docTitle>
  <navMap>
${ncxPointsXml}
  </navMap>
</ncx>
`;

  const packagedImages = imageCollector.list();
  const manifestLines: string[] = [
    '    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>',
    '    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>',
    '    <item id="css" href="styles.css" media-type="text/css"/>',
    ...chapterEntries.map(
      (ch) =>
        `    <item id="${escapeXml(ch.id)}" href="${escapeXml(ch.fileName)}" media-type="application/xhtml+xml"/>`,
    ),
    ...packagedImages.map(
      (img) =>
        `    <item id="${escapeXml(img.id)}" href="${escapeXml(img.fileName)}" media-type="${escapeXml(img.mimeType)}"/>`,
    ),
  ];

  const spineLines: string[] = [
    ...(options.includeToc ? ['    <itemref idref="nav"/>'] : []),
    ...chapterEntries.map((ch) => `    <itemref idref="${escapeXml(ch.id)}"/>`),
  ];

  const contentOpf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid" xml:lang="${escapeXml(language)}">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="bookid">${escapeXml(bookUid)}</dc:identifier>
    <dc:title>${escapeXml(bookTitle)}</dc:title>
    <dc:creator>${escapeXml(author)}</dc:creator>
    <dc:language>${escapeXml(language)}</dc:language>
    <meta property="dcterms:modified">${escapeXml(modifiedIso)}</meta>
  </metadata>
  <manifest>
${manifestLines.join('\n')}
  </manifest>
  <spine toc="ncx">
${spineLines.join('\n')}
  </spine>
</package>
`;

  const containerXml = `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>
`;

  // IMPORTANT: Per EPUB OCF specification, `mimetype` MUST be the very first ZIP entry,
  // stored uncompressed (`level: 0`), with exact 20-byte ASCII contents `application/epub+zip`.
  const archive: Zippable = {
    mimetype: [strToU8(EPUB_MIMETYPE), { level: 0 }],
    'META-INF/container.xml': strToU8(containerXml),
    'OEBPS/content.opf': strToU8(contentOpf),
    'OEBPS/nav.xhtml': strToU8(navXhtml),
    'OEBPS/toc.ncx': strToU8(tocNcx),
    'OEBPS/styles.css': strToU8(EPUB_STYLES_CSS),
  };

  for (const ch of chapterEntries) {
    archive[`OEBPS/${ch.fileName}`] = strToU8(ch.xhtml);
  }
  for (const img of packagedImages) {
    archive[`OEBPS/${img.fileName}`] = [img.bytes, { level: 0 }];
  }

  return zipSync(archive);
}
