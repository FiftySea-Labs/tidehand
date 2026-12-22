import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, extname, join } from 'node:path';
import {
  HostError,
  type Execution,
  type Item,
  type ModelSelection,
  type Models,
  type Store,
} from '../../../shared/host';
import type { ProjectRecord } from '../../../shared/projects';
import { STORE_TABLES } from '../../../shared/store-tables';
import { getActiveImageEncoder, type ImageEncoderAdapter } from '../../platform/image-encoder';
import { companionNotesRelPathFor, isPathInExcludedSubdir, normalizeProjectRelPath } from '../../policy/project-scope';
import { id } from '../common';
import { resolveSafeProjectPath } from './files';
import { writeFileAtomicChecked } from './manifest';

export const PROJECT_THUMB_MAX_EDGE_PX = 320;
export const PROJECT_THUMB_MAX_REMOTE_BYTES = 48 * 1024;
export const PROJECT_OCR_MAX_SOURCE_BYTES = 20 * 1024 * 1024;
export const PROJECT_OCR_MAX_EDGE_PX = 1600;
export const OCR_BLOCK_START = '<!-- tidehand:ocr-start -->';
export const OCR_BLOCK_END = '<!-- tidehand:ocr-end -->';

/**
 * Strips/neutralizes any embedded OCR fence markers inside model-generated text
 * so untrusted OCR output can never break or spoof companion note boundaries.
 */
export function sanitizeOcrExtractedBody(raw: string): string {
  return raw
    .replaceAll(OCR_BLOCK_START, '<!-- tidehand:ocr-start (escaped) -->')
    .replaceAll(OCR_BLOCK_END, '<!-- tidehand:ocr-end (escaped) -->')
    .trim();
}

export function mergeCompanionOcrNotes(params: {
  existingContent?: string;
  extractedBody: string;
  freshNoteContent: string;
  mode?: 'merge' | 'replace';
  mergeStrategy?: 'replace_block' | 'append_block';
}): string {
  const mode = params.mode ?? 'merge';
  const mergeStrategy = params.mergeStrategy ?? 'replace_block';
  const existing = params.existingContent ?? '';
  const safeBody = sanitizeOcrExtractedBody(params.extractedBody);
  const fencedBlock = `${OCR_BLOCK_START}\n${safeBody}\n${OCR_BLOCK_END}`;

  if (mode === 'replace' || !existing.trim()) {
    return params.freshNoteContent;
  }

  // Anchor to the LAST end marker and the nearest preceding start marker so an
  // earlier unclosed `<!-- tidehand:ocr-start -->` can NEVER swallow user notes.
  const endIdx = existing.lastIndexOf(OCR_BLOCK_END);
  const startIdx = endIdx >= 0 ? existing.lastIndexOf(OCR_BLOCK_START, endIdx) : -1;
  if (startIdx >= 0 && endIdx > startIdx) {
    const before = existing.slice(0, startIdx);
    const after = existing.slice(endIdx + OCR_BLOCK_END.length);
    if (mergeStrategy === 'append_block') {
      const existingInner = existing.slice(startIdx + OCR_BLOCK_START.length, endIdx).trim();
      const combined = existingInner ? `${existingInner}\n\n${safeBody}` : safeBody;
      return `${before}${OCR_BLOCK_START}\n${combined}\n${OCR_BLOCK_END}${after}`;
    }
    return `${before}${fencedBlock}${after}`;
  }

  const trimmedEnd = existing.trimEnd();
  return `${trimmedEnd}\n\n${fencedBlock}\n`;
}

export const PROJECT_IMAGE_EXT_MIMES: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.heic': 'image/heic',
};

function resolveThumbCacheDir(dataRoot: string | undefined, projectId: string): string {
  const base = dataRoot
    ? join(dataRoot, 'projects', projectId, 'thumbs')
    : join(tmpdir(), 'tidehand-project-thumbs', projectId);
  mkdirSync(base, { recursive: true, mode: 0o700 });
  return base;
}

