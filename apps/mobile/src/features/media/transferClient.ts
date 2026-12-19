import { RemoteProtocolError, type RemoteRpcClient, type TransportMode } from '@tidehand/remote-protocol';
import { mobileCryptoProvider } from '../../transport/mobileCrypto';
import { computeMobileSha256Hex } from './nativeFileIo';

export const MOBILE_MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
export const MOBILE_DEFAULT_CHUNK_SIZE = 256 * 1024;
export const MOBILE_DIRECT_BULK_WINDOW_SIZE = 4;
export const MOBILE_RELAY_BULK_WINDOW_SIZE = 2;
export const MOBILE_RELAY_DOWNLOAD_WINDOW_SIZE = 2;
export const MOBILE_BULK_WINDOW_SIZE = MOBILE_DIRECT_BULK_WINDOW_SIZE;
export const MOBILE_MAX_ATTACHMENTS_PER_MESSAGE = 10;

export function resolveMobileTransferConcurrency(transport?: TransportMode | string): number {
  return transport === 'relay' ? MOBILE_RELAY_BULK_WINDOW_SIZE : MOBILE_DIRECT_BULK_WINDOW_SIZE;
}

export function resolveMobileDownloadConcurrency(transport?: TransportMode | string): number {
  return transport === 'relay' ? MOBILE_RELAY_DOWNLOAD_WINDOW_SIZE : MOBILE_DIRECT_BULK_WINDOW_SIZE;
}

export interface MobileUploadParams {
  owner: { kind: 'bot' | 'flow' | 'project'; id: string };
  name: string;
  mimeType: string;
  bytes: Uint8Array;
  chunkSize?: number;
  transport?: TransportMode | string;
  maxInFlight?: number;
  resumeTransferId?: string;
  signal?: AbortSignal;
  onProgress?: (progress: { sentChunks: number; totalChunks: number; percent: number; transferId: string }) => void;
}

export interface MobileProjectFileUploadParams {
  projectId: string;
  name: string;
  mimeType: string;
  bytes: Uint8Array;
  targetRelDir?: string;
  autoTriggerLeadBot?: boolean;
  note?: string;
  chunkSize?: number;
  transport?: TransportMode | string;
  maxInFlight?: number;
  signal?: AbortSignal;
  onProgress?: (progress: { sentChunks: number; totalChunks: number; percent: number; transferId: string }) => void;
}

export interface MobileProjectFileUploadResult {
  relPath: string;
  size: number;
  sha256: string;
  sessionId?: string;
}

export interface MobileProjectFileDownloadResult {
  name: string;
  mimeType: string;
  bytes: Uint8Array;
  sha256: string;
}

function base64ToBytes(b64: string): Uint8Array {
  if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(b64, 'base64'));
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i]!.toString(16).padStart(2, '0');
  return out;
}

async function computeSha256Hex(bytes: Uint8Array): Promise<string> {
  return computeMobileSha256Hex(bytes);
}

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
  // Chunked `fromCharCode` avoids O(N^2) string concatenation in Hermes on 256 KiB chunks.
  const parts: string[] = [];
  const SLICE = 8_192;
  for (let i = 0; i < bytes.length; i += SLICE) {
    const sub = bytes.subarray(i, Math.min(i + SLICE, bytes.length));
    parts.push(String.fromCharCode(...sub));
  }
  return btoa(parts.join(''));
}

