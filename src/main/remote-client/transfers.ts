import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { basename } from 'node:path';
import type { RemoteRpcClient, TransportMode } from '@tidehand/remote-protocol';
import { HostError, type AttachmentMeta, type ObjectRef } from '../../shared/host';
import { classifyAttachment } from '../domains/attachments';
import { DEFAULT_REMOTE_CHUNK_SIZE, MAX_REMOTE_UPLOAD_BYTES } from '../remote/transfer';

export const DIRECT_TRANSFER_CONCURRENCY = 4;
export const RELAY_TRANSFER_CONCURRENCY = 2;
const CHUNK_ACK_TIMEOUT_MS = 20_000;

export function resolveTransferConcurrency(transport?: TransportMode | string): number {
  return transport === 'relay' ? RELAY_TRANSFER_CONCURRENCY : DIRECT_TRANSFER_CONCURRENCY;
}

interface TransferInitUploadResult {
  transferId: string;
  chunkSize: number;
  totalChunks: number;
  resumeFromIndex: number;
  instantAttachment?: AttachmentMeta;
}

interface TransferInitDownloadResult {
  transferId: string;
  direction: 'download';
  name: string;
  mimeType: string;
  bytes: number;
  sha256: string;
  chunkSize: number;
  totalChunks: number;
}

interface TransferPullChunkResult {
  transferId: string;
  index: number;
  total: number;
  dataB64: string;
  sha256: string;
  done: boolean;
}

/**
 * Uploads raw bytes from the desktop client to the active remote Host via the
 * E2EE `bulk` lane (`remote.transferInit` -> `bulk.chunk`/`bulk.ack` -> `remote.transferCommit`),
 * returning the Host-authoritative AttachmentMeta (AC-M19-4).
 */
export async function uploadBufferToRemoteHost(
  rpc: RemoteRpcClient,
  input: {
    owner: ObjectRef;
    name: string;
    mimeType?: string;
    bytes: Buffer;
    transport?: TransportMode | string;
    maxInFlight?: number;
  },
): Promise<AttachmentMeta> {
  if (input.bytes.byteLength <= 0) {
    throw new HostError('ATTACHMENT_EMPTY');
  }
  if (input.bytes.byteLength > MAX_REMOTE_UPLOAD_BYTES) {
    throw new HostError('ATTACHMENT_TOO_LARGE', { maxBytes: MAX_REMOTE_UPLOAD_BYTES });
  }

  const classified = classifyAttachment(input.name, input.mimeType);
  const sha256 = createHash('sha256').update(input.bytes).digest('hex');

  const init = await rpc.invoke<TransferInitUploadResult>('remote.transferInit', {
    owner: input.owner,
    name: input.name,
    mimeType: classified.mimeType,
    bytes: input.bytes.byteLength,
    sha256,
    chunkSize: DEFAULT_REMOTE_CHUNK_SIZE,
  });

  if (init.instantAttachment) {
    return init.instantAttachment;
  }

  const chunkSize = init.chunkSize || DEFAULT_REMOTE_CHUNK_SIZE;
  const totalChunks = init.totalChunks;
  const transferId = init.transferId;
  const maxInFlight = Math.max(1, input.maxInFlight ?? resolveTransferConcurrency(input.transport));

  try {
    await new Promise<void>((resolve, reject) => {
      let nextToSend = Math.max(0, init.resumeFromIndex ?? 0);
      let ackedCount = nextToSend;
      let settled = false;
      const inflight = new Map<number, ReturnType<typeof setTimeout>>();

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        for (const t of inflight.values()) clearTimeout(t);
        inflight.clear();
        rpc.clearBulkListener(transferId);
        reject(err);
      };

      const finish = () => {
        if (settled) return;
        settled = true;
        for (const t of inflight.values()) clearTimeout(t);
        inflight.clear();
        rpc.clearBulkListener(transferId);
        resolve();
      };

      const pump = () => {
        if (settled) return;
        if (ackedCount >= totalChunks) {
          finish();
          return;
        }
        while (nextToSend < totalChunks && inflight.size < maxInFlight) {
          const index = nextToSend++;
          const start = index * chunkSize;
          const slice = input.bytes.subarray(start, Math.min(start + chunkSize, input.bytes.byteLength));
          const chunkSha = createHash('sha256').update(slice).digest('hex');

          const timer = setTimeout(() => {
            fail(new HostError('TRANSFER_TIMEOUT', { transferId, index }));
          }, CHUNK_ACK_TIMEOUT_MS);
          timer.unref?.();
          inflight.set(index, timer);

          rpc.sendBulkChunk(
            {
              kind: 'bulk.chunk',
              transferId,
              index,
              total: totalChunks,
              dataB64: slice.toString('base64'),
              sha256: chunkSha,
            },
            (ack) => {
              if (settled) return;
              const pendingTimer = inflight.get(ack.receivedIndex);
              if (pendingTimer) {
                clearTimeout(pendingTimer);
                inflight.delete(ack.receivedIndex);
              }
              if (!ack.ok) {
                fail(
                  new HostError(ack.errorCode ?? 'TRANSFER_CHUNK_REJECTED', { transferId, index: ack.receivedIndex }),
                );
                return;
              }
              ackedCount++;
              pump();
            },
          );
        }
      };

      pump();
    });

    const committed = await rpc.invoke<AttachmentMeta>('remote.transferCommit', { transferId });
    return committed;
  } catch (error) {
    void rpc.invoke('remote.transferCancel', { transferId }).catch(() => {});
    throw error;
  }
}

