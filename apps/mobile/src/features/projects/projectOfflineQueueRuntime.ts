/**
 * Expo FileSystem persistence helpers & shared singleton binding for `projectOfflineQueue`.
 *
 * Persists offline share attachments inside `${documentDirectory}th-project-outbox/<hostId>/<entryId>/`
 * so iOS/Android OS cache purges never lose user captures before host reconnection.
 */

import * as FileSystem from 'expo-file-system';
import type { EffectiveAclView, KeyValueStorage } from '@tidehand/remote-protocol';
import { offlineQueueFull } from '../offlineWrites';
import { useHostSessionStore } from '../../stores/remoteStores';
import { readLocalFileBytes } from '../media/nativeFileIo';
import { saveMobileProjectDraft } from './editor/mobileDraftStore';
import {
  appendRemoteProjectFile,
  createRemoteProjectEntry,
  uploadRemoteProjectFile,
  writeRemoteProjectFile,
  type MobileCapabilitiesCollection,
  type RemoteRpcClient,
} from './projectClient';
import { isProjectAudioExt, transcribeRemoteProjectAudio } from './projectMediaClient';
import { resolveProjectCacheFence } from './projectOfflineCache';
import {
  createProjectOfflineQueueStore,
  type ProjectOfflineQueueEntry,
  type ProjectOfflineQueueStore,
  type ProjectOfflineStagedFile,
} from './projectOfflineQueue';

const PROJECT_OUTBOX_FILES_SUBDIR = 'th-project-outbox/';
const MAX_STAGED_BYTES_PER_ENTRY = 50 * 1024 * 1024;
const MAX_STAGED_BYTES_PER_HOST = 200 * 1024 * 1024;

function sanitizeOutboxSegment(raw: string, label: string): string {
  const clean = raw.trim();
  if (!clean || clean === '.' || clean === '..' || /[/\\\0]/.test(clean) || clean.includes('..')) {
    throw new Error(`Invalid ${label} for offline staging.`);
  }
  return encodeURIComponent(clean);
}

function hostOutboxDir(hostId: string): string | null {
  if (!FileSystem.documentDirectory) return null;
  return `${FileSystem.documentDirectory}${PROJECT_OUTBOX_FILES_SUBDIR}${sanitizeOutboxSegment(hostId, 'hostId')}/`;
}

function entryOutboxDir(hostId: string, entryId: string): string | null {
  const root = hostOutboxDir(hostId);
  if (!root) return null;
  return `${root}${sanitizeOutboxSegment(entryId, 'entryKey')}/`;
}

async function computeDirSizeBytes(dirUri: string): Promise<number> {
  try {
    const info = await FileSystem.getInfoAsync(dirUri);
    if (!info.exists) return 0;
    if (!info.isDirectory) return typeof info.size === 'number' ? info.size : 0;
    const entries = await FileSystem.readDirectoryAsync(dirUri);
    let total = 0;
    for (const name of entries) {
      total += await computeDirSizeBytes(`${dirUri}${name}`);
    }
    return total;
  } catch {
    return 0;
  }
}

/**
 * Copies share-sheet files from OS-evictable `cacheDirectory` into persistent `documentDirectory`.
 * Fails closed (rolling back staged files and throwing) if persistent storage is unavailable,
 * quota is exceeded, or any copy fails, so callers never delete source files without durable copies.
 */
