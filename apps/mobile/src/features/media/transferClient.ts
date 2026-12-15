import { RemoteProtocolError, type RemoteRpcClient, type TransportMode } from '@tidehand/remote-protocol';
import { mobileCryptoProvider } from '../../transport/mobileCrypto';

export const MOBILE_MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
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
  owner: { kind: 'bot' | 'flow'; id: string };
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

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i]!.toString(16).padStart(2, '0');
  return out;
}

async function computeSha256Hex(bytes: Uint8Array): Promise<string> {
  // Prefer WebCrypto / native SubtleCrypto when available to avoid blocking the JS thread on multi-MB photos.
  try {
    const subtle = (globalThis as { crypto?: { subtle?: SubtleCrypto } }).crypto?.subtle;
    if (subtle && typeof subtle.digest === 'function') {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const digest = await subtle.digest('SHA-256', copy.buffer);
      return bytesToHex(new Uint8Array(digest));
    }
  } catch {
    // Fall back to pure-JS noble SHA-256.
  }
  return bytesToHex(mobileCryptoProvider.sha256(bytes));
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

  const { transferId, chunkSize, totalChunks, resumeFromIndex } = initRes;
  const maxInFlight = Math.max(1, params.maxInFlight ?? resolveMobileTransferConcurrency(params.transport));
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
        const slice = params.bytes.subarray(start, Math.min(start + chunkSize, params.bytes.byteLength));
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

  return client.invoke('remote.transferCommit', { transferId });
}
