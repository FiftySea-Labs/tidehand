import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { resolveUserMessagePlainDisplayText } from '@tidehand/remote-protocol';
import type { EmbeddingSettingsRecord } from '../../shared/embeddings';
import { HostError, type Handlers, type Store } from '../../shared/host';
import { PROJECT_METADATA_DIR, type ProjectFileIndexRecord, type ProjectRecord } from '../../shared/projects';
import { STORE_TABLES } from '../../shared/store-tables';
import {
  computeEmbeddingModelFingerprint,
  createEmbeddingSettingsHandlers,
  EMBEDDING_QUERY_TIMEOUT_MS,
  EMBEDDING_SETTINGS_ID,
  EmbeddingRequestError,
  readEmbeddingSettings,
  requestEmbeddingsBatch,
  resolveEmbeddingTarget,
  type ResolvedEmbeddingTarget,
} from '../models/embeddings';
import type { OAuthService } from '../models/oauth';
import type { Secrets } from '../models/types';
import { isProjectPrivacyIsolated, isSessionInPrivacyIsolatedProject } from '../policy/project-privacy';
import { redactInlineSecrets } from '../policy/redact';
import {
  isSensitiveCredentialPath,
  isSensitivePath,
  isSensitiveWorkspacePath,
  isZeroFloorProtectedPath,
} from '../policy/sensitive-paths';
import {
  getVectorBackendForStore,
  MAX_SNIPPET_PREVIEW_CHARS,
  type VectorEntityKind,
  type VectorUpsertInput,
} from '../storage/vector-store';
import { redactSecretTokens, type Message, type Session } from './bots/types';
import { isMemoryEffectiveForPrompt, localDateString, normalizeMemoryRecord, type Memory } from './memory-model';
import type { SecretRedactionRegistry } from './vault-redaction-registry';

export const SEMANTIC_CHUNK_TARGET_CHARS = 1_400;
export const SEMANTIC_CHUNK_OVERLAP_CHARS = 160;
export const SEMANTIC_MAX_CHUNKS_PER_FILE = 128;
export const SEMANTIC_DEFAULT_DEBOUNCE_MS = 1_500;
export const SEMANTIC_MAX_BATCH_ITEMS = 32;
export const SEMANTIC_MAX_BATCH_CHARS = 48 * 1024;
const MAX_RETRY_ATTEMPTS = 3;
const MAX_ITEM_RETRIES = 3;
const BASE_BACKOFF_MS = 1_000;
const MAX_TRANSIENT_BACKOFF_MS = 30_000;
const YIELD_EVERY_DIRTY_ITEMS = 25;

const PEM_BLOCK_RE = /-----BEGIN [A-Z0-9 ]{2,48}-----[\s\S]{0,20000}?-----END [A-Z0-9 ]{2,48}-----/g;
const TRUNCATED_PEM_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*/g;
const AWS_ACCESS_KEY_RE = /\bAKIA[0-9A-Z]{16}\b/g;

export interface SemanticTextChunk {
  chunkIndex: number;
  startLine: number;
  endLine: number;
  text: string;
}

export interface SemanticQueryEmbedding {
  vector: Float32Array;
  dims: number;
  modelFingerprint: string;
  isLoopback: boolean;
}

interface DirtyQueueItem {
  entityKind: VectorEntityKind;
  ownerId: string;
  entityId: string;
}

interface PendingEmbedWork {
  dirtyKey: string;
  dirtyItem: DirtyQueueItem;
  entityKind: VectorEntityKind;
  ownerId: string;
  entityId: string;
  chunkIndex: number;
  sessionId?: string;
  startLine?: number;
  endLine?: number;
  snippetPreview: string;
  scrubbedText: string;
  contentSha256: string;
  updatedAt: number;
}

export function hasBlockedSemanticSegment(relPath: string): boolean {
  return relPath
    .split('/')
    .filter(Boolean)
    .some((seg) => {
      const lower = seg.toLowerCase();
      return lower === PROJECT_METADATA_DIR || lower === '.git' || seg.startsWith('.');
    });
}

/**
 * Scrubs all known secret credentials, Bearer tokens, AWS keys, PEM private key blocks,
 * and registered Vault/MCP secrets before hashing, preview storage, or transmission
 * to any embedding provider.
 */
export function scrubTextForEmbedding(
  raw: string,
  redactionRegistry?: Pick<SecretRedactionRegistry, 'maskText'>,
): string {
  if (!raw) return '';
  let out = raw
    .replace(PEM_BLOCK_RE, '[redacted]')
    .replace(TRUNCATED_PEM_RE, '[redacted]')
    .replace(AWS_ACCESS_KEY_RE, '[redacted]');
  out = redactSecretTokens(redactInlineSecrets(out, '[redacted]'));
  if (redactionRegistry) {
    out = redactionRegistry.maskText(out);
  }
  return out;
}

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function buildSnippetPreview(scrubbedText: string): string {
  const flat = scrubbedText.replace(/\s+/g, ' ').trim();
  return flat.length > MAX_SNIPPET_PREVIEW_CHARS ? `${flat.slice(0, MAX_SNIPPET_PREVIEW_CHARS - 1)}…` : flat;
}