async function streamTransferChunks(
  client: RemoteRpcClient,
  params: {
    transferId: string;
    bytes: Uint8Array;
    chunkSize: number;
    totalChunks: number;
    resumeFromIndex: number;
    maxInFlight: number;
    signal?: AbortSignal;
    onProgress?: MobileUploadParams['onProgress'];
  },
): Promise<void> {
  const { transferId, bytes, chunkSize, totalChunks, resumeFromIndex, maxInFlight } = params;
  let nextToSend = resumeFromIndex;
  let ackedCount = resumeFromIndex;
  let aborted = false;

  const cancelOnHost = async () => {
    aborted = true;
    client.clearBulkListener(transferId);
    await client.invoke('remote.transferCancel', { transferId }).catch(() => {});
  };

  if (params.signal?.aborted) {
    await cancelOnHost();
    throw new RemoteProtocolError('TRANSFER_CANCELLED');
  }

  await new Promise<void>((resolve, reject) => {
    const inFlight = new Set<number>();
    const onAbort = () => {
      void cancelOnHost().finally(() => reject(new RemoteProtocolError('TRANSFER_CANCELLED')));
    };
    params.signal?.addEventListener('abort', onAbort, { once: true });

    const finish = (err?: Error) => {
      params.signal?.removeEventListener('abort', onAbort);
      client.clearBulkListener(transferId);
      if (err) reject(err);
      else resolve();
    };

    const pump = () => {
      if (aborted) return;
      if (ackedCount >= totalChunks) {
        finish();
        return;
      }
      while (inFlight.size < maxInFlight && nextToSend < totalChunks) {
        const index = nextToSend++;
        const start = index * chunkSize;
        const slice = bytes.subarray(start, Math.min(start + chunkSize, bytes.byteLength));
        const chunkHash = bytesToHex(mobileCryptoProvider.sha256(slice));
        inFlight.add(index);
        try {
          client.sendBulkChunk(
            {
              kind: 'bulk.chunk',
              transferId,
              index,
              total: totalChunks,
              dataB64: bytesToBase64(slice),
              sha256: chunkHash,
            },
            (ack) => {
              if (aborted) return;
              if (!ack.ok) {
                aborted = true;
                finish(new RemoteProtocolError(ack.errorCode ?? 'CHUNK_REJECTED'));
                return;
              }
              if (inFlight.delete(ack.receivedIndex)) {
                ackedCount++;
                params.onProgress?.({
                  sentChunks: ackedCount,
                  totalChunks,
                  percent: Math.round((ackedCount / totalChunks) * 100),
                  transferId,
                });
                pump();
              }
            },
          );
        } catch (err) {
          aborted = true;
          finish(err instanceof Error ? err : new Error('BULK_SEND_FAILED'));
          return;
        }
      }
    };

    pump();
  });
}

/**
 * Sliding-window encrypted chunked file uploader (M13 §2).
 *
 * - Keeps peak in-flight memory <= 4 chunks (~1 MiB);
 * - Supports instant SHA-256 deduplication, resume-from-index across reconnects,
 *   and immediate host staging cleanup on AbortSignal cancellation.
 */
export async function uploadAttachmentChunked(
  client: RemoteRpcClient,
  params: MobileUploadParams,
): Promise<{
  id: string;
  name: string;
  mimeType: string;
  bytes: number;
  kind: string;
  sha256: string;
  dangerous?: boolean;
}> {
  if (params.bytes.byteLength === 0) {
    throw new RemoteProtocolError('ATTACHMENT_EMPTY');
  }
  if (params.bytes.byteLength > MOBILE_MAX_UPLOAD_BYTES) {
    throw new RemoteProtocolError('ATTACHMENT_TOO_LARGE', { maxBytes: MOBILE_MAX_UPLOAD_BYTES });
  }

  const fileSha256 = await computeSha256Hex(params.bytes);
  const initRes = await client.invoke<{
    transferId: string;
    chunkSize: number;
    totalChunks: number;
    resumeFromIndex: number;
    instantAttachment?: {
      id: string;
      name: string;
      mimeType: string;
      bytes: number;
      kind: string;
      sha256: string;
      dangerous?: boolean;
    };
  }>(
    'remote.transferInit',
    params.resumeTransferId
      ? { transferId: params.resumeTransferId }
      : {
          direction: 'upload',
          owner: params.owner,
          name: params.name,
          mimeType: params.mimeType,
          bytes: params.bytes.byteLength,
          sha256: fileSha256,
          chunkSize: params.chunkSize ?? MOBILE_DEFAULT_CHUNK_SIZE,
        },
  );

  if (initRes.instantAttachment) {
    params.onProgress?.({ sentChunks: 1, totalChunks: 1, percent: 100, transferId: initRes.transferId });
    return initRes.instantAttachment;
  }

  const maxInFlight = Math.max(1, params.maxInFlight ?? resolveMobileTransferConcurrency(params.transport));
  await streamTransferChunks(client, {
    transferId: initRes.transferId,
    bytes: params.bytes,
    chunkSize: initRes.chunkSize,
    totalChunks: initRes.totalChunks,
    resumeFromIndex: initRes.resumeFromIndex,
    maxInFlight,
    signal: params.signal,
    onProgress: params.onProgress,
  });

  return client.invoke('remote.transferCommit', { transferId: initRes.transferId });
}

/**
 * E2EE chunked direct-drop uploader targeting a bound host Project folder.
 * Streams chunks via `remote.transferInit` (`owner: { kind: 'project', id }`)
 * and commits atomically via `projects.files.commitUpload`.
 */
