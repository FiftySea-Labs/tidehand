import type { DeferredHtmlAssetDescriptor, SkippedHtmlAssetInfo } from '@tidehand/remote-protocol';
import {
  assertProjectsSupported,
  assertProjectsV2Supported,
  type MobileCapabilitiesCollection,
  type MobileProjectChangeDetail,
  type RemoteRpcClient,
} from './projectClient';

function loadExpoFileSystemSafe(): typeof import('expo-file-system') | null {
  try {
    return require('expo-file-system') as typeof import('expo-file-system');
  } catch {
    return null;
  }
}

export const MAX_MOBILE_MEDIA_STREAM_BYTES = 30 * 1024 * 1024;
export const PROJECT_MEDIA_CACHE_SUBDIR = 'tidehand-project-media/';

const AUDIO_EXTS = new Set(['.mp3', '.m4a', '.wav', '.ogg', '.flac', '.aac', '.webm', '.opus']);
const VIDEO_EXTS = new Set(['.mp4', '.mov', '.m4v', '.mkv']);
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif', '.heic', '.svg']);
const OFFICE_OR_HTML_EXTS = new Set(['.html', '.htm', '.xlsx', '.xls', '.docx', '.doc', '.pptx', '.ppt', '.epub']);
const HTML_EXTS = new Set(['.html', '.htm']);
const CODE_EXTS = new Set([
  '.html',
  '.htm',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.py',
  '.go',
  '.rs',
  '.java',
  '.kt',
  '.swift',
  '.c',
  '.cpp',
  '.h',
  '.hpp',
  '.cs',
  '.rb',
  '.php',
  '.sh',
  '.bash',
  '.zsh',
  '.sql',
  '.json',
  '.jsonc',
  '.yaml',
  '.yml',
  '.toml',
  '.xml',
  '.css',
  '.scss',
  '.less',
]);

export function isProjectAudioExt(ext: string): boolean {
  return AUDIO_EXTS.has(ext.toLowerCase());
}

export function isProjectVideoExt(ext: string): boolean {
  return VIDEO_EXTS.has(ext.toLowerCase());
}

export function isProjectImageExt(ext: string): boolean {
  return IMAGE_EXTS.has(ext.toLowerCase());
}

export function isProjectOfficeOrHtmlExt(ext: string): boolean {
  return OFFICE_OR_HTML_EXTS.has(ext.toLowerCase());
}

export function isProjectHtmlExt(ext: string): boolean {
  return HTML_EXTS.has(ext.toLowerCase());
}

export function isProjectCodeExt(ext: string): boolean {
  return CODE_EXTS.has(ext.toLowerCase());
}

export function codeLanguageFromExt(ext: string): string | undefined {
  const clean = ext.toLowerCase().replace(/^\./, '');
  if (!clean) return undefined;
  const aliases: Record<string, string> = {
    ts: 'typescript',
    tsx: 'tsx',
    js: 'javascript',
    jsx: 'jsx',
    mjs: 'javascript',
    cjs: 'javascript',
    py: 'python',
    rb: 'ruby',
    sh: 'bash',
    zsh: 'bash',
    yml: 'yaml',
    jsonc: 'json',
    kt: 'kotlin',
    rs: 'rust',
  };
  return aliases[clean] ?? clean;
}

export function formatProjectFileBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export interface MobileProjectThumbResult {
  relPath: string;
  mimeType: string;
  sha256: string;
  bytes: number;
  dataUrl: string;
}

export interface MobileProjectAnalyzeImageResult {
  relPath: string;
  companionNotesRelPath: string;
  sha256?: string;
}

export interface MobileProjectTranscribeAudioResult {
  relPath: string;
  companionNotesRelPath: string;
  engine?: string;
  durationSec?: number;
}

export interface MobileProjectPdfOutlineItem {
  title: string;
  page?: number;
  level?: number;
  children?: MobileProjectPdfOutlineItem[];
}

export interface MobileProjectPdfInfoResult {
  relPath: string;
  sha256: string;
  pageCount: number;
  outline: MobileProjectPdfOutlineItem[];
  engine?: string;
  truncated?: boolean;
  lowTextPages?: number[];
  isScannedSuspected?: boolean;
  ocrPageNumbers?: number[];
}