/**
 * Splits a text body into ~1,400-char chunks with ~160-char line-preserving overlap
 * and exact 1-indexed `startLine` / `endLine` provenance.
 */
export function chunkTextForEmbedding(
  body: string,
  baseStartLine = 1,
  options: {
    targetChars?: number;
    overlapChars?: number;
    maxChunks?: number;
  } = {},
): SemanticTextChunk[] {
  const targetChars = Math.max(200, options.targetChars ?? SEMANTIC_CHUNK_TARGET_CHARS);
  const overlapChars = Math.max(
    0,
    Math.min(Math.floor(targetChars / 2), options.overlapChars ?? SEMANTIC_CHUNK_OVERLAP_CHARS),
  );
  const maxChunks = Math.max(1, options.maxChunks ?? SEMANTIC_MAX_CHUNKS_PER_FILE);
  const originLine = Math.max(1, Math.floor(baseStartLine));

  if (!body?.trim()) return [];

  const rawLines = body.split('\n');
  const chunks: SemanticTextChunk[] = [];
  let lineIdx = 0;

  while (lineIdx < rawLines.length && chunks.length < maxChunks) {
    const startIdx = lineIdx;
    let charCount = 0;
    const picked: string[] = [];

    while (lineIdx < rawLines.length) {
      const line = rawLines[lineIdx]!;
      const addLen = line.length + (picked.length > 0 ? 1 : 0);
      if (picked.length > 0 && charCount + addLen > targetChars) {
        break;
      }
      if (picked.length === 0 && line.length > targetChars * 2) {
        // Long single-line file (e.g. minified JSON/prose): slice cleanly on char boundaries.
        let offset = 0;
        while (offset < line.length && chunks.length < maxChunks) {
          const piece = line.slice(offset, offset + targetChars).trim();
          if (piece) {
            chunks.push({
              chunkIndex: chunks.length,
              startLine: originLine + startIdx,
              endLine: originLine + startIdx,
              text: piece,
            });
          }
          if (offset + targetChars >= line.length) break;
          offset += Math.max(1, targetChars - overlapChars);
        }
        lineIdx += 1;
        picked.length = 0;
        break;
      }
      picked.push(line);
      charCount += addLen;
      lineIdx += 1;
    }

    if (picked.length > 0) {
      const text = picked.join('\n').trim();
      if (text) {
        chunks.push({
          chunkIndex: chunks.length,
          startLine: originLine + startIdx,
          endLine: originLine + lineIdx - 1,
          text,
        });
      }
      if (lineIdx >= rawLines.length) break;

      // Rewind by overlap lines while guaranteeing forward progress.
      if (overlapChars > 0) {
        let overlapAccum = 0;
        let backIdx = lineIdx - 1;
        while (backIdx > startIdx && overlapAccum < overlapChars) {
          overlapAccum += (rawLines[backIdx]?.length ?? 0) + 1;
          backIdx -= 1;
        }
        const nextStart = backIdx + 1;
        if (nextStart > startIdx && nextStart < lineIdx) {
          lineIdx = nextStart;
        }
      }
    }
  }

  return chunks;
}

/**
 * Fence 8 (`privacyIsolated` outbound cloud guard):
 * Blocks sending content or queries belonging to a `privacyIsolated` project (or its sessions)
 * to any non-loopback embedding endpoint unless explicitly opted in on that project by the host owner.
 */
export function isCloudEmbeddingBlockedForProject(
  store: Store,
  projectId: string | undefined,
  target: Pick<ResolvedEmbeddingTarget, 'isLoopback'>,
): boolean {
  if (!projectId) return false;
  if (target.isLoopback) return false;
  if (!isProjectPrivacyIsolated(store, projectId)) return false;
  const project = store.get<ProjectRecord>(STORE_TABLES.projects, projectId);
  if (project?.allowCloudEmbeddingsOnIsolated === true) return false;
  return true;
}

export function isCloudEmbeddingBlockedForSession(
  store: Store,
  session: { projectId?: string; privacyIsolated?: boolean } | undefined,
  target: Pick<ResolvedEmbeddingTarget, 'isLoopback'>,
): boolean {
  if (!session || target.isLoopback) return false;
  if (session.privacyIsolated === true) {
    if (!session.projectId) return true;
    const project = store.get<ProjectRecord>(STORE_TABLES.projects, session.projectId);
    return project?.allowCloudEmbeddingsOnIsolated !== true;
  }
  if (!session.projectId) return false;
  if (!isSessionInPrivacyIsolatedProject(store, session)) return false;
  return isCloudEmbeddingBlockedForProject(store, session.projectId, target);
}

/**
 * Fence 8 memory guard: blocks non-loopback cloud embedding of any memory whose
 * `sourceRefs` reference a session or message belonging to a `privacyIsolated` project.
 */
