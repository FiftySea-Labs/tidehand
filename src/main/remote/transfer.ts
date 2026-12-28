import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import type { RemoteMessage } from '@tidehand/remote-protocol';
import {
  HostError,
  type AttachmentMeta,
  type Data,
  type HostResponse,
  type ObjectRef,
  type Store,
} from '../../shared/host';
import { MAX_ATTACHMENT_BYTES } from '../../shared/attachments';
import { resolveAttachmentUploaderPrincipalId } from './acl/grants';
import { OWNER_PRINCIPAL_ID } from './acl/types';
import { STORE_TABLES } from '../../shared/store-tables';

export const MAX_REMOTE_UPLOAD_BYTES = MAX_ATTACHMENT_BYTES;
export const DEFAULT_REMOTE_CHUNK_SIZE = 256 * 1024;
export const MAX_CONCURRENT_TRANSFERS_PER_DEVICE = 3;
export const TRANSFER_STAGING_TTL_MS = 5 * 60 * 1000;

export type TransferOwnerRef = ObjectRef | { kind: 'project'; id: string };

interface ActiveTransfer {
  transferId: string;
  deviceId: string;
  owner: TransferOwnerRef;
  name: string;
  mimeType: string;
  bytes: number;
  sha256: string;
  chunkSize: number;
  totalChunks: number;
  receivedChunks: Map<number, Buffer>;
  stagingDir?: string;
  createdAt: number;
  updatedAt: number;
}

interface ActiveDownload {
  transferId: string;
  deviceId: string;
  kind: 'artifact' | 'attachment' | 'project_file' | 'workspace_file';
  runId?: string;
  owner?: ObjectRef;
  botId?: string;
  projectId?: string;
  relPath?: string;
  name: string;
  mimeType: string;
  bytes: number;
  sha256: string;
  chunkSize: number;
  totalChunks: number;
  data: Buffer;
  updatedAt: number;
}

export interface RemoteTransferManagerOptions {
  store: Store;
  stagingRoot?: string;
  invokeHostAction: (action: string, input?: Data) => Promise<HostResponse>;
  /** Direct raw-buffer attachment staging callback bypassing IPC base64 serialization limits. */
  stageBuffer?: (params: {
    owner: ObjectRef;
    name: string;
    mimeType: string;
    bytes: Buffer;
  }) => AttachmentMeta | Promise<AttachmentMeta>;
  readArtifactBytes?: (runId: string, artifactId: string) => { name: string; mimeType?: string; bytes: Buffer };
  readAttachmentBytes?: (
    attachmentId: string,
    owner?: ObjectRef,
  ) => { name: string; mimeType: string; bytes: Buffer; owner: ObjectRef };
  preparePlayableVideo?: (input: {
    bytes: Buffer;
    name: string;
    mimeType: string;
  }) => Promise<{ bytes: Buffer; name: string; mimeType: string; originalBytes: number; transcoded: boolean }>;
  now?: () => number;
}

function isHexSha256(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value.trim());
}

function parseOwner(raw: unknown): ObjectRef {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HostError('INVALID_INPUT', { field: 'owner' });
  }
  const obj = raw as Record<string, unknown>;
  if ((obj.kind !== 'bot' && obj.kind !== 'flow') || typeof obj.id !== 'string' || !obj.id.trim()) {
    throw new HostError('INVALID_INPUT', { field: 'owner' });
  }
  return { kind: obj.kind, id: obj.id.trim() };
}

function parseUploadOwner(raw: unknown): TransferOwnerRef {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HostError('INVALID_INPUT', { field: 'owner' });
  }
  const obj = raw as Record<string, unknown>;
  if (
    (obj.kind !== 'bot' && obj.kind !== 'flow' && obj.kind !== 'project') ||
    typeof obj.id !== 'string' ||
    !obj.id.trim()
  ) {
    throw new HostError('INVALID_INPUT', { field: 'owner' });
  }
  return { kind: obj.kind, id: obj.id.trim() };
}

function contiguousResumeIndex(received: Map<number, Buffer>, total: number): number {
  let idx = 0;
  while (idx < total && received.has(idx)) idx++;
  return idx;
}

/**
 * End-to-end encrypted chunked attachment transfer manager (M13).
 *
 * Enforces:
 * - 50 MiB single-file upload limit & max 3 concurrent transfers per device;
 * - 256 KiB chunked `bulk.chunk` / `bulk.ack` streaming with resume-from-index;
 * - Full SHA-256 verification before atomic commit into `attachments.stageFromData`;
 * - Immediate staging cleanup on cancel, checksum mismatch, disconnect, or 5-min TTL.
 */