export interface MobileProjectOcrPdfPagesResult {
  relPath: string;
  sha256: string;
  processedPages: number[];
  failedPages: Array<{ page: number; error: string }>;
  lowTextPages: number[];
  isScannedSuspected: boolean;
  ocrPageNumbers: number[];
  companionNotesRelPath?: string;
}

export interface MobileProjectBatchImageOcrResult {
  outputMode: 'per_image' | 'merged_note';
  results: Array<{ relPath: string; ok: boolean; companionNotesRelPath?: string; error?: string }>;
  succeededCount: number;
  failedCount: number;
  createdNoteRelPath?: string;
}

export function hasProjectsV7Capability(hostCapabilities: MobileCapabilitiesCollection): boolean {
  if (!hostCapabilities) return false;
  return hostCapabilities instanceof Set
    ? hostCapabilities.has('projects-v7')
    : Array.isArray(hostCapabilities) && hostCapabilities.includes('projects-v7');
}

export function hasProjectsV8Capability(hostCapabilities: MobileCapabilitiesCollection): boolean {
  if (!hostCapabilities) return false;
  return hostCapabilities instanceof Set
    ? hostCapabilities.has('projects-v8')
    : Array.isArray(hostCapabilities) && hostCapabilities.includes('projects-v8');
}

export function hasProjectsV9Capability(hostCapabilities: MobileCapabilitiesCollection): boolean {
  if (!hostCapabilities) return false;
  return hostCapabilities instanceof Set
    ? hostCapabilities.has('projects-v9')
    : Array.isArray(hostCapabilities) && hostCapabilities.includes('projects-v9');
}

export type MobileProjectSpreadsheetReadOnlyReason =
  | 'legacy_xls'
  | 'too_large'
  | 'immutable_dir'
  | 'no_write_permission'
  | 'encrypted_or_unsupported'
  | 'corrupt_workbook';

export interface MobileProjectSpreadsheetCellView {
  v: string;
  f?: boolean;
}

export interface MobileProjectSpreadsheetSheetResult {
  relPath: string;
  name: string;
  ext: string;
  bytes: number;
  sha256: string;
  sheetNames: string[];
  activeSheetIndex: number;
  activeSheetName: string;
  rowCount: number;
  colCount: number;
  truncatedRows: boolean;
  truncatedCols: boolean;
  rows: MobileProjectSpreadsheetCellView[][];
  editable: boolean;
  readOnlyReason?: MobileProjectSpreadsheetReadOnlyReason;
}

export interface MobileProjectSpreadsheetCellReadResult {
  relPath: string;
  sheetIndex: number;
  sheetName: string;
  row: number;
  col: number;
  a1: string;
  input: string;
  displayText: string;
  isFormula: boolean;
  sha256: string;
  editable: boolean;
  readOnlyReason?: MobileProjectSpreadsheetReadOnlyReason;
}

export interface MobileProjectSpreadsheetRecalculatedCell {
  sheetIndex: number;
  sheetName: string;
  row: number;
  col: number;
  a1: string;
  displayText: string;
  isFormula: boolean;
}

export interface MobileProjectSpreadsheetEditCellResult {
  relPath: string;
  sheetIndex: number;
  sheetName: string;
  row: number;
  col: number;
  a1: string;
  applied: boolean;
  input: string;
  displayText: string;
  isFormula: boolean;
  recalculated: MobileProjectSpreadsheetRecalculatedCell[];
  sha256: string;
  bytes: number;
  snapshotId?: string;
}

export type MobileProjectPdfHighlightColor = 'amber' | 'coral' | 'sage' | 'sky' | 'lavender';

export interface MobileProjectPdfHighlightRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface MobileProjectPdfAnnotation {
  id: string;
  page: number;
  color: MobileProjectPdfHighlightColor;
  rects: MobileProjectPdfHighlightRect[];
  quote: string;
  note?: string;
  createdAt: number;
  updatedAt: number;
}

