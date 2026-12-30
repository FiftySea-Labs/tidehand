/**
 * Durable, AES-encrypted offline mutation queue for TideHand Mobile Projects.
 *
 * Follows the exact reliability & security architecture of `durableOutbox.ts`:
 * - Metadata persisted to `encryptedMetaStorage` under `tidehand:project-outbox:v1:<hostId>`.
 * - Binary share attachments copied into OS-persistent `${documentDirectory}th-project-outbox/<hostId>/<entryId>/`
 *   (never relying on OS-evictable `cacheDirectory`).
 * - Security-fenced by `(hostId, principalId, aclVersion)`; cleared completely on host revocation or ACL downgrade.
 * - Crash-safe (`syncing -> checking` on load), re-entrant flush coalescing, deterministic vs transient
 *   error classification, and non-destructive `conflict` handling on `FILE_CONFLICT`.
 */

import { createHostWrites, offlineQueueFull } from '../offlineWrites';
import type { KeyValueStorage } from '@tidehand/remote-protocol';
import { isTransientOutboxError } from '../bots/durableOutbox';
import { NON_CACHEABLE_PROJECT_FILE_ERROR_CODES } from './projectOfflineCache';

export const PROJECT_OUTBOX_KEY_PREFIX = 'tidehand:project-outbox:v1:';
export const PROJECT_OUTBOX_MAX_ENTRIES_PER_HOST = 100;

export type ProjectOfflineMutationKind = 'create_note' | 'append_note' | 'share_drop' | 'edit_file';

export type ProjectOfflineQueueStatus = 'queued_offline' | 'syncing' | 'checking' | 'paused' | 'conflict' | 'failed';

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
  revision?: number;
  pendingContent?: string;
  pendingMutationId?: string;
  // Non-idempotent uploads use explicit checkpoints and never replay on interruption.
  uploadedPaths?: string[];
  template?: { id?: string; kind: 'md' | 'thesis' | 'folder' | 'csv' };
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

export type RecentProjectFile = QueueFence & {
  projectId: string;
  relPath: string;
  sha256?: string;
  updatedAt: number;
  line?: number;
};

export function offlineTarget(entry: ProjectOfflineQueueEntry) {
  return entry.relPath || [entry.parentRelDir, entry.fileName || entry.files?.[0]?.name].filter(Boolean).join('/');
}

export function canRetryProjectWrite(entry: ProjectOfflineQueueEntry) {
  return (
    entry.status === 'failed' &&
    !restricted(entry) &&
    ['BUSY', 'HOST_BUSY', 'RATE_LIMITED', 'STORAGE_ERROR', 'PROJECT_LOCKED', 'SERVICE_UNAVAILABLE'].includes(
      entry.lastErrorCode ?? '',
    )
  );
}

interface PersistedProjectOutbox {
  recent?: RecentProjectFile[];
  disabled?: string[];
  version: 1;
  nextSeq: number;
  entries: ProjectOfflineQueueEntry[];
}

export type ProjectOfflineFlushExecutor = (
  entry: ProjectOfflineQueueEntry,
  checking: boolean,
  checkpoint: (uploadedPaths: string[]) => Promise<void>,
) => Promise<
  | { ok: true; relPath?: string; sha256?: string }
  | { ok: false; checking?: boolean; deferred?: boolean; conflict?: boolean; errorCode?: string; errorMessage?: string }
>;

type QueueFence = Pick<ProjectOfflineQueueEntry, 'hostId' | 'principalId' | 'aclVersion'>;