export async function uploadProjectFileChunked(
  client: RemoteRpcClient,
  params: MobileProjectFileUploadParams,
): Promise<MobileProjectFileUploadResult> {
  if (params.bytes.byteLength === 0) {
    throw new RemoteProtocolError('ATTACHMENT_EMPTY');
  }
  if (params.bytes.byteLength > MOBILE_MAX_UPLOAD_BYTES) {
    throw new RemoteProtocolError('ATTACHMENT_TOO_LARGE', { maxBytes: MOBILE_MAX_UPLOAD_BYTES });
  }

  const fileSha256 = await computeSha256Hex(params.bytes);
  const initRes = await client.invoke<{
    transferId: string;
    chunkSize: number;
    totalChunks: number;
    resumeFromIndex: number;
  }>('remote.transferInit', {
    direction: 'upload',
    owner: { kind: 'project', id: params.projectId },
    name: params.name,
    mimeType: params.mimeType,
    bytes: params.bytes.byteLength,
    sha256: fileSha256,
    chunkSize: params.chunkSize ?? MOBILE_DEFAULT_CHUNK_SIZE,
  });

  const maxInFlight = Math.max(1, params.maxInFlight ?? resolveMobileTransferConcurrency(params.transport));
  await streamTransferChunks(client, {
    transferId: initRes.transferId,
    bytes: params.bytes,
    chunkSize: initRes.chunkSize,
    totalChunks: initRes.totalChunks,
    resumeFromIndex: initRes.resumeFromIndex,
    maxInFlight,
    signal: params.signal,
    onProgress: params.onProgress,
  });

  return client.invoke<MobileProjectFileUploadResult>('projects.files.commitUpload', {
    projectId: params.projectId,
    transferId: initRes.transferId,
    fileName: params.name,
    ...(params.targetRelDir !== undefined ? { targetRelDir: params.targetRelDir } : {}),
    ...(params.autoTriggerLeadBot ? { autoTriggerLeadBot: true } : {}),
    ...(params.note?.trim() ? { note: params.note.trim() } : {}),
  });
}

/**
 * E2EE chunked download for a project file (e.g. PDF up to 30 MiB) via
 * `projects.files.downloadInit` + `remote.transferPullChunk` with SHA-256 verification.
 */
export async function downloadProjectFileChunked(
  client: RemoteRpcClient,
  params: {
    projectId: string;
    relPath: string;
    transport?: TransportMode | string;
    signal?: AbortSignal;
    onProgress?: (percent: number) => void;
  },
): Promise<MobileProjectFileDownloadResult> {
  const init = await client.invoke<{
    transferId: string;
    name: string;
    mimeType: string;
    bytes: number;
    sha256: string;
    chunkSize: number;
    totalChunks: number;
  }>('projects.files.downloadInit', {
    projectId: params.projectId,
    relPath: params.relPath,
  });

  const cancelOnHost = () => {
    void client.invoke('remote.transferCancel', { transferId: init.transferId }).catch(() => {});
  };

  if (params.signal?.aborted) {
    cancelOnHost();
    throw new RemoteProtocolError('TRANSFER_CANCELLED');
  }

  const chunks: Array<Uint8Array | undefined> = new Array(init.totalChunks);
  let totalLen = 0;
  let completed = 0;
  let nextIdx = 0;
  const concurrency = Math.min(resolveMobileDownloadConcurrency(params.transport), Math.max(1, init.totalChunks));

  const worker = async () => {
    while (nextIdx < init.totalChunks) {
      if (params.signal?.aborted) {
        cancelOnHost();
        throw new RemoteProtocolError('TRANSFER_CANCELLED');
      }
      const index = nextIdx++;
      const part = await client.invoke<{
        transferId: string;
        index: number;
        total: number;
        dataB64: string;
        sha256: string;
      }>('remote.transferPullChunk', { transferId: init.transferId, index });
      const data = base64ToBytes(part.dataB64);
      const actualChunkHash = await computeSha256Hex(data);
      if (part.sha256 && actualChunkHash !== part.sha256.toLowerCase()) {
        throw new RemoteProtocolError('CHECKSUM_MISMATCH', { chunkIndex: index });
      }
      chunks[index] = data;
      totalLen += data.byteLength;
      completed += 1;
      params.onProgress?.(Math.round((completed / Math.max(1, init.totalChunks)) * 100));
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  const combined = new Uint8Array(totalLen);
  let offset = 0;
  for (const chunk of chunks) {
    if (!chunk) continue;
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  const fullHash = await computeSha256Hex(combined);
  if (combined.byteLength !== init.bytes || fullHash !== init.sha256.toLowerCase()) {
    throw new RemoteProtocolError('CHECKSUM_MISMATCH');
  }

  return {
    name: init.name,
    mimeType: init.mimeType || 'application/octet-stream',
    bytes: combined,
    sha256: fullHash,
  };
}