export interface MobileProjectRichPreviewEpubData {
  title: string;
  author?: string;
  language?: string;
  totalChapters: number;
  activeChapter: number;
  chapterTitle: string;
  toc: Array<{ title: string; chapterIndex: number; depth: number }>;
  blocks: Array<
    | { kind: 'heading'; level: 1 | 2 | 3 | 4 | 5 | 6; text: string }
    | { kind: 'paragraph'; text: string }
    | { kind: 'blockquote'; text: string }
    | { kind: 'list_item'; text: string; depth?: number }
    | { kind: 'table'; rows: string[][]; hasHeaderRow?: boolean }
    | { kind: 'code'; text: string }
  >;
  truncated: boolean;
}

export interface MobileProjectRichPreviewResult {
  relPath: string;
  name: string;
  ext: string;
  mimeType: string;
  bytes: number;
  previewKind:
    | 'image'
    | 'video'
    | 'pdf'
    | 'epub'
    | 'markdown'
    | 'text'
    | 'html'
    | 'sheet'
    | 'docx'
    | 'pptx'
    | 'unsupported';
  dataUrl?: string;
  text?: string;
  sheet?: {
    sheets: string[];
    activeSheet: string;
    rows: string[][];
    totalRows?: number;
    truncated?: boolean;
  };
  docx?: {
    paragraphs: string[];
    truncated?: boolean;
    totalBlocks?: number;
    blocks?: Array<
      | { kind: 'heading'; level: 1 | 2 | 3 | 4 | 5 | 6; text: string }
      | { kind: 'paragraph'; text: string; listLevel?: number }
      | { kind: 'table'; rows: string[][]; hasHeaderRow?: boolean }
      | { kind: 'comment'; author?: string; text: string }
    >;
  };
  pptx?: {
    slides: Array<{
      index: number;
      title?: string;
      lines: string[];
      tables?: string[][][];
      notes?: string;
      imageCount?: number;
    }>;
    truncated?: boolean;
    totalSlides?: number;
  };
  epub?: MobileProjectRichPreviewEpubData;
  reason?: string;
}

export interface MobileProjectMediaCacheHint {
  sha256?: string;
  fileName?: string;
  signal?: AbortSignal;
}

export type MobileProjectMediaDownloader = (
  relPath: string,
  onProgress: (percent: number) => void,
  cacheHint?: MobileProjectMediaCacheHint,
) => Promise<{ localUri: string; base64?: string }>;

export interface MobileProjectHtmlRenderResult {
  relPath: string;
  name: string;
  html: string;
  bytes: number;
  truncated: boolean;
  inlinedAssetCount: number;
  missingLocalAssets: string[];
  skippedAssets?: SkippedHtmlAssetInfo[];
  deferredAssets?: DeferredHtmlAssetDescriptor[];
  optimizedAssetCount?: number;
  blockedExternalCount: number;
  blockedExternalOrigins: string[];
}

export interface MobileProjectAiInlineEditResult {
  requestId: string;
  relPath?: string;
  rewrittenText: string;
  model?: string;
}

export interface AudioTimestampChip {
  label: string;
  seconds: number;
}

export interface MobileAudioTranscriptLine {
  seconds?: number;
  label?: string;
  text: string;
}

/**
 * Extracts unique `[mm:ss]` / `[mmm:ss]` / `[hh:mm:ss]` timestamps from an audio
 * companion note for quick seek jumps on Mobile (supports >= 100 minute recordings
 * and unlimited segments by default).
 */
export function extractAudioTimestampChips(markdown: string, limit?: number): AudioTimestampChip[] {
  const seen = new Set<number>();
  const out: AudioTimestampChip[] = [];
  const re = /\[(\d{1,3}):([0-5]\d)(?::([0-5]\d))?\]/g;
  const cap = typeof limit === 'number' && limit > 0 ? limit : Number.POSITIVE_INFINITY;
  let match: RegExpExecArray | null;
  while ((match = re.exec(markdown)) !== null) {
    const a = Number(match[1]);
    const b = Number(match[2]);
    const c = match[3] !== undefined ? Number(match[3]) : undefined;
    const seconds = c !== undefined ? a * 3600 + b * 60 + c : a * 60 + b;
    if (!Number.isFinite(seconds) || seen.has(seconds)) continue;
    seen.add(seconds);
    out.push({ label: match[0].slice(1, -1), seconds });
    if (out.length >= cap) break;
  }
  return out;
}

