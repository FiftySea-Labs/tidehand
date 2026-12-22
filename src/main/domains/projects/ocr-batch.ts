import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, posix } from 'node:path';
import { HostError, type Execution, type Models, type Store } from '../../../shared/host';
import type { ProjectRecord } from '../../../shared/projects';
import {
  companionNotesRelPathFor,
  isPathInExcludedSubdir,
  isPathInImmutableDir,
  normalizeProjectRelPath,
  readProjectImmutableDirsSync,
} from '../../policy/project-scope';
import { id } from '../common';
import { renderPdfPagesToPng, type RenderPdfPagesOptions, type RenderPdfPagesResult } from '../pdf-page-renderer';
import { captureProjectFileSnapshot } from './file-history';
import { resolveSafeProjectPath } from './files';
import { readProjectManifest, writeFileAtomicChecked } from './manifest';
import {
  analyzeProjectImage,
  extractProjectImageMarkdown,
  mergeCompanionOcrNotes,
  OCR_BLOCK_END,
  OCR_BLOCK_START,
  resolveProjectVisionSelection,
  sanitizeOcrExtractedBody,
} from './media';
import {
  getOrExtractProjectPdfSidecar,
  mergePdfSidecarWithOcr,
  PDF_SIDECAR_SCHEMA_VERSION,
  projectPdfRenderCachePath,
  readCachedProjectPdfOcrSidecar,
  writeProjectPdfOcrPagesAtomic,
  type PdfOcrPagesSidecarV1,
} from './pdf-sidecar';

export const MAX_PDF_OCR_PAGES_PER_CALL = 4;
export const MAX_BATCH_OCR_IMAGES_PER_CALL = 6;
export const MAX_RAW_OCR_ARRAY_LENGTH = 64;
export const BATCH_OCR_CONCURRENCY = 2;
const PROTECTED_INSTRUCTION_BASENAMES = new Set(['project.md', 'agents.md', 'claude.md']);

export type PdfPageRendererFn = (
  filePath: string,
  pages: readonly number[],
  options?: RenderPdfPagesOptions,
) => Promise<RenderPdfPagesResult>;

export interface OcrProjectPdfPagesResult {
  relPath: string;
  sha256: string;
  processedPages: number[];
  failedPages: Array<{ page: number; error: string }>;
  lowTextPages: number[];
  isScannedSuspected: boolean;
  ocrPageNumbers: number[];
  companionNotesRelPath?: string;
}

export interface BatchImageOcrItemResult {
  relPath: string;
  ok: boolean;
  companionNotesRelPath?: string;
  error?: string;
}

export interface AnalyzeProjectImagesBatchResult {
  outputMode: 'per_image' | 'merged_note';
  results: BatchImageOcrItemResult[];
  succeededCount: number;
  failedCount: number;
  createdNoteRelPath?: string;
}

function resolveTempRenderPngPath(
  dataRoot: string | undefined,
  projectId: string,
  sha256: string,
  pageNumber: number,
  pngBuffer: Buffer,
  existingCachePath?: string,
): string {
  if (existingCachePath && existsSync(existingCachePath)) {
    return existingCachePath;
  }
  const target = dataRoot
    ? projectPdfRenderCachePath(dataRoot, projectId, sha256, pageNumber)
    : join(tmpdir(), 'tidehand-pdf-ocr', projectId, sha256, `p${pageNumber}.png`);
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  writeFileSync(target, pngBuffer, { mode: 0o600 });
  return target;
}

