/**
 * Multi-chapter Compile Export for TideHand Projects (`md` | `html` | `pdf` | `docx`).
 *
 * Security & correctness invariants:
 * - Resolves/rebases relative image paths PER CHAPTER against each chapter's own `relPath`
 *   BEFORE concatenation, strictly enforcing `resolveSafeProjectPath`, `excludedSubdirs`,
 *   and the shared 16 MiB inline image budget.
 * - Preserves `[[wiki-links]]` inside fenced code blocks and inline code spans verbatim.
 * - Enforces `immutableDirs` and path-traversal guards when writing `outputRelPath`.
 * - Bounds total output bytes at 25 MiB (`MAX_COMPILE_OUTPUT_BYTES`).
 */

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
  type Dirent,
} from 'node:fs';
import { basename, dirname, extname, join, posix, relative, sep } from 'node:path';
import { resolveProjectRelativeHref } from '@tidehand/composer-kit';
import { HostError } from '../../../shared/host';
import {
  MAX_PROJECT_COMPILE_OUTPUT_BYTES,
  type ProjectCompileExportFormat,
  type ProjectCompileExportResult,
  type ProjectFrontmatterValue,
  type ProjectRecord,
} from '../../../shared/projects';
import {
  isCompanionNotesPath,
  isPathInExcludedSubdir,
  isPathInImmutableDir,
  normalizeProjectRelPath,
  readProjectImmutableDirsSync,
} from '../../policy/project-scope';
import { buildEpubBytes } from '../epub-writer';
import { buildMarkdownDocxBytes } from '../office-docs-docx-writer';
import {
  escapeExportHtml,
  MAX_EXPORT_MARKDOWN_BYTES,
  renderProjectMarkdownFragmentHtml,
  replaceWikiLinksOutsideCodeFences,
  stripMarkdownFrontmatter,
  transformMarkdownOutsideCode,
  wrapProjectExportStandaloneHtml,
} from './export';
import { resolveSafeProjectPath } from './files';
import { parseMarkdownFrontmatter, parseMarkdownFrontmatterYaml } from './frontmatter';

export const MAX_COMPILE_OUTPUT_BYTES = MAX_PROJECT_COMPILE_OUTPUT_BYTES;
export const MAX_COMPILE_RPC_RETURN_BYTES = 12 * 1024 * 1024;
const MAX_COMPILE_CHAPTERS = 200;
const MAX_COMPILE_SCAN_DEPTH = 4;
const COMPILABLE_EXTS = new Set(['.md', '.markdown', '.txt']);

const MIME_BY_FORMAT: Record<ProjectCompileExportFormat, string> = {
  md: 'text/markdown; charset=utf-8',
  html: 'text/html; charset=utf-8',
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  epub: 'application/epub+zip',
};

interface LoadedChapter {
  relPath: string;
  name: string;
  title: string;
  rawContent: string;
  bodyContent: string;
  frontmatter?: Record<string, ProjectFrontmatterValue>;
}

