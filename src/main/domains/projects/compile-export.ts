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

import { mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync, type Dirent } from 'node:fs';
import { basename, dirname, extname, join, posix, relative, sep } from 'node:path';
import { resolveProjectRelativeHref } from '@tidehand/composer-kit';
import { HostError } from '../../../shared/host';
import type {
  ProjectCompileExportFormat,
  ProjectCompileExportResult,
  ProjectFrontmatterValue,
  ProjectRecord,
} from '../../../shared/projects';
import {
  isCompanionNotesPath,
  isPathInExcludedSubdir,
  isPathInImmutableDir,
  normalizeProjectRelPath,
  readProjectImmutableDirsSync,
} from '../../policy/project-scope';
import { buildMarkdownDocxBytes } from '../office-docs-docx-writer';
import {
  escapeExportHtml,
  MAX_EXPORT_MARKDOWN_BYTES,
  renderProjectMarkdownFragmentHtml,
  replaceWikiLinksOutsideCodeFences,
  stripMarkdownFrontmatter,
  wrapProjectExportStandaloneHtml,
} from './export';
import { resolveSafeProjectPath } from './files';
import { parseMarkdownFrontmatter, parseMarkdownFrontmatterYaml } from './frontmatter';

export const MAX_COMPILE_OUTPUT_BYTES = 25 * 1024 * 1024;
export const MAX_COMPILE_RPC_RETURN_BYTES = 12 * 1024 * 1024;
const MAX_COMPILE_CHAPTERS = 200;
const MAX_COMPILE_SCAN_DEPTH = 4;
const COMPILABLE_EXTS = new Set(['.md', '.markdown', '.txt']);

const MIME_BY_FORMAT: Record<ProjectCompileExportFormat, string> = {
  md: 'text/markdown; charset=utf-8',
  html: 'text/html; charset=utf-8',
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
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

function extractChapterTitle(
  body: string,
  fm: Record<string, ProjectFrontmatterValue> | undefined,
  fileName: string,
): string {
  if (typeof fm?.title === 'string' && fm.title.trim()) return fm.title.trim();
  const h1 = body.match(/^#\s+(.+)$/m);
  if (h1?.[1]?.trim()) return h1[1].trim();
  return fileName.replace(/\.(md|markdown|txt)$/i, '') || fileName;
}

function sanitizeFileStem(raw: string): string {
  return (
    raw
      .replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 64) || 'compiled-manuscript'
  );
}

/**
 * Rebases relative Markdown image paths (`![alt](href)`) outside fenced code blocks
 * from `chapterRelPath` to `targetBaseDir` (e.g. output file directory or project root),
 * validating every referenced image stays inside project scope and outside `excludedSubdirs`.
 */
export function rebaseChapterMarkdownImages(params: {
  project: ProjectRecord;
  chapterRelPath: string;
  markdown: string;
  targetBaseDir?: string;
  excludedSubdirs?: readonly string[];
}): string {
  const lines = params.markdown.split(/\r?\n/);
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;
  const targetDir = normalizeProjectRelPath(params.targetBaseDir ?? '');

  const rewriteLine = (line: string): string =>
    line.replace(/!\[([^\]]*)\]\(([^)\s]+(?:\s+"[^"]*")?)\)/g, (full, alt: string, inner: string) => {
      const titleMatch = inner.match(/^([^\s]+)(\s+"[^"]*")?$/);
      const rawHref = (titleMatch?.[1] ?? inner).trim();
      const titleSuffix = titleMatch?.[2] ?? '';
      if (!rawHref || /^(?:https?:|data:|#|mailto:)/i.test(rawHref)) return full;

      const projectRel = resolveProjectRelativeHref(params.chapterRelPath, rawHref);
      if (!projectRel) return `![${alt}]()`;
      if (
        params.excludedSubdirs &&
        params.excludedSubdirs.length > 0 &&
        isPathInExcludedSubdir(params.project.rootPath, projectRel, params.excludedSubdirs)
      ) {
        return `[Image: ${alt || basename(projectRel)}]`;
      }
      try {
        const resolved = resolveSafeProjectPath(params.project.rootPath, projectRel, { mustExist: false });
        if (isPathInExcludedSubdir(resolved.realRoot, resolved.absPath, params.excludedSubdirs)) {
          return `[Image: ${alt || basename(projectRel)}]`;
        }
        const rebased = targetDir ? posix.relative(targetDir, resolved.relPath) : resolved.relPath;
        return `![${alt}](${rebased}${titleSuffix})`;
      } catch {
        return `[Image: ${alt || rawHref}]`;
      }
    });

  return lines
    .map((line) => {
      const fenceMatch = line.match(/^\s{0,3}(`{3,}|~{3,})/);
      if (fenceMatch?.[1]) {
        const ch = fenceMatch[1][0] as '`' | '~';
        const len = fenceMatch[1].length;
        if (!fenceChar) {
          fenceChar = ch;
          fenceLen = len;
          return line;
        }
        if (fenceChar === ch && len >= fenceLen && line.trim().length === len) {
          fenceChar = null;
          fenceLen = 0;
          return line;
        }
      }
      if (fenceChar) return line;
      return rewriteLine(line);
    })
    .join('\n');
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

  const baseTitle =
    params.title?.trim() ||
    (params.relDir ? basename(normalizeProjectRelPath(params.relDir)) : params.project.name) ||
    params.project.name ||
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
    const immutableDirs = readProjectImmutableDirsSync(resolvedOutput.realRoot);
    if (
      !params.isOwner &&
      isPathInImmutableDir(resolvedOutput.realRoot, resolvedOutput.absPath, immutableDirs).blocked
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
    if (params.title?.trim()) {
      sections.push(`# ${params.title.trim()}`);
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
      const hasLeadingH1 = /^#\s+/m.test(rebased.slice(0, 200));
      sections.push(hasLeadingH1 ? rebased : `# ${ch.title}\n\n${rebased}`);
    }
    const separator = params.pageBreakBetweenChapters ? '\n\n---\n\n' : '\n\n';
    textContent = `${sections.join(separator)}\n`;
    outputBytes = Buffer.from(textContent, 'utf8');
  } else if (params.format === 'html' || params.format === 'pdf') {
    const imageBudget = { embeddedBytes: 0 };
    const htmlParts: string[] = [];
    if (params.title?.trim()) {
      htmlParts.push(`<h1 class="compile-doc-title">${escapeExportHtml(params.title.trim())}</h1>`);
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
    mkdirSync(dirname(resolvedOutput.absPath), { recursive: true });
    writeFileSync(resolvedOutput.absPath, outputBytes, { mode: 0o600 });
    return {
      bytes: outputBytes,
      result: {
        format: params.format,
        fileName: basename(resolvedOutput.relPath),
        mimeType,
        bytes: outputBytes.byteLength,
        chapterCount: chapters.length,
        outputRelPath: resolvedOutput.relPath,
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
      chapterCount: chapters.length,
      contentBase64: outputBytes.toString('base64'),
      ...(textContent !== undefined ? { textContent } : {}),
    },
  };
}
