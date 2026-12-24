import { RemoteProtocolError, type RemoteRpcClient, type TransportMode } from '@tidehand/remote-protocol';
import {
  getEffectiveAppState,
  subscribeEffectiveAppState,
  type EffectiveAppState,
} from '../../context/remote-app/appForegroundState';
import { mobileCryptoProvider } from '../../transport/mobileCrypto';
import { computeMobileSha256Hex } from './nativeFileIo';

export const MOBILE_MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
export const MOBILE_DEFAULT_CHUNK_SIZE = 256 * 1024;
export const MOBILE_DIRECT_BULK_WINDOW_SIZE = 4;
export const MOBILE_RELAY_BULK_WINDOW_SIZE = 2;
export const MOBILE_RELAY_DOWNLOAD_WINDOW_SIZE = 2;
export const MOBILE_BULK_WINDOW_SIZE = MOBILE_DIRECT_BULK_WINDOW_SIZE;
export const MOBILE_MAX_ATTACHMENTS_PER_MESSAGE = 10;
export const MOBILE_UPLOAD_IDLE_TIMEOUT_MS = 60_000;
export const MOBILE_UPLOAD_MAX_RETRIES = 3;
export const MOBILE_UPLOAD_RETRY_BASE_DELAY_MS = 500;

const NON_RETRYABLE_UPLOAD_ERROR_CODES = new Set([
  'ATTACHMENT_EMPTY',
  'ATTACHMENT_TOO_LARGE',
  'ATTACHMENT_UNAVAILABLE',
  'TRANSFER_CANCELLED',
  'ACL_FORBIDDEN',
  'PERMISSION_DENIED',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'DEVICE_REVOKED',
  'DEVICE_DISABLED',
  'INVALID_INPUT',
  'INVALID_REQUEST',
  'BAD_REQUEST',
  'PAYLOAD_TOO_LARGE',
  'CHECKSUM_MISMATCH',
]);

function isRetryableUploadError(err: unknown): boolean {
  if (err instanceof RemoteProtocolError) {
    if (NON_RETRYABLE_UPLOAD_ERROR_CODES.has(err.code)) return false;
    return (
      err.code === 'TRANSPORT_CLOSED' ||
      err.code === 'UPLOAD_TIMEOUT' ||
      err.code === 'RPC_TIMEOUT' ||
      err.code === 'HOST_OFFLINE' ||
      err.code === 'NETWORK_ERROR'
    );
  }
  return false;
}

