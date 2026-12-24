import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, type Stats, statSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { EntityAvatarConfig } from '@tidehand/avatar-kit';
import {
  HostError,
  type AttachmentMeta,
  type Handlers,
  type Item,
  type ObjectRef,
  type Run,
  type Store,
} from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import {
  classifyLibraryCategory,
  emptyCategoryCounts,
  isWorkspaceLibraryWhitelistFile,
  LIBRARY_CATEGORIES,
  type LibraryCategory,
  type LibraryItem,
  type LibraryListResponse,
  type LibraryOrigin,
  type LibraryPreviewPayload,
  type LibraryProvenance,
  type LibrarySortMode,
  type LibrarySourceFacet,
  type LibrarySourceKind,
  type LibraryStageToTargetResult,
} from '../../shared/library';
import {
  canAccessGroupSession,
  canAccessSession,
  getBotGrantMode,
  getFlowGrantMode,
  getGroupGrantMode,
  isBotReadable,
  isGroupReadable,
  isOwnerPolicy,
  resolveRunAccess,
  type PrincipalAclPolicy,
  type RemoteAclStore,
} from '../remote/acl';
import type { ArtifactRecord } from '../storage/artifacts';
import { queryMessagesWithAttachments, queryRecordsByIds } from '../storage/indexed-queries';
import { prepareCached } from '../storage/statement-cache';
import { classifyAttachment, MAX_ATTACHMENT_BYTES, type Attachments } from './attachments';
import { isDefaultBotWorkspace } from './bot-workspace';
import { integer, optionalText, text } from './common';
import { buildUnifiedFilePreview, isInlinePlayableVideo } from './file-preview';
import { within } from './skills';
import { isSensitiveWorkspacePath } from './turn-changes';

const WORKSPACE_SCAN_MAX_DEPTH = 4;
const WORKSPACE_SCAN_MAX_FILES_PER_BOT = 200;
const WORKSPACE_SCAN_MAX_FILE_BYTES = MAX_ATTACHMENT_BYTES;
const WORKSPACE_EAGER_HASH_MAX_BYTES = 10 * 1024 * 1024;
const WORKSPACE_CACHE_TTL_MS = 30_000;
const MAX_WORKSPACE_DOC_CACHE_BOTS = 64;
const MAX_FILE_HASH_CACHE_ENTRIES = 4_000;
const DEFAULT_PAGE_LIMIT = 50;
const MAX_PAGE_LIMIT = 100;

const WORKSPACE_IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'out',
  '.vite',
  '.next',
  '.turbo',
  '.worktree',
  '.preview',
  '.previews',
  'preview',
  'previews',
  'tmp',
  'temp',
  '__pycache__',
  'coverage',
  'target',
]);

type BotRecord = Item & {
  name?: string;
  archived?: boolean;
  workspacePath?: string;
  avatar?: EntityAvatarConfig;
  avatarColor?: string;
};

type FlowRecord = Item & {
  name?: string;
  archived?: boolean;
  avatar?: EntityAvatarConfig;
  avatarColor?: string;
};

type GroupChatRecord = Item & {
  name?: string;
  archived?: boolean;
  memberBotIds?: string[];
};

type SessionRecord = Item & {
  botId?: string;
  title?: string;
  ownerPrincipalId?: string;
  visibility?: 'private' | 'shared';
};

type GroupSessionRecord = Item & {
  groupChatId?: string;
  title?: string;
  ownerPrincipalId?: string;
  visibility?: 'private' | 'shared';
};

type MessageRecord = Item & {
  botId?: string;
  sessionId?: string;
  attachments?: Array<{ id?: string }>;
};

type GroupMessageRecord = Item & {
  groupChatId?: string;
  groupSessionId?: string;
  attachments?: Array<{ id?: string }>;
};

type StoreWithDb = Store & { readonly db?: DatabaseSync };

interface CachedWorkspaceDoc {
  id: string;
  botId: string;
  relPath: string;
  realPath: string;
  name: string;
  bytes: number;
  mtimeMs: number;
  sha256: string;
  mimeType: string;
  category: LibraryCategory;
  dangerous: boolean;
}

interface WorkspaceCacheEntry {
  rootReal: string;
  scannedAt: number;
  docs: CachedWorkspaceDoc[];
}

export interface LibraryArtifactReader {
  read(id: string, runId: string): { artifact: ArtifactRecord; bytes: Buffer };
  filePath?(id: string): string | undefined;
}

export interface LibraryDomainOptions {
  store: Store;
  attachments: Attachments;
  artifacts?: LibraryArtifactReader;
  dataRoot?: string;
  aclStore?: RemoteAclStore;
}

export interface ResolvedLibraryFileBytes {
  item: LibraryItem;
  bytes: Buffer;
  localPath?: string;
}

function getDb(store: Store): DatabaseSync | undefined {
  return (store as StoreWithDb).db;
}