async function runVisionOcrOnPdfPageImage(params: {
  store: Store;
  models: Models;
  project: ProjectRecord;
  fileName: string;
  sha256: string;
  pageNumber: number;
  imagePath: string;
  outputLocale?: string;
  signal?: AbortSignal;
  now: () => number;
}): Promise<string> {
  if (params.signal?.aborted) {
    throw new HostError('EXECUTION_CANCELLED');
  }
  const startedAt = params.now();
  const runId = `project-pdf-ocr:${id()}`;
  const selection = resolveProjectVisionSelection(params.store, params.project);
  const localeHint = params.outputLocale?.trim()
    ? ` Keep extracted text in its original language; use locale "${params.outputLocale.trim()}" only for brief structural headings if needed.`
    : '';
  const promptText = `Transcribe all readable text, formulas (in LaTeX), and tables (in Markdown) from page ${params.pageNumber} of "${params.fileName}".${localeHint} Output clean Markdown only without commentary or fabricated text.`;

  let streamed = '';
  const execution: Execution = {
    run: {
      id: runId,
      request: {
        requestId: runId,
        trigger: 'bot_message',
        executor: { kind: 'bot', id: params.project.leadBotId || 'project-pdf-ocr' },
        target: {},
        input: { text: promptText },
      },
      status: 'running',
      lastSeq: 0,
      text: '',
      createdAt: startedAt,
      updatedAt: startedAt,
    },
    prepared: {
      selection,
      messages: [
        {
          role: 'system',
          content:
            'You are a high-accuracy OCR engine for scanned PDF pages. Transcribe visible text, equations, and tables faithfully into clean Markdown. Never invent missing text.',
        },
        {
          role: 'user',
          content: promptText,
          parts: [
            {
              type: 'image',
              attachmentId: `project-pdf-p${params.pageNumber}:${params.sha256.slice(0, 10)}`,
              path: params.imagePath,
              mimeType: 'image/png',
              name: `${params.fileName}-p${params.pageNumber}.png`,
            },
          ],
        },
      ],
      tools: [],
      sessionMode: 'new_ephemeral',
      metadata: {
        projectId: params.project.id,
        hasImages: true,
        projectPdfOcr: true,
      },
    },
    signal: params.signal ?? new AbortController().signal,
    attempt: () => `attempt:${runId}`,
    delta: (chunk) => {
      streamed += chunk;
    },
    phase: () => {},
    callTool: async () => {
      throw new HostError('VISION_OCR_TOOLS_DISABLED');
    },
    ask: async () => {
      throw new HostError('VISION_OCR_TOOLS_DISABLED');
    },
  };

  const res = await params.models.execute(execution);
  if (params.signal?.aborted) {
    throw new HostError('EXECUTION_CANCELLED');
  }
  const text = (res.text ?? streamed).trim();
  if (!text) {
    throw new HostError('VISION_OCR_EMPTY_RESULT', { page: params.pageNumber });
  }
  return text;
}

/**
 * Rasterizes up to 4 requested scanned PDF pages, runs ephemeral Vision OCR with `AbortSignal`,
 * persists OCR results strictly under host `dataRoot/projects/<id>/parsed/<sha256>/ocr-pages.json`
 * (never touching the immutable source PDF), and optionally safe-merges `[p.N]` notes into
 * `<pdf>.notes.md` while preserving manual user notes.
 */