export function isCloudEmbeddingBlockedForMemory(
  store: Store,
  mem: Pick<Memory, 'sourceRefs'>,
  target: Pick<ResolvedEmbeddingTarget, 'isLoopback'>,
): boolean {
  if (target.isLoopback) return false;
  if (!Array.isArray(mem.sourceRefs) || mem.sourceRefs.length === 0) return false;
  for (const ref of mem.sourceRefs) {
    if (typeof ref !== 'string' || !ref) continue;
    const sess = store.get<Session>(STORE_TABLES.bot_sessions, ref);
    if (sess && isCloudEmbeddingBlockedForSession(store, sess, target)) return true;
    const msg = store.get<Message>(STORE_TABLES.messages, ref);
    if (msg?.sessionId) {
      const msgSess = store.get<Session>(STORE_TABLES.bot_sessions, msg.sessionId);
      if (msgSess && isCloudEmbeddingBlockedForSession(store, msgSess, target)) return true;
    }
  }
  return false;
}

function readProjectFileFtsBody(
  store: Store,
  projectId: string,
  relPath: string,
): { body: string; startLine: number; title: string; frontmatterText: string } | null {
  const db = (store as Store & { db?: DatabaseSync }).db;
  if (db) {
    try {
      const rows = db
        .prepare(
          `SELECT start_line, title, frontmatter_text, body
           FROM project_file_chunks_fts
           WHERE project_id = ? AND rel_path = ?
           ORDER BY chunk_index ASC`,
        )
        .all(projectId, relPath) as Array<{
        start_line?: number;
        title?: string;
        frontmatter_text?: string;
        body?: string;
      }>;
      if (rows.length > 0) {
        const startLine = Math.max(1, Number(rows[0]?.start_line ?? 1));
        const title = String(rows[0]?.title ?? '');
        const frontmatterText = String(rows[0]?.frontmatter_text ?? '');
        const body = rows.map((r) => String(r.body ?? '')).join('\n');
        return { body, startLine, title, frontmatterText };
      }
    } catch {
      // Fallback to project_file_index record below.
    }
  }
  const rec = store.get<ProjectFileIndexRecord>(STORE_TABLES.project_file_index, `${projectId}:${relPath}`);
  if (!rec) return null;
  return {
    body: rec.bodyText ?? '',
    startLine: 1,
    title: rec.title ?? rec.name ?? relPath,
    frontmatterText: rec.frontmatterTokens ?? '',
  };
}

function isProjectFileSensitiveForEmbedding(project: ProjectRecord, relPath: string, dataRoot?: string): boolean {
  if (!relPath || hasBlockedSemanticSegment(relPath) || isSensitiveWorkspacePath(relPath)) return true;
  const absCandidate = join(project.rootPath, relPath);
  if (
    isSensitiveCredentialPath(absCandidate) ||
    isSensitivePath(absCandidate, dataRoot) ||
    isZeroFloorProtectedPath(absCandidate, dataRoot)
  ) {
    return true;
  }
  return false;
}

function isClosedDbError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /database is not open|database is closed|SQLITE_MISUSE|cannot use a closed/i.test(msg);
}

function isNonRetryableEmbeddingError(err: unknown): boolean {
  if (err instanceof HostError) return true;
  if (err instanceof EmbeddingRequestError) {
    if (err.options.retryable === false) return true;
    if (
      err.code === 'EMBEDDING_HTTP_ERROR' &&
      typeof err.options.status === 'number' &&
      err.options.status >= 400 &&
      err.options.status < 500 &&
      err.options.status !== 408 &&
      err.options.status !== 429
    ) {
      return true;
    }
    if (
      err.code === 'EMBEDDING_INVALID_ENDPOINT' ||
      err.code === 'EMBEDDING_INVALID_MODEL_ID' ||
      err.code === 'EMBEDDING_RESPONSE_TOO_LARGE' ||
      err.code === 'EMBEDDING_DIM_MISMATCH' ||
      err.code === 'EMBEDDING_INVALID_RESPONSE'
    ) {
      return true;
    }
  }
  return false;
}