function sha256Buffer(content: Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

function encodeWorkspaceDocId(botId: string, relPath: string): string {
  return `ws:${botId}:${Buffer.from(relPath, 'utf8').toString('base64url')}`;
}

function decodeWorkspaceDocId(id: string): { botId: string; relPath: string } | undefined {
  if (!id.startsWith('ws:')) return undefined;
  const rest = id.slice(3);
  const sep = rest.indexOf(':');
  if (sep <= 0 || sep === rest.length - 1) return undefined;
  const botId = rest.slice(0, sep);
  const encodedRel = rest.slice(sep + 1);
  if (!botId || !encodedRel) return undefined;
  try {
    const relPath = Buffer.from(encodedRel, 'base64url').toString('utf8');
    if (!relPath || relPath.includes('\0') || relPath.startsWith('/') || relPath.startsWith('..')) return undefined;
    return { botId, relPath };
  } catch {
    return undefined;
  }
}

function isBotWritableForChat(mode: string): boolean {
  return mode === 'chat_shared' || mode === 'chat_isolated' || mode === 'dedicated';
}

function hasDisallowedWorkspaceSegment(relPath: string): boolean {
  const segments = relPath.split('/');
  return segments.some(
    (seg) =>
      !seg || seg === '.' || seg === '..' || seg.startsWith('.') || WORKSPACE_IGNORED_DIRS.has(seg.toLowerCase()),
  );
}

/**
 * Workspace Library aggregation domain.
 *
 * Unifies:
 * - L1 managed attachments (1:1 BOT uploads/deliverables, Group Chat deliverables, Flow deliverables),
 * - L1 persisted run artifacts (`artifacts` table), and
 * - L2 allowlisted documents inside BOT default isolated workspaces (`<dataRoot>/bots/<botId>`),
 *   strictly excluding external bound project workspaces and sensitive credential paths.
 *
 * Enforces M18 Default-Deny ACL checks on every read, preview, and cross-entity reuse operation.
 */
export function createLibrary(options: LibraryDomainOptions) {
  const { store, attachments, artifacts, dataRoot, aclStore } = options;
  const workspaceDocCache = new Map<string, WorkspaceCacheEntry>();
  const fileHashCache = new Map<string, string>();
  let lastSqlSyncFingerprint = '';

  function resolvePolicy(principalId?: string): PrincipalAclPolicy | undefined {
    if (!principalId || !aclStore) return undefined;
    return aclStore.resolvePolicy(principalId);
  }

  function invalidateWorkspaceCache(botId?: string): void {
    if (botId) workspaceDocCache.delete(botId);
    else workspaceDocCache.clear();
  }

  function setBoundedLru<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
    map.delete(key);
    while (map.size >= maxEntries) map.delete(map.keys().next().value as K);
    map.set(key, value);
  }

  function computeFileSha256(realPath: string, mtimeMs: number, size: number): string {
    const cacheKey = `${realPath}:${mtimeMs}:${size}`;
    const cached = fileHashCache.get(cacheKey);
    if (cached) {
      setBoundedLru(fileHashCache, cacheKey, cached, MAX_FILE_HASH_CACHE_ENTRIES);
      return cached;
    }
    const hash = sha256Buffer(readFileSync(realPath));
    setBoundedLru(fileHashCache, cacheKey, hash, MAX_FILE_HASH_CACHE_ENTRIES);
    return hash;
  }

  function scanDefaultBotWorkspace(bot: BotRecord, forceRefresh = false): CachedWorkspaceDoc[] {
    if (!dataRoot || !bot.workspacePath || bot.archived === true) return [];
    if (!isDefaultBotWorkspace(dataRoot, bot.id, bot.workspacePath)) return [];
    if (!existsSync(bot.workspacePath)) return [];

    let rootReal: string;
    try {
      rootReal = realpathSync(bot.workspacePath);
      if (!statSync(rootReal).isDirectory()) return [];
    } catch {
      return [];
    }

    const now = Date.now();
    const cached = workspaceDocCache.get(bot.id);
    if (!forceRefresh && cached && cached.rootReal === rootReal && now - cached.scannedAt < WORKSPACE_CACHE_TTL_MS) {
      setBoundedLru(workspaceDocCache, bot.id, cached, MAX_WORKSPACE_DOC_CACHE_BOTS);
      return cached.docs;
    }

    const docs: CachedWorkspaceDoc[] = [];
    const walk = (currentDir: string, depth: number) => {
      if (depth > WORKSPACE_SCAN_MAX_DEPTH || docs.length >= WORKSPACE_SCAN_MAX_FILES_PER_BOT) return;
      let entries;
      try {
        entries = readdirSync(currentDir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (docs.length >= WORKSPACE_SCAN_MAX_FILES_PER_BOT) break;
        if (!entry.name || entry.name.startsWith('.')) continue;
        const candidate = join(currentDir, entry.name);
        let real: string;
        let info;
        try {
          real = realpathSync(candidate);
          if (!within(rootReal, real)) continue;
          info = statSync(real);
        } catch {
          continue;
        }
        const relPath = relative(rootReal, real).replace(/\\/g, '/');
        if (
          !relPath ||
          relPath.startsWith('..') ||
          hasDisallowedWorkspaceSegment(relPath) ||
          isSensitiveWorkspacePath(relPath)
        ) {
          continue;
        }
        if (info.isDirectory()) {
          if (!WORKSPACE_IGNORED_DIRS.has(entry.name.toLowerCase())) {
            walk(real, depth + 1);
          }
          continue;
        }
        if (!info.isFile()) continue;
        if (info.size <= 0 || info.size > WORKSPACE_SCAN_MAX_FILE_BYTES) continue;
        const realName = basename(real);
        if (!isWorkspaceLibraryWhitelistFile(entry.name) || !isWorkspaceLibraryWhitelistFile(realName)) continue;

        const { mimeType, dangerous } = classifyAttachment(realName);
        let sha256 = '';
        if (info.size <= WORKSPACE_EAGER_HASH_MAX_BYTES) {
          try {
            sha256 = computeFileSha256(real, info.mtimeMs, info.size);
          } catch {
            continue;
          }
        }
        docs.push({
          id: encodeWorkspaceDocId(bot.id, relPath),
          botId: bot.id,
          relPath,
          realPath: real,
          name: realName,
          bytes: info.size,
          mtimeMs: Math.floor(info.mtimeMs),
          sha256,
          mimeType,
          category: classifyLibraryCategory(realName, mimeType),
          dangerous,
        });
      }
    };

    walk(rootReal, 0);
    setBoundedLru(workspaceDocCache, bot.id, { rootReal, scannedAt: now, docs }, MAX_WORKSPACE_DOC_CACHE_BOTS);
    return docs;
  }

  type LookupMaps = {
    bots: Map<string, BotRecord>;
    flows: Map<string, FlowRecord>;
    groups: Map<string, GroupChatRecord>;
    sessions: Map<string, SessionRecord>;
    groupSessions: Map<string, GroupSessionRecord>;
    runs: Map<string, Run>;
  };

  function buildScopedLookupMaps(
    rawAttachments: readonly AttachmentMeta[],
    rawArtifacts: readonly ArtifactRecord[],
    fallbackMsgs: ReadonlyMap<string, { messageId: string; sessionId?: string; groupChatId?: string }>,
  ): LookupMaps {
    const bots = new Map<string, BotRecord>();
    for (const bot of store.list<BotRecord>(STORE_TABLES.bots)) bots.set(bot.id, bot);

    const flows = new Map<string, FlowRecord>();
    for (const flow of store.list<FlowRecord>(STORE_TABLES.flows)) flows.set(flow.id, flow);

    const groups = new Map<string, GroupChatRecord>();
    for (const gc of store.list<GroupChatRecord>(STORE_TABLES.group_chats)) groups.set(gc.id, gc);

    const runIds = new Set<string>();
    for (const att of rawAttachments) {
      if (att.runId) runIds.add(att.runId);
    }
    for (const art of rawArtifacts) {
      if (art.runId) runIds.add(art.runId);
    }

    const runs = queryRecordsByIds<Run>(store, STORE_TABLES.runs, runIds);
    const botSessionIds = new Set<string>();
    const groupSessionIds = new Set<string>();

    for (const att of rawAttachments) {
      const run = att.runId ? runs.get(att.runId) : undefined;
      const fb = fallbackMsgs.get(att.id);
      const isGroup = Boolean(
        att.groupChatId ||
          fb?.groupChatId ||
          run?.request?.trigger === 'group_message' ||
          run?.request?.target?.groupChatId,
      );
      const sid = att.sessionId ?? fb?.sessionId;
      if (sid) {
        if (isGroup) groupSessionIds.add(sid);
        else botSessionIds.add(sid);
      }
    }
    for (const run of runs.values()) {
      if (run.request.trigger === 'group_message' || run.request.target.groupChatId) {
        if (typeof run.request.target.groupSessionId === 'string' && run.request.target.groupSessionId) {
          groupSessionIds.add(run.request.target.groupSessionId);
        }
      } else if (typeof run.request.target.sessionId === 'string' && run.request.target.sessionId) {
        botSessionIds.add(run.request.target.sessionId);
      }
    }

    const sessions = queryRecordsByIds<SessionRecord>(store, STORE_TABLES.bot_sessions, botSessionIds);
    const groupSessions = queryRecordsByIds<GroupSessionRecord>(store, STORE_TABLES.group_sessions, groupSessionIds);

    return { bots, flows, groups, sessions, groupSessions, runs };
  }

  function buildSingleLookupMaps(refs: {
    botId?: string;
    flowId?: string;
    groupChatId?: string;
    sessionId?: string;
    groupSessionId?: string;
    run?: Run;
  }): LookupMaps {
    const bots = new Map<string, BotRecord>();
    const flows = new Map<string, FlowRecord>();
    const groups = new Map<string, GroupChatRecord>();
    const sessions = new Map<string, SessionRecord>();
    const groupSessions = new Map<string, GroupSessionRecord>();
    const runs = new Map<string, Run>();

    if (refs.run) runs.set(refs.run.id, refs.run);
    if (refs.botId) {
      const bot = store.get<BotRecord>(STORE_TABLES.bots, refs.botId);
      if (bot) bots.set(bot.id, bot);
    }
    if (refs.flowId) {
      const flow = store.get<FlowRecord>(STORE_TABLES.flows, refs.flowId);
      if (flow) flows.set(flow.id, flow);
    }
    if (refs.groupChatId) {
      const gc = store.get<GroupChatRecord>(STORE_TABLES.group_chats, refs.groupChatId);
      if (gc) groups.set(gc.id, gc);
    }
    if (refs.sessionId) {
      const sess = store.get<SessionRecord>(STORE_TABLES.bot_sessions, refs.sessionId);
      if (sess) sessions.set(sess.id, sess);
    }
    if (refs.groupSessionId) {
      const gs = store.get<GroupSessionRecord>(STORE_TABLES.group_sessions, refs.groupSessionId);
      if (gs) groupSessions.set(gs.id, gs);
    }
    return { bots, flows, groups, sessions, groupSessions, runs };
  }

  function buildLookupMapsForAttachment(
    att: AttachmentMeta,
    fallback?: { messageId: string; sessionId?: string; groupChatId?: string },
  ): LookupMaps {
    const run = att.runId ? store.get<Run>(STORE_TABLES.runs, att.runId) : undefined;
    const groupChatId =
      att.groupChatId ??
      fallback?.groupChatId ??
      (run?.request.trigger === 'group_message' ? run.request.target.groupChatId : undefined);
    const owner: ObjectRef = att.owner ?? { kind: 'bot', id: att.botId };
    const sessionId =
      att.sessionId ??
      fallback?.sessionId ??
      (groupChatId ? run?.request.target.groupSessionId : run?.request.target.sessionId);
    return buildSingleLookupMaps({
      run,
      ...(groupChatId
        ? { groupChatId, ...(sessionId ? { groupSessionId: sessionId } : {}) }
        : owner.kind === 'flow'
          ? { flowId: owner.id }
          : { botId: owner.id, ...(sessionId ? { sessionId } : {}) }),
    });
  }

  function buildLookupMapsForArtifact(art: ArtifactRecord): LookupMaps {
    const run = art.runId ? store.get<Run>(STORE_TABLES.runs, art.runId) : undefined;
    const owner: ObjectRef | undefined = art.owner ?? run?.request.executor;
    const groupChatId = run?.request.trigger === 'group_message' ? run.request.target.groupChatId : undefined;
    const sessionId = groupChatId ? run?.request.target.groupSessionId : run?.request.target.sessionId;
    return buildSingleLookupMaps({
      run,
      ...(groupChatId
        ? { groupChatId, ...(sessionId ? { groupSessionId: sessionId } : {}) }
        : owner?.kind === 'flow'
          ? { flowId: owner.id }
          : owner?.id
            ? { botId: owner.id, ...(sessionId ? { sessionId } : {}) }
            : {}),
    });
  }

  function buildAttachmentMessageFallbackIndex(attachmentsList: readonly AttachmentMeta[]) {
    const missingIds = new Set<string>();
    for (const att of attachmentsList) {
      if (!att.messageId && !att.runId) missingIds.add(att.id);
    }
    const byAttId = new Map<string, { messageId: string; sessionId?: string; groupChatId?: string }>();
    if (missingIds.size === 0) return byAttId;

    for (const msg of queryMessagesWithAttachments<MessageRecord>(store, STORE_TABLES.messages)) {
      if (!Array.isArray(msg.attachments)) continue;
      for (const att of msg.attachments) {
        if (att?.id && missingIds.has(att.id) && !byAttId.has(att.id)) {
          byAttId.set(att.id, { messageId: msg.id, sessionId: msg.sessionId });
        }
      }
      if (byAttId.size === missingIds.size) return byAttId;
    }
    for (const gm of queryMessagesWithAttachments<GroupMessageRecord>(store, STORE_TABLES.group_messages)) {
      if (!Array.isArray(gm.attachments)) continue;
      for (const att of gm.attachments) {
        if (att?.id && missingIds.has(att.id) && !byAttId.has(att.id)) {
          byAttId.set(att.id, {
            messageId: gm.id,
            sessionId: gm.groupSessionId,
            groupChatId: gm.groupChatId,
          });
        }
      }
      if (byAttId.size === missingIds.size) break;
    }
    return byAttId;
  }

  function syncSqlMaterializedTable(items: readonly LibraryItem[]): void {
    const db = getDb(store);
    if (!db) return;
    try {
      const l1 = items.filter((i) => i.entryKind === 'attachment' || i.entryKind === 'artifact');
      const fingerprint = l1
        .map(
          (i) =>
            `${i.id}|${i.origin}|${i.provenance.sourceKind}:${i.provenance.sourceId}|${i.provenance.sessionId ?? ''}|${i.provenance.messageId ?? ''}|${i.provenance.runId ?? ''}|${i.caption ?? ''}|${i.bytes}`,
        )
        .join('\n');
      if (fingerprint === lastSqlSyncFingerprint) return;

      const existingIds = new Set(
        (prepareCached(db, 'SELECT id FROM library_items').all() as Array<{ id: string }>).map((r) => r.id),
      );
      const currentIds = new Set(l1.map((i) => i.id));

      const upsert = prepareCached(
        db,
        `INSERT INTO library_items (
        id, entry_kind, origin, source_kind, source_id, session_id, message_id, run_id,
        name, category, mime_type, bytes, sha256, width, height, dangerous, caption,
        original_attachment_id, created_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET
        origin=excluded.origin,
        source_kind=excluded.source_kind,
        source_id=excluded.source_id,
        session_id=excluded.session_id,
        message_id=excluded.message_id,
        run_id=excluded.run_id,
        name=excluded.name,
        category=excluded.category,
        mime_type=excluded.mime_type,
        bytes=excluded.bytes,
        sha256=excluded.sha256,
        caption=excluded.caption`,
      );
      const del = prepareCached(db, 'DELETE FROM library_items WHERE id=?');

      db.exec('BEGIN IMMEDIATE');
      try {
        for (const item of l1) {
          upsert.run(
            item.id,
            item.entryKind,
            item.origin,
            item.provenance.sourceKind,
            item.provenance.sourceId,
            item.provenance.sessionId ?? null,
            item.provenance.messageId ?? null,
            item.provenance.runId ?? null,
            item.name,
            item.category,
            item.mimeType,
            item.bytes,
            item.sha256,
            item.width ?? null,
            item.height ?? null,
            item.dangerous ? 1 : 0,
            item.caption ?? null,
            item.originalAttachmentId ?? null,
            item.createdAt,
          );
        }
        for (const staleId of existingIds) {
          if (!currentIds.has(staleId)) del.run(staleId);
        }
        db.exec('COMMIT');
        lastSqlSyncFingerprint = fingerprint;
      } catch {
        db.exec('ROLLBACK');
      }
    } catch {
      // Best-effort index mirror; never fail reads if table is unavailable.
    }
  }

  function resolveSourceInfo(
    maps: LookupMaps,
    sourceKind: LibrarySourceKind,
    sourceId: string,
  ): {
    name: string;
    archived?: boolean;
    avatar?: EntityAvatarConfig;
    avatarColor?: string;
  } {
    if (sourceKind === 'flow') {
      const flow = maps.flows.get(sourceId);
      return {
        name: flow?.name || sourceId,
        ...(flow?.archived ? { archived: true } : {}),
        ...(flow?.avatar ? { avatar: flow.avatar } : {}),
        ...(flow?.avatarColor ? { avatarColor: flow.avatarColor } : {}),
      };
    }
    if (sourceKind === 'group') {
      const gc = maps.groups.get(sourceId);
      return {
        name: gc?.name || sourceId,
        ...(gc?.archived ? { archived: true } : {}),
      };
    }
    const bot = maps.bots.get(sourceId);
    return {
      name: bot?.name || sourceId,
      ...(bot?.archived ? { archived: true } : {}),
      ...(bot?.avatar ? { avatar: bot.avatar } : {}),
      ...(bot?.avatarColor ? { avatarColor: bot.avatarColor } : {}),
    };
  }

  function isItemAccessibleByPolicy(
    item: LibraryItem,
    policy: PrincipalAclPolicy | undefined,
    maps: LookupMaps,
    uploadedByPrincipalId?: string,
  ): boolean {
    if (!policy || isOwnerPolicy(policy)) return true;

    const { provenance } = item;
    if (item.entryKind === 'workspace_doc') {
      if (!policy.capabilities.workspaceBrowseAndDiff) return false;
      return isBotReadable(getBotGrantMode(policy, provenance.sourceId));
    }

    if (provenance.sourceKind === 'flow') {
      if (getFlowGrantMode(policy, provenance.sourceId) === 'none') return false;
      if (provenance.runId) {
        const run = maps.runs.get(provenance.runId);
        if (!run || !resolveRunAccess(store, policy, run).readable) return false;
      }
      return true;
    }

    if (provenance.sourceKind === 'group') {
      const mode = getGroupGrantMode(policy, provenance.sourceId);
      if (!isGroupReadable(mode)) return false;
      if (provenance.sessionId) {
        const gs = maps.groupSessions.get(provenance.sessionId);
        if (!gs || !canAccessGroupSession(policy, mode, gs, { store, groupChatId: provenance.sourceId })) return false;
      }
      if (provenance.runId) {
        const run = maps.runs.get(provenance.runId);
        if (!run || !resolveRunAccess(store, policy, run).readable) return false;
      }
      if (!provenance.sessionId && !provenance.runId) {
        return uploadedByPrincipalId === policy.id;
      }
      return true;
    }

    // BOT L1 item (fail-closed on missing session/run and isolate unbound drafts to their uploader).
    const mode = getBotGrantMode(policy, provenance.sourceId);
    if (!isBotReadable(mode)) return false;
    if (provenance.sessionId) {
      const session = maps.sessions.get(provenance.sessionId);
      if (!session || !canAccessSession(policy, mode, session, { store, botId: provenance.sourceId })) return false;
    }
    if (provenance.runId) {
      const run = maps.runs.get(provenance.runId);
      if (!run || !resolveRunAccess(store, policy, run).readable) return false;
    }
    if (!provenance.sessionId && !provenance.runId) {
      return uploadedByPrincipalId === policy.id;
    }
    return true;
  }

  function buildSingleAttachmentItem(
    att: AttachmentMeta,
    maps: LookupMaps,
    fallback?: { messageId: string; sessionId?: string; groupChatId?: string },
  ): LibraryItem | undefined {
    const run = att.runId ? maps.runs.get(att.runId) : undefined;
    const groupChatId =
      att.groupChatId ??
      fallback?.groupChatId ??
      (run?.request.trigger === 'group_message' ? run.request.target.groupChatId : undefined);
    const owner: ObjectRef = att.owner ?? { kind: 'bot', id: att.botId };
    const sourceKind: LibrarySourceKind = groupChatId ? 'group' : owner.kind === 'flow' ? 'flow' : 'bot';
    const sourceId = groupChatId ?? owner.id;
    if (!sourceId) return undefined;

    const sessionId =
      att.sessionId ??
      fallback?.sessionId ??
      (groupChatId ? run?.request.target.groupSessionId : run?.request.target.sessionId);
    const messageId =
      att.messageId ?? fallback?.messageId ?? (att.runId && sourceKind !== 'flow' ? `run:${att.runId}` : undefined);

    const origin: LibraryOrigin =
      att.origin ??
      (att.originalAttachmentId || att.annotationSummary ? 'annotation' : att.runId ? 'deliverable' : 'upload');

    const sourceInfo = resolveSourceInfo(maps, sourceKind, sourceId);
    const sessionTitle =
      sourceKind === 'group'
        ? sessionId
          ? maps.groupSessions.get(sessionId)?.title
          : undefined
        : sessionId
          ? maps.sessions.get(sessionId)?.title
          : undefined;

    const provenance: LibraryProvenance = {
      sourceKind,
      sourceId,
      sourceName: sourceInfo.name,
      ...(sourceInfo.archived ? { sourceArchived: true } : {}),
      ...(sourceInfo.avatar ? { sourceAvatar: sourceInfo.avatar } : {}),
      ...(sourceInfo.avatarColor ? { sourceAvatarColor: sourceInfo.avatarColor } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(sessionTitle ? { sessionTitle } : {}),
      ...(messageId ? { messageId } : {}),
      ...(att.runId ? { runId: att.runId } : {}),
      ...(run?.status ? { runStatus: run.status } : {}),
    };

    return {
      id: `att:${att.id}`,
      entryKind: 'attachment',
      origin,
      name: att.name,
      category: classifyLibraryCategory(att.name, att.mimeType),
      mimeType: att.mimeType,
      bytes: att.bytes,
      sha256: att.sha256,
      ...(att.width ? { width: att.width } : {}),
      ...(att.height ? { height: att.height } : {}),
      ...(att.dangerous ? { dangerous: true } : {}),
      ...(att.caption ? { caption: att.caption } : {}),
      ...(att.originalAttachmentId ? { originalAttachmentId: att.originalAttachmentId } : {}),
      createdAt: typeof att.createdAt === 'number' && Number.isFinite(att.createdAt) ? att.createdAt : 0,
      status: attachments.blobExists(att.id) ? 'available' : 'missing',
      provenance,
    };
  }

  function buildSingleArtifactItem(art: ArtifactRecord, maps: LookupMaps): LibraryItem | undefined {
    const run = maps.runs.get(art.runId);
    const owner: ObjectRef | undefined = art.owner ?? run?.request.executor;
    const groupChatId = run?.request.trigger === 'group_message' ? run.request.target.groupChatId : undefined;
    const sourceKind: LibrarySourceKind = groupChatId ? 'group' : owner?.kind === 'flow' ? 'flow' : 'bot';
    const sourceId = groupChatId ?? owner?.id ?? '';
    if (!sourceId) return undefined;

    const { mimeType, dangerous } = classifyAttachment(art.name, art.mimeType);
    const sourceInfo = resolveSourceInfo(maps, sourceKind, sourceId);
    const sessionId = groupChatId ? run?.request.target.groupSessionId : run?.request.target.sessionId;
    const sessionTitle =
      sourceKind === 'group'
        ? sessionId
          ? maps.groupSessions.get(sessionId)?.title
          : undefined
        : sessionId
          ? maps.sessions.get(sessionId)?.title
          : undefined;
    const artifactPath = artifacts?.filePath?.(art.id);
    const available = artifactPath ? existsSync(artifactPath) : true;
    const createdAt =
      typeof art.createdAt === 'number' && Number.isFinite(art.createdAt)
        ? art.createdAt
        : (run?.endedAt ?? run?.createdAt ?? 0);

    return {
      id: `art:${art.id}`,
      entryKind: 'artifact',
      origin: 'artifact',
      name: art.name,
      category: classifyLibraryCategory(art.name, mimeType),
      mimeType,
      bytes: art.bytes,
      sha256: art.sha256,
      ...(dangerous ? { dangerous: true } : {}),
      createdAt,
      status: available ? 'available' : 'missing',
      provenance: {
        sourceKind,
        sourceId,
        sourceName: sourceInfo.name,
        ...(sourceInfo.archived ? { sourceArchived: true } : {}),
        ...(sourceInfo.avatar ? { sourceAvatar: sourceInfo.avatar } : {}),
        ...(sourceInfo.avatarColor ? { sourceAvatarColor: sourceInfo.avatarColor } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(sessionTitle ? { sessionTitle } : {}),
        runId: art.runId,
        ...(run?.status ? { runStatus: run.status } : {}),
      },
    };
  }

  function collectAllLibraryItems(optionsInput: {
    policy?: PrincipalAclPolicy;
    includeWorkspaceDocs: boolean;
    forceRefresh?: boolean;
  }): { items: LibraryItem[]; maps: LookupMaps } {
    const rawAttachments = store.list<AttachmentMeta>(STORE_TABLES.attachments);
    const rawArtifacts = store.list<ArtifactRecord>(STORE_TABLES.artifacts);
    const fallbackMsgs = buildAttachmentMessageFallbackIndex(rawAttachments);
    const maps = buildScopedLookupMaps(rawAttachments, rawArtifacts, fallbackMsgs);

    const l1Entries: Array<{ item: LibraryItem; uploadedByPrincipalId?: string }> = [];
    const l1HashesByBot = new Map<string, Set<string>>();

    for (const att of rawAttachments) {
      const item = buildSingleAttachmentItem(att, maps, fallbackMsgs.get(att.id));
      if (!item) continue;
      l1Entries.push({ item, uploadedByPrincipalId: att.uploadedByPrincipalId });

      if (item.provenance.sourceKind === 'bot' && att.sha256) {
        let set = l1HashesByBot.get(item.provenance.sourceId);
        if (!set) {
          set = new Set<string>();
          l1HashesByBot.set(item.provenance.sourceId, set);
        }
        set.add(att.sha256);
      }
    }

    for (const art of rawArtifacts) {
      const item = buildSingleArtifactItem(art, maps);
      if (!item) continue;
      l1Entries.push({ item });
    }

    syncSqlMaterializedTable(l1Entries.map((entry) => entry.item));

    const visibleItems: LibraryItem[] = [];
    for (const entry of l1Entries) {
      if (isItemAccessibleByPolicy(entry.item, optionsInput.policy, maps, entry.uploadedByPrincipalId)) {
        visibleItems.push(entry.item);
      }
    }

    // L2: Bot default isolated workspaces (allowlisted docs only, never external workspaces).
    const allowWorkspaceDocs =
      optionsInput.includeWorkspaceDocs &&
      (!optionsInput.policy ||
        isOwnerPolicy(optionsInput.policy) ||
        optionsInput.policy.capabilities.workspaceBrowseAndDiff === true);

    if (allowWorkspaceDocs && dataRoot) {
      for (const bot of maps.bots.values()) {
        if (bot.archived === true) continue;
        if (
          optionsInput.policy &&
          !isOwnerPolicy(optionsInput.policy) &&
          !isBotReadable(getBotGrantMode(optionsInput.policy, bot.id))
        ) {
          continue;
        }
        const docs = scanDefaultBotWorkspace(bot, optionsInput.forceRefresh);
        const l1Hashes = l1HashesByBot.get(bot.id);
        for (const doc of docs) {
          if (doc.sha256 && l1Hashes?.has(doc.sha256)) continue; // Deduplicate against L1 managed attachment of same BOT.
          visibleItems.push({
            id: doc.id,
            entryKind: 'workspace_doc',
            origin: 'workspace_doc',
            name: doc.name,
            category: doc.category,
            mimeType: doc.mimeType,
            bytes: doc.bytes,
            sha256: doc.sha256,
            ...(doc.dangerous ? { dangerous: true } : {}),
            createdAt: doc.mtimeMs,
            status: 'available',
            provenance: {
              sourceKind: 'bot',
              sourceId: bot.id,
              sourceName: bot.name || bot.id,
              ...(bot.avatar ? { sourceAvatar: bot.avatar } : {}),
              ...(bot.avatarColor ? { sourceAvatarColor: bot.avatarColor } : {}),
              workspaceRelPath: doc.relPath,
            },
          });
        }
      }
    }

    return { items: visibleItems, maps };
  }

  function resolveWorkspaceDocTarget(
    itemId: string,
    policy: PrincipalAclPolicy | undefined,
    maps?: LookupMaps,
  ): { bot: BotRecord; targetReal: string; normalizedRel: string; info: Stats } | undefined {
    const decoded = decodeWorkspaceDocId(itemId);
    if (!decoded || !dataRoot) return undefined;
    if (policy && !isOwnerPolicy(policy)) {
      if (!policy.capabilities.workspaceBrowseAndDiff) {
        throw new HostError('ACL_FORBIDDEN', { capability: 'workspaceBrowseAndDiff' });
      }
      if (!isBotReadable(getBotGrantMode(policy, decoded.botId))) {
        throw new HostError('LIBRARY_ITEM_NOT_FOUND');
      }
    }
    const bot = maps ? maps.bots.get(decoded.botId) : store.get<BotRecord>(STORE_TABLES.bots, decoded.botId);
    if (
      !bot ||
      bot.archived === true ||
      !bot.workspacePath ||
      !isDefaultBotWorkspace(dataRoot, bot.id, bot.workspacePath)
    ) {
      throw new HostError('LIBRARY_ITEM_NOT_FOUND');
    }
    if (
      isSensitiveWorkspacePath(decoded.relPath) ||
      hasDisallowedWorkspaceSegment(decoded.relPath) ||
      !isWorkspaceLibraryWhitelistFile(basename(decoded.relPath))
    ) {
      throw new HostError('SENSITIVE_PATH_BLOCKED');
    }
    let rootReal: string;
    let targetReal: string;
    try {
      rootReal = realpathSync(bot.workspacePath);
      const candidate = resolve(rootReal, decoded.relPath);
      if (!within(rootReal, candidate)) throw new HostError('RESOURCE_OUT_OF_SCOPE');
      targetReal = realpathSync(candidate);
      if (!within(rootReal, targetReal)) throw new HostError('RESOURCE_OUT_OF_SCOPE');
    } catch (err) {
      if (err instanceof HostError) throw err;
      throw new HostError('LIBRARY_ITEM_NOT_FOUND');
    }
    const normalizedRel = relative(rootReal, targetReal).replace(/\\/g, '/');
    if (
      !normalizedRel ||
      normalizedRel.startsWith('..') ||
      hasDisallowedWorkspaceSegment(normalizedRel) ||
      isSensitiveWorkspacePath(normalizedRel) ||
      !isWorkspaceLibraryWhitelistFile(basename(targetReal))
    ) {
      throw new HostError('SENSITIVE_PATH_BLOCKED');
    }
    let info: Stats;
    try {
      info = statSync(targetReal);
    } catch {
      throw new HostError('LIBRARY_ITEM_NOT_FOUND');
    }
    if (!info.isFile() || info.size <= 0 || info.size > WORKSPACE_SCAN_MAX_FILE_BYTES) {
      throw new HostError('RESOURCE_UNREADABLE');
    }
    return { bot, targetReal, normalizedRel, info };
  }

  function resolveSingleItemMeta(itemId: string, policy: PrincipalAclPolicy | undefined): LibraryItem {
    if (itemId.startsWith('att:')) {
      const attId = itemId.slice(4);
      const meta = store.get<AttachmentMeta>(STORE_TABLES.attachments, attId);
      if (!meta) throw new HostError('LIBRARY_ITEM_NOT_FOUND');
      const fallback =
        !meta.messageId && !meta.runId ? buildAttachmentMessageFallbackIndex([meta]).get(meta.id) : undefined;
      const maps = buildLookupMapsForAttachment(meta, fallback);
      const item = buildSingleAttachmentItem(meta, maps, fallback);
      if (!item || !isItemAccessibleByPolicy(item, policy, maps, meta.uploadedByPrincipalId)) {
        throw new HostError('LIBRARY_ITEM_NOT_FOUND');
      }
      return item;
    }
    if (itemId.startsWith('art:')) {
      const artId = itemId.slice(4);
      const art = store.get<ArtifactRecord>(STORE_TABLES.artifacts, artId);
      if (!art) throw new HostError('LIBRARY_ITEM_NOT_FOUND');
      const maps = buildLookupMapsForArtifact(art);
      const item = buildSingleArtifactItem(art, maps);
      if (!item || !isItemAccessibleByPolicy(item, policy, maps)) {
        throw new HostError('LIBRARY_ITEM_NOT_FOUND');
      }
      return item;
    }
    const ws = resolveWorkspaceDocTarget(itemId, policy);
    if (ws) {
      const name = basename(ws.targetReal);
      const { mimeType, dangerous } = classifyAttachment(name);
      const sha256 =
        ws.info.size <= WORKSPACE_EAGER_HASH_MAX_BYTES
          ? computeFileSha256(ws.targetReal, ws.info.mtimeMs, ws.info.size)
          : '';
      return {
        id: encodeWorkspaceDocId(ws.bot.id, ws.normalizedRel),
        entryKind: 'workspace_doc',
        origin: 'workspace_doc',
        name,
        category: classifyLibraryCategory(name, mimeType),
        mimeType,
        bytes: ws.info.size,
        sha256,
        ...(dangerous ? { dangerous: true } : {}),
        createdAt: Math.floor(ws.info.mtimeMs),
        status: 'available',
        provenance: {
          sourceKind: 'bot',
          sourceId: ws.bot.id,
          sourceName: ws.bot.name || ws.bot.id,
          ...(ws.bot.avatar ? { sourceAvatar: ws.bot.avatar } : {}),
          ...(ws.bot.avatarColor ? { sourceAvatarColor: ws.bot.avatarColor } : {}),
          workspaceRelPath: ws.normalizedRel,
        },
      };
    }
    throw new HostError('LIBRARY_ITEM_NOT_FOUND');
  }

  function resolveSingleItemWithBytes(
    itemId: string,
    policy: PrincipalAclPolicy | undefined,
    requireDownloadCapability: boolean,
  ): ResolvedLibraryFileBytes {
    if (policy && !isOwnerPolicy(policy) && requireDownloadCapability && !policy.capabilities.artifactDownload) {
      throw new HostError('ACL_FORBIDDEN', { capability: 'artifactDownload' });
    }

    if (itemId.startsWith('att:')) {
      const attId = itemId.slice(4);
      const meta = store.get<AttachmentMeta>(STORE_TABLES.attachments, attId);
      if (!meta) throw new HostError('LIBRARY_ITEM_NOT_FOUND');
      const fallback =
        !meta.messageId && !meta.runId ? buildAttachmentMessageFallbackIndex([meta]).get(meta.id) : undefined;
      const maps = buildLookupMapsForAttachment(meta, fallback);
      const item = buildSingleAttachmentItem(meta, maps, fallback);
      if (!item || !isItemAccessibleByPolicy(item, policy, maps, meta.uploadedByPrincipalId)) {
        throw new HostError('LIBRARY_ITEM_NOT_FOUND');
      }
      const bytes = attachments.readBlob(meta);
      const owner: ObjectRef = meta.owner ?? { kind: 'bot', id: meta.botId };
      const localPath = attachments.readAttachmentFilePath(owner, attId).path;
      return { item, bytes, localPath };
    }

    if (itemId.startsWith('art:')) {
      const artId = itemId.slice(4);
      const art = store.get<ArtifactRecord>(STORE_TABLES.artifacts, artId);
      if (!art || !artifacts) throw new HostError('LIBRARY_ITEM_NOT_FOUND');
      const maps = buildLookupMapsForArtifact(art);
      const item = buildSingleArtifactItem(art, maps);
      if (!item || !isItemAccessibleByPolicy(item, policy, maps)) {
        throw new HostError('LIBRARY_ITEM_NOT_FOUND');
      }
      const { bytes } = artifacts.read(art.id, art.runId);
      const localPath = artifacts.filePath?.(art.id);
      return { item, bytes, localPath };
    }

    const ws = resolveWorkspaceDocTarget(itemId, policy);
    if (ws) {
      const bytes = readFileSync(ws.targetReal);
      const name = basename(ws.targetReal);
      const { mimeType, dangerous } = classifyAttachment(name);
      const item: LibraryItem = {
        id: encodeWorkspaceDocId(ws.bot.id, ws.normalizedRel),
        entryKind: 'workspace_doc',
        origin: 'workspace_doc',
        name,
        category: classifyLibraryCategory(name, mimeType),
        mimeType,
        bytes: bytes.byteLength,
        sha256: sha256Buffer(bytes),
        ...(dangerous ? { dangerous: true } : {}),
        createdAt: Math.floor(ws.info.mtimeMs),
        status: 'available',
        provenance: {
          sourceKind: 'bot',
          sourceId: ws.bot.id,
          sourceName: ws.bot.name || ws.bot.id,
          ...(ws.bot.avatar ? { sourceAvatar: ws.bot.avatar } : {}),
          ...(ws.bot.avatarColor ? { sourceAvatarColor: ws.bot.avatarColor } : {}),
          workspaceRelPath: ws.normalizedRel,
        },
      };
      return { item, bytes, localPath: ws.targetReal };
    }

    throw new HostError('LIBRARY_ITEM_NOT_FOUND');
  }

  function buildPreviewPayload(
    item: LibraryItem,
    bytes: Buffer,
    requestedSheet?: string,
    isRemote = false,
    thumbnail = false,
  ): LibraryPreviewPayload {
    return {
      item,
      ...buildUnifiedFilePreview({ name: item.name, mimeType: item.mimeType, category: item.category }, bytes, {
        requestedSheet,
        isRemote,
        thumbnail,
      }),
    };
  }

  const handlers: Handlers = {
    'library.list': (input): LibraryListResponse => {
      const principalId = optionalText(input.principalId, 'principalId', 128);
      const policy = resolvePolicy(principalId);
      const query = (optionalText(input.query, 'query', 200) ?? '').trim().toLowerCase();
      const sourceKindRaw = optionalText(input.sourceKind, 'sourceKind', 32);
      const sourceKind =
        sourceKindRaw === 'bot' || sourceKindRaw === 'group' || sourceKindRaw === 'flow' ? sourceKindRaw : undefined;
      const sourceId = optionalText(input.sourceId, 'sourceId', 200)?.trim() || undefined;
      const originRaw = optionalText(input.origin, 'origin', 32);
      const origin =
        originRaw === 'upload' ||
        originRaw === 'deliverable' ||
        originRaw === 'generated' ||
        originRaw === 'annotation' ||
        originRaw === 'artifact' ||
        originRaw === 'workspace_doc'
          ? originRaw
          : undefined;
      const categoryRaw = optionalText(input.category, 'category', 32);
      const category = (LIBRARY_CATEGORIES as readonly string[]).includes(categoryRaw ?? '')
        ? (categoryRaw as LibraryCategory)
        : undefined;
      const sortRaw = optionalText(input.sort, 'sort', 32);
      const sort: LibrarySortMode = sortRaw === 'largest' || sortRaw === 'name' ? sortRaw : 'newest';
      const includeWorkspaceDocs = input.includeWorkspaceDocs !== false;
      const forceRefresh = input.refresh === true;
      const limit = input.limit === undefined ? DEFAULT_PAGE_LIMIT : integer(input.limit, 'limit', 1, MAX_PAGE_LIMIT);
      const cursorRaw = optionalText(input.cursor, 'cursor', 64);
      const offset = cursorRaw ? Math.max(0, Number.parseInt(cursorRaw, 10) || 0) : 0;

      const { items: allAccessible } = collectAllLibraryItems({
        policy,
        includeWorkspaceDocs,
        forceRefresh,
      });

      // Compute source facets across all accessible items (filtered only by query/origin if present).
      const matchesQuery = (item: LibraryItem): boolean => {
        if (!query) return true;
        return (
          item.name.toLowerCase().includes(query) ||
          (item.caption?.toLowerCase().includes(query) ?? false) ||
          item.provenance.sourceName.toLowerCase().includes(query) ||
          (item.provenance.sessionTitle?.toLowerCase().includes(query) ?? false) ||
          (item.provenance.workspaceRelPath?.toLowerCase().includes(query) ?? false)
        );
      };

      const sourceMap = new Map<string, LibrarySourceFacet>();
      for (const item of allAccessible) {
        if (!matchesQuery(item)) continue;
        const key = `${item.provenance.sourceKind}:${item.provenance.sourceId}`;
        const existing = sourceMap.get(key);
        if (existing) {
          existing.count += 1;
        } else {
          sourceMap.set(key, {
            kind: item.provenance.sourceKind,
            id: item.provenance.sourceId,
            name: item.provenance.sourceName,
            count: 1,
            ...(item.provenance.sourceArchived ? { archived: true } : {}),
            ...(item.provenance.sourceAvatar ? { avatar: item.provenance.sourceAvatar } : {}),
            ...(item.provenance.sourceAvatarColor ? { avatarColor: item.provenance.sourceAvatarColor } : {}),
          });
        }
      }

      // Apply query + source + origin filters before computing category facets.
      const scoped = allAccessible.filter((item) => {
        if (!matchesQuery(item)) return false;
        if (sourceKind && item.provenance.sourceKind !== sourceKind) return false;
        if (sourceId && item.provenance.sourceId !== sourceId) return false;
        if (origin && item.origin !== origin) return false;
        return true;
      });

      const byCategory = emptyCategoryCounts();
      const byOrigin: Partial<Record<LibraryOrigin, number>> = {};
      for (const item of scoped) {
        byCategory[item.category] += 1;
        byOrigin[item.origin] = (byOrigin[item.origin] ?? 0) + 1;
      }

      const filtered = category ? scoped.filter((item) => item.category === category) : scoped;

      filtered.sort((a, b) => {
        if (sort === 'largest') return b.bytes - a.bytes || b.createdAt - a.createdAt || a.id.localeCompare(b.id);
        if (sort === 'name') return a.name.localeCompare(b.name) || b.createdAt - a.createdAt;
        return b.createdAt - a.createdAt || b.id.localeCompare(a.id);
      });

      const pageItems = filtered.slice(offset, offset + limit);
      const nextCursor = offset + pageItems.length < filtered.length ? String(offset + pageItems.length) : undefined;
      const sources = [...sourceMap.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

      return {
        items: pageItems,
        ...(nextCursor ? { nextCursor } : {}),
        facets: {
          total: scoped.length,
          byCategory,
          byOrigin,
          sources,
        },
      };
    },

    'library.get': (input): LibraryItem => {
      const itemId = text(input.itemId ?? input.id, 'itemId', 512);
      const principalId = optionalText(input.principalId, 'principalId', 128);
      const policy = resolvePolicy(principalId);
      return resolveSingleItemMeta(itemId, policy);
    },

    'library.preview': (input): LibraryPreviewPayload => {
      const itemId = text(input.itemId ?? input.id, 'itemId', 512);
      const sheet = optionalText(input.sheet, 'sheet', 120);
      const principalId = optionalText(input.principalId, 'principalId', 128);
      const isRemote = input.remote === true;
      const thumbnail = input.thumbnail === true;
      const policy = resolvePolicy(principalId);
      if (!thumbnail) {
        if (policy && !isOwnerPolicy(policy) && !policy.capabilities.artifactDownload) {
          throw new HostError('ACL_FORBIDDEN', { capability: 'artifactDownload' });
        }
        const metaItem = resolveSingleItemMeta(itemId, policy);
        const normalizedMime = classifyAttachment(metaItem.name, metaItem.mimeType).mimeType;
        if (isInlinePlayableVideo(metaItem.name, normalizedMime)) {
          if (metaItem.status !== 'available') {
            throw new HostError('LIBRARY_ITEM_NOT_FOUND');
          }
          const item = normalizedMime !== metaItem.mimeType ? { ...metaItem, mimeType: normalizedMime } : metaItem;
          if (item.bytes > MAX_ATTACHMENT_BYTES) {
            return { item, previewKind: 'unsupported', reason: 'FILE_TOO_LARGE_FOR_PREVIEW' };
          }
          if (isRemote) {
            return { item, previewKind: 'video', reason: 'TRANSFER_REQUIRED' };
          }
          return { item, previewKind: 'video' };
        }
      }
      const resolved = resolveSingleItemWithBytes(itemId, policy, true);
      return buildPreviewPayload(resolved.item, resolved.bytes, sheet, isRemote, thumbnail);
    },

    'library.stageToTarget': (input): LibraryStageToTargetResult => {
      const itemId = text(input.itemId ?? input.id, 'itemId', 512);
      const targetKindRaw = text(input.targetKind ?? 'bot', 'targetKind', 32);
      if (targetKindRaw !== 'bot') {
        throw new HostError('INVALID_FIELD', { field: 'targetKind' });
      }
      const targetId = text(input.targetId ?? input.botId, 'targetId', 200);
      const principalId = optionalText(input.principalId, 'principalId', 128);
      const policy = resolvePolicy(principalId);

      if (policy && !isOwnerPolicy(policy)) {
        if (!policy.capabilities.artifactDownload) {
          throw new HostError('ACL_FORBIDDEN', { capability: 'artifactDownload' });
        }
        if (!policy.capabilities.attachmentUpload) {
          throw new HostError('ACL_FORBIDDEN', { capability: 'attachmentUpload' });
        }
        if (!isBotWritableForChat(getBotGrantMode(policy, targetId))) {
          throw new HostError('ACL_FORBIDDEN', { scope: 'bot', botId: targetId });
        }
      }

      const targetBot = store.get<BotRecord>(STORE_TABLES.bots, targetId);
      if (!targetBot || targetBot.archived === true) {
        throw new HostError('BOT_NOT_FOUND');
      }

      const resolved = resolveSingleItemWithBytes(itemId, policy, true);
      const staged = attachments.stageBytes(
        { kind: 'bot', id: targetId },
        resolved.item.name,
        resolved.bytes,
        resolved.item.mimeType,
        {
          origin: 'upload',
          ...(policy && !isOwnerPolicy(policy) ? { uploadedByPrincipalId: policy.id } : {}),
          ...(resolved.item.caption ? { caption: resolved.item.caption } : {}),
        },
      );
      return {
        targetKind: 'bot',
        targetId,
        attachment: staged,
      };
    },
  };

  return {
    handlers,
    invalidateWorkspaceCache,
    resolveItemForLocalAction(itemId: string): ResolvedLibraryFileBytes {
      return resolveSingleItemWithBytes(itemId, undefined, false);
    },
  };
}

export type LibraryDomain = ReturnType<typeof createLibrary>;