const MOBILE_TRANSCRIPT_LINE_RE = /^[-*]\s*\[(\d{1,3}):([0-5]\d)(?::([0-5]\d))?\]\s*(.*)$/;

const TRANSCRIPT_YAML_KEY_RE = /^(?:[A-Za-z_][A-Za-z0-9_.-]*|["'][^"']+["'])\s*:(?:\s|$)/;
const TRANSCRIPT_MD_HEADING_RE = /^#{1,6}\s/;

function isLikelyTranscriptFrontmatterBody(rawBody: string): boolean {
  const lines = rawBody.split(/\r?\n/);
  if (lines.length === 0 || lines[0]!.trim().length === 0) return false;
  let hasMapping = false;
  let sawBlankLine = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      sawBlankLine = true;
      continue;
    }
    if (TRANSCRIPT_MD_HEADING_RE.test(trimmed)) return false;
    if (trimmed.startsWith('#')) continue;
    if (TRANSCRIPT_YAML_KEY_RE.test(line)) {
      hasMapping = true;
      continue;
    }
    const isIndented = /^[ \t]+/.test(line);
    const isListItem = /^[ \t]*-\s+/.test(line);
    if (isIndented || isListItem) {
      if (!hasMapping) return false;
      continue;
    }
    if (sawBlankLine || !isIndented) return false;
  }
  return hasMapping;
}

function stripTranscriptFrontmatter(raw: string): string {
  const clean = raw.startsWith('\uFEFF') ? raw.slice(1) : raw;
  const open = /^---[ \t]*\r?\n/.exec(clean);
  if (!open) return raw;
  const rest = clean.slice(open[0].length);
  const close = /(?:^|\r?\n)---[ \t]*(?:\r?\n|$)/.exec(rest);
  if (!close || close.index === undefined) return raw;
  const body = rest.slice(0, close.index);
  if (!isLikelyTranscriptFrontmatterBody(body)) return raw;
  return rest.slice(close.index + close[0].length).replace(/^\r?\n+/, '');
}

/**
 * Parses timestamped `- [mm:ss] ...` / `- [hh:mm:ss] ...` audio companion notes into
 * structured clickable rows for Mobile playback seeking and active-sentence highlight.
 */
export function parseAudioTranscriptLines(rawMarkdown: string): MobileAudioTranscriptLine[] {
  if (!rawMarkdown) return [];
  const body = stripTranscriptFrontmatter(rawMarkdown);
  const out: MobileAudioTranscriptLine[] = [];
  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = MOBILE_TRANSCRIPT_LINE_RE.exec(trimmed);
    if (match) {
      const a = Number(match[1]);
      const b = Number(match[2]);
      const c = match[3] !== undefined ? Number(match[3]) : undefined;
      const seconds = c !== undefined ? a * 3600 + b * 60 + c : a * 60 + b;
      const label =
        c !== undefined
          ? `${String(a).padStart(2, '0')}:${String(b).padStart(2, '0')}:${String(c).padStart(2, '0')}`
          : `${String(a).padStart(2, '0')}:${String(b).padStart(2, '0')}`;
      out.push({ seconds, label, text: match[4] ?? '' });
    } else {
      out.push({ text: trimmed });
    }
  }
  return out;
}

const thumbMemoryCache = new Map<string, string>();
const MAX_THUMB_MEMORY_ENTRIES = 160;

export function getCachedProjectThumb(fenceKey: string, projectId: string, relPath: string): string | undefined {
  return thumbMemoryCache.get(`${fenceKey}::${projectId}::${relPath}`);
}

export function setCachedProjectThumb(fenceKey: string, projectId: string, relPath: string, dataUrl: string): void {
  const key = `${fenceKey}::${projectId}::${relPath}`;
  if (thumbMemoryCache.size >= MAX_THUMB_MEMORY_ENTRIES) {
    const firstKey = thumbMemoryCache.keys().next().value;
    if (firstKey) thumbMemoryCache.delete(firstKey);
  }
  thumbMemoryCache.set(key, dataUrl);
}

