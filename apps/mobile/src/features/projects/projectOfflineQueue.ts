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

import type { KeyValueStorage } from '@tidehand/remote-protocol';
import { isTransientOutboxError } from '../bots/durableOutbox';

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
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.entries)) return null;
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
  const persistChains = new Map<string, Promise<void>>();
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

  function schedulePersist(hostId: string): Promise<void> {
    const snapshot = byHost.get(hostId);
    const serialized = snapshot && snapshot.entries.length > 0 ? JSON.stringify(snapshot) : null;
    const prev = persistChains.get(hostId) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(async () => {
        if (serialized === null) {
          await storage.removeItem(keyForHost(hostId));
        } else {
          await storage.setItem(keyForHost(hostId), serialized);
        }
      });
    persistChains.set(hostId, next);
    return next;
  }

  async function loadHost(hostId: string): Promise<ProjectOfflineQueueEntry[]> {
    const cleanHost = hostId.trim();
    if (!cleanHost) return [];
    const epochAtStart = clearEpochByHost.get(cleanHost) ?? 0;
    const raw = await storage.getItem(keyForHost(cleanHost));
    if ((clearEpochByHost.get(cleanHost) ?? 0) !== epochAtStart) {
      return byHost.get(cleanHost)?.entries ?? [];
    }
    const parsed = parsePersistedOutbox(raw) ?? { version: 1 as const, nextSeq: 1, entries: [] };
    byHost.set(cleanHost, parsed);
    loadedHosts.add(cleanHost);
    emit();
    return parsed.entries;
  }

  async function enqueue(
    input: Omit<
      ProjectOfflineQueueEntry,
      'id' | 'clientMutationId' | 'seq' | 'status' | 'createdAt' | 'updatedAt' | 'attempts'
    > & { clientMutationId?: string },
  ): Promise<ProjectOfflineQueueEntry> {
    const cleanHost = input.hostId.trim();
    if (!loadedHosts.has(cleanHost)) {
      await loadHost(cleanHost);
    }
    const nowMs = nowFn();
    const bucket = byHost.get(cleanHost) ?? { version: 1 as const, nextSeq: 1, entries: [] };
    const seq = bucket.nextSeq++;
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

    // Coalesce consecutive offline edits targeting the same file to keep only latest local content.
    if (entry.kind === 'edit_file' && entry.relPath) {
      const prevIdx = bucket.entries.findIndex(
        (e) =>
          e.kind === 'edit_file' &&
          e.projectId === entry.projectId &&
          e.relPath === entry.relPath &&
          (e.status === 'queued_offline' || e.status === 'conflict' || e.status === 'failed'),
      );
      if (prevIdx >= 0) {
        const prev = bucket.entries[prevIdx]!;
        entry.baseSha256 = prev.baseSha256 ?? entry.baseSha256;
        bucket.entries.splice(prevIdx, 1);
      }
    }

    bucket.entries.push(entry);
    while (bucket.entries.length > PROJECT_OUTBOX_MAX_ENTRIES_PER_HOST) {
      const dropped = bucket.entries.shift();
      if (dropped) void Promise.resolve(onCleanupEntryFiles?.(dropped)).catch(() => {});
    }
    byHost.set(cleanHost, bucket);
    loadedHosts.add(cleanHost);
    emit();
    await schedulePersist(cleanHost);
    return entry;
  }

  function listForHost(hostId: string): ProjectOfflineQueueEntry[] {
    return [...(byHost.get(hostId.trim())?.entries ?? [])];
  }

  function countPendingForHost(hostId: string): number {
    return (byHost.get(hostId.trim())?.entries ?? []).filter(
      (e) => e.status === 'queued_offline' || e.status === 'syncing' || e.status === 'conflict',
    ).length;
  }

  async function removeEntry(hostId: string, entryId: string): Promise<boolean> {
    const cleanHost = hostId.trim();
    const bucket = byHost.get(cleanHost);
    if (!bucket) return false;
    const idx = bucket.entries.findIndex((e) => e.id === entryId);
    if (idx < 0) return false;
    const [removed] = bucket.entries.splice(idx, 1);
    emit();
    await schedulePersist(cleanHost);
    if (removed) await Promise.resolve(onCleanupEntryFiles?.(removed)).catch(() => {});
    return true;
  }

  async function retryEntry(hostId: string, entryId: string): Promise<boolean> {
    const cleanHost = hostId.trim();
    const bucket = byHost.get(cleanHost);
    const entry = bucket?.entries.find((e) => e.id === entryId);
    if (!entry) return false;
    entry.status = 'queued_offline';
    entry.attempts = 0;
    entry.lastError = undefined;
    entry.lastErrorCode = undefined;
    entry.updatedAt = nowFn();
    emit();
    await schedulePersist(cleanHost);
    return true;
  }

  async function clearHost(hostId: string): Promise<void> {
    const cleanHost = hostId.trim();
    if (!cleanHost) return;
    clearEpochByHost.set(cleanHost, (clearEpochByHost.get(cleanHost) ?? 0) + 1);
    const existing = byHost.get(cleanHost);
    byHost.delete(cleanHost);
    loadedHosts.add(cleanHost);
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

        const bucket = byHost.get(cleanHost);
        if (!bucket || bucket.entries.length === 0) break;

        const queued = bucket.entries.filter((e) => e.status === 'queued_offline').sort((a, b) => a.seq - b.seq);
        if (queued.length === 0) break;

        for (const entry of queued) {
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
          await schedulePersist(cleanHost);

          try {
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
    listForHost,
    countPendingForHost,
    removeEntry,
    retryEntry,
    clearHost,
    retainHosts,
    flushHost,
    subscribe,
  };
}

export type ProjectOfflineQueueStore = ReturnType<typeof createProjectOfflineQueueStore>;