function yieldImmediate(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export interface CreateSemanticIndexerOptions {
  store: Store;
  secrets: Secrets;
  oauth?: OAuthService;
  redactionRegistry?: Pick<SecretRedactionRegistry, 'maskText'>;
  dataRoot?: string;
  fetchImpl?: typeof fetch;
  debounceMs?: number;
  queryTimeoutMs?: number;
  retryBackoffBaseMs?: number;
  now?: () => number;
}

/**
 * Background asynchronous semantic indexing pipeline and query embedding service.
 * - Never performs network I/O inside `store.transaction(...)`; uses `store.afterCommit(...)`.
 * - Enforces Fence 8 (`privacyIsolated` zero outbound cloud calls), sensitive path skipping,
 *   and pre-hash secret scrubbing on every chunk and query.
 */
export function createSemanticIndexer(options: CreateSemanticIndexerOptions) {
  const { store, secrets, oauth, redactionRegistry, dataRoot, fetchImpl } = options;
  const debounceMs = Math.max(5, options.debounceMs ?? SEMANTIC_DEFAULT_DEBOUNCE_MS);
  const queryTimeoutMs = Math.max(10, options.queryTimeoutMs ?? EMBEDDING_QUERY_TIMEOUT_MS);
  const retryBackoffBaseMs = Math.max(1, options.retryBackoffBaseMs ?? BASE_BACKOFF_MS);
  const nowFn = options.now ?? Date.now;

  const dirtyQueue = new Map<string, DirtyQueueItem>();
  const itemRetries = new Map<string, number>();
  const shutdownController = new AbortController();
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  let flushPromise: Promise<void> | undefined;
  let closed = false;
  let circuitBroken = false;
  let pendingFingerprintCleanup = false;
  let consecutiveTransientFailures = 0;
  let indexing = false;
  let lastError: string | undefined;
  let lastIndexedAt: number | undefined;

  function queueKey(item: DirtyQueueItem): string {
    return `${item.entityKind}\u0000${item.ownerId}\u0000${item.entityId}`;
  }

  function scheduleFlush(delayOverrideMs?: number): void {
    if (closed || circuitBroken) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    const delay = delayOverrideMs ?? debounceMs;
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined;
      void triggerFlush();
    }, delay);
    debounceTimer.unref?.();
  }

  function enqueueInternal(item: DirtyQueueItem): void {
    if (closed) return;
    const settings = readEmbeddingSettings(store);
    if (!settings.enabled || settings.mode === 'disabled' || !settings.modelId.trim()) return;
    const commit = () => {
      if (closed) return;
      dirtyQueue.set(queueKey(item), item);
      scheduleFlush();
    };
    if (store.afterCommit) {
      store.afterCommit(commit);
    } else {
      commit();
    }
  }

  function enqueueProjectFile(projectId: string, relPath: string): void {
    if (!projectId || !relPath) return;
    enqueueInternal({ entityKind: 'project_chunk', ownerId: projectId, entityId: relPath });
  }

  function enqueueProjectFull(projectId: string): void {
    if (!projectId || closed) return;
    const settings = readEmbeddingSettings(store);
    if (!settings.enabled || settings.mode === 'disabled' || !settings.modelId.trim()) return;
    const commit = () => {
      if (closed) return;
      for (const rec of store.list<ProjectFileIndexRecord>(STORE_TABLES.project_file_index)) {
        if (rec.projectId === projectId) {
          const item: DirtyQueueItem = { entityKind: 'project_chunk', ownerId: projectId, entityId: rec.relPath };
          dirtyQueue.set(queueKey(item), item);
        }
      }
      scheduleFlush();
    };
    if (store.afterCommit) {
      store.afterCommit(commit);
    } else {
      commit();
    }
  }

  function enqueueMemory(botId: string, memoryId: string): void {
    if (!botId || !memoryId) return;
    enqueueInternal({ entityKind: 'memory', ownerId: botId, entityId: memoryId });
  }

  function enqueueMessage(botId: string, messageId: string): void {
    if (!botId || !messageId) return;
    enqueueInternal({ entityKind: 'message', ownerId: botId, entityId: messageId });
  }

  function onSettingsChanged(): void {
    if (closed) return;
    circuitBroken = false;
    consecutiveTransientFailures = 0;
    lastError = undefined;
    itemRetries.clear();
    if (dirtyQueue.size > 0 && isEnabledSync()) {
      scheduleFlush();
    }
  }

  function onIndexCleared(): void {
    dirtyQueue.clear();
    itemRetries.clear();
    pendingFingerprintCleanup = false;
    consecutiveTransientFailures = 0;
    lastError = undefined;
  }

  function rebuildAll(): void {
    if (closed) return;
    circuitBroken = false;
    consecutiveTransientFailures = 0;
    lastError = undefined;
    itemRetries.clear();
    const settings = readEmbeddingSettings(store);
    if (!settings.enabled || settings.mode === 'disabled' || !settings.modelId.trim()) return;
    pendingFingerprintCleanup = true;

    const activeProjectIds = new Set(
      store
        .list<ProjectRecord>(STORE_TABLES.projects)
        .filter((project) => !project.archived)
        .map((project) => project.id),
    );
    for (const rec of store.list<ProjectFileIndexRecord>(STORE_TABLES.project_file_index)) {
      if (activeProjectIds.has(rec.projectId)) {
        const item: DirtyQueueItem = { entityKind: 'project_chunk', ownerId: rec.projectId, entityId: rec.relPath };
        dirtyQueue.set(queueKey(item), item);
      }
    }

    const today = localDateString(nowFn());
    for (const rawMem of store.list<Memory>(STORE_TABLES.memories)) {
      const mem = normalizeMemoryRecord(rawMem);
      if (!isMemoryEffectiveForPrompt(mem, today)) continue;
      dirtyQueue.set(queueKey({ entityKind: 'memory', ownerId: mem.botId, entityId: mem.id }), {
        entityKind: 'memory',
        ownerId: mem.botId,
        entityId: mem.id,
      });
    }

    const activeSessions = new Set(
      store
        .list<Session>(STORE_TABLES.bot_sessions)
        .filter((s) => !s.archived)
        .map((s) => s.id),
    );
    for (const msg of store.list<Message>(STORE_TABLES.messages)) {
      if (msg.kind === 'compaction' || msg.role === 'system' || !activeSessions.has(msg.sessionId)) continue;
      dirtyQueue.set(queueKey({ entityKind: 'message', ownerId: msg.botId, entityId: msg.id }), {
        entityKind: 'message',
        ownerId: msg.botId,
        entityId: msg.id,
      });
    }

    scheduleFlush();
  }

  async function sleepWithAbort(ms: number): Promise<boolean> {
    if (closed || shutdownController.signal.aborted) return false;
    return await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        shutdownController.signal.removeEventListener('abort', onAbort);
        resolve(!closed);
      }, ms);
      timer.unref?.();
      const onAbort = () => {
        clearTimeout(timer);
        resolve(false);
      };
      shutdownController.signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  async function requestBatchWithBackoff(target: ResolvedEmbeddingTarget, texts: readonly string[]) {
    let attempt = 0;
    while (true) {
      try {
        return await requestEmbeddingsBatch(target, texts, {
          signal: shutdownController.signal,
          fetchImpl,
        });
      } catch (err) {
        attempt += 1;
        const retryable = err instanceof EmbeddingRequestError && err.options.retryable === true;
        if (!retryable || attempt >= MAX_RETRY_ATTEMPTS || closed || shutdownController.signal.aborted) {
          throw err;
        }
        const retryAfter = err instanceof EmbeddingRequestError ? err.options.retryAfterMs : undefined;
        const delayMs = retryAfter ?? retryBackoffBaseMs * 2 ** (attempt - 1);
        const ok = await sleepWithAbort(delayMs);
        if (!ok) {
          throw new EmbeddingRequestError('EMBEDDING_ABORTED', 'Semantic indexer closed during backoff.', {
            retryable: false,
          });
        }
      }
    }
  }

  function buildWorkItemsForDirty(
    dirtyKey: string,
    item: DirtyQueueItem,
    target: ResolvedEmbeddingTarget,
    activeFingerprint: string | undefined,
  ): PendingEmbedWork[] {
    const backend = getVectorBackendForStore(store);
    if (!backend) return [];
    const now = nowFn();

    if (item.entityKind === 'project_chunk') {
      const project = store.get<ProjectRecord>(STORE_TABLES.projects, item.ownerId);
      if (!project || project.archived) {
        backend.deleteByEntity('project_chunk', item.ownerId, item.entityId);
        return [];
      }
      // Fence 8: strictly block outbound cloud embeddings for privacyIsolated projects.
      if (isCloudEmbeddingBlockedForProject(store, project.id, target)) {
        return [];
      }
      if (isProjectFileSensitiveForEmbedding(project, item.entityId, dataRoot)) {
        backend.deleteByEntity('project_chunk', item.ownerId, item.entityId);
        return [];
      }
      const ftsData = readProjectFileFtsBody(store, item.ownerId, item.entityId);
      if (!ftsData) {
        backend.deleteByEntity('project_chunk', item.ownerId, item.entityId);
        return [];
      }
      const headerPrefix = [ftsData.title, ftsData.frontmatterText].filter(Boolean).join('\n').trim();
      const rawChunks = chunkTextForEmbedding(ftsData.body, ftsData.startLine);
      if (rawChunks.length === 0 && headerPrefix) {
        rawChunks.push({ chunkIndex: 0, startLine: ftsData.startLine, endLine: ftsData.startLine, text: headerPrefix });
      }
      if (rawChunks.length === 0) {
        backend.deleteByEntity('project_chunk', item.ownerId, item.entityId);
        return [];
      }

      const existingHashes = activeFingerprint
        ? backend.getExistingHashes('project_chunk', item.ownerId, item.entityId, activeFingerprint)
        : new Map<number, string>();
      if (activeFingerprint) {
        backend.deleteStaleChunks('project_chunk', item.ownerId, item.entityId, activeFingerprint, rawChunks.length);
      }

      const out: PendingEmbedWork[] = [];
      for (const chunk of rawChunks) {
        const combined = chunk.chunkIndex === 0 && headerPrefix ? `${headerPrefix}\n\n${chunk.text}` : chunk.text;
        const scrubbed = scrubTextForEmbedding(combined, redactionRegistry).trim();
        if (!scrubbed) continue;
        const hash = sha256Text(scrubbed);
        if (existingHashes.get(chunk.chunkIndex) === hash) continue;
        out.push({
          dirtyKey,
          dirtyItem: item,
          entityKind: 'project_chunk',
          ownerId: item.ownerId,
          entityId: item.entityId,
          chunkIndex: chunk.chunkIndex,
          startLine: chunk.startLine,
          endLine: chunk.endLine,
          snippetPreview: buildSnippetPreview(scrubTextForEmbedding(chunk.text, redactionRegistry)),
          scrubbedText: scrubbed,
          contentSha256: hash,
          updatedAt: now,
        });
      }
      return out;
    }

    if (item.entityKind === 'memory') {
      const rawMem = store.get<Memory>(STORE_TABLES.memories, item.entityId);
      const today = localDateString(now);
      if (!rawMem || rawMem.botId !== item.ownerId) {
        backend.deleteByEntity('memory', item.ownerId, item.entityId);
        return [];
      }
      const mem = normalizeMemoryRecord(rawMem);
      if (!isMemoryEffectiveForPrompt(mem, today)) {
        backend.deleteByEntity('memory', item.ownerId, item.entityId);
        return [];
      }
      // Fence 8: strictly block non-loopback cloud embedding of memories sourced from privacyIsolated projects.
      if (isCloudEmbeddingBlockedForMemory(store, mem, target)) {
        return [];
      }
      const scrubbed = scrubTextForEmbedding(mem.text, redactionRegistry).trim();
      if (!scrubbed) return [];
      const hash = sha256Text(scrubbed);
      if (activeFingerprint) {
        const existingHashes = backend.getExistingHashes('memory', item.ownerId, item.entityId, activeFingerprint);
        if (existingHashes.get(0) === hash) return [];
      }
      return [
        {
          dirtyKey,
          dirtyItem: item,
          entityKind: 'memory',
          ownerId: item.ownerId,
          entityId: item.entityId,
          chunkIndex: 0,
          snippetPreview: buildSnippetPreview(scrubbed),
          scrubbedText: scrubbed,
          contentSha256: hash,
          updatedAt: mem.updatedAt || now,
        },
      ];
    }

    // item.entityKind === 'message'
    const msg = store.get<Message>(STORE_TABLES.messages, item.entityId);
    if (!msg || msg.botId !== item.ownerId || msg.kind === 'compaction' || msg.role === 'system') {
      backend.deleteByEntity('message', item.ownerId, item.entityId);
      return [];
    }
    const session = store.get<Session>(STORE_TABLES.bot_sessions, msg.sessionId);
    if (!session || session.archived) {
      backend.deleteByEntity('message', item.ownerId, item.entityId);
      return [];
    }
    // Fence 8: strictly block outbound cloud embeddings for sessions inside privacyIsolated projects.
    if (isCloudEmbeddingBlockedForSession(store, session, target)) {
      return [];
    }
    const plain = msg.role === 'user' ? resolveUserMessagePlainDisplayText(msg) : msg.text;
    const scrubbed = scrubTextForEmbedding(plain, redactionRegistry).trim();
    if (scrubbed.length < 4) return [];
    const clipped =
      scrubbed.length > SEMANTIC_CHUNK_TARGET_CHARS * 2 ? scrubbed.slice(0, SEMANTIC_CHUNK_TARGET_CHARS * 2) : scrubbed;
    const hash = sha256Text(clipped);
    if (activeFingerprint) {
      const existingHashes = backend.getExistingHashes('message', item.ownerId, item.entityId, activeFingerprint);
      if (existingHashes.get(0) === hash) return [];
    }
    return [
      {
        dirtyKey,
        dirtyItem: item,
        entityKind: 'message',
        ownerId: item.ownerId,
        entityId: item.entityId,
        chunkIndex: 0,
        sessionId: msg.sessionId,
        snippetPreview: buildSnippetPreview(clipped),
        scrubbedText: clipped,
        contentSha256: hash,
        updatedAt: msg.createdAt || now,
      },
    ];
  }

  function handleBatchFailure(err: unknown, failedBatch: readonly PendingEmbedWork[]): void {
    if (closed || shutdownController.signal.aborted) return;
    if (isClosedDbError(err)) {
      closed = true;
      dirtyQueue.clear();
      itemRetries.clear();
      return;
    }
    lastError = err instanceof Error ? err.message : String(err);

    const uniqueDirty = new Map<string, DirtyQueueItem>();
    for (const work of failedBatch) {
      uniqueDirty.set(work.dirtyKey, work.dirtyItem);
    }

    if (isNonRetryableEmbeddingError(err)) {
      circuitBroken = true;
      for (const [k, dirty] of uniqueDirty.entries()) {
        dirtyQueue.set(k, dirty);
      }
      return;
    }

    consecutiveTransientFailures += 1;
    for (const [k, dirty] of uniqueDirty.entries()) {
      const attempts = (itemRetries.get(k) ?? 0) + 1;
      if (attempts < MAX_ITEM_RETRIES) {
        itemRetries.set(k, attempts);
        dirtyQueue.set(k, dirty);
      } else {
        itemRetries.delete(k);
      }
    }
  }

  async function drainQueue(): Promise<void> {
    if (closed || circuitBroken) return;
    let backend: ReturnType<typeof getVectorBackendForStore>;
    try {
      backend = getVectorBackendForStore(store);
    } catch (err) {
      if (isClosedDbError(err)) {
        closed = true;
        dirtyQueue.clear();
        itemRetries.clear();
      }
      return;
    }
    if (!backend) {
      dirtyQueue.clear();
      return;
    }

    indexing = true;
    // Notify Settings subscribers immediately when draining starts so UI displays live indexing progress.
    store.emitScopeChange?.('embedding_settings');
    let hadError = false;
    let lastActiveFingerprint: string | undefined;

    try {
      while (!closed && !circuitBroken && dirtyQueue.size > 0) {
        const target = await resolveEmbeddingTarget(store, secrets, { oauth, requireEnabled: true });
        if (!target) {
          dirtyQueue.clear();
          itemRetries.clear();
          return;
        }

        let knownDims = target.dims;
        let activeFingerprint =
          knownDims && knownDims > 0
            ? computeEmbeddingModelFingerprint({
                protocol: target.protocol,
                endpoint: target.endpoint,
                modelId: target.modelId,
                dims: knownDims,
              })
            : undefined;
        if (activeFingerprint) lastActiveFingerprint = activeFingerprint;

        const batchWork: PendingEmbedWork[] = [];
        let batchChars = 0;

        const commitBatch = async (): Promise<boolean> => {
          if (batchWork.length === 0 || closed) return true;
          const snapshotBatch = [...batchWork];
          batchWork.length = 0;
          batchChars = 0;
          try {
            const res = await requestBatchWithBackoff(
              target,
              snapshotBatch.map((w) => w.scrubbedText),
            );
            if (closed) return false;
            if (!knownDims || knownDims !== res.dims) {
              knownDims = res.dims;
              activeFingerprint = computeEmbeddingModelFingerprint({
                protocol: target.protocol,
                endpoint: target.endpoint,
                modelId: target.modelId,
                dims: res.dims,
              });
              lastActiveFingerprint = activeFingerprint;
              persistDetectedDimensions(res.dims);
            }
            const upserts: VectorUpsertInput[] = snapshotBatch.map((w, idx) => ({
              entityKind: w.entityKind,
              ownerId: w.ownerId,
              entityId: w.entityId,
              chunkIndex: w.chunkIndex,
              sessionId: w.sessionId,
              startLine: w.startLine,
              endLine: w.endLine,
              snippetPreview: w.snippetPreview,
              modelFingerprint: activeFingerprint!,
              vector: res.vectors[idx]!,
              contentSha256: w.contentSha256,
              updatedAt: w.updatedAt,
            }));
            backend.upsertBatch(upserts);
            for (const w of snapshotBatch) {
              itemRetries.delete(w.dirtyKey);
            }
            consecutiveTransientFailures = 0;
            lastIndexedAt = nowFn();
            lastError = undefined;
            store.emitScopeChange?.('embedding_settings', false);
            return true;
          } catch (err) {
            hadError = true;
            handleBatchFailure(err, snapshotBatch);
            return false;
          }
        };

        let processedDirtyCount = 0;
        for (const [key, dirty] of [...dirtyQueue.entries()]) {
          if (closed || circuitBroken || hadError) break;
          dirtyQueue.delete(key);
          processedDirtyCount += 1;
          const items = buildWorkItemsForDirty(key, dirty, target, activeFingerprint);
          for (const work of items) {
            const len = work.scrubbedText.length;
            if (
              batchWork.length > 0 &&
              (batchWork.length >= SEMANTIC_MAX_BATCH_ITEMS || batchChars + len > SEMANTIC_MAX_BATCH_CHARS)
            ) {
              const ok = await commitBatch();
              if (!ok || closed || circuitBroken) break;
            }
            batchWork.push(work);
            batchChars += len;
          }
          if (processedDirtyCount % YIELD_EVERY_DIRTY_ITEMS === 0) {
            await yieldImmediate();
          }
        }

        if (!hadError && !closed && !circuitBroken && batchWork.length > 0) {
          await commitBatch();
        }
        if (hadError || circuitBroken) break;
      }

      if (
        !closed &&
        !circuitBroken &&
        !hadError &&
        dirtyQueue.size === 0 &&
        pendingFingerprintCleanup &&
        lastActiveFingerprint
      ) {
        backend.deleteByOtherFingerprints(lastActiveFingerprint);
        pendingFingerprintCleanup = false;
      }
    } catch (err) {
      hadError = true;
      if (isClosedDbError(err)) {
        closed = true;
        dirtyQueue.clear();
        itemRetries.clear();
      } else if (!closed) {
        lastError = err instanceof Error ? err.message : String(err);
        if (isNonRetryableEmbeddingError(err)) {
          circuitBroken = true;
        }
      }
    } finally {
      indexing = false;
      if (!closed) {
        try {
          store.emitScopeChange?.('embedding_settings', false);
        } catch {
          // Ignore scope emit errors during shutdown.
        }
      }
    }
  }

  function persistDetectedDimensions(dims: number): void {
    if (dims <= 0 || closed) return;
    try {
      const current = readEmbeddingSettings(store);
      if (current.enabled && current.dimensions !== dims) {
        store.put<EmbeddingSettingsRecord>(STORE_TABLES.embedding_settings, {
          ...current,
          id: EMBEDDING_SETTINGS_ID,
          dimensions: dims,
          updatedAt: nowFn(),
        });
      }
    } catch {
      // Best-effort persistence of detected vector dimensions.
    }
  }

  function triggerFlush(): Promise<void> {
    if (closed || circuitBroken) return Promise.resolve();
    if (!flushPromise) {
      flushPromise = drainQueue().finally(() => {
        flushPromise = undefined;
        if (!closed && !circuitBroken && dirtyQueue.size > 0 && !debounceTimer) {
          const backoffMs =
            consecutiveTransientFailures > 0
              ? Math.min(MAX_TRANSIENT_BACKOFF_MS, debounceMs * 2 ** (consecutiveTransientFailures - 1))
              : debounceMs;
          scheduleFlush(backoffMs);
        }
      });
    }
    return flushPromise;
  }

  async function flushNow(): Promise<void> {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = undefined;
    }
    await triggerFlush();
  }

  function isEnabledSync(): boolean {
    if (closed) return false;
    const settings = readEmbeddingSettings(store);
    return settings.enabled && settings.mode !== 'disabled' && settings.modelId.trim().length > 0;
  }

  /**
   * Computes a query embedding with a hard 1500ms timeout and Fence 8 privacy enforcement.
   * Returns `null` silently on disabled, unconfigured, Fence-8-blocked, timeout, or error
   * so callers always degrade cleanly to FTS5 without failing.
   */
  async function embedQuery(
    rawQuery: string,
    opts?: { projectId?: string; sessionId?: string },
  ): Promise<SemanticQueryEmbedding | null> {
    if (closed) return null;
    const scrubbed = scrubTextForEmbedding(rawQuery, redactionRegistry).trim();
    if (!scrubbed) return null;

    const settings = readEmbeddingSettings(store);
    if (!settings.enabled || settings.mode === 'disabled' || !settings.modelId.trim()) {
      return null;
    }

    const target = await resolveEmbeddingTarget(store, secrets, { oauth, requireEnabled: true }).catch(() => null);
    if (!target) return null;

    // Fence 8: block outbound cloud query embedding when scoped to an isolated project or session.
    if (opts?.projectId && isCloudEmbeddingBlockedForProject(store, opts.projectId, target)) {
      return null;
    }
    if (opts?.sessionId) {
      const session = store.get<Session>(STORE_TABLES.bot_sessions, opts.sessionId);
      if (isCloudEmbeddingBlockedForSession(store, session, target)) {
        return null;
      }
    }

    try {
      const res = await requestEmbeddingsBatch(target, [scrubbed], {
        timeoutMs: queryTimeoutMs,
        signal: shutdownController.signal,
        fetchImpl,
      });
      const vector = res.vectors[0];
      if (!vector || res.dims <= 0) return null;
      const modelFingerprint = computeEmbeddingModelFingerprint({
        protocol: target.protocol,
        endpoint: target.endpoint,
        modelId: target.modelId,
        dims: res.dims,
      });
      if (settings.dimensions !== res.dims) {
        persistDetectedDimensions(res.dims);
      }
      return {
        vector,
        dims: res.dims,
        modelFingerprint,
        isLoopback: target.isLoopback,
      };
    } catch {
      // Silent graceful degradation to pure FTS5.
      return null;
    }
  }

  function getStatus(): { indexing: boolean; queueDepth: number; lastError?: string; lastIndexedAt?: number } {
    return {
      indexing,
      queueDepth: dirtyQueue.size,
      ...(lastError ? { lastError } : {}),
      ...(lastIndexedAt !== undefined ? { lastIndexedAt } : {}),
    };
  }

  function close(): void {
    closed = true;
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = undefined;
    }
    dirtyQueue.clear();
    itemRetries.clear();
    shutdownController.abort(new Error('semantic_indexer_closed'));
  }

  return {
    enqueueProjectFile,
    enqueueProjectFull,
    enqueueMemory,
    enqueueMessage,
    onSettingsChanged,
    onIndexCleared,
    rebuildAll,
    flushNow,
    embedQuery,
    isEnabledSync,
    getStatus,
    close,
  };
}