export function clearProjectThumbMemoryCache(hostId?: string): void {
  if (!hostId) {
    thumbMemoryCache.clear();
    return;
  }
  const prefix = `${hostId}:`;
  for (const key of thumbMemoryCache.keys()) {
    if (key.startsWith(prefix)) thumbMemoryCache.delete(key);
  }
}

export async function clearProjectMediaDiskCache(hostId?: string): Promise<void> {
  clearProjectThumbMemoryCache(hostId);
  const fsMod = loadExpoFileSystemSafe();
  if (!fsMod?.cacheDirectory) return;
  const base = `${fsMod.cacheDirectory}${PROJECT_MEDIA_CACHE_SUBDIR}`;
  const cleanHost = typeof hostId === 'string' ? hostId.trim().replace(/[^a-zA-Z0-9_-]/g, '_') : '';
  const target = cleanHost ? `${base}${cleanHost}/` : base;
  try {
    const info = await fsMod.getInfoAsync(target);
    if (info.exists) await fsMod.deleteAsync(target, { idempotent: true });
  } catch {
    // Ignore best-effort cleanup errors.
  }
}

function uint8ToBase64(bytes: Uint8Array): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const chunks: string[] = [];
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const has1 = i + 1 < bytes.length;
    const has2 = i + 2 < bytes.length;
    const b1 = has1 ? bytes[i + 1]! : 0;
    const b2 = has2 ? bytes[i + 2]! : 0;
    const trip = (b0 << 16) | (b1 << 8) | b2;
    chunks.push(
      alphabet[(trip >> 18) & 63]! +
        alphabet[(trip >> 12) & 63]! +
        (has1 ? alphabet[(trip >> 6) & 63]! : '=') +
        (has2 ? alphabet[trip & 63]! : '='),
    );
  }
  return chunks.join('');
}

function buildFencedProjectMediaUri(params: {
  cacheDirectory: string;
  hostId: string;
  principalId?: string;
  aclVersion?: number;
  sha256: string;
  fileName: string;
}): { dir: string; localUri: string } {
  const safeHost = (params.hostId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
  const safePrincipal = (params.principalId || 'owner').replace(/[^a-zA-Z0-9_-]/g, '_');
  const aclSeg = `v${params.aclVersion ?? 0}`;
  const dir = `${params.cacheDirectory}${PROJECT_MEDIA_CACHE_SUBDIR}${safeHost}/${safePrincipal}/${aclSeg}/`;
  const safeName = params.fileName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-64);
  const localUri = `${dir}${params.sha256.slice(0, 16)}-${safeName}`;
  return { dir, localUri };
}

/**
 * Checks whether a SHA-256-addressed project media asset already exists inside the
 * caller's `hostId:principalId:aclVersion`-fenced disk cache (zero network I/O on hit).
 */
export async function lookupFencedProjectMediaUri(params: {
  hostId: string;
  principalId?: string;
  aclVersion?: number;
  sha256: string;
  fileName: string;
}): Promise<string | undefined> {
  if (!params.sha256) return undefined;
  const fsMod = loadExpoFileSystemSafe();
  if (!fsMod?.cacheDirectory) return undefined;
  const { localUri } = buildFencedProjectMediaUri({ ...params, cacheDirectory: fsMod.cacheDirectory });
  try {
    const info = await fsMod.getInfoAsync(localUri);
    return info.exists ? localUri : undefined;
  } catch {
    return undefined;
  }
}

export async function persistFencedProjectMediaBytes(params: {
  hostId: string;
  principalId?: string;
  aclVersion?: number;
  sha256: string;
  fileName: string;
  bytes: Uint8Array;
  precomputedBase64?: string;
}): Promise<string> {
  const fsMod = loadExpoFileSystemSafe();
  if (!fsMod?.cacheDirectory) throw new Error('Cache directory unavailable');
  const { dir, localUri } = buildFencedProjectMediaUri({ ...params, cacheDirectory: fsMod.cacheDirectory });
  await fsMod.makeDirectoryAsync(dir, { intermediates: true });
  const info = await fsMod.getInfoAsync(localUri);
  if (!info.exists) {
    await fsMod.writeAsStringAsync(localUri, params.precomputedBase64 ?? uint8ToBase64(params.bytes), {
      encoding: fsMod.EncodingType.Base64,
    });
  }
  return localUri;
}

