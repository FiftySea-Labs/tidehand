/**
 * Durable, AES-encrypted offline mutation queue for TideHand Mobile Projects.
 *
 * Follows the exact reliability & security architecture of `durableOutbox.ts`:
 * - Metadata persisted to `encryptedMetaStorage` under `tidehand:project-outbox:v1:<hostId>`.
 * - Binary share attachments copied into OS-persistent `${documentDirectory}th-project-outbox/<hostId>/<entryId>/`
 *   (never relying on OS-evictable `cacheDirectory`).
 * - Security-fenced by `(hostId, principalId, aclVersion)`; cleared completely on host revocation or ACL downgrade.
 * - Crash-safe (`syncing -> queued_offline` on load), re-entrant flush coalescing, deterministic vs transient
 *   error classification, and non-destructive `conflict` handling on `FILE_CONFLICT`.
 */

import { createHostWrites, offlineQueueFull } from '../offlineWrites';
import type { KeyValueStorage } from '@tidehand/remote-protocol';
import { isTransientOutboxError } from '../bots/durableOutbox';
import { NON_CACHEABLE_PROJECT_FILE_ERROR_CODES } from './projectOfflineCache';

export const PROJECT_OUTBOX_KEY_PREFIX = 'tidehand:project-outbox:v1:';
export const PROJECT_OUTBOX_MAX_ENTRIES_PER_HOST = 100;

export type ProjectOfflineMutationKind = 'create_note' | 'append_note' | 'share_drop' | 'edit_file';

export type ProjectOfflineQueueStatus = 'queued_offline' | 'syncing' | 'conflict' | 'failed';

export interface ProjectOfflineStagedFile {
  id: string;
  name: string;
  mimeType: string;
  persistedUri: string;
  bytes?: number;
}

export interface ProjectOfflineQueueEntry {
  id: string;
  clientMutationId: string;
  hostId: string;
  principalId: string;
  aclVersion: number;
  projectId: string;
  projectName?: string;
  seq: number;
  kind: ProjectOfflineMutationKind;
  status: ProjectOfflineQueueStatus;
  createdAt: number;
  updatedAt: number;
  attempts: number;
  lastError?: string;
  lastErrorCode?: string;
  // Payload fields by mutation kind:
  parentRelDir?: string;
  relPath?: string;
  fileName?: string;
  content?: string;
  sectionHeading?: string;
  baseSha256?: string;
  note?: string;
  askLeadBot?: boolean;
  leadBotId?: string;
  /** When true on a `share_drop` audio capture, automatically trigger host transcription after sync. */
  autoTranscribeAfterSync?: boolean;
  files?: ProjectOfflineStagedFile[];
}

interface PersistedProjectOutbox {
  version: 1;
  nextSeq: number;
  entries: ProjectOfflineQueueEntry[];
}

export type ProjectOfflineFlushExecutor = (
  entry: ProjectOfflineQueueEntry,
) => Promise<{ ok: true } | { ok: false; conflict?: boolean; errorCode?: string; errorMessage?: string }>;

type QueueFence = Pick<ProjectOfflineQueueEntry, 'hostId' | 'principalId' | 'aclVersion'>;

function belongsToFence(entry: ProjectOfflineQueueEntry, fence: QueueFence) {
  return (
    entry.hostId === fence.hostId && entry.principalId === fence.principalId && entry.aclVersion === fence.aclVersion
  );
}

function restricted(entry: ProjectOfflineQueueEntry): boolean {
  const code = entry.lastErrorCode;
  return (
    code === 'ACCESS_REVOKED' ||
    (!!code && code !== 'FILE_NOT_FOUND' && NON_CACHEABLE_PROJECT_FILE_ERROR_CODES.has(code))
  );
}

export function isVisibleProjectWrite(entry: ProjectOfflineQueueEntry, fence: QueueFence, projectId: string): boolean {
  return belongsToFence(entry, fence) && entry.projectId === projectId && !restricted(entry);
}

export interface ProjectOfflineQueueOptions {
  storage: KeyValueStorage;
  now?: () => number;
  onCleanupEntryFiles?: (entry: ProjectOfflineQueueEntry) => void | Promise<void>;
  onCleanupHostFiles?: (hostId: string) => void | Promise<void>;
}