export async function ocrProjectPdfPages(params: {
  store: Store;
  models: Models | undefined;
  project: ProjectRecord;
  relPath: string;
  pages: readonly number[];
  dataRoot?: string;
  excludedSubdirs?: readonly string[];
  syncCompanionNotes?: boolean;
  outputLocale?: string;
  signal?: AbortSignal;
  pdfPageRenderer?: PdfPageRendererFn;
  now?: () => number;
}): Promise<OcrProjectPdfPagesResult> {
  if (!params.models) {
    throw new HostError('VISION_MODEL_UNAVAILABLE', {
      reason: 'Configure an AI model provider with vision support in Model settings first.',
    });
  }
  if (!params.dataRoot) {
    throw new HostError('HOST_STORAGE_UNAVAILABLE', {
      reason: 'Host dataRoot is required to persist PDF OCR sidecars.',
    });
  }
  if (params.signal?.aborted) {
    throw new HostError('EXECUTION_CANCELLED');
  }

  const { store, models, project, excludedSubdirs } = params;
  const nowFn = params.now ?? Date.now;

  if (
    excludedSubdirs &&
    excludedSubdirs.length > 0 &&
    isPathInExcludedSubdir(project.rootPath, params.relPath, excludedSubdirs)
  ) {
    throw new HostError('FILE_NOT_FOUND', { relPath: normalizeProjectRelPath(params.relPath) });
  }
  const { realRoot, relPath, absPath } = resolveSafeProjectPath(project.rootPath, params.relPath, { mustExist: true });
  if (isPathInExcludedSubdir(realRoot, absPath, excludedSubdirs)) {
    throw new HostError('FILE_NOT_FOUND', { relPath });
  }
  if (extname(relPath).toLowerCase() !== '.pdf') {
    throw new HostError('INVALID_FIELD', { field: 'relPath', reason: 'Expected a .pdf file.' });
  }
  const st = statSync(absPath);
  if (!st.isFile() || st.size === 0) {
    throw new HostError('FILE_NOT_FOUND', { relPath });
  }

  const rawPages = Array.isArray(params.pages) ? params.pages : [];
  if (rawPages.length > MAX_RAW_OCR_ARRAY_LENGTH) {
    throw new HostError('INVALID_FIELD', {
      field: 'pages',
      reason: `Too many page entries (maximum ${MAX_RAW_OCR_ARRAY_LENGTH} raw items).`,
    });
  }
  const requestedPages = [
    ...new Set(rawPages.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n >= 1 && n <= 2000)),
  ].sort((a, b) => a - b);
  if (requestedPages.length === 0) {
    throw new HostError('INVALID_FIELD', { field: 'pages', reason: 'Provide at least 1 valid page number.' });
  }
  if (requestedPages.length > MAX_PDF_OCR_PAGES_PER_CALL) {
    throw new HostError('INVALID_FIELD', {
      field: 'pages',
      reason: `At most ${MAX_PDF_OCR_PAGES_PER_CALL} PDF pages may be OCR-processed per request.`,
    });
  }

  const sidecar = await getOrExtractProjectPdfSidecar({
    dataRoot: params.dataRoot,
    projectId: project.id,
    filePath: absPath,
  });
  const validPages = requestedPages.filter((p) => p <= sidecar.pageCount);
  if (validPages.length === 0) {
    throw new HostError('INVALID_FIELD', {
      field: 'pages',
      reason: `Requested pages exceed PDF page count (${sidecar.pageCount}).`,
    });
  }

  const renderFn = params.pdfPageRenderer ?? renderPdfPagesToPng;
  const rendered = await renderFn(absPath, validPages, {
    dataRoot: params.dataRoot,
    projectId: project.id,
    signal: params.signal,
  });
  if (rendered.pages.length === 0) {
    throw new HostError('PDF_RENDERER_UNAVAILABLE', {
      reason: rendered.unavailableReason ?? 'Unable to rasterize PDF pages for OCR.',
    });
  }

  // Accumulate only newly OCR'd pages during the async Vision loop so we can re-read
  // the latest `ocr-pages.json` immediately before persisting (preventing concurrent clobber).
  const newlyOcrPages: PdfOcrPagesSidecarV1['pages'] = {};
  const processedPages: number[] = [];
  const failedPages: Array<{ page: number; error: string }> = [];
  const fileName = basename(relPath);

  for (const pageImg of rendered.pages) {
    if (params.signal?.aborted) {
      throw new HostError('EXECUTION_CANCELLED');
    }
    try {
      const imagePath = resolveTempRenderPngPath(
        params.dataRoot,
        project.id,
        sidecar.sha256,
        pageImg.page,
        pageImg.pngBuffer,
        pageImg.cachePath,
      );
      const ocrText = await runVisionOcrOnPdfPageImage({
        store,
        models,
        project,
        fileName,
        sha256: sidecar.sha256,
        pageNumber: pageImg.page,
        imagePath,
        outputLocale: params.outputLocale,
        signal: params.signal,
        now: nowFn,
      });
      newlyOcrPages[String(pageImg.page)] = {
        page: pageImg.page,
        text: ocrText,
        engine: 'vision',
        ocrAt: nowFn(),
      };
      processedPages.push(pageImg.page);
    } catch (err) {
      if (err instanceof HostError && err.code === 'EXECUTION_CANCELLED') {
        throw err;
      }
      failedPages.push({
        page: pageImg.page,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const latestExistingOcr = readCachedProjectPdfOcrSidecar(params.dataRoot, project.id, sidecar.sha256);
  const mergedOcrPages: PdfOcrPagesSidecarV1['pages'] = {
    ...(latestExistingOcr?.pages ?? {}),
    ...newlyOcrPages,
  };
  const updatedOcrSidecar: PdfOcrPagesSidecarV1 = {
    version: PDF_SIDECAR_SCHEMA_VERSION,
    sha256: sidecar.sha256,
    pages: mergedOcrPages,
    updatedAt: nowFn(),
  };
  if (processedPages.length > 0) {
    writeProjectPdfOcrPagesAtomic(params.dataRoot, project.id, sidecar.sha256, updatedOcrSidecar);
  }

  const mergedSidecar = mergePdfSidecarWithOcr(
    sidecar,
    processedPages.length > 0 ? updatedOcrSidecar : latestExistingOcr,
  );

  let companionNotesRelPath: string | undefined;
  if (params.syncCompanionNotes !== false && processedPages.length > 0) {
    const companionRel = companionNotesRelPathFor(relPath);
    const resolvedCompanion = resolveSafeProjectPath(project.rootPath, companionRel);
    if (!isPathInExcludedSubdir(resolvedCompanion.realRoot, resolvedCompanion.absPath, excludedSubdirs)) {
      const sortedEntries = Object.values(mergedOcrPages).sort((a, b) => a.page - b.page);
      const ocrSections = sanitizeOcrExtractedBody(
        sortedEntries.map((entry) => `## [p.${entry.page}]\n\n${entry.text.trim()}`).join('\n\n'),
      );
      const analyzedAt = new Date(nowFn()).toISOString();
      const freshNoteContent = [
        '---',
        `title: "${fileName.replace(/"/g, '\\"')} Notes"`,
        `source: "${relPath.replace(/"/g, '\\"')}"`,
        'kind: pdf-ocr',
        `analyzedAt: ${analyzedAt}`,
        '---',
        '',
        `# ${fileName}`,
        '',
        OCR_BLOCK_START,
        ocrSections,
        OCR_BLOCK_END,
        '',
      ].join('\n');
      const existingContent = existsSync(resolvedCompanion.absPath)
        ? readFileSync(resolvedCompanion.absPath, 'utf8')
        : undefined;
      const mergedContent = mergeCompanionOcrNotes({
        existingContent,
        extractedBody: ocrSections,
        freshNoteContent,
        mode: 'merge',
      });
      if (existingContent !== undefined && params.dataRoot) {
        captureProjectFileSnapshot({
          dataRoot: params.dataRoot,
          project,
          relPath: resolvedCompanion.relPath,
          beforeContent: existingContent,
          afterContent: mergedContent,
          source: 'desktop',
          nowMs: nowFn(),
        });
      }
      writeFileAtomicChecked(resolvedCompanion.absPath, mergedContent);
      companionNotesRelPath = resolvedCompanion.relPath;
    }
  }

  return {
    relPath,
    sha256: sidecar.sha256,
    processedPages: processedPages.sort((a, b) => a - b),
    failedPages,
    lowTextPages: mergedSidecar.lowTextPages ?? [],
    isScannedSuspected: mergedSidecar.isScannedSuspected === true,
    ocrPageNumbers: mergedSidecar.ocrPageNumbers ?? [],
    ...(companionNotesRelPath ? { companionNotesRelPath } : {}),
  };
}

function buildRelativeMarkdownImageLink(noteRelPath: string, imageRelPath: string): string {
  const noteDir = posix.dirname(normalizeProjectRelPath(noteRelPath));
  const cleanImage = normalizeProjectRelPath(imageRelPath);
  const rel = noteDir === '.' || !noteDir ? cleanImage : posix.relative(noteDir, cleanImage);
  return rel.split('/').map(encodeURIComponent).join('/');
}

function formatIsoDate(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * Runs Vision OCR across a batch of up to 6 project images (concurrency = 2) in either:
 * - `'per_image'`: safe-merges OCR into each image's sibling `<image>.notes.md`, or
 * - `'merged_note'`: creates/merges a single ordered Markdown note embedding `![](relative/path)` + OCR text
 *   (strictly enforcing `excludedSubdirs` and `immutableDirs` on the target note path).
 */
export async function analyzeProjectImagesBatch(params: {
  store: Store;
  models: Models | undefined;
  project: ProjectRecord;
  relPaths: readonly string[];
  outputMode?: 'per_image' | 'merged_note';
  mergedNoteRelPath?: string;
  mergeStrategy?: 'replace_block' | 'append_block';
  startIndex?: number;
  title?: string;
  dataRoot?: string;
  excludedSubdirs?: readonly string[];
  outputLocale?: string;
  isRemote?: boolean;
  signal?: AbortSignal;
  now?: () => number;
}): Promise<AnalyzeProjectImagesBatchResult> {
  if (!params.models) {
    throw new HostError('VISION_MODEL_UNAVAILABLE', {
      reason: 'Configure an AI model provider with vision support in Model settings first.',
    });
  }
  if (params.signal?.aborted) {
    throw new HostError('EXECUTION_CANCELLED');
  }

  const rawRelPaths = Array.isArray(params.relPaths) ? params.relPaths : [];
  if (rawRelPaths.length > MAX_RAW_OCR_ARRAY_LENGTH) {
    throw new HostError('INVALID_FIELD', {
      field: 'relPaths',
      reason: `Too many image entries (maximum ${MAX_RAW_OCR_ARRAY_LENGTH} raw items).`,
    });
  }
  const uniqueRelPaths = [...new Set(rawRelPaths.map(normalizeProjectRelPath).filter(Boolean))];
  if (uniqueRelPaths.length === 0) {
    throw new HostError('INVALID_FIELD', { field: 'relPaths', reason: 'Select at least 1 image.' });
  }
  if (uniqueRelPaths.length > MAX_BATCH_OCR_IMAGES_PER_CALL) {
    throw new HostError('INVALID_FIELD', {
      field: 'relPaths',
      reason: `At most ${MAX_BATCH_OCR_IMAGES_PER_CALL} images may be processed per batch request.`,
    });
  }

  const outputMode: 'per_image' | 'merged_note' = params.outputMode === 'merged_note' ? 'merged_note' : 'per_image';
  const mergeStrategy: 'replace_block' | 'append_block' =
    params.mergeStrategy === 'append_block' ? 'append_block' : 'replace_block';
  const startIndex =
    typeof params.startIndex === 'number' && Number.isInteger(params.startIndex) && params.startIndex >= 1
      ? params.startIndex
      : 1;
  const nowFn = params.now ?? Date.now;
  const { store, models, project, excludedSubdirs } = params;

  let resolvedMergedTarget: { relPath: string; absPath: string; realRoot: string } | undefined;
  if (outputMode === 'merged_note') {
    const dateStamp = formatIsoDate(nowFn());
    const explicitTarget = params.mergedNoteRelPath?.trim();
    const validateMergedTarget = (candidateRel: string, throwOnImmutable: boolean) => {
      const targetWithExt = /\.(md|markdown)$/i.test(candidateRel) ? candidateRel : `${candidateRel}.md`;
      if (
        excludedSubdirs &&
        excludedSubdirs.length > 0 &&
        isPathInExcludedSubdir(project.rootPath, targetWithExt, excludedSubdirs)
      ) {
        if (throwOnImmutable) throw new HostError('FILE_NOT_FOUND', { relPath: targetWithExt });
        return undefined;
      }
      const resolved = resolveSafeProjectPath(project.rootPath, targetWithExt);
      if (isPathInExcludedSubdir(resolved.realRoot, resolved.absPath, excludedSubdirs)) {
        if (throwOnImmutable) throw new HostError('FILE_NOT_FOUND', { relPath: resolved.relPath });
        return undefined;
      }
      if (PROTECTED_INSTRUCTION_BASENAMES.has(basename(resolved.relPath).toLowerCase())) {
        throw new HostError('INVALID_FIELD', {
          field: 'mergedNoteRelPath',
          reason: 'Protected project instruction files (PROJECT.md, AGENTS.md, CLAUDE.md) cannot be overwritten.',
        });
      }
      if (existsSync(resolved.absPath) && statSync(resolved.absPath).isDirectory()) {
        throw new HostError('INVALID_FIELD', {
          field: 'mergedNoteRelPath',
          reason: 'Target merged note path points to an existing directory.',
        });
      }
      const immutableDirs = readProjectImmutableDirsSync(resolved.realRoot);
      if (isPathInImmutableDir(resolved.realRoot, resolved.absPath, immutableDirs).blocked) {
        if (throwOnImmutable) {
          throw new HostError('IMMUTABLE_SOURCE_DIR', {
            relPath: resolved.relPath,
            reason: 'Merged OCR notes cannot be written inside immutable source directories.',
          });
        }
        return undefined;
      }
      return resolved;
    };

    if (explicitTarget) {
      resolvedMergedTarget = validateMergedTarget(normalizeProjectRelPath(explicitTarget), true);
    } else {
      const firstDir = posix.dirname(uniqueRelPaths[0]!);
      const defaultDir = firstDir && firstDir !== '.' ? firstDir : '';
      const manifestInbox = readProjectManifest(project.rootPath).data?.inboxDir;
      const candidateDirs = [defaultDir, manifestInbox ?? '', ''].filter((v, idx, arr) => arr.indexOf(v) === idx);
      for (const dir of candidateDirs) {
        const rel = dir ? `${dir}/batch-ocr-${dateStamp}.md` : `batch-ocr-${dateStamp}.md`;
        const resolved = validateMergedTarget(rel, false);
        if (resolved) {
          resolvedMergedTarget = resolved;
          break;
        }
      }
      if (!resolvedMergedTarget) {
        throw new HostError('IMMUTABLE_SOURCE_DIR', {
          relPath: `batch-ocr-${dateStamp}.md`,
          reason: 'No writable directory available for merged batch OCR note.',
        });
      }
    }
  }

  const results: BatchImageOcrItemResult[] = new Array(uniqueRelPaths.length);
  const extractedByIndex: Array<{ relPath: string; fileName: string; extracted: string } | undefined> = new Array(
    uniqueRelPaths.length,
  );

  let cursor = 0;
  const worker = async () => {
    while (cursor < uniqueRelPaths.length) {
      if (params.signal?.aborted) {
        throw new HostError('EXECUTION_CANCELLED');
      }
      const idx = cursor;
      cursor += 1;
      const rel = uniqueRelPaths[idx]!;
      try {
        if (outputMode === 'per_image') {
          const single = await analyzeProjectImage({
            store,
            models,
            project,
            relPath: rel,
            dataRoot: params.dataRoot,
            excludedSubdirs,
            outputLocale: params.outputLocale,
            signal: params.signal,
            mode: 'merge',
            now: nowFn,
          });
          results[idx] = {
            relPath: single.relPath,
            ok: true,
            companionNotesRelPath: single.companionNotesRelPath,
          };
        } else {
          const item = await extractProjectImageMarkdown({
            store,
            models,
            project,
            relPath: rel,
            dataRoot: params.dataRoot,
            excludedSubdirs,
            outputLocale: params.outputLocale,
            signal: params.signal,
            now: nowFn,
          });
          extractedByIndex[idx] = {
            relPath: item.relPath,
            fileName: item.fileName,
            extracted: item.extracted,
          };
          results[idx] = { relPath: item.relPath, ok: true };
        }
      } catch (err) {
        if (err instanceof HostError && err.code === 'EXECUTION_CANCELLED') {
          throw err;
        }
        results[idx] = {
          relPath: rel,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }
  };

  const workers = Array.from({ length: Math.min(BATCH_OCR_CONCURRENCY, uniqueRelPaths.length) }, () => worker());
  await Promise.all(workers);

  const succeededCount = results.filter((r) => r?.ok).length;
  const failedCount = results.length - succeededCount;

  let createdNoteRelPath: string | undefined;
  if (outputMode === 'merged_note' && resolvedMergedTarget && succeededCount > 0) {
    const orderedSucceeded = extractedByIndex.filter(
      (item): item is { relPath: string; fileName: string; extracted: string } => Boolean(item),
    );
    const noteTitle = params.title?.trim() || `Batch OCR Notes (${formatIsoDate(nowFn())})`;
    const analyzedAt = new Date(nowFn()).toISOString();
    const sections = sanitizeOcrExtractedBody(
      orderedSucceeded
        .map((item, i) => {
          const imgLink = buildRelativeMarkdownImageLink(resolvedMergedTarget!.relPath, item.relPath);
          return `## ${startIndex + i}. ${item.fileName}\n\n![${item.fileName}](${imgLink})\n\n${item.extracted.trim()}`;
        })
        .join('\n\n'),
    );
    const freshNoteContent = [
      '---',
      `title: "${noteTitle.replace(/"/g, '\\"')}"`,
      'kind: batch-image-ocr',
      `analyzedAt: ${analyzedAt}`,
      `imageCount: ${orderedSucceeded.length}`,
      '---',
      '',
      `# ${noteTitle}`,
      '',
      OCR_BLOCK_START,
      sections,
      OCR_BLOCK_END,
      '',
    ].join('\n');
    const existingContent = existsSync(resolvedMergedTarget.absPath)
      ? readFileSync(resolvedMergedTarget.absPath, 'utf8')
      : undefined;
    const finalContent = mergeCompanionOcrNotes({
      existingContent,
      extractedBody: sections,
      freshNoteContent,
      mode: 'merge',
      mergeStrategy,
    });
    if (existingContent !== undefined && params.dataRoot) {
      captureProjectFileSnapshot({
        dataRoot: params.dataRoot,
        project,
        relPath: resolvedMergedTarget.relPath,
        beforeContent: existingContent,
        afterContent: finalContent,
        source: params.isRemote ? 'mobile' : 'desktop',
        nowMs: nowFn(),
      });
    }
    mkdirSync(dirname(resolvedMergedTarget.absPath), { recursive: true });
    writeFileAtomicChecked(resolvedMergedTarget.absPath, finalContent);
    createdNoteRelPath = resolvedMergedTarget.relPath;
  }

  return {
    outputMode,
    results,
    succeededCount,
    failedCount,
    ...(createdNoteRelPath ? { createdNoteRelPath } : {}),
  };
}