export interface MobileUploadLifecycleHooks {
  /** Override idle stall timeout in ms (defaults to `MOBILE_UPLOAD_IDLE_TIMEOUT_MS = 60_000`). */
  idleTimeoutMs?: number;
  /** Maximum consecutive failed retry attempts without forward chunk progress (defaults to 3). */
  maxRetries?: number;
  /** Optional base retry backoff in ms (defaults to `MOBILE_UPLOAD_RETRY_BASE_DELAY_MS = 500`; pass 0 in tests). */
  retryDelayMs?: number;
  /** Optional live RPC client resolver so retries after a socket drop pick up a reconnected client. */
  getClient?: () => RemoteRpcClient | null;
  /** Optional AppState reader override for deterministic unit tests. */
  getAppState?: () => EffectiveAppState;
  /** Optional AppState subscription override for deterministic unit tests. */
  subscribeAppState?: (listener: (next: EffectiveAppState) => void) => () => void;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new RemoteProtocolError('TRANSFER_CANCELLED'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new RemoteProtocolError('TRANSFER_CANCELLED'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function resolveMobileTransferConcurrency(transport?: TransportMode | string): number {
  return transport === 'relay' ? MOBILE_RELAY_BULK_WINDOW_SIZE : MOBILE_DIRECT_BULK_WINDOW_SIZE;
}

export function resolveMobileDownloadConcurrency(transport?: TransportMode | string): number {
  return transport === 'relay' ? MOBILE_RELAY_DOWNLOAD_WINDOW_SIZE : MOBILE_DIRECT_BULK_WINDOW_SIZE;
}

export interface MobileUploadParams extends MobileUploadLifecycleHooks {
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

export interface MobileProjectFileUploadParams extends MobileUploadLifecycleHooks {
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

async function computeSha256Hex(bytes: Uint8Array, signal?: AbortSignal): Promise<string> {
  return computeMobileSha256Hex(bytes, signal ? { signal } : undefined);
}

export function bytesToBase64(bytes: Uint8Array): string {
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
    idleTimeoutMs?: number;
    getAppState?: () => EffectiveAppState;
    subscribeAppState?: (listener: (next: EffectiveAppState) => void) => () => void;
  },
): Promise<{ ackedCount: number }> {
  const { transferId, bytes, chunkSize, totalChunks, resumeFromIndex, maxInFlight } = params;
  const idleTimeoutMs = params.idleTimeoutMs ?? MOBILE_UPLOAD_IDLE_TIMEOUT_MS;
  const readAppState = params.getAppState ?? getEffectiveAppState;
  const watchAppState = params.subscribeAppState ?? subscribeEffectiveAppState;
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
    let stallTimer: ReturnType<typeof setTimeout> | null = null;
    let currentAppState: EffectiveAppState = readAppState();

    const clearStallTimer = () => {
      if (stallTimer !== null) {
        clearTimeout(stallTimer);
        stallTimer = null;
      }
    };

    const armStallTimer = () => {
      clearStallTimer();
      if (aborted || idleTimeoutMs <= 0 || currentAppState !== 'active') return;
      stallTimer = setTimeout(() => {
        if (aborted) return;
        aborted = true;
        clearStallTimer();
        // Do NOT cancel the host staging session on stall timeout so bounded `resumeTransferId`
        // retries can resume from the last acknowledged chunk instead of restarting from byte 0.
        finish(new RemoteProtocolError('UPLOAD_TIMEOUT', { transferId, ackedCount, totalChunks }));
      }, idleTimeoutMs);
    };

    const unsubAppState = watchAppState((nextState) => {
      currentAppState = nextState;
      if (aborted) return;
      if (nextState === 'active') {
        armStallTimer();
      } else {
        // Pause stall timeout while OS suspends the app in background so brief backgrounding
        // never triggers false upload timeout errors.
        clearStallTimer();
      }
    });

    const onAbort = () => {
      clearStallTimer();
      void cancelOnHost().finally(() => finish(new RemoteProtocolError('TRANSFER_CANCELLED')));
    };
    params.signal?.addEventListener('abort', onAbort, { once: true });

    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearStallTimer();
      unsubAppState();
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
      armStallTimer();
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
                finish(new RemoteProtocolError(ack.errorCode ?? 'CHUNK_REJECTED', { transferId, ackedCount }));
                return;
              }
              if (inFlight.delete(ack.receivedIndex)) {
                ackedCount++;
                armStallTimer();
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

  return { ackedCount };
}

/**
 * Sliding-window encrypted chunked file uploader (M13 §2).
 *
 * - Keeps peak in-flight memory <= 4 chunks (~1 MiB);
 * - Supports instant SHA-256 deduplication, foreground-only 60s stall timeout (paused in background),
 *   bounded resume-from-index retries across reconnects (max 3 consecutive failures without progress),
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

  const fileSha256 = await computeSha256Hex(params.bytes, params.signal);
  const maxRetries = Math.max(0, params.maxRetries ?? MOBILE_UPLOAD_MAX_RETRIES);
  const retryDelayMs = params.retryDelayMs ?? MOBILE_UPLOAD_RETRY_BASE_DELAY_MS;
  let activeResumeTransferId = params.resumeTransferId;
  let consecutiveFailuresWithoutProgress = 0;
  let highestAckedCount = 0;

  while (true) {
    if (params.signal?.aborted) {
      throw new RemoteProtocolError('TRANSFER_CANCELLED');
    }
    const activeClient = params.getClient ? params.getClient() : client;
    if (!activeClient) {
      consecutiveFailuresWithoutProgress += 1;
      if (consecutiveFailuresWithoutProgress >= maxRetries) {
        throw new RemoteProtocolError('UPLOAD_RETRY_EXHAUSTED', {
          attempts: consecutiveFailuresWithoutProgress,
          cause: 'HOST_OFFLINE',
        });
      }
      await sleepAbortable(retryDelayMs * consecutiveFailuresWithoutProgress, params.signal);
      continue;
    }

    let initRes: {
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
    };

    try {
      initRes = await activeClient.invoke(
        'remote.transferInit',
        activeResumeTransferId
          ? { transferId: activeResumeTransferId }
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
    } catch (err) {
      if (params.signal?.aborted) throw new RemoteProtocolError('TRANSFER_CANCELLED');
      const expiredResume =
        Boolean(activeResumeTransferId) && err instanceof RemoteProtocolError && err.code === 'TRANSFER_NOT_FOUND';
      if (expiredResume) {
        // Host evicted the expired staging session: clear stale transferId and start a fresh
        // transfer within the bounded retry budget rather than throwing immediately.
        activeResumeTransferId = undefined;
      }
      if (!expiredResume && !isRetryableUploadError(err)) throw err;
      consecutiveFailuresWithoutProgress += 1;
      if (consecutiveFailuresWithoutProgress >= maxRetries) {
        throw new RemoteProtocolError('UPLOAD_RETRY_EXHAUSTED', {
          attempts: consecutiveFailuresWithoutProgress,
          cause: err instanceof RemoteProtocolError ? err.code : undefined,
        });
      }
      await sleepAbortable(retryDelayMs * consecutiveFailuresWithoutProgress, params.signal);
      continue;
    }

    if (initRes.instantAttachment) {
      params.onProgress?.({ sentChunks: 1, totalChunks: 1, percent: 100, transferId: initRes.transferId });
      return initRes.instantAttachment;
    }

    activeResumeTransferId = initRes.transferId;
    if (initRes.resumeFromIndex > highestAckedCount) {
      highestAckedCount = initRes.resumeFromIndex;
      consecutiveFailuresWithoutProgress = 0;
    }

    const maxInFlight = Math.max(1, params.maxInFlight ?? resolveMobileTransferConcurrency(params.transport));
    let lastAttemptAcked = initRes.resumeFromIndex;
    try {
      await streamTransferChunks(activeClient, {
        transferId: initRes.transferId,
        bytes: params.bytes,
        chunkSize: initRes.chunkSize,
        totalChunks: initRes.totalChunks,
        resumeFromIndex: initRes.resumeFromIndex,
        maxInFlight,
        signal: params.signal,
        idleTimeoutMs: params.idleTimeoutMs,
        getAppState: params.getAppState,
        subscribeAppState: params.subscribeAppState,
        onProgress: (progress) => {
          lastAttemptAcked = Math.max(lastAttemptAcked, progress.sentChunks);
          params.onProgress?.(progress);
        },
      });
      return await activeClient.invoke('remote.transferCommit', { transferId: initRes.transferId });
    } catch (err) {
      if (params.signal?.aborted) throw new RemoteProtocolError('TRANSFER_CANCELLED');
      if (lastAttemptAcked > highestAckedCount) {
        highestAckedCount = lastAttemptAcked;
        consecutiveFailuresWithoutProgress = 0;
      }
      if (!isRetryableUploadError(err)) throw err;
      consecutiveFailuresWithoutProgress += 1;
      if (consecutiveFailuresWithoutProgress >= maxRetries) {
        throw new RemoteProtocolError('UPLOAD_RETRY_EXHAUSTED', {
          attempts: consecutiveFailuresWithoutProgress,
          cause: err instanceof RemoteProtocolError ? err.code : undefined,
        });
      }
      await sleepAbortable(retryDelayMs * consecutiveFailuresWithoutProgress, params.signal);
    }
  }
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

  const fileSha256 = await computeSha256Hex(params.bytes, params.signal);
  const maxRetries = Math.max(0, params.maxRetries ?? MOBILE_UPLOAD_MAX_RETRIES);
  const retryDelayMs = params.retryDelayMs ?? MOBILE_UPLOAD_RETRY_BASE_DELAY_MS;
  let activeResumeTransferId: string | undefined;
  let consecutiveFailuresWithoutProgress = 0;
  let highestAckedCount = 0;

  while (true) {
    if (params.signal?.aborted) {
      throw new RemoteProtocolError('TRANSFER_CANCELLED');
    }
    const activeClient = params.getClient ? params.getClient() : client;
    if (!activeClient) {
      consecutiveFailuresWithoutProgress += 1;
      if (consecutiveFailuresWithoutProgress >= maxRetries) {
        throw new RemoteProtocolError('UPLOAD_RETRY_EXHAUSTED', {
          attempts: consecutiveFailuresWithoutProgress,
          cause: 'HOST_OFFLINE',
        });
      }
      await sleepAbortable(retryDelayMs * consecutiveFailuresWithoutProgress, params.signal);
      continue;
    }

    let initRes: {
      transferId: string;
      chunkSize: number;
      totalChunks: number;
      resumeFromIndex: number;
    };
    try {
      initRes = await activeClient.invoke(
        'remote.transferInit',
        activeResumeTransferId
          ? { transferId: activeResumeTransferId }
          : {
              direction: 'upload',
              owner: { kind: 'project', id: params.projectId },
              name: params.name,
              mimeType: params.mimeType,
              bytes: params.bytes.byteLength,
              sha256: fileSha256,
              chunkSize: params.chunkSize ?? MOBILE_DEFAULT_CHUNK_SIZE,
            },
      );
    } catch (err) {
      if (params.signal?.aborted) throw new RemoteProtocolError('TRANSFER_CANCELLED');
      const expiredResume =
        Boolean(activeResumeTransferId) && err instanceof RemoteProtocolError && err.code === 'TRANSFER_NOT_FOUND';
      if (expiredResume) {
        activeResumeTransferId = undefined;
      }
      if (!expiredResume && !isRetryableUploadError(err)) throw err;
      consecutiveFailuresWithoutProgress += 1;
      if (consecutiveFailuresWithoutProgress >= maxRetries) {
        throw new RemoteProtocolError('UPLOAD_RETRY_EXHAUSTED', {
          attempts: consecutiveFailuresWithoutProgress,
          cause: err instanceof RemoteProtocolError ? err.code : undefined,
        });
      }
      await sleepAbortable(retryDelayMs * consecutiveFailuresWithoutProgress, params.signal);
      continue;
    }

    activeResumeTransferId = initRes.transferId;
    if (initRes.resumeFromIndex > highestAckedCount) {
      highestAckedCount = initRes.resumeFromIndex;
      consecutiveFailuresWithoutProgress = 0;
    }

    const maxInFlight = Math.max(1, params.maxInFlight ?? resolveMobileTransferConcurrency(params.transport));
    let lastAttemptAcked = initRes.resumeFromIndex;
    try {
      await streamTransferChunks(activeClient, {
        transferId: initRes.transferId,
        bytes: params.bytes,
        chunkSize: initRes.chunkSize,
        totalChunks: initRes.totalChunks,
        resumeFromIndex: initRes.resumeFromIndex,
        maxInFlight,
        signal: params.signal,
        idleTimeoutMs: params.idleTimeoutMs,
        getAppState: params.getAppState,
        subscribeAppState: params.subscribeAppState,
        onProgress: (progress) => {
          lastAttemptAcked = Math.max(lastAttemptAcked, progress.sentChunks);
          params.onProgress?.(progress);
        },
      });

      return await activeClient.invoke<MobileProjectFileUploadResult>('projects.files.commitUpload', {
        projectId: params.projectId,
        transferId: initRes.transferId,
        fileName: params.name,
        ...(params.targetRelDir !== undefined ? { targetRelDir: params.targetRelDir } : {}),
        ...(params.autoTriggerLeadBot ? { autoTriggerLeadBot: true } : {}),
        ...(params.note?.trim() ? { note: params.note.trim() } : {}),
      });
    } catch (err) {
      if (params.signal?.aborted) throw new RemoteProtocolError('TRANSFER_CANCELLED');
      if (lastAttemptAcked > highestAckedCount) {
        highestAckedCount = lastAttemptAcked;
        consecutiveFailuresWithoutProgress = 0;
      }
      if (!isRetryableUploadError(err)) throw err;
      consecutiveFailuresWithoutProgress += 1;
      if (consecutiveFailuresWithoutProgress >= maxRetries) {
        throw new RemoteProtocolError('UPLOAD_RETRY_EXHAUSTED', {
          attempts: consecutiveFailuresWithoutProgress,
          cause: err instanceof RemoteProtocolError ? err.code : undefined,
        });
      }
      await sleepAbortable(retryDelayMs * consecutiveFailuresWithoutProgress, params.signal);
    }
  }
}

export interface PullTransferDownloadInit {
  transferId: string;
  name: string;
  mimeType: string;
  bytes: number;
  sha256: string;
  chunkSize: number;
  totalChunks: number;
}

/**
 * Pulls an already-staged host download session via `remote.transferPullChunk`
 * with bounded concurrency and per-chunk + whole-file SHA-256 verification.
 */
export async function pullTransferDownloadChunks(
  client: RemoteRpcClient,
  init: PullTransferDownloadInit,
  options: {
    transport?: TransportMode | string;
    signal?: AbortSignal;
    onProgress?: (percent: number) => void;
  } = {},
): Promise<MobileProjectFileDownloadResult> {
  const cancelOnHost = () => {
    void client.invoke('remote.transferCancel', { transferId: init.transferId }).catch(() => {});
  };

  if (options.signal?.aborted) {
    cancelOnHost();
    throw new RemoteProtocolError('TRANSFER_CANCELLED');
  }

  const totalChunks = Math.max(1, init.totalChunks);
  const chunks: Array<Uint8Array | undefined> = new Array(totalChunks);
  let totalLen = 0;
  let completed = 0;
  let nextIdx = 0;
  const concurrency = Math.min(resolveMobileDownloadConcurrency(options.transport), totalChunks);

  const worker = async () => {
    while (nextIdx < totalChunks) {
      if (options.signal?.aborted) {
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
      const actualChunkHash = await computeSha256Hex(data, options.signal);
      if (part.sha256 && actualChunkHash !== part.sha256.toLowerCase()) {
        throw new RemoteProtocolError('CHECKSUM_MISMATCH', { chunkIndex: index });
      }
      chunks[index] = data;
      totalLen += data.byteLength;
      completed += 1;
      options.onProgress?.(Math.round((completed / totalChunks) * 100));
    }
  };

  try {
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
  } catch (err) {
    cancelOnHost();
    throw err;
  }

  const combined = new Uint8Array(totalLen);
  let offset = 0;
  for (const chunk of chunks) {
    if (!chunk) continue;
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  let fullHash: string;
  try {
    fullHash = await computeSha256Hex(combined, options.signal);
  } catch (err) {
    if (options.signal?.aborted) cancelOnHost();
    throw err;
  }
  if (combined.byteLength !== init.bytes || (init.sha256 && fullHash !== init.sha256.toLowerCase())) {
    throw new RemoteProtocolError('CHECKSUM_MISMATCH');
  }

  return {
    name: init.name,
    mimeType: init.mimeType || 'application/octet-stream',
    bytes: combined,
    sha256: fullHash,
  };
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
  const init = await client.invoke<PullTransferDownloadInit>('projects.files.downloadInit', {
    projectId: params.projectId,
    relPath: params.relPath,
  });

  return pullTransferDownloadChunks(client, init, {
    transport: params.transport,
    signal: params.signal,
    onProgress: params.onProgress,
  });
}