function belongsToFence(entry: QueueFence, fence: QueueFence) {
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
      // An interrupted request may already have committed on the host.
      const status: ProjectOfflineQueueStatus =
        item.status === 'syncing' || (item.status === 'queued_offline' && item.attempts > 0) ? 'checking' : item.status;
      entries.push({ ...item, status });
    }
    return {
      version: 1,
      recent: Array.isArray(parsed.recent) ? parsed.recent : [],
      disabled: Array.isArray(parsed.disabled) ? parsed.disabled : [],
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
  // Retain a settled version only while an open editor still holds its source row.
  const settled = new WeakMap<
    ProjectOfflineQueueEntry,
    { bucket: PersistedProjectOutbox; relPath: string; sha256: string }
  >();
  function hasSettled(entry: ProjectOfflineQueueEntry) {
    const ack = settled.get(entry);
    return !!ack && ack.bucket === byHost.get(entry.hostId);
  }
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
    if (!snapshot?.entries.length && !snapshot?.recent?.length && !snapshot?.disabled?.length)
      await storage.removeItem(keyForHost(hostId));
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
    allowed?: () => boolean,
  ): Promise<ProjectOfflineQueueEntry> {
    const cleanHost = input.hostId.trim();
    const epoch = clearEpochByHost.get(cleanHost) ?? 0;
    await loadHost(cleanHost);
    return writes.run(cleanHost, async () => {
      const bucket = byHost.get(cleanHost);
      if (!bucket || (allowed && !allowed()) || (clearEpochByHost.get(cleanHost) ?? 0) !== epoch)
        throw new Error('ACCESS_REVOKED');
      const nowMs = nowFn();
      const seq = bucket.nextSeq;
      const entry: ProjectOfflineQueueEntry = {
        ...input,
        hostId: cleanHost,
        id: `pobx-${nowMs.toString(36)}-${seq.toString(36)}`,
        clientMutationId: input.clientMutationId?.trim() || makeMutationId(nowMs, seq),
        seq,
        status: input.template ? 'paused' : 'queued_offline',
        revision: 1,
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
      if (previous) {
        entry.baseSha256 = previous.baseSha256 ?? entry.baseSha256;
        entry.revision = (previous.revision ?? 1) + 1;
        entry.id = previous.id;
      }
      const entries = [...bucket.entries.filter((e) => e !== previous), entry];
      await persist(cleanHost, { ...bucket, nextSeq: seq + 1, entries });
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
      if (
        !remove &&
        (entry.status === 'conflict' || entry.status === 'checking' || (entry.template && entry.status === 'paused'))
      )
        return false;
      const retry: ProjectOfflineQueueEntry = {
        ...entry,
        status:
          entry.attempts > 0 && nowFn() - entry.createdAt >= 30 * 24 * 60 * 60 * 1000 ? 'checking' : 'queued_offline',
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

  function recentKey(fence: QueueFence, projectId: string) {
    return JSON.stringify([fence.principalId, fence.aclVersion, projectId]);
  }
  function listRecent(fence: QueueFence, projectId: string) {
    return (byHost.get(fence.hostId)?.recent ?? []).filter(
      (r) => belongsToFence(r, fence) && r.projectId === projectId,
    );
  }
  function historyEnabled(fence: QueueFence, projectId: string) {
    return !byHost.get(fence.hostId)?.disabled?.includes(recentKey(fence, projectId));
  }
  function remember(bucket: PersistedProjectOutbox, item: RecentProjectFile) {
    if (!historyEnabled(item, item.projectId)) return bucket.recent;
    return [
      item,
      ...(bucket.recent ?? []).filter(
        (r) => !belongsToFence(r, item) || r.projectId !== item.projectId || r.relPath !== item.relPath,
      ),
    ].slice(0, 100);
  }
  async function history(
    fence: QueueFence,
    projectId: string,
    action: { record: Pick<RecentProjectFile, 'relPath' | 'sha256' | 'line'> } | { remove?: string; enabled?: boolean },
    allowed: () => boolean,
  ) {
    const key = fence.hostId;
    await loadHost(key);
    return writes.run(key, async () => {
      const bucket = byHost.get(key);
      if (!bucket || !allowed()) return;
      const next = { ...bucket };
      if ('record' in action) {
        const { relPath, sha256, line } = action.record;
        next.recent = remember(bucket, {
          hostId: key,
          aclVersion: fence.aclVersion,
          principalId: fence.principalId,
          projectId,
          relPath,
          sha256,
          line,
          updatedAt: nowFn(),
        });
      } else {
        next.recent = (bucket.recent ?? []).filter(
          (r) =>
            !belongsToFence(r, fence) ||
            r.projectId !== projectId ||
            Boolean(action.remove && action.remove !== r.relPath),
        );
        if (action.enabled !== undefined) {
          const id = recentKey(fence, projectId);
          next.disabled = (bucket.disabled ?? []).filter((d) => d !== id);
          if (!action.enabled) next.disabled.push(id);
        }
      }
      await persist(key, next);
      if (byHost.get(key) === bucket) {
        Object.assign(bucket, next);
        emit();
      }
    });
  }

  async function revise(
    entry: ProjectOfflineQueueEntry,
    patch: { content?: string; name?: string; pause?: boolean; submitTemplate?: boolean },
    allowed: () => boolean,
  ) {
    const key = entry.hostId;
    return writes.run(key, async () => {
      const bucket = byHost.get(key);
      if (!bucket || !allowed() || restricted(entry)) throw new Error('ACCESS_REVOKED');
      if (!bucket.entries.includes(entry)) {
        const live = bucket.entries.find(
          (e) =>
            e.id === entry.id &&
            e.clientMutationId === entry.clientMutationId &&
            belongsToFence(e, entry) &&
            !restricted(e),
        );
        if (live) entry = live;
        else {
          const synced = settled.get(entry);
          if (
            !synced ||
            synced.bucket !== bucket ||
            !['create_note', 'edit_file'].includes(entry.kind) ||
            patch.content === undefined ||
            patch.name ||
            patch.pause
          )
            throw new Error('WRITE_IN_PROGRESS');
          if (bucket.entries.length >= PROJECT_OUTBOX_MAX_ENTRIES_PER_HOST) throw offlineQueueFull();
          const updatedAt = nowFn();
          const next: ProjectOfflineQueueEntry = {
            ...entry,
            kind: 'edit_file',
            status: 'queued_offline',
            attempts: 0,
            seq: bucket.nextSeq,
            relPath: synced.relPath,
            baseSha256: synced.sha256,
            clientMutationId: makeMutationId(updatedAt, bucket.nextSeq),
            content: patch.content,
            pendingContent: undefined,
            pendingMutationId: undefined,
            revision: (entry.revision ?? 1) + 1,
            updatedAt,
          };
          const updated = { ...bucket, nextSeq: bucket.nextSeq + 1, entries: [...bucket.entries, next] };
          await persist(key, updated);
          if (byHost.get(key) !== bucket) throw new Error('ACCESS_REVOKED');
          settled.delete(entry);
          Object.assign(bucket, updated);
          emit();
          return next;
        }
      }
      const now = nowFn();
      const next = { ...entry, updatedAt: now, revision: (entry.revision ?? 1) + 1 };
      const mutation = makeMutationId(now, entry.seq);
      if (entry.status === 'syncing' || (entry.status === 'checking' && !patch.name)) {
        if (
          patch.content === undefined ||
          !['edit_file', 'create_note'].includes(entry.kind) ||
          patch.name ||
          patch.pause
        )
          throw new Error('WRITE_IN_PROGRESS');
        next.pendingContent = patch.content;
        next.pendingMutationId = mutation;
      } else {
        if (patch.name) {
          if (
            entry.files?.length ||
            entry.template ||
            !patch.name.trim() ||
            /[\\/\0]/.test(patch.name) ||
            /^\.{1,2}$/.test(patch.name.trim())
          )
            throw new Error('INVALID_FILENAME');
          const name = patch.name.trim();
          next.fileName = /\.(md|markdown)$/i.test(name) ? name : name + '.md';
          next.kind = 'create_note';
          if (entry.relPath) next.parentRelDir = entry.relPath.split('/').slice(0, -1).join('/');
          next.relPath = undefined;
          next.baseSha256 = undefined;
        }
        next.content = patch.content ?? entry.pendingContent ?? entry.content;
        next.pendingContent = undefined;
        next.pendingMutationId = undefined;
        next.clientMutationId = mutation;
        next.attempts = 0;
        next.status =
          patch.pause || (entry.template && !patch.submitTemplate)
            ? 'paused'
            : entry.status === 'conflict' && !patch.name
              ? 'conflict'
              : 'queued_offline';
        next.lastError = undefined;
        next.lastErrorCode = undefined;
      }
      await persist(key, { ...bucket, entries: bucket.entries.map((e) => (e === entry ? next : e)) });
      if (byHost.get(key) !== bucket) throw new Error('ACCESS_REVOKED');
      if (entry.status === 'syncing') Object.assign(entry, next);
      else bucket.entries = bucket.entries.map((e) => (e === entry ? next : e));
      emit();
      return next;
    });
  }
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

        const queued = bucket.entries
          .filter((e) => e.status === 'queued_offline' || e.status === 'checking')
          .sort((a, b) => a.seq - b.seq);
        for (const entry of queued) {
          const checking =
            entry.status === 'checking' ||
            (entry.attempts > 0 && nowFn() - entry.createdAt >= 30 * 24 * 60 * 60 * 1000);
          const start = await writes.run(cleanHost, async () => {
            if (
              byHost.get(cleanHost) !== bucket ||
              !bucket.entries.includes(entry) ||
              !['queued_offline', 'checking'].includes(entry.status)
            )
              return false;
            const match = entry.principalId === state.fence.principalId && entry.aclVersion === state.fence.aclVersion;
            const next: ProjectOfflineQueueEntry = match
              ? { ...entry, status: 'syncing', attempts: entry.attempts + 1, updatedAt: nowFn() }
              : { ...entry, status: 'failed', lastErrorCode: 'ACL_FORBIDDEN', updatedAt: nowFn() };
            await persist(cleanHost, { ...bucket, entries: bucket.entries.map((e) => (e === entry ? next : e)) });
            if (byHost.get(cleanHost) !== bucket) return false;
            Object.assign(entry, next);
            emit();
            return match;
          });
          if (!start) continue;
          let outcome: Awaited<ReturnType<ProjectOfflineFlushExecutor>>;
          const checkpoint = (uploadedPaths: string[]) =>
            writes.run(cleanHost, async () => {
              if (byHost.get(cleanHost) !== bucket) throw new Error('ACCESS_REVOKED');
              await persist(cleanHost, {
                ...bucket,
                entries: bucket.entries.map((e) => (e === entry ? { ...entry, uploadedPaths } : e)),
              });
              entry.uploadedPaths = uploadedPaths;
              emit();
            });
          try {
            outcome = await state.executor({ ...entry }, checking, checkpoint);
          } catch (err) {
            outcome = {
              ok: false,
              errorCode: (err as { code?: string })?.code,
              errorMessage: err instanceof Error ? err.message : String(err),
              checking: checking || isTransientOutboxError(err),
            };
          }
          const result = outcome;
          await writes.run(cleanHost, async () => {
            if (byHost.get(cleanHost) !== bucket || !bucket.entries.includes(entry)) return;
            const next = { ...bucket };
            let replacement: ProjectOfflineQueueEntry | undefined;
            const updatedAt = nowFn();
            if (result.ok) {
              const { hostId, aclVersion, principalId, projectId } = entry;
              if (result.relPath)
                next.recent = remember(bucket, {
                  hostId,
                  aclVersion,
                  principalId,
                  projectId,
                  relPath: result.relPath,
                  sha256: result.sha256,
                  updatedAt,
                });
              if (entry.pendingContent !== undefined) {
                replacement = {
                  ...entry,
                  template: undefined,
                  kind: 'edit_file',
                  relPath: result.relPath ?? offlineTarget(entry),
                  baseSha256: result.sha256,
                  content: entry.pendingContent,
                  pendingContent: undefined,
                  pendingMutationId: undefined,
                  clientMutationId: entry.pendingMutationId!,
                  status: result.sha256 && result.relPath ? 'queued_offline' : 'conflict',
                  attempts: 0,
                  updatedAt,
                };
                state.reFlushRequested = true;
              }
            } else {
              const conflict =
                result.conflict || result.errorCode === 'FILE_CONFLICT' || result.errorCode === 'FILE_ALREADY_EXISTS';
              const uncertain =
                result.checking ||
                isTransientOutboxError({ code: result.errorCode, message: result.errorMessage ?? '' });
              replacement = {
                ...entry,
                updatedAt,
                status: result.deferred
                  ? checking
                    ? 'checking'
                    : 'queued_offline'
                  : conflict
                    ? 'conflict'
                    : uncertain
                      ? 'checking'
                      : 'failed',
                attempts: result.deferred ? entry.attempts - 1 : entry.attempts,
                lastErrorCode: result.errorCode,
                lastError: result.errorMessage,
              };
            }
            next.entries = bucket.entries.flatMap((e) => (e !== entry ? [e] : replacement ? [replacement] : []));
            try {
              await persist(cleanHost, next);
            } catch (err) {
              entry.status = 'checking';
              emit();
              throw err;
            }
            if (byHost.get(cleanHost) !== bucket) return;
            if (result.ok && result.relPath && result.sha256 && !replacement)
              settled.set(entry, { bucket, relPath: result.relPath, sha256: result.sha256 });
            Object.assign(bucket, next);
            emit();
            if (result.ok) await Promise.resolve(onCleanupEntryFiles?.(entry)).catch(() => {});
          });
          if (!result.ok && isTransientOutboxError({ code: result.errorCode, message: result.errorMessage ?? '' }))
            break;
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
    history,
    hasSettled,
    historyEnabled,
    listRecent,
    revise,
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