export function createRemoteTransferManager(options: RemoteTransferManagerOptions) {
  const now = options.now ?? Date.now;
  const active = new Map<string, ActiveTransfer>();
  const activeDownloads = new Map<string, ActiveDownload>();
  const stagingBase = options.stagingRoot ? join(options.stagingRoot, 'remote-staging') : undefined;
  if (stagingBase) mkdirSync(stagingBase, { recursive: true, mode: 0o700 });

  function cleanupTransfer(transfer: ActiveTransfer): void {
    active.delete(transfer.transferId);
    transfer.receivedChunks.clear();
    if (transfer.stagingDir && existsSync(transfer.stagingDir)) {
      rmSync(transfer.stagingDir, { recursive: true, force: true });
    }
  }

  function pruneExpired(): void {
    const cutoff = now() - TRANSFER_STAGING_TTL_MS;
    for (const transfer of [...active.values()]) {
      if (transfer.updatedAt < cutoff) cleanupTransfer(transfer);
    }
    for (const dl of [...activeDownloads.values()]) {
      if (dl.updatedAt < cutoff) activeDownloads.delete(dl.transferId);
    }
  }

  function countForDevice(deviceId: string): number {
    let count = 0;
    for (const t of active.values()) {
      if (t.deviceId === deviceId) count++;
    }
    return count;
  }

  function initTransfer(deviceId: string, input: Data, context?: { principalId?: string }): Record<string, unknown> {
    pruneExpired();

    // Download direction (M12 + Phase 1 attachment-download-v1): chunked encrypted pull for artifacts & attachments.
    if (input.direction === 'download') {
      const chunkSize =
        typeof input.chunkSize === 'number' && Number.isInteger(input.chunkSize)
          ? Math.min(Math.max(input.chunkSize, 16 * 1024), DEFAULT_REMOTE_CHUNK_SIZE)
          : DEFAULT_REMOTE_CHUNK_SIZE;

      if (input.kind === 'attachment') {
        const attachmentId = typeof input.attachmentId === 'string' ? input.attachmentId.trim() : '';
        if (!attachmentId) throw new HostError('INVALID_INPUT', { field: 'attachmentId' });
        if (!options.readAttachmentBytes) throw new HostError('ATTACHMENT_UNAVAILABLE');
        const owner = input.owner !== undefined ? parseOwner(input.owner) : undefined;
        const loaded = options.readAttachmentBytes(attachmentId, owner);
        if (loaded.bytes.byteLength > 50 * 1024 * 1024) {
          throw new HostError('ATTACHMENT_TOO_LARGE', { maxBytes: 50 * 1024 * 1024 });
        }
        const totalChunks = Math.max(1, Math.ceil(loaded.bytes.byteLength / chunkSize));
        const sha256 = createHash('sha256').update(loaded.bytes).digest('hex');
        const transferId = randomUUID();
        activeDownloads.set(transferId, {
          transferId,
          deviceId,
          kind: 'attachment',
          owner: loaded.owner,
          name: loaded.name,
          mimeType: loaded.mimeType || 'application/octet-stream',
          bytes: loaded.bytes.byteLength,
          sha256,
          chunkSize,
          totalChunks,
          data: loaded.bytes,
          updatedAt: now(),
        });
        return {
          transferId,
          direction: 'download',
          kind: 'attachment',
          name: loaded.name,
          mimeType: loaded.mimeType || 'application/octet-stream',
          bytes: loaded.bytes.byteLength,
          sha256,
          chunkSize,
          totalChunks,
        };
      }

      if (input.kind !== 'artifact') throw new HostError('ACTION_UNSUPPORTED');
      const runId = typeof input.runId === 'string' ? input.runId.trim() : '';
      const artifactId = typeof input.artifactId === 'string' ? input.artifactId.trim() : '';
      if (!runId || !artifactId) throw new HostError('INVALID_INPUT');
      if (!options.readArtifactBytes) throw new HostError('ARTIFACT_UNAVAILABLE');
      const loaded = options.readArtifactBytes(runId, artifactId);
      const totalChunks = Math.max(1, Math.ceil(loaded.bytes.byteLength / chunkSize));
      const sha256 = createHash('sha256').update(loaded.bytes).digest('hex');
      const transferId = randomUUID();
      activeDownloads.set(transferId, {
        transferId,
        deviceId,
        kind: 'artifact',
        runId,
        name: loaded.name,
        mimeType: loaded.mimeType ?? 'application/octet-stream',
        bytes: loaded.bytes.byteLength,
        sha256,
        chunkSize,
        totalChunks,
        data: loaded.bytes,
        updatedAt: now(),
      });
      return {
        transferId,
        direction: 'download',
        kind: 'artifact',
        name: loaded.name,
        mimeType: loaded.mimeType ?? 'application/octet-stream',
        bytes: loaded.bytes.byteLength,
        sha256,
        chunkSize,
        totalChunks,
      };
    }

    // Resume inquiry for an existing transfer after LAN <-> Relay reconnect.
    if (typeof input.transferId === 'string' && input.transferId.trim()) {
      const existing = active.get(input.transferId.trim());
      if (!existing || existing.deviceId !== deviceId) {
        throw new HostError('TRANSFER_NOT_FOUND');
      }
      existing.updatedAt = now();
      return {
        transferId: existing.transferId,
        chunkSize: existing.chunkSize,
        totalChunks: existing.totalChunks,
        resumeFromIndex: contiguousResumeIndex(existing.receivedChunks, existing.totalChunks),
      };
    }

    const owner = parseUploadOwner(input.owner);
    const table = owner.kind === 'bot' ? 'bots' : owner.kind === 'flow' ? 'flows' : 'projects';
    if (!options.store.get(table, owner.id)) {
      throw new HostError(
        owner.kind === 'bot' ? 'BOT_NOT_FOUND' : owner.kind === 'flow' ? 'FLOW_NOT_FOUND' : 'PROJECT_NOT_FOUND',
      );
    }

    const name = typeof input.name === 'string' && input.name.trim() ? input.name.trim().slice(0, 200) : '';
    if (!name) throw new HostError('INVALID_INPUT', { field: 'name' });

    const bytes = typeof input.bytes === 'number' && Number.isInteger(input.bytes) ? input.bytes : -1;
    if (bytes <= 0) throw new HostError('ATTACHMENT_EMPTY');
    if (bytes > MAX_REMOTE_UPLOAD_BYTES) {
      throw new HostError('ATTACHMENT_TOO_LARGE', { maxBytes: MAX_REMOTE_UPLOAD_BYTES });
    }

    if (!isHexSha256(input.sha256)) {
      throw new HostError('INVALID_INPUT', { field: 'sha256' });
    }
    const sha256 = input.sha256.trim().toLowerCase();
    const mimeType =
      typeof input.mimeType === 'string' ? input.mimeType.trim().slice(0, 120) : 'application/octet-stream';

    // Instant deduplication only within the same uploading principal and unbound staged blobs
    // so non-owners can neither probe nor steal another principal's attachments by SHA-256.
    // Skip deduplication for `kind: 'project'` direct-drop uploads so every dropped file writes
    // cleanly into the target project folder.
    if (owner.kind !== 'project') {
      const callerPrincipalId =
        typeof context?.principalId === 'string' && context.principalId.trim()
          ? context.principalId.trim()
          : OWNER_PRINCIPAL_ID;
      const existingAttachment = options.store
        .list<AttachmentMeta>(STORE_TABLES.attachments)
        .find(
          (meta) =>
            meta.sha256 === sha256 &&
            meta.bytes === bytes &&
            !meta.sessionId &&
            resolveAttachmentUploaderPrincipalId(meta) === callerPrincipalId &&
            ((meta.owner && meta.owner.kind === owner.kind && meta.owner.id === owner.id) ||
              (owner.kind === 'bot' && meta.botId === owner.id)),
        );
      if (existingAttachment) {
        return {
          transferId: randomUUID(),
          chunkSize: DEFAULT_REMOTE_CHUNK_SIZE,
          totalChunks: 0,
          resumeFromIndex: 0,
          instantAttachment: existingAttachment,
        };
      }
    }

    if (countForDevice(deviceId) >= MAX_CONCURRENT_TRANSFERS_PER_DEVICE) {
      throw new HostError('TRANSFER_LIMIT_EXCEEDED', { max: MAX_CONCURRENT_TRANSFERS_PER_DEVICE });
    }

    const requestedChunk =
      typeof input.chunkSize === 'number' && Number.isInteger(input.chunkSize)
        ? Math.min(Math.max(input.chunkSize, 16 * 1024), DEFAULT_REMOTE_CHUNK_SIZE)
        : DEFAULT_REMOTE_CHUNK_SIZE;
    const totalChunks = Math.ceil(bytes / requestedChunk);
    const transferId = randomUUID();
    const stagingDir = stagingBase ? join(stagingBase, transferId) : undefined;
    if (stagingDir) mkdirSync(stagingDir, { recursive: true, mode: 0o700 });

    const ts = now();
    active.set(transferId, {
      transferId,
      deviceId,
      owner,
      name,
      mimeType,
      bytes,
      sha256,
      chunkSize: requestedChunk,
      totalChunks,
      receivedChunks: new Map(),
      stagingDir,
      createdAt: ts,
      updatedAt: ts,
    });

    return {
      transferId,
      chunkSize: requestedChunk,
      totalChunks,
      resumeFromIndex: 0,
    };
  }

  function ingestChunk(
    deviceId: string,
    chunk: Extract<RemoteMessage, { kind: 'bulk.chunk' }>,
  ): Extract<RemoteMessage, { kind: 'bulk.ack' }> {
    pruneExpired();
    const transfer = active.get(chunk.transferId);
    if (!transfer || transfer.deviceId !== deviceId) {
      return {
        kind: 'bulk.ack',
        transferId: chunk.transferId,
        receivedIndex: chunk.index,
        ok: false,
        errorCode: 'TRANSFER_NOT_FOUND',
      };
    }

    if (chunk.total !== transfer.totalChunks || chunk.index < 0 || chunk.index >= transfer.totalChunks) {
      return {
        kind: 'bulk.ack',
        transferId: chunk.transferId,
        receivedIndex: chunk.index,
        ok: false,
        errorCode: 'INVALID_CHUNK_INDEX',
      };
    }

    const data = Buffer.from(chunk.dataB64, 'base64');
    if (data.byteLength === 0 || data.byteLength > transfer.chunkSize) {
      return {
        kind: 'bulk.ack',
        transferId: chunk.transferId,
        receivedIndex: chunk.index,
        ok: false,
        errorCode: 'INVALID_CHUNK_SIZE',
      };
    }

    if (chunk.sha256) {
      const actualChunkHash = createHash('sha256').update(data).digest('hex');
      if (actualChunkHash !== chunk.sha256.toLowerCase()) {
        return {
          kind: 'bulk.ack',
          transferId: chunk.transferId,
          receivedIndex: chunk.index,
          ok: false,
          errorCode: 'CHECKSUM_MISMATCH',
        };
      }
    }

    if (transfer.stagingDir) {
      writeFileSync(join(transfer.stagingDir, `${chunk.index}.part`), data, { mode: 0o600 });
      transfer.receivedChunks.set(chunk.index, Buffer.alloc(0));
    } else {
      transfer.receivedChunks.set(chunk.index, data);
    }
    transfer.updatedAt = now();

    return {
      kind: 'bulk.ack',
      transferId: chunk.transferId,
      receivedIndex: chunk.index,
      ok: true,
    };
  }

  async function commitTransfer(deviceId: string, input: Data): Promise<HostResponse> {
    pruneExpired();
    const transferId = typeof input.transferId === 'string' ? input.transferId.trim() : '';
    const transfer = active.get(transferId);
    if (!transfer || transfer.deviceId !== deviceId) {
      return { ok: false, error: { code: 'TRANSFER_NOT_FOUND' } };
    }
    if (transfer.owner.kind === 'project') {
      return {
        ok: false,
        error: {
          code: 'INVALID_INPUT',
          details: { reason: 'Project transfers must commit via projects.files.commitUpload.' },
        },
      };
    }

    if (transfer.receivedChunks.size !== transfer.totalChunks) {
      return {
        ok: false,
        error: {
          code: 'TRANSFER_INCOMPLETE',
          details: { received: transfer.receivedChunks.size, total: transfer.totalChunks },
        },
      };
    }

    try {
      const buffers: Buffer[] = [];
      for (let i = 0; i < transfer.totalChunks; i++) {
        if (transfer.stagingDir) {
          buffers.push(readFileSync(join(transfer.stagingDir, `${i}.part`)));
        } else {
          buffers.push(transfer.receivedChunks.get(i)!);
        }
      }
      const combined = Buffer.concat(buffers);
      if (combined.byteLength !== transfer.bytes) {
        cleanupTransfer(transfer);
        return { ok: false, error: { code: 'CHECKSUM_MISMATCH', details: { reason: 'size_mismatch' } } };
      }

      const actualHash = createHash('sha256').update(combined).digest('hex');
      if (actualHash !== transfer.sha256) {
        cleanupTransfer(transfer);
        return { ok: false, error: { code: 'CHECKSUM_MISMATCH' } };
      }

      let staged: HostResponse;
      const attachmentOwner = transfer.owner as ObjectRef;
      if (options.stageBuffer) {
        const meta = await options.stageBuffer({
          owner: attachmentOwner,
          name: transfer.name,
          mimeType: transfer.mimeType,
          bytes: combined,
        });
        staged = { ok: true, value: meta };
      } else {
        staged = await options.invokeHostAction('attachments.stageFromData', {
          owner: attachmentOwner,
          name: transfer.name,
          mimeType: transfer.mimeType,
          base64: combined.toString('base64'),
        });
      }
      cleanupTransfer(transfer);
      return staged;
    } catch (error) {
      cleanupTransfer(transfer);
      if (error instanceof HostError) {
        return { ok: false, error: { code: error.code, details: error.details } };
      }
      return { ok: false, error: { code: 'APPLICATION_ERROR' } };
    }
  }

  function pullDownloadChunk(deviceId: string, input: Data): Record<string, unknown> {
    pruneExpired();
    const transferId = typeof input.transferId === 'string' ? input.transferId.trim() : '';
    const index = typeof input.index === 'number' && Number.isInteger(input.index) ? input.index : -1;
    const dl = activeDownloads.get(transferId);
    if (!dl || dl.deviceId !== deviceId) throw new HostError('TRANSFER_NOT_FOUND');
    if (index < 0 || index >= dl.totalChunks) throw new HostError('INVALID_CHUNK_INDEX');
    const start = index * dl.chunkSize;
    const slice = dl.data.subarray(start, Math.min(start + dl.chunkSize, dl.bytes));
    dl.updatedAt = now();
    const chunkSha = createHash('sha256').update(slice).digest('hex');
    const done = index === dl.totalChunks - 1;
    if (done) activeDownloads.delete(transferId);
    return {
      transferId,
      index,
      total: dl.totalChunks,
      dataB64: slice.toString('base64'),
      sha256: chunkSha,
      done,
    };
  }

  function cancelTransfer(deviceId: string, input: Data): Record<string, unknown> {
    const transferId = typeof input.transferId === 'string' ? input.transferId.trim() : '';
    const dl = activeDownloads.get(transferId);
    if (dl && dl.deviceId === deviceId) {
      activeDownloads.delete(transferId);
      return { cancelled: true };
    }
    const transfer = active.get(transferId);
    if (!transfer || transfer.deviceId !== deviceId) {
      return { cancelled: false };
    }
    cleanupTransfer(transfer);
    return { cancelled: true };
  }

  function cancelDeviceTransfers(deviceId: string): void {
    for (const transfer of [...active.values()]) {
      if (transfer.deviceId === deviceId) cleanupTransfer(transfer);
    }
    for (const dl of [...activeDownloads.values()]) {
      if (dl.deviceId === deviceId) activeDownloads.delete(dl.transferId);
    }
  }

  function cancelUnauthorizedTransfers(
    deviceId: string,
    predicates: {
      allowUploadOwner: (owner: TransferOwnerRef) => boolean;
      allowDownloadRun: (runId: string) => boolean;
      allowDownloadAttachment?: (owner: ObjectRef) => boolean;
      allowDownloadProject?: (projectId: string) => boolean;
      allowDownloadWorkspaceBot?: (botId: string) => boolean;
    },
  ): number {
    let cancelled = 0;
    for (const transfer of [...active.values()]) {
      if (transfer.deviceId === deviceId && !predicates.allowUploadOwner(transfer.owner)) {
        cleanupTransfer(transfer);
        cancelled++;
      }
    }
    for (const dl of [...activeDownloads.values()]) {
      if (dl.deviceId !== deviceId) continue;
      if (dl.kind === 'attachment') {
        if (dl.owner && predicates.allowDownloadAttachment && !predicates.allowDownloadAttachment(dl.owner)) {
          activeDownloads.delete(dl.transferId);
          cancelled++;
        }
      } else if (dl.kind === 'project_file') {
        if (dl.projectId && predicates.allowDownloadProject && !predicates.allowDownloadProject(dl.projectId)) {
          activeDownloads.delete(dl.transferId);
          cancelled++;
        }
      } else if (dl.kind === 'workspace_file') {
        if (dl.botId && predicates.allowDownloadWorkspaceBot && !predicates.allowDownloadWorkspaceBot(dl.botId)) {
          activeDownloads.delete(dl.transferId);
          cancelled++;
        }
      } else if (dl.runId && !predicates.allowDownloadRun(dl.runId)) {
        activeDownloads.delete(dl.transferId);
        cancelled++;
      }
    }
    return cancelled;
  }

  function activeTransferCount(): number {
    pruneExpired();
    return active.size + activeDownloads.size;
  }

  function close(): void {
    for (const transfer of [...active.values()]) cleanupTransfer(transfer);
    activeDownloads.clear();
  }

  /**
   * Consumes a completed chunked upload directly as raw bytes (e.g. long voice
   * dictation audio >800KB bypassing RPC inline payload limits, M13 P1-1).
   */
  function consumeRawTransferBytes(
    deviceId: string,
    transferIdRaw: string,
    consumeOptions?: { expectedOwner?: TransferOwnerRef },
  ):
    | { ok: true; owner: TransferOwnerRef; name: string; mimeType: string; sha256: string; bytes: Buffer }
    | { ok: false; code: string; details?: Data } {
    pruneExpired();
    const transferId = transferIdRaw.trim();
    const transfer = active.get(transferId);
    if (!transfer || transfer.deviceId !== deviceId) {
      return { ok: false, code: 'TRANSFER_NOT_FOUND' };
    }
    if (
      consumeOptions?.expectedOwner &&
      (transfer.owner.kind !== consumeOptions.expectedOwner.kind ||
        transfer.owner.id !== consumeOptions.expectedOwner.id)
    ) {
      return { ok: false, code: 'TRANSFER_NOT_FOUND' };
    }
    if (transfer.receivedChunks.size !== transfer.totalChunks) {
      return {
        ok: false,
        code: 'TRANSFER_INCOMPLETE',
        details: { received: transfer.receivedChunks.size, total: transfer.totalChunks },
      };
    }
    try {
      const buffers: Buffer[] = [];
      for (let i = 0; i < transfer.totalChunks; i++) {
        if (transfer.stagingDir) {
          buffers.push(readFileSync(join(transfer.stagingDir, `${i}.part`)));
        } else {
          buffers.push(transfer.receivedChunks.get(i)!);
        }
      }
      const combined = Buffer.concat(buffers);
      if (combined.byteLength !== transfer.bytes) {
        cleanupTransfer(transfer);
        return { ok: false, code: 'CHECKSUM_MISMATCH', details: { reason: 'size_mismatch' } };
      }
      const actualHash = createHash('sha256').update(combined).digest('hex');
      if (actualHash !== transfer.sha256) {
        cleanupTransfer(transfer);
        return { ok: false, code: 'CHECKSUM_MISMATCH' };
      }
      const owner = transfer.owner;
      const name = transfer.name;
      const mimeType = transfer.mimeType;
      const sha256 = transfer.sha256;
      cleanupTransfer(transfer);
      return { ok: true, owner, name, mimeType, sha256, bytes: combined };
    } catch {
      cleanupTransfer(transfer);
      return { ok: false, code: 'APPLICATION_ERROR' };
    }
  }

  function registerActiveDownload(params: {
    deviceId: string;
    kind: 'attachment' | 'artifact';
    owner?: ObjectRef;
    runId?: string;
    name: string;
    mimeType: string;
    bytes: Buffer;
    originalBytes: number;
    transcoded: boolean;
    chunkSize: number;
  }): Record<string, unknown> {
    const totalChunks = Math.max(1, Math.ceil(params.bytes.byteLength / params.chunkSize));
    const sha256 = createHash('sha256').update(params.bytes).digest('hex');
    const transferId = randomUUID();
    activeDownloads.set(transferId, {
      transferId,
      deviceId: params.deviceId,
      kind: params.kind,
      ...(params.owner ? { owner: params.owner } : {}),
      ...(params.runId ? { runId: params.runId } : {}),
      name: params.name,
      mimeType: params.mimeType || 'application/octet-stream',
      bytes: params.bytes.byteLength,
      sha256,
      chunkSize: params.chunkSize,
      totalChunks,
      data: params.bytes,
      updatedAt: now(),
    });
    return {
      transferId,
      direction: 'download',
      kind: params.kind,
      name: params.name,
      mimeType: params.mimeType || 'application/octet-stream',
      bytes: params.bytes.byteLength,
      originalBytes: params.originalBytes,
      transcoded: params.transcoded,
      sha256,
      chunkSize: params.chunkSize,
      totalChunks,
    };
  }

  async function initTransferAsync(
    deviceId: string,
    input: Data,
    context?: { principalId?: string; allowVideoVariant?: boolean },
  ): Promise<Record<string, unknown>> {
    const wantPlayableMp4 =
      input.direction === 'download' &&
      input.variant === 'playable_mp4' &&
      context?.allowVideoVariant === true &&
      typeof options.preparePlayableVideo === 'function';
    if (!wantPlayableMp4) {
      return initTransfer(deviceId, input, context);
    }

    pruneExpired();
    const chunkSize =
      typeof input.chunkSize === 'number' && Number.isInteger(input.chunkSize)
        ? Math.min(Math.max(input.chunkSize, 16 * 1024), DEFAULT_REMOTE_CHUNK_SIZE)
        : DEFAULT_REMOTE_CHUNK_SIZE;

    if (input.kind === 'attachment') {
      const attachmentId = typeof input.attachmentId === 'string' ? input.attachmentId.trim() : '';
      if (!attachmentId) throw new HostError('INVALID_INPUT', { field: 'attachmentId' });
      if (!options.readAttachmentBytes) throw new HostError('ATTACHMENT_UNAVAILABLE');
      const owner = input.owner !== undefined ? parseOwner(input.owner) : undefined;
      const loaded = options.readAttachmentBytes(attachmentId, owner);
      if (loaded.bytes.byteLength > 50 * 1024 * 1024) {
        throw new HostError('ATTACHMENT_TOO_LARGE', { maxBytes: 50 * 1024 * 1024 });
      }
      const prepared = await options.preparePlayableVideo!({
        bytes: loaded.bytes,
        name: loaded.name,
        mimeType: loaded.mimeType || 'application/octet-stream',
      });
      return registerActiveDownload({
        deviceId,
        kind: 'attachment',
        owner: loaded.owner,
        name: prepared.name,
        mimeType: prepared.mimeType,
        bytes: prepared.bytes,
        originalBytes: prepared.originalBytes,
        transcoded: prepared.transcoded,
        chunkSize,
      });
    }

    if (input.kind !== 'artifact') throw new HostError('ACTION_UNSUPPORTED');
    const runId = typeof input.runId === 'string' ? input.runId.trim() : '';
    const artifactId = typeof input.artifactId === 'string' ? input.artifactId.trim() : '';
    if (!runId || !artifactId) throw new HostError('INVALID_INPUT');
    if (!options.readArtifactBytes) throw new HostError('ARTIFACT_UNAVAILABLE');
    const loaded = options.readArtifactBytes(runId, artifactId);
    if (loaded.bytes.byteLength > 50 * 1024 * 1024) {
      throw new HostError('ATTACHMENT_TOO_LARGE', { maxBytes: 50 * 1024 * 1024 });
    }
    const prepared = await options.preparePlayableVideo!({
      bytes: loaded.bytes,
      name: loaded.name,
      mimeType: loaded.mimeType ?? 'application/octet-stream',
    });
    return registerActiveDownload({
      deviceId,
      kind: 'artifact',
      runId,
      name: prepared.name,
      mimeType: prepared.mimeType,
      bytes: prepared.bytes,
      originalBytes: prepared.originalBytes,
      transcoded: prepared.transcoded,
      chunkSize,
    });
  }

  function initProjectFileDownload(
    deviceId: string,
    params: {
      projectId: string;
      relPath: string;
      name: string;
      mimeType: string;
      bytes: Buffer;
      maxBytes?: number;
      chunkSize?: number;
    },
  ): Record<string, unknown> {
    pruneExpired();
    const maxBytes = params.maxBytes ?? 30 * 1024 * 1024;
    if (params.bytes.byteLength <= 0) throw new HostError('ATTACHMENT_EMPTY');
    if (params.bytes.byteLength > maxBytes) {
      throw new HostError('FILE_TOO_LARGE', { maxBytes });
    }
    const chunkSize =
      typeof params.chunkSize === 'number' && Number.isInteger(params.chunkSize)
        ? Math.min(Math.max(params.chunkSize, 16 * 1024), DEFAULT_REMOTE_CHUNK_SIZE)
        : DEFAULT_REMOTE_CHUNK_SIZE;
    const totalChunks = Math.max(1, Math.ceil(params.bytes.byteLength / chunkSize));
    const sha256 = createHash('sha256').update(params.bytes).digest('hex');
    const transferId = randomUUID();
    activeDownloads.set(transferId, {
      transferId,
      deviceId,
      kind: 'project_file',
      projectId: params.projectId,
      relPath: params.relPath,
      name: params.name,
      mimeType: params.mimeType || 'application/octet-stream',
      bytes: params.bytes.byteLength,
      sha256,
      chunkSize,
      totalChunks,
      data: params.bytes,
      updatedAt: now(),
    });
    return {
      transferId,
      direction: 'download',
      kind: 'project_file',
      projectId: params.projectId,
      relPath: params.relPath,
      name: params.name,
      mimeType: params.mimeType || 'application/octet-stream',
      bytes: params.bytes.byteLength,
      sha256,
      chunkSize,
      totalChunks,
    };
  }

  async function initWorkspaceFileDownload(
    deviceId: string,
    params: {
      botId: string;
      relPath: string;
      name: string;
      mimeType: string;
      bytes: Buffer;
      maxBytes?: number;
      chunkSize?: number;
      variant?: string;
      allowVideoVariant?: boolean;
    },
  ): Promise<Record<string, unknown>> {
    pruneExpired();
    const maxBytes = params.maxBytes ?? MAX_REMOTE_UPLOAD_BYTES;
    if (params.bytes.byteLength <= 0) throw new HostError('ATTACHMENT_EMPTY');
    if (params.bytes.byteLength > maxBytes) {
      throw new HostError('FILE_TOO_LARGE', { maxBytes });
    }
    const chunkSize =
      typeof params.chunkSize === 'number' && Number.isInteger(params.chunkSize)
        ? Math.min(Math.max(params.chunkSize, 16 * 1024), DEFAULT_REMOTE_CHUNK_SIZE)
        : DEFAULT_REMOTE_CHUNK_SIZE;

    let finalBytes = params.bytes;
    let finalName = params.name;
    let finalMime = params.mimeType || 'application/octet-stream';
    let originalBytes = params.bytes.byteLength;
    let transcoded = false;

    if (
      params.variant === 'playable_mp4' &&
      params.allowVideoVariant === true &&
      typeof options.preparePlayableVideo === 'function'
    ) {
      const prepared = await options.preparePlayableVideo({
        bytes: params.bytes,
        name: params.name,
        mimeType: finalMime,
      });
      finalBytes = prepared.bytes;
      finalName = prepared.name;
      finalMime = prepared.mimeType;
      originalBytes = prepared.originalBytes;
      transcoded = prepared.transcoded;
    }

    const totalChunks = Math.max(1, Math.ceil(finalBytes.byteLength / chunkSize));
    const sha256 = createHash('sha256').update(finalBytes).digest('hex');
    const transferId = randomUUID();
    activeDownloads.set(transferId, {
      transferId,
      deviceId,
      kind: 'workspace_file',
      botId: params.botId,
      relPath: params.relPath,
      name: finalName,
      mimeType: finalMime,
      bytes: finalBytes.byteLength,
      sha256,
      chunkSize,
      totalChunks,
      data: finalBytes,
      updatedAt: now(),
    });
    return {
      transferId,
      direction: 'download',
      kind: 'workspace_file',
      botId: params.botId,
      relPath: params.relPath,
      name: finalName,
      mimeType: finalMime,
      bytes: finalBytes.byteLength,
      originalBytes,
      transcoded,
      sha256,
      chunkSize,
      totalChunks,
    };
  }

  return {
    initTransfer,
    initTransferAsync,
    initProjectFileDownload,
    initWorkspaceFileDownload,
    ingestChunk,
    commitTransfer,
    consumeRawTransferBytes,
    pullDownloadChunk,
    cancelTransfer,
    cancelDeviceTransfers,
    cancelUnauthorizedTransfers,
    activeTransferCount,
    pruneExpired,
    close,
  };
}

export type RemoteTransferManager = ReturnType<typeof createRemoteTransferManager>;