export async function stageOfflineShareFilesToDocumentDir(params: {
  hostId: string;
  entryKey: string;
  files: ReadonlyArray<{ id: string; name: string; mimeType: string; uri: string; size?: number }>;
}): Promise<ProjectOfflineStagedFile[]> {
  if (params.files.length === 0) return [];
  await sharedProjectOfflineQueue?.ensureCapacity(params.hostId);
  const hostRoot = hostOutboxDir(params.hostId);
  const dir = entryOutboxDir(params.hostId, params.entryKey);
  if (!hostRoot || !dir) {
    throw new Error('Persistent document storage is unavailable for offline file staging.');
  }

  let entryBytes = 0;
  for (const file of params.files) {
    let size = typeof file.size === 'number' && Number.isFinite(file.size) ? file.size : 0;
    if (size <= 0) {
      const info = await FileSystem.getInfoAsync(file.uri).catch(() => ({ exists: false }));
      if (info.exists && 'size' in info && typeof info.size === 'number') size = info.size;
    }
    entryBytes += size;
  }
  if (entryBytes > MAX_STAGED_BYTES_PER_ENTRY) {
    throw new Error('Offline capture exceeds the 50 MB per-item limit.');
  }
  const existingHostBytes = await computeDirSizeBytes(hostRoot);
  if (existingHostBytes + entryBytes > MAX_STAGED_BYTES_PER_HOST) {
    throw offlineQueueFull();
  }

  await FileSystem.makeDirectoryAsync(dir, { intermediates: true });
  const staged: ProjectOfflineStagedFile[] = [];
  try {
    for (const file of params.files) {
      const safeName = file.name.replace(/[/\\:*?"<>|\u0000-\u001f]+/g, '-').slice(0, 120) || 'file';
      const target = `${dir}${sanitizeOutboxSegment(file.id, 'fileId')}-${safeName}`;
      await FileSystem.copyAsync({ from: file.uri, to: target });
      staged.push({
        id: file.id,
        name: file.name,
        mimeType: file.mimeType,
        persistedUri: target,
        ...(typeof file.size === 'number' ? { bytes: file.size } : {}),
      });
    }
  } catch (err) {
    await FileSystem.deleteAsync(dir, { idempotent: true }).catch(() => {});
    throw err;
  }
  return staged;
}

export async function rollbackStagedOfflineEntryDir(hostId: string, entryKey: string): Promise<void> {
  try {
    const dir = entryOutboxDir(hostId, entryKey);
    if (dir) await FileSystem.deleteAsync(dir, { idempotent: true }).catch(() => {});
  } catch {
    // Best-effort rollback.
  }
}

export async function cleanupOfflineQueueEntryFiles(entry: ProjectOfflineQueueEntry): Promise<void> {
  if (!entry.files || entry.files.length === 0) return;
  const dirs = new Set<string>();
  for (const f of entry.files) {
    const idx = f.persistedUri.lastIndexOf('/');
    if (idx > 0 && f.persistedUri.includes(PROJECT_OUTBOX_FILES_SUBDIR)) {
      dirs.add(f.persistedUri.slice(0, idx + 1));
    }
  }
  for (const dir of dirs) {
    await FileSystem.deleteAsync(dir, { idempotent: true }).catch(() => {});
  }
}

export async function cleanupOfflineQueueHostFiles(hostId: string): Promise<void> {
  try {
    const dir = hostOutboxDir(hostId);
    if (!dir) return;
    await FileSystem.deleteAsync(dir, { idempotent: true }).catch(() => {});
  } catch {
    // Ignore invalid hostId on cleanup.
  }
}

let sharedProjectOfflineQueue: ProjectOfflineQueueStore | null = null;

export function createMobileProjectOfflineQueue(storage: KeyValueStorage): ProjectOfflineQueueStore {
  sharedProjectOfflineQueue = createProjectOfflineQueueStore({
    storage,
    onCleanupEntryFiles: cleanupOfflineQueueEntryFiles,
    onCleanupHostFiles: cleanupOfflineQueueHostFiles,
  });
  return sharedProjectOfflineQueue;
}

export function getSharedProjectOfflineQueue(): ProjectOfflineQueueStore | null {
  return sharedProjectOfflineQueue;
}

export async function flushProjectOfflineQueueOnConnect(
  storage: KeyValueStorage,
  hostId: string,
  rpc: RemoteRpcClient,
  hostContext?: { effectiveAcl?: EffectiveAclView | null; capabilities?: MobileCapabilitiesCollection },
): Promise<void> {
  const queue = sharedProjectOfflineQueue ?? createMobileProjectOfflineQueue(storage);
  await queue.loadHost(hostId);
  const session = useHostSessionStore.getState();
  // Only fall back to global session store when the reconnecting host IS the active host.
  const isActiveHost = session.activeHost?.hostId === hostId;
  const capabilities: MobileCapabilitiesCollection =
    hostContext?.capabilities ?? (isActiveHost ? (session.hostCapabilities ?? []) : []);
  const effectiveAcl: EffectiveAclView | null =
    hostContext?.effectiveAcl !== undefined
      ? hostContext.effectiveAcl
      : isActiveHost
        ? (session.effectiveAcl ?? null)
        : null;
  const currentFence = resolveProjectCacheFence(hostId, effectiveAcl);
  if (!currentFence) return;
  await queue.flushHost(
    hostId,
    async (entry) => {
      if (entry.kind === 'create_note' && entry.fileName) {
        await createRemoteProjectEntry(rpc, capabilities, {
          projectId: entry.projectId,
          parentRelDir: entry.parentRelDir,
          name: entry.fileName,
          kind: 'md',
          initialContent: entry.content ?? '',
        });
        return { ok: true };
      }
      if (entry.kind === 'append_note' && entry.relPath && entry.content) {
        await appendRemoteProjectFile(rpc, capabilities, {
          projectId: entry.projectId,
          relPath: entry.relPath,
          content: entry.content,
          sectionHeading: entry.sectionHeading,
          createIfMissing: true,
          clientMutationId: entry.clientMutationId,
        });
        return { ok: true };
      }
      if (entry.kind === 'edit_file' && entry.relPath && typeof entry.content === 'string') {
        try {
          await writeRemoteProjectFile(rpc, capabilities, {
            projectId: entry.projectId,
            relPath: entry.relPath,
            content: entry.content,
            expectedSha256: entry.baseSha256,
            autoTouchFrontmatter: /\.(md|markdown)$/i.test(entry.relPath),
          });
          return { ok: true };
        } catch (err) {
          const code = (err as { code?: string })?.code;
          if (code === 'FILE_CONFLICT') {
            void saveMobileProjectDraft({
              hostId: entry.hostId,
              projectId: entry.projectId,
              relPath: entry.relPath,
              draft: entry.content,
              baseSha256: entry.baseSha256 ?? '',
            }).catch(() => {});
            return { ok: false, conflict: true, errorCode: 'FILE_CONFLICT' };
          }
          throw err;
        }
      }
      if (entry.kind === 'share_drop') {
        const files = entry.files ?? [];
        if (files.length === 0 && entry.fileName) {
          const created = await createRemoteProjectEntry(rpc, capabilities, {
            projectId: entry.projectId,
            parentRelDir: entry.parentRelDir,
            name: entry.fileName,
            kind: 'md',
            initialContent: entry.content ?? '',
          });
          if (entry.askLeadBot && entry.leadBotId && created?.relPath) {
            try {
              const conv = await rpc.invoke<{ id?: string; session?: { id?: string } }>('conversations.create', {
                botId: entry.leadBotId,
                projectId: entry.projectId,
              });
              const sessionId = conv?.session?.id ?? conv?.id;
              if (sessionId) {
                const prompt = entry.note
                  ? `Saved \`${created.relPath}\` into this project.\n\nNote: ${entry.note}\n\nPlease review and summarize it.`
                  : `Saved \`${created.relPath}\` into this project. Please review and summarize its key takeaways.`;
                await rpc.invoke('conversations.send', {
                  botId: entry.leadBotId,
                  sessionId,
                  text: prompt,
                  contextRefs: [
                    { kind: 'file', id: created.relPath, label: created.relPath.split('/').pop() ?? created.relPath },
                  ],
                });
              }
            } catch {
              // File is already saved; best-effort Lead BOT follow-up.
            }
          }
          return { ok: true };
        }
        for (let i = 0; i < files.length; i++) {
          const f = files[i]!;
          const bytes = await readLocalFileBytes(f.persistedUri);
          const isLast = i === files.length - 1;
          const uploaded = await uploadRemoteProjectFile(rpc, capabilities, {
            projectId: entry.projectId,
            name: f.name,
            mimeType: f.mimeType,
            bytes,
            targetRelDir: entry.parentRelDir,
            autoTriggerLeadBot: isLast && Boolean(entry.askLeadBot),
            note: isLast ? entry.note : undefined,
          });
          if (entry.autoTranscribeAfterSync && uploaded?.relPath) {
            const dotIdx = uploaded.relPath.lastIndexOf('.');
            const ext = dotIdx >= 0 ? uploaded.relPath.slice(dotIdx).toLowerCase() : '';
            if (isProjectAudioExt(ext)) {
              void transcribeRemoteProjectAudio(rpc, capabilities, {
                projectId: entry.projectId,
                relPath: uploaded.relPath,
              }).catch(() => {
                // Recording is already committed on the host; run auto-transcribe asynchronously
                // so long transcription never stalls subsequent queued offline notes.
              });
            }
          }
        }
        return { ok: true };
      }
      return { ok: false, errorCode: 'INVALID_INPUT', errorMessage: 'Unknown offline queue mutation kind.' };
    },
    currentFence,
  );
}