export type SemanticIndexer = ReturnType<typeof createSemanticIndexer>;

const NOOP_SECRETS: Secrets = {
  async get() {
    return undefined;
  },
  async set() {},
  async remove() {},
};

/**
 * Convenience composition wiring the background semantic indexer with its local-only
 * `embeddings.*` settings/discovery/rebuild handlers.
 */
export function createSemanticRetrievalSubsystem(
  store: Store,
  secrets?: Secrets,
  options?: {
    now?: () => number;
    fetchImpl?: typeof fetch;
    debounceMs?: number;
    retryBackoffBaseMs?: number;
    redactionRegistry?: Pick<SecretRedactionRegistry, 'maskText'>;
    dataRoot?: string;
  },
): { indexer: SemanticIndexer; handlers: Handlers } {
  const effectiveSecrets = secrets ?? NOOP_SECRETS;
  const indexer = createSemanticIndexer({
    store,
    secrets: effectiveSecrets,
    ...(options?.now ? { now: options.now } : {}),
    ...(options?.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options?.debounceMs !== undefined ? { debounceMs: options.debounceMs } : {}),
    ...(options?.retryBackoffBaseMs !== undefined ? { retryBackoffBaseMs: options.retryBackoffBaseMs } : {}),
    ...(options?.redactionRegistry ? { redactionRegistry: options.redactionRegistry } : {}),
    ...(options?.dataRoot ? { dataRoot: options.dataRoot } : {}),
  });
  const handlers = createEmbeddingSettingsHandlers({
    store,
    secrets: effectiveSecrets,
    ...(options?.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options?.now ? { now: options.now } : {}),
    getIndexerStatus: () => indexer.getStatus(),
    onSettingsChanged: () => indexer.onSettingsChanged(),
    onRequestRebuild: () => indexer.rebuildAll(),
    onIndexCleared: () => indexer.onIndexCleared(),
  });
  return { indexer, handlers };
}