export function encodeProjectMediaBytesBase64(bytes: Uint8Array): string {
  return uint8ToBase64(bytes);
}

/** Wraps standalone Markdown into a self-contained zero-egress HTML document for OS share/export. */
export function buildStandaloneProjectExportHtml(
  title: string,
  markdown: string,
  colors?: { text?: string; background?: string },
): string {
  const esc = (s: string) =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const fg = colors?.text ?? 'CanvasText';
  const bg = colors?.background ?? 'Canvas';
  return [
    '<!DOCTYPE html>',
    '<html lang="en"><head><meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:;">`,
    `<meta name="viewport" content="width=device-width,initial-scale=1">`,
    `<title>${esc(title)}</title>`,
    `<style>body{font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;max-width:740px;margin:32px auto;padding:0 20px;line-height:1.65;color:${fg};background:${bg}}pre{white-space:pre-wrap;word-break:break-word;font-family:inherit;font-size:15px}</style>`,
    '</head><body>',
    `<h1>${esc(title)}</h1>`,
    `<pre>${esc(markdown)}</pre>`,
    '</body></html>',
  ].join('\n');
}

export async function getRemoteProjectThumb(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  projectId: string,
  relPath: string,
): Promise<MobileProjectThumbResult> {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  return active.invoke('projects.files.thumb', { projectId, relPath });
}

export async function analyzeRemoteProjectImage(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  params: { projectId: string; relPath: string; language?: string },
): Promise<MobileProjectAnalyzeImageResult> {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  return active.invoke('projects.files.analyzeImage', params);
}

export async function transcribeRemoteProjectAudio(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  params: { projectId: string; relPath: string; mode?: 'auto' | 'local' | 'cloud'; language?: 'auto' | 'zh' | 'en' },
): Promise<MobileProjectTranscribeAudioResult> {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  return active.invoke('projects.files.transcribeAudio', params);
}

export async function previewRemoteProjectFile(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  params: { projectId: string; relPath: string; sheet?: string; chapter?: number },
): Promise<MobileProjectRichPreviewResult> {
  const active = assertProjectsV2Supported(rpc, hostCapabilities);
  return active.invoke('projects.files.preview', params);
}

export async function listRemoteProjectPdfAnnotations(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  projectId: string,
  relPath: string,
): Promise<{ relPath: string; sha256: string; annotations: MobileProjectPdfAnnotation[] }> {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  if (!hasProjectsV8Capability(hostCapabilities)) {
    return { relPath, sha256: '', annotations: [] };
  }
  return active.invoke('projects.files.pdfAnnotations.list', { projectId, relPath });
}

export async function upsertRemoteProjectPdfAnnotation(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  params: {
    projectId: string;
    relPath: string;
    annotation: {
      id?: string;
      page: number;
      color: MobileProjectPdfHighlightColor;
      rects: MobileProjectPdfHighlightRect[];
      quote: string;
      note?: string;
    };
    syncToCompanionNotes?: boolean;
  },
): Promise<{
  relPath: string;
  sha256: string;
  annotation: MobileProjectPdfAnnotation;
  annotations: MobileProjectPdfAnnotation[];
  syncedCompanionRelPath?: string;
}> {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  if (!hasProjectsV8Capability(hostCapabilities)) {
    throw new Error('HOST_UPGRADE_REQUIRED');
  }
  return active.invoke('projects.files.pdfAnnotations.upsert', params);
}

export async function deleteRemoteProjectPdfAnnotation(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  params: { projectId: string; relPath: string; annotationId: string },
): Promise<{ relPath: string; sha256: string; deleted: boolean; annotations: MobileProjectPdfAnnotation[] }> {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  if (!hasProjectsV8Capability(hostCapabilities)) {
    throw new Error('HOST_UPGRADE_REQUIRED');
  }
  return active.invoke('projects.files.pdfAnnotations.delete', params);
}

export async function readRemoteProjectSpreadsheetSheet(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  params: { projectId: string; relPath: string; sheetIndex?: number; maxRows?: number; maxCols?: number },
): Promise<MobileProjectSpreadsheetSheetResult> {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  if (!hasProjectsV9Capability(hostCapabilities)) {
    throw new Error('HOST_UPGRADE_REQUIRED');
  }
  return active.invoke('projects.spreadsheet.readSheet', params);
}