function sha256Bytes(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function runFfmpegThumbScale(srcPath: string, outPath: string, maxEdgePx: number): Promise<boolean> {
  const candidates =
    process.platform === 'darwin' ? ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', 'ffmpeg'] : ['ffmpeg'];
  return new Promise((resolve) => {
    const tryNext = (idx: number) => {
      if (idx >= candidates.length) {
        resolve(false);
        return;
      }
      const bin = candidates[idx]!;
      const scaleFilter = `scale='min(${maxEdgePx},iw)':'min(${maxEdgePx},ih)':force_original_aspect_ratio=decrease`;
      execFile(
        bin,
        ['-y', '-i', srcPath, '-frames:v', '1', '-vf', scaleFilter, '-q:v', '6', outPath],
        { timeout: 8_000, maxBuffer: 1024 * 1024 },
        (err) => {
          if (!err && existsSync(outPath) && statSync(outPath).size > 0) {
            resolve(true);
            return;
          }
          tryNext(idx + 1);
        },
      );
    };
    tryNext(0);
  });
}

export interface ProjectThumbResult {
  relPath: string;
  filePath: string;
  mimeType: string;
  sha256: string;
  bytes: Buffer;
  dataUrl: string;
}

/**
 * Generates and caches a bounded 320px thumbnail under host `dataRoot/projects/<projectId>/thumbs/<sha256>.jpg`
 * (never polluting the user's project directory), enforcing `excludedSubdirs` and safe path resolution.
 */
export async function getOrCreateProjectThumb(
  project: ProjectRecord,
  rawRelPath: string,
  options: {
    dataRoot?: string;
    excludedSubdirs?: readonly string[];
    maxBytes?: number;
    encoder?: ImageEncoderAdapter;
  } = {},
): Promise<ProjectThumbResult> {
  if (
    options.excludedSubdirs &&
    options.excludedSubdirs.length > 0 &&
    isPathInExcludedSubdir(project.rootPath, rawRelPath, options.excludedSubdirs)
  ) {
    throw new HostError('FILE_NOT_FOUND', { relPath: normalizeProjectRelPath(rawRelPath) });
  }
  const { realRoot, relPath, absPath } = resolveSafeProjectPath(project.rootPath, rawRelPath, { mustExist: true });
  if (isPathInExcludedSubdir(realRoot, absPath, options.excludedSubdirs)) {
    throw new HostError('FILE_NOT_FOUND', { relPath });
  }
  const st = statSync(absPath);
  if (!st.isFile() || st.size === 0) {
    throw new HostError('FILE_NOT_FOUND', { relPath });
  }
  if (st.size > PROJECT_OCR_MAX_SOURCE_BYTES) {
    throw new HostError('FILE_TOO_LARGE', { relPath, maxBytes: PROJECT_OCR_MAX_SOURCE_BYTES });
  }

  const ext = extname(relPath).toLowerCase();
  const sourceMime = PROJECT_IMAGE_EXT_MIMES[ext];
  if (!sourceMime) {
    throw new HostError('UNSUPPORTED_IMAGE_FORMAT', { relPath, ext });
  }

  const rawBytes = readFileSync(absPath);
  const sha256 = sha256Bytes(rawBytes);
  const cacheDir = resolveThumbCacheDir(options.dataRoot, project.id);
  const cachedJpgPath = join(cacheDir, `${sha256}.jpg`);
  const maxBytes = options.maxBytes ?? PROJECT_THUMB_MAX_REMOTE_BYTES;

  if (existsSync(cachedJpgPath)) {
    const cached = readFileSync(cachedJpgPath);
    if (cached.byteLength > 0 && cached.byteLength <= maxBytes) {
      return {
        relPath,
        filePath: cachedJpgPath,
        mimeType: 'image/jpeg',
        sha256,
        bytes: cached,
        dataUrl: `data:image/jpeg;base64,${cached.toString('base64')}`,
      };
    }
  }

  const encoder = options.encoder ?? getActiveImageEncoder();
  let thumbBytes: Buffer | undefined;
  let thumbMime = 'image/jpeg';

  for (const quality of [76, 62, 48]) {
    const encoded = await encoder.resizeAndEncode(rawBytes, {
      maxLongEdgePx: PROJECT_THUMB_MAX_EDGE_PX,
      quality,
    });
    if (encoded?.bytes && encoded.bytes.byteLength > 0) {
      thumbBytes = encoded.bytes;
      thumbMime = encoded.mimeType;
      if (thumbBytes.byteLength <= maxBytes) break;
    } else {
      break;
    }
  }

  if (!thumbBytes) {
    const ffOk = await runFfmpegThumbScale(absPath, cachedJpgPath, PROJECT_THUMB_MAX_EDGE_PX);
    if (ffOk) {
      const ffBytes = readFileSync(cachedJpgPath);
      if (ffBytes.byteLength > 0 && ffBytes.byteLength <= maxBytes) {
        thumbBytes = ffBytes;
        thumbMime = 'image/jpeg';
      }
    }
  }

  if (!thumbBytes) {
    if (rawBytes.byteLength <= maxBytes) {
      thumbBytes = rawBytes;
      thumbMime = sourceMime;
    } else {
      throw new HostError('THUMB_UNAVAILABLE', {
        relPath,
        reason: 'Image thumbnail encoder unavailable for oversized image.',
      });
    }
  }

  if (thumbBytes.byteLength > maxBytes) {
    throw new HostError('THUMB_TOO_LARGE', { relPath, bytes: thumbBytes.byteLength, maxBytes });
  }

  let outputPath = absPath;
  if (thumbMime === 'image/jpeg') {
    writeFileSync(cachedJpgPath, thumbBytes, { mode: 0o600 });
    outputPath = cachedJpgPath;
  }

  return {
    relPath,
    filePath: outputPath,
    mimeType: thumbMime,
    sha256,
    bytes: thumbBytes,
    dataUrl: `data:${thumbMime};base64,${thumbBytes.toString('base64')}`,
  };
}

export function resolveProjectVisionSelection(store: Store, project: ProjectRecord): ModelSelection | undefined {
  const leadBot = store.get<Item & { modelSelection?: ModelSelection; selection?: ModelSelection }>(
    STORE_TABLES.bots,
    project.leadBotId,
  );
  return leadBot?.modelSelection ?? leadBot?.selection;
}

export interface AnalyzeProjectImageResult {
  relPath: string;
  companionNotesRelPath: string;
  sha256: string;
  content: string;
}

export async function extractProjectImageMarkdown(params: {
  store: Store;
  models: Models;
  project: ProjectRecord;
  relPath: string;
  dataRoot?: string;
  excludedSubdirs?: readonly string[];
  outputLocale?: string;
  encoder?: ImageEncoderAdapter;
  signal?: AbortSignal;
  now?: () => number;
}): Promise<{ relPath: string; fileName: string; sourceSha256: string; extracted: string; startedAt: number }> {
  const { store, models, project, excludedSubdirs } = params;
  if (params.signal?.aborted) {
    throw new HostError('EXECUTION_CANCELLED');
  }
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
  const st = statSync(absPath);
  if (!st.isFile() || st.size === 0) {
    throw new HostError('FILE_NOT_FOUND', { relPath });
  }
  if (st.size > PROJECT_OCR_MAX_SOURCE_BYTES) {
    throw new HostError('FILE_TOO_LARGE', { relPath, maxBytes: PROJECT_OCR_MAX_SOURCE_BYTES });
  }

  const ext = extname(relPath).toLowerCase();
  const sourceMime = PROJECT_IMAGE_EXT_MIMES[ext];
  if (!sourceMime) {
    throw new HostError('UNSUPPORTED_IMAGE_FORMAT', { relPath, ext });
  }

  const rawBytes = readFileSync(absPath);
  const sourceSha256 = sha256Bytes(rawBytes);
  const encoder = params.encoder ?? getActiveImageEncoder();

  let visionImagePath = absPath;
  let visionMimeType = sourceMime;
  const resized = await encoder.resizeAndEncode(rawBytes, {
    maxLongEdgePx: PROJECT_OCR_MAX_EDGE_PX,
    quality: 84,
  });
  if (params.signal?.aborted) {
    throw new HostError('EXECUTION_CANCELLED');
  }
  if (resized?.bytes && resized.bytes.byteLength > 0) {
    const cacheDir = resolveThumbCacheDir(params.dataRoot, project.id);
    visionImagePath = join(cacheDir, `${sourceSha256}-vision.jpg`);
    writeFileSync(visionImagePath, resized.bytes, { mode: 0o600 });
    visionMimeType = resized.mimeType;
  }

  const startedAt = (params.now ?? Date.now)();
  const runId = `project-vision-ocr:${id()}`;
  const fileName = basename(relPath);
  const selection = resolveProjectVisionSelection(store, project);
  const localeHint = params.outputLocale?.trim()
    ? ` Write headings and summary in locale "${params.outputLocale.trim()}".`
    : '';
  const promptText = `Analyze the image "${fileName}" and output clean Markdown companion notes with three sections:${localeHint}\n1. ## Summary: 2-4 concise sentences describing the image and key takeaways.\n2. ## Key Data / Tables: If charts, metrics, or tables appear, extract them into clean Markdown tables or bullet points.\n3. ## Extracted Text (OCR): Accurately transcribe all visible text in its original language without inventing unreadable content.`;

  let streamed = '';
  const execution: Execution = {
    run: {
      id: runId,
      request: {
        requestId: runId,
        trigger: 'bot_message',
        executor: { kind: 'bot', id: project.leadBotId || 'project-vision-ocr' },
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
            'You are a precise visual document analyst and OCR transcriber. Output clean, well-structured Markdown only. Preserve exact numbers, ticker symbols, dates, and original languages.',
        },
        {
          role: 'user',
          content: promptText,
          parts: [
            {
              type: 'image',
              attachmentId: `project-img:${sourceSha256.slice(0, 12)}`,
              path: visionImagePath,
              mimeType: visionMimeType,
              name: fileName,
            },
          ],
        },
      ],
      tools: [],
      sessionMode: 'new_ephemeral',
      metadata: {
        projectId: project.id,
        hasImages: true,
        projectVisionOcr: true,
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

  const res = await models.execute(execution);
  if (params.signal?.aborted) {
    throw new HostError('EXECUTION_CANCELLED');
  }
  const extracted = (res.text ?? streamed).trim();
  if (!extracted) {
    throw new HostError('VISION_OCR_EMPTY_RESULT', { relPath });
  }
  return { relPath, fileName, sourceSha256, extracted, startedAt };
}

/**
 * Runs on-demand Vision/OCR analysis over a project image using the user's configured
 * Vision-capable model (`models.execute` ephemeral execution pattern; strictly no external
 * non-configured OCR APIs) and writes structured summary + OCR text into companion `<image>.notes.md`.
 * Companion `*.notes.md` files remain legally writable even when the source image lives in `immutableDirs`.
 * In `'merge'` mode (default), pre-existing user-authored notes outside `<!-- tidehand:ocr-start/end -->`
 * markers are preserved intact.
 */
export async function analyzeProjectImage(params: {
  store: Store;
  models: Models;
  project: ProjectRecord;
  relPath: string;
  dataRoot?: string;
  excludedSubdirs?: readonly string[];
  outputLocale?: string;
  encoder?: ImageEncoderAdapter;
  signal?: AbortSignal;
  mode?: 'merge' | 'replace';
  now?: () => number;
}): Promise<AnalyzeProjectImageResult> {
  const { project, excludedSubdirs } = params;
  const { relPath, fileName, extracted, startedAt } = await extractProjectImageMarkdown(params);

  const companionRelPath = companionNotesRelPathFor(relPath);
  const resolvedCompanion = resolveSafeProjectPath(project.rootPath, companionRelPath);
  if (isPathInExcludedSubdir(resolvedCompanion.realRoot, resolvedCompanion.absPath, excludedSubdirs)) {
    throw new HostError('FILE_NOT_FOUND', { relPath: companionRelPath });
  }

  const analyzedAt = new Date(startedAt).toISOString();
  const safeExtracted = sanitizeOcrExtractedBody(extracted);
  const freshNoteContent = [
    '---',
    `title: "${fileName.replace(/"/g, '\\"')} Notes"`,
    `source: "${relPath.replace(/"/g, '\\"')}"`,
    'kind: image-ocr',
    `analyzedAt: ${analyzedAt}`,
    '---',
    '',
    `# ${fileName}`,
    '',
    OCR_BLOCK_START,
    safeExtracted,
    OCR_BLOCK_END,
    '',
  ].join('\n');

  const existingContent = existsSync(resolvedCompanion.absPath)
    ? readFileSync(resolvedCompanion.absPath, 'utf8')
    : undefined;
  const noteContent = mergeCompanionOcrNotes({
    existingContent,
    extractedBody: safeExtracted,
    freshNoteContent,
    mode: params.mode ?? 'merge',
  });

  const written = writeFileAtomicChecked(resolvedCompanion.absPath, noteContent);
  return {
    relPath,
    companionNotesRelPath: resolvedCompanion.relPath,
    sha256: written.sha256,
    content: noteContent,
  };
}