/**
 * Reads a file from the Client computer's local filesystem and streams it over
 * the E2EE `bulk` lane to the remote Host staging area (AC-M19-4).
 */
export async function uploadFilePathToRemoteHost(
  rpc: RemoteRpcClient,
  input: {
    owner: ObjectRef;
    filePath: string;
    transport?: TransportMode | string;
    maxInFlight?: number;
  },
): Promise<AttachmentMeta> {
  const info = await stat(input.filePath);
  if (!info.isFile()) {
    throw new HostError('ATTACHMENT_UNAVAILABLE');
  }
  if (info.size <= 0) {
    throw new HostError('ATTACHMENT_EMPTY');
  }
  if (info.size > MAX_REMOTE_UPLOAD_BYTES) {
    throw new HostError('ATTACHMENT_TOO_LARGE', { maxBytes: MAX_REMOTE_UPLOAD_BYTES });
  }
  const bytes = await readFile(input.filePath);
  return uploadBufferToRemoteHost(rpc, {
    owner: input.owner,
    name: basename(input.filePath) || 'attachment',
    bytes,
    transport: input.transport,
    maxInFlight: input.maxInFlight,
  });
}

export interface DownloadedRemoteArtifact {
  name: string;
  mimeType: string;
  bytes: Buffer;
  sha256: string;
}

async function pullDownloadChunksConcurrently(
  rpc: RemoteRpcClient,
  init: TransferInitDownloadResult,
  concurrency = DIRECT_TRANSFER_CONCURRENCY,
  signal?: AbortSignal,
): Promise<DownloadedRemoteArtifact> {
  if (signal?.aborted) {
    throw new HostError('RPC_CANCELLED');
  }
  const totalChunks = Math.max(0, init.totalChunks);
  const chunks = new Array<Buffer>(totalChunks);
  let nextIndex = 0;
  let firstError: unknown;

  const workerCount = Math.max(1, Math.min(concurrency, totalChunks));
  const runWorker = async (): Promise<void> => {
    while (firstError === undefined) {
      if (signal?.aborted) {
        if (firstError === undefined) firstError = new HostError('RPC_CANCELLED');
        return;
      }
      const index = nextIndex++;
      if (index >= totalChunks) return;
      try {
        const part = await rpc.invoke<TransferPullChunkResult>('remote.transferPullChunk', {
          transferId: init.transferId,
          index,
        });
        if (signal?.aborted) {
          if (firstError === undefined) firstError = new HostError('RPC_CANCELLED');
          return;
        }
        const buf = Buffer.from(part.dataB64, 'base64');
        const actualChunkHash = createHash('sha256').update(buf).digest('hex');
        if (part.sha256 && actualChunkHash !== part.sha256.toLowerCase()) {
          throw new HostError('CHECKSUM_MISMATCH', { index });
        }
        chunks[index] = buf;
      } catch (error) {
        if (firstError === undefined) firstError = error;
        return;
      }
    }
  };

  if (totalChunks > 0) {
    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  }
  if (firstError !== undefined) {
    throw firstError;
  }

  const combined = Buffer.concat(chunks);
  const fullSha = createHash('sha256').update(combined).digest('hex');
  if (combined.byteLength !== init.bytes || fullSha !== init.sha256.toLowerCase()) {
    throw new HostError('CHECKSUM_MISMATCH');
  }

  return {
    name: init.name,
    mimeType: init.mimeType || 'application/octet-stream',
    bytes: combined,
    sha256: fullSha,
  };
}