function numericFrontmatterField(
  fm: Record<string, ProjectFrontmatterValue> | undefined,
  key: string,
): number | undefined {
  const val = fm?.[key];
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && val.trim()) {
    const parsed = Number(val.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function sanitizeSingleLineTitle(raw: string): string {
  return raw
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractChapterTitle(
  body: string,
  fm: Record<string, ProjectFrontmatterValue> | undefined,
  fileName: string,
): string {
  if (typeof fm?.title === 'string' && sanitizeSingleLineTitle(fm.title)) return sanitizeSingleLineTitle(fm.title);
  const h1 = body.match(/^#\s+(.+)$/m);
  if (h1?.[1] && sanitizeSingleLineTitle(h1[1])) return sanitizeSingleLineTitle(h1[1]);
  return sanitizeSingleLineTitle(fileName.replace(/\.(md|markdown|txt)$/i, '') || fileName) || 'Untitled';
}

function sanitizeFileStem(raw: string): string {
  return (
    raw
      .replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 64) || 'compiled-manuscript'
  );
}

function parseMarkdownImageAt(
  text: string,
  startIdx: number,
): { endIdx: number; alt: string; rawHref: string; titleSuffix: string } | null {
  if (text[startIdx] !== '!' || text[startIdx + 1] !== '[') return null;

  // Scan alt text up to unescaped `]`.
  let i = startIdx + 2;
  while (i < text.length) {
    if (text[i] === '\\' && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (text[i] === ']') break;
    if (text[i] === '\n') return null;
    i += 1;
  }
  if (i >= text.length || text[i] !== ']' || text[i + 1] !== '(') return null;

  const alt = text.slice(startIdx + 2, i);
  let pos = i + 2;
  while (pos < text.length && (text[pos] === ' ' || text[pos] === '\t')) pos += 1;

  let rawHref = '';
  if (text[pos] === '<') {
    pos += 1;
    const hrefStart = pos;
    while (pos < text.length) {
      if (text[pos] === '\\' && pos + 1 < text.length) {
        pos += 2;
        continue;
      }
      if (text[pos] === '>') break;
      if (text[pos] === '\n' || text[pos] === '<') return null;
      pos += 1;
    }
    if (pos >= text.length || text[pos] !== '>') return null;
    rawHref = text.slice(hrefStart, pos).trim();
    pos += 1;
  } else {
    const hrefStart = pos;
    let parenDepth = 0;
    while (pos < text.length) {
      const ch = text[pos];
      if (ch === '\\' && pos + 1 < text.length) {
        pos += 2;
        continue;
      }
      if (ch === ' ' || ch === '\t' || ch === '\n') break;
      if (ch === '(') {
        parenDepth += 1;
        pos += 1;
        continue;
      }
      if (ch === ')') {
        if (parenDepth === 0) break;
        parenDepth -= 1;
        pos += 1;
        continue;
      }
      pos += 1;
    }
    rawHref = text.slice(hrefStart, pos).trim();
  }

  const wsStart = pos;
  while (pos < text.length && (text[pos] === ' ' || text[pos] === '\t')) pos += 1;

  let titleSuffix = '';
  if (pos > wsStart && (text[pos] === '"' || text[pos] === "'")) {
    const quote = text[pos];
    const titleStart = pos;
    pos += 1;
    while (pos < text.length) {
      if (text[pos] === '\\' && pos + 1 < text.length) {
        pos += 2;
        continue;
      }
      if (text[pos] === quote) break;
      if (text[pos] === '\n') return null;
      pos += 1;
    }
    if (pos >= text.length || text[pos] !== quote) return null;
    pos += 1;
    titleSuffix = ` ${text.slice(titleStart, pos)}`;
    while (pos < text.length && (text[pos] === ' ' || text[pos] === '\t')) pos += 1;
  }

  if (pos >= text.length || text[pos] !== ')') return null;
  return { endIdx: pos + 1, alt, rawHref, titleSuffix };
}

/**
 * Rebases relative Markdown image paths (`![alt](href)` and `![alt](<href> "title")`)
 * outside CommonMark fenced code blocks and inline code spans from `chapterRelPath` to
 * `targetBaseDir`, validating every referenced image stays inside project scope and
 * outside `excludedSubdirs`.
 */
export function rebaseChapterMarkdownImages(params: {
  project: ProjectRecord;
  chapterRelPath: string;
  markdown: string;
  targetBaseDir?: string;
  excludedSubdirs?: readonly string[];
}): string {
  const targetDir = normalizeProjectRelPath(params.targetBaseDir ?? '');

  const rewriteSegment = (segment: string): string => {
    let out = '';
    let idx = 0;
    while (idx < segment.length) {
      if (segment[idx] === '\\' && idx + 1 < segment.length) {
        out += segment.slice(idx, idx + 2);
        idx += 2;
        continue;
      }
      if (segment[idx] === '!' && segment[idx + 1] === '[') {
        const parsed = parseMarkdownImageAt(segment, idx);
        if (parsed) {
          const full = segment.slice(idx, parsed.endIdx);
          const { alt, rawHref, titleSuffix } = parsed;
          if (!rawHref || /^(?:https?:|data:|#|mailto:)/i.test(rawHref)) {
            out += full;
          } else {
            const projectRel = resolveProjectRelativeHref(params.chapterRelPath, rawHref);
            if (!projectRel) {
              out += `![${alt}]()`;
            } else if (
              params.excludedSubdirs &&
              params.excludedSubdirs.length > 0 &&
              isPathInExcludedSubdir(params.project.rootPath, projectRel, params.excludedSubdirs)
            ) {
              out += `[Image: ${alt || basename(projectRel)}]`;
            } else {
              try {
                const resolved = resolveSafeProjectPath(params.project.rootPath, projectRel, { mustExist: false });
                if (isPathInExcludedSubdir(resolved.realRoot, resolved.absPath, params.excludedSubdirs)) {
                  out += `[Image: ${alt || basename(projectRel)}]`;
                } else {
                  const rebased = targetDir ? posix.relative(targetDir, resolved.relPath) : resolved.relPath;
                  const formattedDest = /[\s()]/.test(rebased) ? `<${rebased}>` : rebased;
                  out += `![${alt}](${formattedDest}${titleSuffix})`;
                }
              } catch {
                out += `[Image: ${alt || rawHref}]`;
              }
            }
          }
          idx = parsed.endIdx;
          continue;
        }
      }
      out += segment[idx];
      idx += 1;
    }
    return out;
  };

  return transformMarkdownOutsideCode(params.markdown, rewriteSegment);
}

function collectChaptersFromDir(
  project: ProjectRecord,
  relDir: string,
  options: { includeNotes?: boolean; excludedSubdirs?: readonly string[] },
): string[] {
  const { realRoot, absPath } = resolveSafeProjectPath(project.rootPath, relDir, {
    allowEmpty: true,
    mustExist: true,
  });
  if (relDir && isPathInExcludedSubdir(realRoot, absPath, options.excludedSubdirs)) {
    throw new HostError('FILE_NOT_FOUND', { relPath: normalizeProjectRelPath(relDir) });
  }
  if (!statSync(absPath).isDirectory()) {
    throw new HostError('INVALID_DIRECTORY', { relDir });
  }

  const out: string[] = [];
  const stack: Array<{ abs: string; rel: string; depth: number }> = [
    { abs: absPath, rel: normalizeProjectRelPath(relDir), depth: 0 },
  ];

  while (stack.length > 0 && out.length < MAX_COMPILE_CHAPTERS) {
    const cur = stack.pop()!;
    let dirents: Dirent[];
    try {
      dirents = readdirSync(cur.abs, { withFileTypes: true, encoding: 'utf8' });
    } catch {
      continue;
    }
    for (const d of dirents) {
      const name = String(d.name);
      if (name.startsWith('.') || name === 'node_modules') continue;
      if (d.isSymbolicLink()) continue;
      const childAbs = join(cur.abs, name);
      const childRel = cur.rel ? `${cur.rel}/${name}` : name;
      if (isPathInExcludedSubdir(realRoot, childAbs, options.excludedSubdirs)) continue;
      let realChild: string;
      try {
        realChild = realpathSync(childAbs);
        const relCheck = relative(realRoot, realChild);
        if (relCheck.startsWith('..') || relCheck.startsWith(`..${sep}`)) continue;
        if (isPathInExcludedSubdir(realRoot, realChild, options.excludedSubdirs)) continue;
      } catch {
        continue;
      }
      if (d.isDirectory()) {
        if (cur.depth + 1 <= MAX_COMPILE_SCAN_DEPTH) {
          stack.push({ abs: realChild, rel: childRel, depth: cur.depth + 1 });
        }
      } else if (d.isFile()) {
        const ext = extname(name).toLowerCase();
        if (!COMPILABLE_EXTS.has(ext)) continue;
        if (!options.includeNotes && isCompanionNotesPath(name)) continue;
        out.push(childRel);
        if (out.length >= MAX_COMPILE_CHAPTERS) break;
      }
    }
  }
  return out;
}

function loadOrderedChapters(params: {
  project: ProjectRecord;
  relDir?: string;
  relPaths?: readonly string[];
  stripFrontmatter: boolean;
  includeNotes?: boolean;
  excludedSubdirs?: readonly string[];
}): LoadedChapter[] {
  const explicit = Array.isArray(params.relPaths) && params.relPaths.length > 0;
  const candidateRelPaths = explicit
    ? params.relPaths!.slice(0, MAX_COMPILE_CHAPTERS)
    : collectChaptersFromDir(params.project, params.relDir ?? '', {
        includeNotes: params.includeNotes,
        excludedSubdirs: params.excludedSubdirs,
      });

  const chapters: LoadedChapter[] = [];
  let totalSourceBytes = 0;

  for (const rawRel of candidateRelPaths) {
    if (
      params.excludedSubdirs &&
      params.excludedSubdirs.length > 0 &&
      isPathInExcludedSubdir(params.project.rootPath, rawRel, params.excludedSubdirs)
    ) {
      if (explicit) throw new HostError('FILE_NOT_FOUND', { relPath: normalizeProjectRelPath(rawRel) });
      continue;
    }
    const resolved = resolveSafeProjectPath(params.project.rootPath, rawRel, { mustExist: true });
    if (isPathInExcludedSubdir(resolved.realRoot, resolved.absPath, params.excludedSubdirs)) {
      if (explicit) throw new HostError('FILE_NOT_FOUND', { relPath: resolved.relPath });
      continue;
    }
    const st = statSync(resolved.absPath);
    if (!st.isFile()) continue;
    const ext = extname(resolved.absPath).toLowerCase();
    if (!COMPILABLE_EXTS.has(ext)) continue;
    totalSourceBytes += st.size;
    if (totalSourceBytes > MAX_EXPORT_MARKDOWN_BYTES) {
      throw new HostError('FILE_TOO_LARGE', { maxBytes: MAX_EXPORT_MARKDOWN_BYTES });
    }
    const rawContent = readFileSync(resolved.absPath, 'utf8');
    const fm = parseMarkdownFrontmatterYaml(rawContent) ?? parseMarkdownFrontmatter(rawContent);
    const bodyContent = params.stripFrontmatter ? stripMarkdownFrontmatter(rawContent) : rawContent;
    const name = basename(resolved.relPath);
    const title = extractChapterTitle(stripMarkdownFrontmatter(rawContent), fm, name);
    chapters.push({
      relPath: resolved.relPath,
      name,
      title,
      rawContent,
      bodyContent,
      frontmatter: fm,
    });
  }

  if (!explicit) {
    chapters.sort((a, b) => {
      const av = numericFrontmatterField(a.frontmatter, 'volume');
      const bv = numericFrontmatterField(b.frontmatter, 'volume');
      if (av !== undefined || bv !== undefined) {
        if (av === undefined) return 1;
        if (bv === undefined) return -1;
        if (av !== bv) return av - bv;
      }
      const ac = numericFrontmatterField(a.frontmatter, 'chapter');
      const bc = numericFrontmatterField(b.frontmatter, 'chapter');
      if (ac !== undefined || bc !== undefined) {
        if (ac === undefined) return 1;
        if (bc === undefined) return -1;
        if (ac !== bc) return ac - bc;
      }
      return a.relPath.localeCompare(b.relPath, undefined, { numeric: true, sensitivity: 'base' });
    });
  }

  return chapters;
}

const ALLOWED_OUTPUT_EXTS: Record<ProjectCompileExportFormat, readonly string[]> = {
  md: ['.md', '.markdown'],
  html: ['.html', '.htm'],
  pdf: ['.pdf'],
  docx: ['.docx'],
  epub: ['.epub'],
};

export interface CompileProjectDocumentsParams {
  project: ProjectRecord;
  relDir?: string;
  relPaths?: readonly string[];
  format: ProjectCompileExportFormat;
  title?: string;
  includeToc?: boolean;
  pageBreakBetweenChapters?: boolean;
  stripFrontmatter?: boolean;
  includeNotes?: boolean;
  outputRelPath?: string;
  /** Skip inline `contentBase64`/`textContent` serialization and inline RPC cap (e.g. local save or gateway transfer staging). */
  omitInlinePayload?: boolean;
  /** Invoked immediately before writing `outputRelPath` to disk so file watchers can suppress echo deltas. */
  onBeforeWrite?: (relPath: string) => void;
  excludedSubdirs?: readonly string[];
  isOwner?: boolean;
  renderHtmlToPdf?: (params: { html: string; title: string }) => Promise<Buffer>;
}

export interface CompiledProjectBundle {
  result: ProjectCompileExportResult;
  bytes: Buffer;
}

export async function compileProjectDocuments(params: CompileProjectDocumentsParams): Promise<CompiledProjectBundle> {
  const stripFm = params.stripFrontmatter !== false;
  const chapters = loadOrderedChapters({
    project: params.project,
    relDir: params.relDir,
    relPaths: params.relPaths,
    stripFrontmatter: stripFm,
    includeNotes: params.includeNotes,
    excludedSubdirs: params.excludedSubdirs,
  });

  if (chapters.length === 0) {
    throw new HostError('INVALID_INPUT', { reason: 'No compilable Markdown or text chapters found.' });
  }

  const sanitizedExplicitTitle = params.title ? sanitizeSingleLineTitle(params.title) : '';
  const baseTitle =
    sanitizedExplicitTitle ||
    sanitizeSingleLineTitle(
      (params.relDir ? basename(normalizeProjectRelPath(params.relDir)) : params.project.name) ||
        params.project.name ||
        'Manuscript',
    ) ||
    'Manuscript';
  const fileName = `${sanitizeFileStem(baseTitle)}.${params.format}`;
  const mimeType = MIME_BY_FORMAT[params.format];

  // Validate optional in-project output destination before expensive rendering.
  let resolvedOutput: ReturnType<typeof resolveSafeProjectPath> | undefined;
  if (params.outputRelPath?.trim()) {
    const cleanOut = normalizeProjectRelPath(params.outputRelPath);
    if (
      params.excludedSubdirs &&
      params.excludedSubdirs.length > 0 &&
      isPathInExcludedSubdir(params.project.rootPath, cleanOut, params.excludedSubdirs)
    ) {
      throw new HostError('FILE_NOT_FOUND', { relPath: cleanOut });
    }
    resolvedOutput = resolveSafeProjectPath(params.project.rootPath, cleanOut, { mustExist: false });
    if (isPathInExcludedSubdir(resolvedOutput.realRoot, resolvedOutput.absPath, params.excludedSubdirs)) {
      throw new HostError('FILE_NOT_FOUND', { relPath: resolvedOutput.relPath });
    }
    if (existsSync(resolvedOutput.absPath) && statSync(resolvedOutput.absPath).isDirectory()) {
      throw new HostError('EISDIR', {
        relPath: resolvedOutput.relPath,
        reason: 'Compiled output target cannot be an existing directory.',
      });
    }
    const outExt = extname(resolvedOutput.relPath).toLowerCase();
    if (!ALLOWED_OUTPUT_EXTS[params.format].includes(outExt)) {
      throw new HostError('INVALID_FIELD', {
        field: 'outputRelPath',
        reason: `Output path extension "${outExt || '(none)'}" does not match format "${params.format}".`,
      });
    }
    const immutableDirs = readProjectImmutableDirsSync(resolvedOutput.realRoot);
    if (
      !params.isOwner &&
      immutableDirs.length > 0 &&
      (isPathInImmutableDir(resolvedOutput.realRoot, resolvedOutput.absPath, immutableDirs).blocked ||
        isPathInExcludedSubdir(resolvedOutput.realRoot, resolvedOutput.absPath, immutableDirs))
    ) {
      throw new HostError('IMMUTABLE_SOURCE_DIR', {
        relPath: resolvedOutput.relPath,
        reason: 'Cannot write compiled output into a protected source directory.',
      });
    }
  }

  let outputBytes: Buffer;
  let textContent: string | undefined;

  if (params.format === 'md') {
    const targetBaseDir = resolvedOutput ? normalizeProjectRelPath(dirname(resolvedOutput.relPath)) : '';
    const sections: string[] = [];
    if (sanitizedExplicitTitle) {
      sections.push(`# ${sanitizedExplicitTitle}`);
    }
    if (params.includeToc && chapters.length > 1) {
      const tocLines = ['## Table of Contents', '', ...chapters.map((ch, i) => `${i + 1}. ${ch.title}`)];
      sections.push(tocLines.join('\n'));
    }
    for (const ch of chapters) {
      const rebased = rebaseChapterMarkdownImages({
        project: params.project,
        chapterRelPath: ch.relPath,
        markdown: ch.bodyContent.trim(),
        targetBaseDir: targetBaseDir === '.' ? '' : targetBaseDir,
        excludedSubdirs: params.excludedSubdirs,
      });
      const hasLeadingH1 = /^\s*#\s+/.test(rebased);
      sections.push(hasLeadingH1 ? rebased : `# ${ch.title}\n\n${rebased}`);
    }
    const separator = params.pageBreakBetweenChapters ? '\n\n---\n\n' : '\n\n';
    textContent = `${sections.join(separator)}\n`;
    outputBytes = Buffer.from(textContent, 'utf8');
  } else if (params.format === 'html' || params.format === 'pdf') {
    const imageBudget = { embeddedBytes: 0 };
    const htmlParts: string[] = [];
    if (sanitizedExplicitTitle) {
      htmlParts.push(`<h1 class="compile-doc-title">${escapeExportHtml(sanitizedExplicitTitle)}</h1>`);
    }
    if (params.includeToc && chapters.length > 1) {
      const tocItems = chapters
        .map((ch, idx) => `<li><a href="#chapter-${idx + 1}">${escapeExportHtml(ch.title)}</a></li>`)
        .join('');
      htmlParts.push(`<nav class="compile-toc"><h2>Table of Contents</h2><ol>${tocItems}</ol></nav>`);
    }
    chapters.forEach((ch, idx) => {
      if (idx > 0 && params.pageBreakBetweenChapters) {
        htmlParts.push('<div class="compile-page-break"></div>');
      }
      const fragment = renderProjectMarkdownFragmentHtml({
        project: params.project,
        relPath: ch.relPath,
        markdownBody: ch.bodyContent,
        excludedSubdirs: params.excludedSubdirs,
        imageBudget,
      });
      const hasLeadingH1 = /^\s*<h1\b/i.test(fragment);
      const heading = hasLeadingH1 ? '' : `<h1>${escapeExportHtml(ch.title)}</h1>`;
      htmlParts.push(`<section id="chapter-${idx + 1}" class="compile-chapter">${heading}${fragment}</section>`);
    });
    const fullHtml = wrapProjectExportStandaloneHtml(baseTitle, htmlParts.join('\n'));
    if (params.format === 'html') {
      textContent = fullHtml;
      outputBytes = Buffer.from(fullHtml, 'utf8');
    } else {
      if (!params.renderHtmlToPdf) {
        throw new HostError('PDF_RENDERER_UNAVAILABLE', {
          reason: 'PDF rendering requires the Electron desktop host runtime.',
        });
      }
      outputBytes = await params.renderHtmlToPdf({ html: fullHtml, title: baseTitle });
    }
  } else if (params.format === 'epub') {
    const epubChapters = chapters.map((ch) => ({
      relPath: ch.relPath,
      title: ch.title,
      markdown: ch.bodyContent,
    }));
    const bytes = buildEpubBytes({
      title: baseTitle,
      includeToc: params.includeToc,
      chapters: epubChapters,
      project: params.project,
      excludedSubdirs: params.excludedSubdirs,
    });
    outputBytes = Buffer.from(bytes);
  } else {
    const docxChapters = chapters.map((ch) => ({
      title: ch.title,
      markdown: replaceWikiLinksOutsideCodeFences(ch.bodyContent, 'plain'),
    }));
    const bytes = buildMarkdownDocxBytes({
      title: baseTitle,
      includeToc: params.includeToc,
      pageBreakBetweenChapters: params.pageBreakBetweenChapters,
      chapters: docxChapters,
    });
    outputBytes = Buffer.from(bytes);
  }

  if (outputBytes.byteLength > MAX_COMPILE_OUTPUT_BYTES) {
    throw new HostError('FILE_TOO_LARGE', { maxBytes: MAX_COMPILE_OUTPUT_BYTES });
  }

  if (resolvedOutput) {
    params.onBeforeWrite?.(resolvedOutput.relPath);
    mkdirSync(dirname(resolvedOutput.absPath), { recursive: true });
    writeFileSync(resolvedOutput.absPath, outputBytes, { mode: 0o600 });
    return {
      bytes: outputBytes,
      result: {
        format: params.format,
        fileName: basename(resolvedOutput.relPath),
        mimeType,
        bytes: outputBytes.byteLength,
        totalBytes: outputBytes.byteLength,
        chapterCount: chapters.length,
        outputRelPath: resolvedOutput.relPath,
      },
    };
  }

  if (params.omitInlinePayload) {
    return {
      bytes: outputBytes,
      result: {
        format: params.format,
        fileName,
        mimeType,
        bytes: outputBytes.byteLength,
        totalBytes: outputBytes.byteLength,
        chapterCount: chapters.length,
      },
    };
  }

  if (outputBytes.byteLength > MAX_COMPILE_RPC_RETURN_BYTES) {
    throw new HostError('FILE_TOO_LARGE', {
      maxBytes: MAX_COMPILE_RPC_RETURN_BYTES,
      reason: 'Compiled output exceeds inline RPC transfer cap; save to a project path instead.',
    });
  }

  return {
    bytes: outputBytes,
    result: {
      format: params.format,
      fileName,
      mimeType,
      bytes: outputBytes.byteLength,
      totalBytes: outputBytes.byteLength,
      chapterCount: chapters.length,
      contentBase64: outputBytes.toString('base64'),
      ...(textContent !== undefined ? { textContent } : {}),
    },
  };
}
