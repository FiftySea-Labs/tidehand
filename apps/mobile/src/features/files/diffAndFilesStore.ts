import {
  RemoteProtocolError,
  type DeferredHtmlAssetDescriptor,
  type RemoteRpcClient,
  type SkippedHtmlAssetInfo,
  type TransportMode,
} from '@tidehand/remote-protocol';
import { computeMobileSha256Hex } from '../media/nativeFileIo';
import { resolveMobileDownloadConcurrency } from '../media/transferClient';

export interface UnifiedDiffLine {
  kind: 'context' | 'add' | 'del' | 'hunk';
  oldLine?: number;
  newLine?: number;
  text: string;
}

export interface UnifiedDiffFile {
  path: string;
  additions: number;
  deletions: number;
  lines: UnifiedDiffLine[];
}

/**
 * Single-column Unified Diff parser tailored for narrow mobile screens (M12 §3.2).
 */
export function parseUnifiedDiff(raw: string): UnifiedDiffFile[] {
  const files: UnifiedDiffFile[] = [];
  const rawLines = raw.replace(/\r\n/g, '\n').split('\n');
  let current: UnifiedDiffFile | null = null;
  let oldCursor = 0;
  let newCursor = 0;

  for (const line of rawLines) {
    if (line.startsWith('+++ ')) {
      const target = line.slice(4).trim().replace(/^b\//, '');
      current = { path: target || 'unknown', additions: 0, deletions: 0, lines: [] };
      files.push(current);
      continue;
    }
    if (line.startsWith('--- ') || line.startsWith('diff --git ') || line.startsWith('index ')) {
      continue;
    }
    if (!current) continue;

    const hunkMatch = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(line);
    if (hunkMatch) {
      oldCursor = Number.parseInt(hunkMatch[1]!, 10);
      newCursor = Number.parseInt(hunkMatch[2]!, 10);
      current.lines.push({ kind: 'hunk', text: line });
      continue;
    }
    if (line.startsWith('+')) {
      current.additions++;
      current.lines.push({ kind: 'add', newLine: newCursor++, text: line.slice(1) });
    } else if (line.startsWith('-')) {
      current.deletions++;
      current.lines.push({ kind: 'del', oldLine: oldCursor++, text: line.slice(1) });
    } else if (line.startsWith(' ')) {
      current.lines.push({ kind: 'context', oldLine: oldCursor++, newLine: newCursor++, text: line.slice(1) });
    }
  }
  return files;
}

function base64ToBytes(b64: string): Uint8Array {
  if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(b64, 'base64'));
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export interface ChunkedDownloadResult {
  name: string;
  mimeType: string;
  bytes: Uint8Array;
  sha256: string;
  originalBytes?: number;
  transcoded?: boolean;
}

export interface ChunkedDownloadProgress {
  percent: number;
  receivedChunks: number;
  totalChunks: number;
  downloadedBytes: number;
  totalBytes: number;
}

function throwIfAborted(signal?: AbortSignal, onCancel?: () => void): void {
  if (signal?.aborted) {
    onCancel?.();
    throw new RemoteProtocolError('TRANSFER_CANCELLED');
  }
}

/**
 * Chunked encrypted artifact downloader replacing desktop's 15 MB single-frame
 * `artifacts.read` (M12 §2 / `AC-M12-1`). Verifies per-chunk and whole-file SHA-256
 * via native crypto primitives with AbortSignal cancellation.
 */
export async function downloadArtifactChunked(
  client: RemoteRpcClient,
  params: {
    runId: string;
    artifactId: string;
    variant?: 'original' | 'playable_mp4';
    chunkSize?: number;
    transport?: TransportMode | string;
    signal?: AbortSignal;
    onInit?: (info: { totalBytes: number; totalChunks: number; transcoded?: boolean }) => void;
    onProgress?: (
      percent: number,
      receivedChunks: number,
      totalChunks: number,
      details?: ChunkedDownloadProgress,
    ) => void;
  },
): Promise<ChunkedDownloadResult> {
  throwIfAborted(params.signal);
  const init = await client.invoke<{
    transferId: string;
    name: string;
    mimeType: string;
    bytes: number;
    originalBytes?: number;
    transcoded?: boolean;
    sha256: string;
    chunkSize: number;
    totalChunks: number;
  }>('remote.transferInit', {
    direction: 'download',
    kind: 'artifact',
    runId: params.runId,
    artifactId: params.artifactId,
    ...(params.variant ? { variant: params.variant } : {}),
    ...(params.chunkSize ? { chunkSize: params.chunkSize } : {}),
  });
  let hostCancelSent = false;
  const cancelOnHost = () => {
    if (hostCancelSent) return;
    hostCancelSent = true;
    void client.invoke('remote.transferCancel', { transferId: init.transferId }).catch(() => {});
  };
  throwIfAborted(params.signal, cancelOnHost);

  params.onInit?.({
    totalBytes: init.bytes,
    totalChunks: init.totalChunks,
    transcoded: init.transcoded,
  });

  const chunks: Array<Uint8Array | undefined> = new Array(init.totalChunks);
  let totalLen = 0;
  let completed = 0;
  let nextIdx = 0;
  const concurrency = Math.min(resolveMobileDownloadConcurrency(params.transport), Math.max(1, init.totalChunks));

  const worker = async () => {
    while (nextIdx < init.totalChunks) {
      throwIfAborted(params.signal, cancelOnHost);
      const i = nextIdx++;
      const part = await client.invoke<{
        transferId: string;
        index: number;
        total: number;
        dataB64: string;
        sha256: string;
      }>('remote.transferPullChunk', { transferId: init.transferId, index: i });
      throwIfAborted(params.signal, cancelOnHost);

      const data = base64ToBytes(part.dataB64);
      let actualChunkHash: string;
      try {
        actualChunkHash = await computeMobileSha256Hex(data, { signal: params.signal });
      } catch (err) {
        if (params.signal?.aborted) cancelOnHost();
        throw err;
      }
      throwIfAborted(params.signal, cancelOnHost);
      if (actualChunkHash !== part.sha256.toLowerCase()) {
        throw new RemoteProtocolError('CHECKSUM_MISMATCH', { chunkIndex: i });
      }
      chunks[i] = data;
      totalLen += data.byteLength;
      completed++;
      const percent = Math.round((completed / init.totalChunks) * 100);
      params.onProgress?.(percent, completed, init.totalChunks, {
        percent,
        receivedChunks: completed,
        totalChunks: init.totalChunks,
        downloadedBytes: totalLen,
        totalBytes: init.bytes,
      });
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  throwIfAborted(params.signal, cancelOnHost);

  const combined = new Uint8Array(totalLen);
  let offset = 0;
  for (const chunk of chunks) {
    if (!chunk) continue;
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  let fullHash: string;
  try {
    fullHash = await computeMobileSha256Hex(combined, { signal: params.signal });
  } catch (err) {
    if (params.signal?.aborted) cancelOnHost();
    throw err;
  }
  throwIfAborted(params.signal, cancelOnHost);
  if (fullHash !== init.sha256.toLowerCase()) {
    throw new RemoteProtocolError('CHECKSUM_MISMATCH');
  }

  return {
    name: init.name,
    mimeType: init.mimeType,
    bytes: combined,
    sha256: fullHash,
    ...(typeof init.originalBytes === 'number' ? { originalBytes: init.originalBytes } : {}),
    ...(typeof init.transcoded === 'boolean' ? { transcoded: init.transcoded } : {}),
  };
}

/**
 * Downloads a BOT/Flow attachment (including Codex generated images, historical
 * image attachments, and on-demand transcoded MP4 videos) via E2EE chunked pull
 * with native SHA-256 verification (`attachment-download-v1` / `video-preview-v1`).
 */
export async function downloadAttachmentChunked(
  client: RemoteRpcClient,
  params: {
    attachmentId: string;
    owner?: { kind: 'bot' | 'flow'; id: string };
    variant?: 'original' | 'playable_mp4';
    chunkSize?: number;
    transport?: TransportMode | string;
    signal?: AbortSignal;
    onInit?: (info: { totalBytes: number; totalChunks: number; transcoded?: boolean }) => void;
    onProgress?: (
      percent: number,
      receivedChunks: number,
      totalChunks: number,
      details?: ChunkedDownloadProgress,
    ) => void;
  },
): Promise<ChunkedDownloadResult> {
  throwIfAborted(params.signal);
  const init = await client.invoke<{
    transferId: string;
    name: string;
    mimeType: string;
    bytes: number;
    originalBytes?: number;
    transcoded?: boolean;
    sha256: string;
    chunkSize: number;
    totalChunks: number;
  }>('remote.transferInit', {
    direction: 'download',
    kind: 'attachment',
    attachmentId: params.attachmentId,
    ...(params.owner ? { owner: params.owner } : {}),
    ...(params.variant ? { variant: params.variant } : {}),
    ...(params.chunkSize ? { chunkSize: params.chunkSize } : {}),
  });
  let hostCancelSent = false;
  const cancelOnHost = () => {
    if (hostCancelSent) return;
    hostCancelSent = true;
    void client.invoke('remote.transferCancel', { transferId: init.transferId }).catch(() => {});
  };
  throwIfAborted(params.signal, cancelOnHost);

  params.onInit?.({
    totalBytes: init.bytes,
    totalChunks: init.totalChunks,
    transcoded: init.transcoded,
  });

  const chunks: Array<Uint8Array | undefined> = new Array(init.totalChunks);
  let totalLen = 0;
  let completed = 0;
  let nextIdx = 0;
  const concurrency = Math.min(resolveMobileDownloadConcurrency(params.transport), Math.max(1, init.totalChunks));

  const worker = async () => {
    while (nextIdx < init.totalChunks) {
      throwIfAborted(params.signal, cancelOnHost);
      const i = nextIdx++;
      const part = await client.invoke<{
        transferId: string;
        index: number;
        total: number;
        dataB64: string;
        sha256: string;
      }>('remote.transferPullChunk', { transferId: init.transferId, index: i });
      throwIfAborted(params.signal, cancelOnHost);

      const data = base64ToBytes(part.dataB64);
      let actualChunkHash: string;
      try {
        actualChunkHash = await computeMobileSha256Hex(data, { signal: params.signal });
      } catch (err) {
        if (params.signal?.aborted) cancelOnHost();
        throw err;
      }
      throwIfAborted(params.signal, cancelOnHost);
      if (actualChunkHash !== part.sha256.toLowerCase()) {
        throw new RemoteProtocolError('CHECKSUM_MISMATCH', { chunkIndex: i });
      }
      chunks[i] = data;
      totalLen += data.byteLength;
      completed++;
      const percent = Math.round((completed / init.totalChunks) * 100);
      params.onProgress?.(percent, completed, init.totalChunks, {
        percent,
        receivedChunks: completed,
        totalChunks: init.totalChunks,
        downloadedBytes: totalLen,
        totalBytes: init.bytes,
      });
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  throwIfAborted(params.signal, cancelOnHost);

  const combined = new Uint8Array(totalLen);
  let offset = 0;
  for (const chunk of chunks) {
    if (!chunk) continue;
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  let fullHash: string;
  try {
    fullHash = await computeMobileSha256Hex(combined, { signal: params.signal });
  } catch (err) {
    if (params.signal?.aborted) cancelOnHost();
    throw err;
  }
  throwIfAborted(params.signal, cancelOnHost);
  if (fullHash !== init.sha256.toLowerCase()) {
    throw new RemoteProtocolError('CHECKSUM_MISMATCH');
  }

  return {
    name: init.name,
    mimeType: init.mimeType,
    bytes: combined,
    sha256: fullHash,
    ...(typeof init.originalBytes === 'number' ? { originalBytes: init.originalBytes } : {}),
    ...(typeof init.transcoded === 'boolean' ? { transcoded: init.transcoded } : {}),
  };
}

export interface RemoteAttachmentPreviewResponse {
  name: string;
  mimeType: string;
  bytes: number;
  originalBytes: number;
  width?: number;
  height?: number;
  originalWidth?: number;
  originalHeight?: number;
  preview: boolean;
  fullAvailable: boolean;
  base64?: string;
  reason?: 'TRANSFER_REQUIRED' | 'UNSUPPORTED_FORMAT' | 'ENCODER_UNAVAILABLE' | 'SOURCE_TOO_LARGE';
}

/**
 * Fetches an on-demand bounded (`<= 450 KiB`) inline image preview for an attachment
 * or run artifact (`attachment-preview-v1`).
 */
export async function fetchAttachmentPreview(
  client: RemoteRpcClient,
  params: {
    kind?: 'attachment' | 'artifact';
    attachmentId?: string;
    owner?: { kind: 'bot' | 'flow'; id: string };
    runId?: string;
    artifactId?: string;
    maxEdge?: number;
  },
): Promise<RemoteAttachmentPreviewResponse> {
  return client.invoke<RemoteAttachmentPreviewResponse>('remote.attachmentPreview', {
    ...(params.kind ? { kind: params.kind } : {}),
    ...(params.attachmentId ? { attachmentId: params.attachmentId } : {}),
    ...(params.owner ? { owner: params.owner } : {}),
    ...(params.runId ? { runId: params.runId } : {}),
    ...(params.artifactId ? { artifactId: params.artifactId } : {}),
    ...(typeof params.maxEdge === 'number' ? { maxEdge: params.maxEdge } : {}),
  });
}

export async function readRemoteWorkspaceFile(
  client: RemoteRpcClient,
  botId: string,
  relativePath: string,
): Promise<{ relativePath: string; bytes: number; text: string; truncated: boolean }> {
  return client.invoke('remote.workspaceReadFile', { botId, relativePath });
}

export async function readRemoteWorkspaceImage(
  client: RemoteRpcClient,
  botId: string,
  relativePath: string,
): Promise<{ relativePath: string; name: string; mimeType: string; bytes: number; base64: string }> {
  return client.invoke('remote.workspaceReadImage', { botId, relativePath });
}

export interface MobileWorkspaceResolveFileResult {
  found: boolean;
  entryKind?: 'file' | 'directory';
  ambiguous?: boolean;
  candidates?: Array<{ displayPath: string; relativePath: string }>;
  fileToken?: string;
  relativePath?: string;
  displayPath?: string;
  name?: string;
  mimeType?: string;
  bytes?: number;
  mtimeMs?: number;
  previewKind?:
    | 'image'
    | 'video'
    | 'audio'
    | 'pdf'
    | 'epub'
    | 'markdown'
    | 'text'
    | 'html'
    | 'sheet'
    | 'docx'
    | 'pptx'
    | 'unsupported';
  isExternal?: boolean;
  lineStart?: number;
  lineEnd?: number;
  reason?: string;
}

export interface MobileWorkspacePreviewFileResult {
  path: string;
  relativePath?: string;
  displayPath: string;
  name: string;
  mimeType?: string;
  bytes: number;
  mtimeMs?: number;
  writable: boolean;
  editable: boolean;
  isExternal?: boolean;
  fileToken?: string;
  previewKind:
    | 'image'
    | 'video'
    | 'audio'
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
  renderedHtml?: string;
  skippedAssets?: SkippedHtmlAssetInfo[];
  deferredAssets?: DeferredHtmlAssetDescriptor[];
  optimizedAssetCount?: number;
  language?: string;
  truncated?: boolean;
  sheet?: { activeSheet: string; sheets: string[]; rows: string[][]; truncated?: boolean };
  docx?: {
    paragraphs: string[];
    blocks?: Array<{
      kind: 'heading' | 'paragraph' | 'table' | 'comment';
      level?: number;
      text?: string;
      author?: string;
      rows?: string[][];
    }>;
    truncated?: boolean;
  };
  pptx?: {
    slides: Array<{ index: number; title: string; lines: string[]; tables?: string[][][]; notes?: string }>;
    truncated?: boolean;
  };
  epub?: {
    title?: string;
    totalChapters: number;
    activeChapter: number;
    chapterTitle?: string;
    blocks: Array<{
      kind: 'heading' | 'paragraph' | 'blockquote' | 'list_item' | 'table';
      text?: string;
      rows?: string[][];
      hasHeaderRow?: boolean;
    }>;
    truncated?: boolean;
  };
  reason?: string;
}

export interface MobileProjectResolveFileResult {
  found: boolean;
  relPath?: string;
  entryKind?: 'file' | 'directory';
  ambiguous?: boolean;
  candidates?: Array<{ displayPath: string; relativePath: string }>;
  lineStart?: number;
  lineEnd?: number;
  source?: string;
}

export async function resolveRemoteWorkspaceFile(
  client: RemoteRpcClient,
  params: { botId: string; query: string; sessionId?: string },
): Promise<MobileWorkspaceResolveFileResult> {
  return client.invoke<MobileWorkspaceResolveFileResult>('workspace.resolveFile', {
    botId: params.botId,
    query: params.query,
    ...(params.sessionId ? { sessionId: params.sessionId } : {}),
  });
}

export async function previewRemoteWorkspaceFile(
  client: RemoteRpcClient,
  params: {
    botId: string;
    relativePath?: string;
    fileToken?: string;
    sessionId?: string;
    sheet?: string;
    chapter?: number;
  },
): Promise<MobileWorkspacePreviewFileResult> {
  return client.invoke<MobileWorkspacePreviewFileResult>('workspace.previewFile', {
    botId: params.botId,
    ...(params.fileToken ? { fileToken: params.fileToken } : {}),
    ...(params.relativePath ? { relativePath: params.relativePath } : {}),
    ...(params.sessionId ? { sessionId: params.sessionId } : {}),
    ...(params.sheet ? { sheet: params.sheet } : {}),
    ...(typeof params.chapter === 'number' ? { chapter: params.chapter } : {}),
  });
}

export async function resolveRemoteProjectFile(
  client: RemoteRpcClient,
  params: { projectId: string; query: string; sessionId?: string },
): Promise<MobileProjectResolveFileResult> {
  return client.invoke<MobileProjectResolveFileResult>('projects.files.resolve', {
    projectId: params.projectId,
    query: params.query,
    ...(params.sessionId ? { sessionId: params.sessionId } : {}),
  });
}

/**
 * Downloads a workspace file (PDF, image, video, audio, or binary original up to 50 MiB)
 * via E2EE chunked pull (`workspace.downloadInit` + `remote.transferPullChunk`) with
 * per-chunk and full-file SHA-256 verification.
 */
export async function downloadWorkspaceFileChunked(
  client: RemoteRpcClient,
  params: {
    botId: string;
    relativePath?: string;
    fileToken?: string;
    sessionId?: string;
    variant?: 'original' | 'playable_mp4';
    chunkSize?: number;
    transport?: TransportMode | string;
    signal?: AbortSignal;
    onInit?: (info: { totalBytes: number; totalChunks: number; transcoded?: boolean }) => void;
    onProgress?: (
      percent: number,
      receivedChunks: number,
      totalChunks: number,
      details?: ChunkedDownloadProgress,
    ) => void;
  },
): Promise<ChunkedDownloadResult> {
  throwIfAborted(params.signal);
  const init = await client.invoke<{
    transferId: string;
    name: string;
    mimeType: string;
    bytes: number;
    originalBytes?: number;
    transcoded?: boolean;
    sha256: string;
    chunkSize: number;
    totalChunks: number;
  }>('workspace.downloadInit', {
    botId: params.botId,
    ...(params.fileToken ? { fileToken: params.fileToken } : {}),
    ...(params.relativePath ? { relativePath: params.relativePath } : {}),
    ...(params.sessionId ? { sessionId: params.sessionId } : {}),
    ...(params.variant ? { variant: params.variant } : {}),
    ...(params.chunkSize ? { chunkSize: params.chunkSize } : {}),
  });
  let hostCancelSent = false;
  const cancelOnHost = () => {
    if (hostCancelSent) return;
    hostCancelSent = true;
    void client.invoke('remote.transferCancel', { transferId: init.transferId }).catch(() => {});
  };
  throwIfAborted(params.signal, cancelOnHost);

  params.onInit?.({
    totalBytes: init.bytes,
    totalChunks: init.totalChunks,
    transcoded: init.transcoded,
  });

  const chunks: Array<Uint8Array | undefined> = new Array(init.totalChunks);
  let totalLen = 0;
  let completed = 0;
  let nextIdx = 0;
  const concurrency = Math.min(resolveMobileDownloadConcurrency(params.transport), Math.max(1, init.totalChunks));

  const worker = async () => {
    while (nextIdx < init.totalChunks) {
      throwIfAborted(params.signal, cancelOnHost);
      const i = nextIdx++;
      const part = await client.invoke<{
        transferId: string;
        index: number;
        total: number;
        dataB64: string;
        sha256: string;
      }>('remote.transferPullChunk', { transferId: init.transferId, index: i });
      throwIfAborted(params.signal, cancelOnHost);

      const data = base64ToBytes(part.dataB64);
      let actualChunkHash: string;
      try {
        actualChunkHash = await computeMobileSha256Hex(data, { signal: params.signal });
      } catch (err) {
        if (params.signal?.aborted) cancelOnHost();
        throw err;
      }
      throwIfAborted(params.signal, cancelOnHost);
      if (actualChunkHash !== part.sha256.toLowerCase()) {
        throw new RemoteProtocolError('CHECKSUM_MISMATCH', { chunkIndex: i });
      }
      chunks[i] = data;
      totalLen += data.byteLength;
      completed += 1;
      const pct = Math.min(100, Math.round((completed / Math.max(1, init.totalChunks)) * 100));
      params.onProgress?.(pct, completed, init.totalChunks, {
        percent: pct,
        receivedChunks: completed,
        totalChunks: init.totalChunks,
        downloadedBytes: totalLen,
        totalBytes: init.bytes,
      });
    }
  };

  try {
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
  } catch (err) {
    if (params.signal?.aborted) cancelOnHost();
    throw err;
  }

  const combined = new Uint8Array(totalLen);
  let offset = 0;
  for (const chunk of chunks) {
    if (!chunk) continue;
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const fullHash = await computeMobileSha256Hex(combined, { signal: params.signal });
  if (fullHash !== init.sha256.toLowerCase()) {
    throw new RemoteProtocolError('CHECKSUM_MISMATCH', { scope: 'full' });
  }
  return {
    name: init.name,
    mimeType: init.mimeType,
    bytes: combined,
    sha256: fullHash,
    ...(typeof init.originalBytes === 'number' ? { originalBytes: init.originalBytes } : {}),
    ...(typeof init.transcoded === 'boolean' ? { transcoded: init.transcoded } : {}),
  };
}

export interface MobileWorkspaceFileEntry {
  path: string;
  displayPath: string;
  name: string;
  rootLabel?: string;
  size: number;
  kind: 'file' | 'directory';
}

export interface MobileTurnChangeFileSummary {
  path: string;
  status: 'added' | 'modified' | 'deleted';
  additions: number;
  deletions: number;
}

export interface MobileTurnChangeSetSummary {
  id: string;
  botId: string;
  sessionId: string;
  runId: string;
  anchorMessageId?: string;
  createdAt: number;
  status: string;
  isReversible?: boolean;
  files: MobileTurnChangeFileSummary[];
  totalAdditions?: number;
  totalDeletions?: number;
}

export interface MobileTurnChangeSetDetail extends MobileTurnChangeSetSummary {
  unifiedDiff: string;
  diffs?: Array<{
    path: string;
    status: string;
    additions: number;
    deletions: number;
    unifiedDiff: string;
  }>;
}

export interface MobileArtifactRecord {
  id: string;
  runId: string;
  name: string;
  bytes?: number;
  mimeType?: string;
  kind?: string;
}

export async function listRemoteWorkspaceFiles(
  client: RemoteRpcClient,
  botId: string,
  query?: string,
  limit = 80,
): Promise<{ roots: Array<{ label: string }>; items: MobileWorkspaceFileEntry[] }> {
  const res = await client.invoke<{ roots?: Array<{ label: string }>; items?: MobileWorkspaceFileEntry[] }>(
    'workspace.listFiles',
    { botId, ...(query?.trim() ? { query: query.trim() } : {}), limit },
  );
  return {
    roots: Array.isArray(res?.roots) ? res.roots : [],
    items: Array.isArray(res?.items) ? res.items : [],
  };
}

export async function listRemoteTurnChanges(
  client: RemoteRpcClient,
  params: { botId: string; sessionId: string } | { flowId: string; runId?: string },
): Promise<MobileTurnChangeSetSummary[]> {
  const res = await client.invoke<MobileTurnChangeSetSummary[]>('turnChanges.list', params);
  return Array.isArray(res) ? res : [];
}

export async function getRemoteTurnChangeDetail(
  client: RemoteRpcClient,
  params: ({ botId: string; sessionId: string } | { flowId: string }) & { changeSetId: string },
): Promise<MobileTurnChangeSetDetail> {
  return client.invoke<MobileTurnChangeSetDetail>('turnChanges.get', params);
}

export async function applyRemoteTurnChangeAction(
  client: RemoteRpcClient,
  params: ({ botId: string; sessionId: string } | { flowId: string }) & {
    changeSetId: string;
    action: 'undo' | 'reapply';
    confirmedHighRisk: boolean;
  },
): Promise<{ ok?: boolean; status?: string; conflicts?: Array<{ path: string; reason?: string }> }> {
  return client.invoke('turnChanges.applyAction', params);
}

export async function listRemoteRunArtifacts(client: RemoteRpcClient, runId: string): Promise<MobileArtifactRecord[]> {
  const res = await client.invoke<MobileArtifactRecord[]>('artifacts.list', { runId });
  return Array.isArray(res) ? res : [];
}