function keyForHost(hostId: string): string {
  return `${PROJECT_OUTBOX_KEY_PREFIX}${hostId}`;
}

function makeMutationId(nowMs: number, seq: number): string {
  return `pmut-${nowMs.toString(36)}-${seq.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function parsePersistedOutbox(raw: string | null): PersistedProjectOutbox | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<PersistedProjectOutbox>;
    if (parsed?.version !== 1 || !Array.isArray(parsed.entries)) return null;
    const entries: ProjectOfflineQueueEntry[] = [];
    for (const item of parsed.entries) {
      if (!item || typeof item !== 'object') continue;
      if (typeof item.id !== 'string' || typeof item.hostId !== 'string' || typeof item.projectId !== 'string') {
        continue;
      }
      // Recover cleanly from mid-flush app kill: reset `syncing` back to `queued_offline`.
      const status: ProjectOfflineQueueStatus = item.status === 'syncing' ? 'queued_offline' : item.status;
      entries.push({ ...item, status });
    }
    return {
      version: 1,
      nextSeq:
        typeof parsed.nextSeq === 'number' && parsed.nextSeq > 0 ? Math.floor(parsed.nextSeq) : entries.length + 1,
      entries,
    };
  } catch {
    return null;
  }
}

export function createProjectOfflineQueueStore(options: ProjectOfflineQueueOptions) {
  const { storage, onCleanupEntryFiles, onCleanupHostFiles } = options;
  const nowFn = options.now ?? Date.now;

  const byHost = new Map<string, PersistedProjectOutbox>();
  const loadedHosts = new Set<string>();
  const loads = new Map<string, Promise<ProjectOfflineQueueEntry[]>>();
  const writes = createHostWrites();
  const clearEpochByHost = new Map<string, number>();
  const flushingHosts = new Map<
    string,
    {
      executor: ProjectOfflineFlushExecutor;
      fence: { principalId: string; aclVersion: number };
      reFlushRequested: boolean;
      promise: Promise<void>;
    }
  >();
  const listeners = new Set<() => void>();

  function emit(): void {
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        // Ignore subscriber failures.
      }
    }
  }

  async function persist(hostId: string, snapshot?: PersistedProjectOutbox): Promise<void> {
    if (!snapshot?.entries.length) await storage.removeItem(keyForHost(hostId));
    else await storage.setItem(keyForHost(hostId), JSON.stringify(snapshot));
  }

  function schedulePersist(hostId: string): Promise<void> {
    return writes.run(hostId, () => persist(hostId, byHost.get(hostId)));
  }

  async function loadHost(hostId: string): Promise<ProjectOfflineQueueEntry[]> {
    const key = hostId.trim();
    if (!key) return [];
    if (loadedHosts.has(key)) return listForHost(key);
    const active = loads.get(key);
    if (active) return active;
    const epoch = clearEpochByHost.get(key) ?? 0;
    const load = writes.run(key, async () => {
      const raw = await storage.getItem(keyForHost(key));
      if ((clearEpochByHost.get(key) ?? 0) !== epoch) return [];
      byHost.set(key, parsePersistedOutbox(raw) ?? { version: 1, nextSeq: 1, entries: [] });
      loadedHosts.add(key);
      emit();
      return listForHost(key);
    });
    loads.set(key, load);
    try {
      return await load;
    } finally {
      if (loads.get(key) === load) loads.delete(key);
    }
  }

  async function ensureCapacity(hostId: string): Promise<void> {
    await loadHost(hostId);
    if (listForHost(hostId).length >= PROJECT_OUTBOX_MAX_ENTRIES_PER_HOST) throw offlineQueueFull();
  }

  async function enqueue(
    input: Omit<
      ProjectOfflineQueueEntry,
      'id' | 'clientMutationId' | 'seq' | 'status' | 'createdAt' | 'updatedAt' | 'attempts'
    > & { clientMutationId?: string },
  ): Promise<ProjectOfflineQueueEntry> {
    const cleanHost = input.hostId.trim();
    const epoch = clearEpochByHost.get(cleanHost) ?? 0;
    await loadHost(cleanHost);
    return writes.run(cleanHost, async () => {
      const bucket = byHost.get(cleanHost);
      if (!bucket || (clearEpochByHost.get(cleanHost) ?? 0) !== epoch) throw new Error('ACCESS_REVOKED');
      const nowMs = nowFn();
      const seq = bucket.nextSeq;
      const entry: ProjectOfflineQueueEntry = {
        ...input,
        hostId: cleanHost,
        id: `pobx-${nowMs.toString(36)}-${seq.toString(36)}`,
        clientMutationId: input.clientMutationId?.trim() || makeMutationId(nowMs, seq),
        seq,
        status: 'queued_offline',
        createdAt: nowMs,
        updatedAt: nowMs,
        attempts: 0,
      };
      const previous =
        entry.kind === 'edit_file' && entry.relPath
          ? bucket.entries.find(
              (e) =>
                e.kind === 'edit_file' &&
                e.projectId === entry.projectId &&
                e.relPath === entry.relPath &&
                e.principalId === entry.principalId &&
                e.aclVersion === entry.aclVersion &&
                e.status === 'queued_offline',
            )
          : undefined;
      if (!previous && bucket.entries.length >= PROJECT_OUTBOX_MAX_ENTRIES_PER_HOST) throw offlineQueueFull();
      if (previous) entry.baseSha256 = previous.baseSha256 ?? entry.baseSha256;
      const entries = [...bucket.entries.filter((e) => e !== previous), entry];
      await persist(cleanHost, { version: 1, nextSeq: seq + 1, entries });
      if (byHost.get(cleanHost) !== bucket) throw new Error('ACCESS_REVOKED');
      bucket.nextSeq = seq + 1;
      if (previous) bucket.entries = bucket.entries.filter((e) => e !== previous);
      bucket.entries.push(entry);
      emit();
      return entry;
    });
  }

  function listForHost(hostId: string): ProjectOfflineQueueEntry[] {
    return [...(byHost.get(hostId.trim())?.entries ?? [])];
  }

  function countPendingForHost(hostId: string): number {
    return byHost.get(hostId.trim())?.entries.length ?? 0;
  }

  // The confirmation carries opaque row IDs only. Recheck access and restrict
  // removal to that snapshot so new failures never inherit a previous consent.
  function inaccessibleIds(fence: QueueFence, canManage: (projectId: string) => boolean = () => true): string[] {
    return listForHost(fence.hostId)
      .filter(
        (entry) =>
          belongsToFence(entry, fence) && entry.status === 'failed' && restricted(entry) && canManage(entry.projectId),
      )
      .map((entry) => entry.id);
  }

  async function removeInaccessible(
    fence: QueueFence,
    confirmed: readonly string[],
    canManage: (projectId: string) => boolean,
  ) {
    const key = fence.hostId;
    const ids = new Set(confirmed);
    return writes.run(key, async () => {
      const bucket = byHost.get(key);
      if (!bucket) return 0;
      const eligible = new Set(inaccessibleIds(fence, canManage));
      const removing = new Set(bucket.entries.filter((entry) => ids.has(entry.id) && eligible.has(entry.id)));
      if (!removing.size) return 0;
      const remaining = () => bucket.entries.filter((entry) => !removing.has(entry));
      await persist(key, { ...bucket, entries: remaining() });
      if (byHost.get(key) !== bucket) return 0;
      bucket.entries = remaining();
      emit();
      for (const entry of removing) await Promise.resolve(onCleanupEntryFiles?.(entry)).catch(() => {});
      return removing.size;
    });
  }

  async function updateIdleEntry(
    hostId: string,
    entryId: string,
    remove: boolean,
    allowed?: () => boolean,
  ): Promise<boolean> {
    const key = hostId.trim();
    return writes.run(key, async () => {
      const bucket = byHost.get(key);
      const entry = bucket?.entries.find((e) => e.id === entryId);
      if (!entry || !bucket || entry.status === 'syncing' || restricted(entry) || (allowed && !allowed())) return false;
      const retry: ProjectOfflineQueueEntry = {
        ...entry,
        status: 'queued_offline',
        attempts: 0,
        updatedAt: nowFn(),
        lastError: undefined,
        lastErrorCode: undefined,
      };
      const replace = (entries: ProjectOfflineQueueEntry[]) =>
        remove ? entries.filter((e) => e !== entry) : entries.map((e) => (e === entry ? retry : e));
      await persist(key, { ...bucket, entries: replace(bucket.entries) });
      if (byHost.get(key) !== bucket) return false;
      bucket.entries = replace(bucket.entries);
      emit();
      if (remove) await Promise.resolve(onCleanupEntryFiles?.(entry)).catch(() => {});
      return true;
    });
  }

  const removeEntry = (hostId: string, entryId: string, allowed?: () => boolean) =>
    updateIdleEntry(hostId, entryId, true, allowed);
  const retryEntry = (hostId: string, entryId: string, allowed?: () => boolean) =>
    updateIdleEntry(hostId, entryId, false, allowed);

  async function clearHost(hostId: string): Promise<void> {
    const cleanHost = hostId.trim();
    if (!cleanHost) return;
    clearEpochByHost.set(cleanHost, (clearEpochByHost.get(cleanHost) ?? 0) + 1);
    const existing = byHost.get(cleanHost);
    byHost.delete(cleanHost);
    loadedHosts.delete(cleanHost);
    loads.delete(cleanHost);
    emit();
    await schedulePersist(cleanHost);
    if (existing) {
      for (const e of existing.entries) {
        await Promise.resolve(onCleanupEntryFiles?.(e)).catch(() => {});
      }
    }
    await Promise.resolve(onCleanupHostFiles?.(cleanHost)).catch(() => {});
  }

  async function retainHosts(validHostIds: readonly string[]): Promise<void> {
    const keep = new Set(validHostIds.map((id) => id.trim()).filter(Boolean));
    for (const hostId of [...byHost.keys()]) {
      if (!keep.has(hostId)) {
        await clearHost(hostId);
      }
    }
    if (typeof storage.listKeys === 'function') {
      const keys = await storage.listKeys();
      for (const key of keys) {
        if (!key.startsWith(PROJECT_OUTBOX_KEY_PREFIX)) continue;
        const hostId = key.slice(PROJECT_OUTBOX_KEY_PREFIX.length);
        if (!keep.has(hostId)) {
          await clearHost(hostId);
        }
      }
    }
  }

  async function flushHost(
    hostId: string,
    executor: ProjectOfflineFlushExecutor,
    currentFence?: { principalId: string; aclVersion: number } | null,
  ): Promise<void> {
    const cleanHost = hostId.trim();
    // Fail-closed: never flush queued offline mutations without an authoritative (principalId, aclVersion) fence.
    if (!cleanHost || !currentFence?.principalId) return;
    const active = flushingHosts.get(cleanHost);
    if (active) {
      active.executor = executor;
      active.fence = currentFence;
      active.reFlushRequested = true;
      return active.promise;
    }

    const runner = async (): Promise<void> => {
      const epochAtStart = clearEpochByHost.get(cleanHost) ?? 0;
      if (!loadedHosts.has(cleanHost)) {
        await loadHost(cleanHost);
      }
      if ((clearEpochByHost.get(cleanHost) ?? 0) !== epochAtStart) return;
      while (true) {
        const state = flushingHosts.get(cleanHost);
        if (!state) break;
        state.reFlushRequested = false;
        const loopEpoch = clearEpochByHost.get(cleanHost) ?? 0;

        await writes.settled(cleanHost);
        const bucket = byHost.get(cleanHost);
        if (!bucket || bucket.entries.length === 0) break;

        const queued = bucket.entries.filter((e) => e.status === 'queued_offline').sort((a, b) => a.seq - b.seq);
        if (queued.length === 0) break;

        for (const entry of queued) {
          await writes.settled(cleanHost);
          if (!bucket.entries.includes(entry) || entry.status !== 'queued_offline') continue;
          if ((clearEpochByHost.get(cleanHost) ?? 0) !== loopEpoch) return;
          // Verify security fence matches BOTH current principalId and aclVersion before executing.
          if (entry.principalId !== state.fence.principalId || entry.aclVersion !== state.fence.aclVersion) {
            entry.status = 'failed';
            entry.lastErrorCode = 'ACL_FORBIDDEN';
            entry.lastError = 'Access permissions changed since offline capture.';
            entry.updatedAt = nowFn();
            emit();
            await schedulePersist(cleanHost);
            continue;
          }

          entry.status = 'syncing';
          entry.attempts += 1;
          entry.updatedAt = nowFn();
          emit();
          try {
            await schedulePersist(cleanHost);
          } catch (error) {
            entry.status = 'queued_offline';
            entry.lastErrorCode = 'STORAGE_ERROR';
            emit();
            throw error;
          }

          try {
            if ((clearEpochByHost.get(cleanHost) ?? 0) !== loopEpoch) return;
            const outcome = await state.executor(entry);
            // If host was cleared/unpaired while RPC was in flight, abort immediately without resurrecting wiped state.
            if ((clearEpochByHost.get(cleanHost) ?? 0) !== loopEpoch) return;
            if (outcome.ok) {
              const liveBucket = byHost.get(cleanHost);
              if (liveBucket) {
                const idx = liveBucket.entries.findIndex((e) => e.id === entry.id);
                if (idx >= 0) liveBucket.entries.splice(idx, 1);
              }
              emit();
              await schedulePersist(cleanHost);
              await Promise.resolve(onCleanupEntryFiles?.(entry)).catch(() => {});
              continue;
            }
            if (outcome.conflict || outcome.errorCode === 'FILE_CONFLICT') {
              entry.status = 'conflict';
              entry.lastErrorCode = 'FILE_CONFLICT';
              entry.lastError = outcome.errorMessage ?? 'File changed on host while offline.';
              entry.updatedAt = nowFn();
              emit();
              await schedulePersist(cleanHost);
              continue;
            }
            const errObj = { code: outcome.errorCode, message: outcome.errorMessage ?? '' };
            if (isTransientOutboxError(errObj)) {
              entry.status = 'queued_offline';
              entry.lastErrorCode = outcome.errorCode;
              entry.lastError = outcome.errorMessage;
              entry.updatedAt = nowFn();
              emit();
              await schedulePersist(cleanHost);
              break; // Preserve FIFO order on transport loss.
            }
            entry.status = 'failed';
            entry.lastErrorCode = outcome.errorCode ?? 'FAILED';
            entry.lastError = outcome.errorMessage ?? 'Sync failed.';
            entry.updatedAt = nowFn();
            emit();
            await schedulePersist(cleanHost);
          } catch (err) {
            if ((clearEpochByHost.get(cleanHost) ?? 0) !== loopEpoch) return;
            const code = (err as { code?: string })?.code;
            const message = err instanceof Error ? err.message : String(err);
            if (code === 'FILE_CONFLICT') {
              entry.status = 'conflict';
              entry.lastErrorCode = 'FILE_CONFLICT';
              entry.lastError = message;
              entry.updatedAt = nowFn();
              emit();
              await schedulePersist(cleanHost);
              continue;
            }
            if (isTransientOutboxError(err)) {
              entry.status = 'queued_offline';
              entry.lastErrorCode = code;
              entry.lastError = message;
              entry.updatedAt = nowFn();
              emit();
              await schedulePersist(cleanHost);
              break;
            }
            entry.status = 'failed';
            entry.lastErrorCode = code ?? 'FAILED';
            entry.lastError = message;
            entry.updatedAt = nowFn();
            emit();
            await schedulePersist(cleanHost);
          }
        }

        if ((clearEpochByHost.get(cleanHost) ?? 0) !== loopEpoch) return;
        if (!flushingHosts.get(cleanHost)?.reFlushRequested) {
          break;
        }
      }
    };

    const holder: {
      executor: ProjectOfflineFlushExecutor;
      fence: { principalId: string; aclVersion: number };
      reFlushRequested: boolean;
      promise: Promise<void>;
    } = {
      executor,
      fence: currentFence,
      reFlushRequested: false,
      promise: Promise.resolve(),
    };
    flushingHosts.set(cleanHost, holder);
    holder.promise = runner().finally(() => {
      if (flushingHosts.get(cleanHost) === holder) {
        flushingHosts.delete(cleanHost);
      }
    });
    return holder.promise;
  }

  function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  return {
    loadHost,
    enqueue,
    ensureCapacity,
    listForHost,
    countPendingForHost,
    inaccessibleIds,
    removeInaccessible,
    removeEntry,
    retryEntry,
    clearHost,
    retainHosts,
    flushHost,
    subscribe,
  };
}

export type ProjectOfflineQueueStore = ReturnType<typeof createProjectOfflineQueueStore>;