/**
 * Pulls a run artifact from the remote Host over E2EE chunked download (4-chunk
 * sliding concurrency) and verifies both per-chunk and whole-file SHA-256 checksums (AC-M19-4).
 */
export async function downloadArtifactFromRemoteHost(
  rpc: RemoteRpcClient,
  input: { runId: string; artifactId: string; transport?: TransportMode | string; concurrency?: number },
): Promise<DownloadedRemoteArtifact> {
  const init = await rpc.invoke<TransferInitDownloadResult>('remote.transferInit', {
    direction: 'download',
    kind: 'artifact',
    runId: input.runId,
    artifactId: input.artifactId,
  });
  return pullDownloadChunksConcurrently(rpc, init, input.concurrency ?? resolveTransferConcurrency(input.transport));
}

/**
 * Pulls a staged or message attachment from the remote Host over E2EE chunked
 * download (`attachment-download-v1`, dynamic concurrency) with SHA-256 verification.
 */
export async function downloadAttachmentFromRemoteHost(
  rpc: RemoteRpcClient,
  input: { attachmentId: string; owner?: ObjectRef; transport?: TransportMode | string; concurrency?: number },
): Promise<DownloadedRemoteArtifact> {
  const init = await rpc.invoke<TransferInitDownloadResult>('remote.transferInit', {
    direction: 'download',
    kind: 'attachment',
    attachmentId: input.attachmentId,
    ...(input.owner ? { owner: input.owner } : {}),
  });
  return pullDownloadChunksConcurrently(rpc, init, input.concurrency ?? resolveTransferConcurrency(input.transport));
}

/**
 * Pulls a project file (such as a PDF up to 30 MiB) from the remote Host over E2EE
 * chunked download (`projects.files.downloadInit` + `remote.transferPullChunk`) with
 * per-chunk and whole-file SHA-256 verification.
 */
export async function downloadProjectFileFromRemoteHost(
  rpc: RemoteRpcClient,
  input: {
    projectId: string;
    relPath: string;
    transport?: TransportMode | string;
    concurrency?: number;
    signal?: AbortSignal;
  },
): Promise<DownloadedRemoteArtifact> {
  if (input.signal?.aborted) throw new HostError('RPC_CANCELLED');
  const init = await rpc.invoke<TransferInitDownloadResult>('projects.files.downloadInit', {
    projectId: input.projectId,
    relPath: input.relPath,
  });
  return pullDownloadChunksConcurrently(
    rpc,
    init,
    input.concurrency ?? resolveTransferConcurrency(input.transport),
    input.signal,
  );
}

/**
 * Pulls a workspace file (PDF, image, video, audio, or binary download up to 50 MiB)
 * from the remote Host over E2EE chunked download (`workspace.downloadInit` +
 * `remote.transferPullChunk`) with per-chunk and whole-file SHA-256 verification.
 */
export async function downloadWorkspaceFileFromRemoteHost(
  rpc: RemoteRpcClient,
  input: {
    botId: string;
    relativePath?: string;
    fileToken?: string;
    sessionId?: string;
    variant?: string;
    transport?: TransportMode | string;
    concurrency?: number;
    signal?: AbortSignal;
  },
): Promise<DownloadedRemoteArtifact> {
  if (input.signal?.aborted) throw new HostError('RPC_CANCELLED');
  const init = await rpc.invoke<TransferInitDownloadResult>('workspace.downloadInit', {
    botId: input.botId,
    ...(input.relativePath ? { relativePath: input.relativePath } : {}),
    ...(input.fileToken ? { fileToken: input.fileToken } : {}),
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    ...(input.variant ? { variant: input.variant } : {}),
  });
  return pullDownloadChunksConcurrently(
    rpc,
    init,
    input.concurrency ?? resolveTransferConcurrency(input.transport),
    input.signal,
  );
}