export async function readRemoteProjectSpreadsheetCell(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  params: { projectId: string; relPath: string; sheetIndex: number; row: number; col: number },
): Promise<MobileProjectSpreadsheetCellReadResult> {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  if (!hasProjectsV9Capability(hostCapabilities)) {
    throw new Error('HOST_UPGRADE_REQUIRED');
  }
  return active.invoke('projects.spreadsheet.readCell', params);
}

export async function editRemoteProjectSpreadsheetCell(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  params: {
    projectId: string;
    relPath: string;
    sheetIndex: number;
    row: number;
    col: number;
    input: string;
    expectedSha256: string;
  },
): Promise<MobileProjectSpreadsheetEditCellResult> {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  if (!hasProjectsV9Capability(hostCapabilities)) {
    throw new Error('HOST_UPGRADE_REQUIRED');
  }
  return active.invoke('projects.spreadsheet.editCell', params);
}

export async function renderRemoteProjectHtml(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  params: { projectId: string; relPath: string; draftHtml?: string },
): Promise<MobileProjectHtmlRenderResult> {
  const active = assertProjectsV2Supported(rpc, hostCapabilities);
  return active.invoke('projects.files.renderHtml', params);
}

export async function getRemoteProjectPdfInfo(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  projectId: string,
  relPath: string,
): Promise<MobileProjectPdfInfoResult> {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  return active.invoke('projects.files.pdfInfo', { projectId, relPath });
}

export async function ocrRemoteProjectPdfPages(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  params: { projectId: string; relPath: string; pages: number[]; syncCompanionNotes?: boolean; language?: string },
): Promise<MobileProjectOcrPdfPagesResult> {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  if (!hasProjectsV7Capability(hostCapabilities)) {
    throw new Error('HOST_UPGRADE_REQUIRED');
  }
  return active.invoke('projects.files.ocrPdfPages', params);
}

export async function analyzeRemoteProjectImagesBatch(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  params: {
    projectId: string;
    relPaths: string[];
    outputMode?: 'per_image' | 'merged_note';
    mergedNoteRelPath?: string;
    mergeStrategy?: 'replace_block' | 'append_block';
    startIndex?: number;
    title?: string;
    language?: string;
  },
): Promise<MobileProjectBatchImageOcrResult> {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  if (!hasProjectsV7Capability(hostCapabilities)) {
    throw new Error('HOST_UPGRADE_REQUIRED');
  }
  return active.invoke('projects.files.analyzeImagesBatch', params);
}

export async function runRemoteProjectAiInlineEdit(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  params: {
    projectId: string;
    relPath: string;
    selectionText: string;
    instruction: string;
    prefixContext?: string;
    suffixContext?: string;
    requestId?: string;
    language?: string;
  },
): Promise<MobileProjectAiInlineEditResult> {
  const active = assertProjectsV2Supported(rpc, hostCapabilities);
  const res = await active.invoke<{
    requestId?: string;
    relPath?: string;
    rewrittenText?: string;
    replacement?: string;
    model?: string;
  }>('projects.files.aiInlineEdit', params);
  const rewrittenText =
    typeof res?.rewrittenText === 'string'
      ? res.rewrittenText
      : typeof res?.replacement === 'string'
        ? res.replacement
        : '';
  return {
    requestId: res?.requestId ?? params.requestId ?? '',
    relPath: res?.relPath ?? params.relPath,
    rewrittenText,
    ...(res?.model ? { model: res.model } : {}),
  };
}

export async function cancelRemoteProjectAiInlineEdit(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  params: { projectId: string; requestId: string },
): Promise<{ cancelled: boolean }> {
  const active = assertProjectsV2Supported(rpc, hostCapabilities);
  return active.invoke('projects.files.aiInlineEditCancel', params);
}

export async function revertRemoteProjectChangeHunk(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  params: { projectId: string; changeSetId: string; path: string; hunkIndex: number },
): Promise<MobileProjectChangeDetail> {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  return active.invoke('projects.changes.revertHunk', params);
}
