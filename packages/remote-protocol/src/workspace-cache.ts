/**
 * Offline Workspace Frame Cache (M15 §4):
 * Persists only sanitized BOT/Flow skeletons plus up to 3 recent sessions
 * (<= 30 plain-text messages each), auto-expires after 30 days, and supports
 * atomic per-host erasure upon revocation (4410) or unpair.
 */

import type { EntityAvatarConfig } from '@tidehand/avatar-kit';

export const WORKSPACE_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_CACHED_SESSIONS = 3;
export const MAX_CACHED_MESSAGES_PER_SESSION = 30;
const KEY_PREFIX = 'tidehand:workspace-frame:v1:';
const META_KEY_PREFIX = 'tidehand:workspace-meta:v2:';
const PAGES_KEY_PREFIX = 'tidehand:workspace-pages:v2:';

export interface KeyValueStorage {
  getItem(key: string): Promise<string | null> | string | null;
  setItem(key: string, value: string): Promise<void> | void;
  removeItem(key: string): Promise<void> | void;
}

export interface CachedBotSkeleton {
  id: string;
  name: string;
  role?: string;
  summary?: string;
  workspaceLabel?: string;
  hasWorkspace?: boolean;
  avatarColor?: string;
  avatar?: EntityAvatarConfig;
  updatedAt?: number;
}

export interface CachedFlowSkeleton {
  id: string;
  name: string;
  goal?: string;
  avatar?: EntityAvatarConfig;
  scheduleSummary?: string;
  updatedAt?: number;
}

export interface CachedSessionSnapshot {
  botId: string;
  sessionId: string;
  title?: string;
  lastSeq: number;
  updatedAt: number;
  messages: Array<{ id: string; role: 'user' | 'assistant'; text: string; createdAt: number }>;
}

export interface WorkspaceFrameDocument {
  v: 1;
  hostId: string;
  savedAt: number;
  writeId?: string;
  bots: CachedBotSkeleton[];
  flows: CachedFlowSkeleton[];
  recentSessions: CachedSessionSnapshot[];
}

interface WorkspaceMetaDocument {
  v: 2;
  hostId: string;
  savedAt: number;
  writeId: string;
  bots: CachedBotSkeleton[];
  flows: CachedFlowSkeleton[];
}

interface WorkspacePagesDocument {
  v: 2;
  hostId: string;
  savedAt: number;
  writeId: string;
  recentSessions: CachedSessionSnapshot[];
}

export class WorkspaceFrameCache {
  private writeCounter = 0;

  constructor(
    private readonly storage: KeyValueStorage,
    private readonly now: () => number = Date.now,
  ) {}

  private key(hostId: string): string {
    return `${KEY_PREFIX}${hostId}`;
  }

  private metaKey(hostId: string): string {
    return `${META_KEY_PREFIX}${hostId}`;
  }

  private pagesKey(hostId: string): string {
    return `${PAGES_KEY_PREFIX}${hostId}`;
  }

  private nextWriteId(): string {
    this.writeCounter += 1;
    return `${this.now()}-${this.writeCounter}`;
  }

  /**
   * Fast cold-start read that decrypts only the lightweight metadata file (BOT/Flow lists)
   * without waiting to decode larger cached message pages.
   */
  async readSkeletonFast(
    hostId: string,
  ): Promise<Pick<WorkspaceFrameDocument, 'hostId' | 'savedAt' | 'bots' | 'flows' | 'writeId'> | null> {
    const rawMeta = await this.storage.getItem(this.metaKey(hostId));
    if (rawMeta) {
      try {
        const parsed = JSON.parse(rawMeta) as Partial<WorkspaceMetaDocument>;
        if (parsed?.v === 2 && parsed.hostId === hostId && typeof parsed.savedAt === 'number') {
          if (this.now() - parsed.savedAt > WORKSPACE_CACHE_TTL_MS) {
            await this.wipeHost(hostId);
            return null;
          }
          return {
            hostId: parsed.hostId,
            savedAt: parsed.savedAt,
            writeId: parsed.writeId,
            bots: Array.isArray(parsed.bots) ? parsed.bots : [],
            flows: Array.isArray(parsed.flows) ? parsed.flows : [],
          };
        }
      } catch {
        // Fall through to legacy v1 single-key cache.
      }
    }
    const legacy = await this.readLegacyV1(hostId);
    if (!legacy) return null;
    return {
      hostId: legacy.hostId,
      savedAt: legacy.savedAt,
      bots: legacy.bots,
      flows: legacy.flows,
    };
  }

  private async readLegacyV1(hostId: string): Promise<WorkspaceFrameDocument | null> {
    const raw = await this.storage.getItem(this.key(hostId));
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as Partial<WorkspaceFrameDocument> & { tasks?: CachedFlowSkeleton[] };
      if (!parsed || parsed.v !== 1 || parsed.hostId !== hostId || typeof parsed.savedAt !== 'number') {
        return null;
      }
      if (this.now() - parsed.savedAt > WORKSPACE_CACHE_TTL_MS) {
        await this.wipeHost(hostId);
        return null;
      }
      return {
        v: 1,
        hostId: parsed.hostId,
        savedAt: parsed.savedAt,
        bots: Array.isArray(parsed.bots) ? parsed.bots : [],
        flows: Array.isArray(parsed.flows) ? parsed.flows : Array.isArray(parsed.tasks) ? parsed.tasks : [],
        recentSessions: Array.isArray(parsed.recentSessions) ? parsed.recentSessions : [],
      };
    } catch {
      return null;
    }
  }

  async read(hostId: string): Promise<WorkspaceFrameDocument | null> {
    const meta = await this.readSkeletonFast(hostId);
    if (!meta) return null;
    let recentSessions: CachedSessionSnapshot[] = [];
    const rawPages = await this.storage.getItem(this.pagesKey(hostId));
    if (rawPages) {
      try {
        const parsed = JSON.parse(rawPages) as Partial<WorkspacePagesDocument>;
        if (parsed?.v === 2 && parsed.hostId === hostId && Array.isArray(parsed.recentSessions)) {
          recentSessions = parsed.recentSessions;
        }
      } catch {
        // Corrupt pages file still preserves fast metadata skeleton.
      }
    } else {
      const legacy = await this.readLegacyV1(hostId);
      if (legacy) recentSessions = legacy.recentSessions;
    }
    return {
      v: 1,
      hostId: meta.hostId,
      savedAt: meta.savedAt,
      ...(meta.writeId ? { writeId: meta.writeId } : {}),
      bots: meta.bots,
      flows: meta.flows,
      recentSessions,
    };
  }

  async saveSkeleton(
    hostId: string,
    patch: { bots?: CachedBotSkeleton[]; flows?: CachedFlowSkeleton[] },
  ): Promise<WorkspaceFrameDocument> {
    const existing = await this.read(hostId);
    const savedAt = this.now();
    const writeId = this.nextWriteId();
    const bots = (patch.bots ?? existing?.bots ?? []).map((b) => ({
      id: b.id,
      name: b.name,
      ...(b.role ? { role: b.role.slice(0, 120) } : {}),
      ...(b.summary ? { summary: b.summary.slice(0, 160) } : {}),
      ...(b.workspaceLabel ? { workspaceLabel: b.workspaceLabel.slice(0, 80) } : {}),
      ...(typeof b.hasWorkspace === 'boolean' ? { hasWorkspace: b.hasWorkspace } : {}),
      ...(b.avatarColor ? { avatarColor: b.avatarColor } : {}),
      ...(b.avatar ? { avatar: b.avatar } : {}),
      ...(b.updatedAt ? { updatedAt: b.updatedAt } : {}),
    }));
    const flows = (patch.flows ?? existing?.flows ?? []).map((f) => ({
      id: f.id,
      name: f.name,
      ...(f.goal ? { goal: f.goal.slice(0, 160) } : {}),
      ...(f.avatar ? { avatar: f.avatar } : {}),
      ...(f.scheduleSummary ? { scheduleSummary: f.scheduleSummary } : {}),
      ...(f.updatedAt ? { updatedAt: f.updatedAt } : {}),
    }));
    const metaDoc: WorkspaceMetaDocument = { v: 2, hostId, savedAt, writeId, bots, flows };
    await this.storage.setItem(this.metaKey(hostId), JSON.stringify(metaDoc));
    const recentSessions = existing?.recentSessions ?? [];
    return { v: 1, hostId, savedAt, writeId, bots, flows, recentSessions };
  }

  async saveSessionSnapshot(hostId: string, snapshot: CachedSessionSnapshot): Promise<void> {
    const existing = (await this.read(hostId)) ?? {
      v: 1 as const,
      hostId,
      savedAt: this.now(),
      bots: [],
      flows: [],
      recentSessions: [],
    };

    const trimmed: CachedSessionSnapshot = {
      botId: snapshot.botId,
      sessionId: snapshot.sessionId,
      ...(snapshot.title ? { title: snapshot.title.slice(0, 120) } : {}),
      lastSeq: snapshot.lastSeq,
      updatedAt: snapshot.updatedAt,
      messages: snapshot.messages.slice(-MAX_CACHED_MESSAGES_PER_SESSION).map((m) => ({
        id: m.id,
        role: m.role,
        text: m.text.slice(0, 4_000),
        createdAt: m.createdAt,
      })),
    };

    const filtered = existing.recentSessions.filter((s) => s.sessionId !== trimmed.sessionId);
    filtered.unshift(trimmed);
    const savedAt = this.now();
    const writeId = existing.writeId ?? this.nextWriteId();
    const recentSessions = filtered.slice(0, MAX_CACHED_SESSIONS);
    const pagesDoc: WorkspacePagesDocument = { v: 2, hostId, savedAt, writeId, recentSessions };
    await this.storage.setItem(this.pagesKey(hostId), JSON.stringify(pagesDoc));
    if (!existing.writeId) {
      const metaDoc: WorkspaceMetaDocument = {
        v: 2,
        hostId,
        savedAt,
        writeId,
        bots: existing.bots,
        flows: existing.flows,
      };
      await this.storage.setItem(this.metaKey(hostId), JSON.stringify(metaDoc));
    }
  }

  /** Atomically wipes all cached skeletons and session snapshots for a host. */
  async wipeHost(hostId: string): Promise<void> {
    await Promise.all([
      this.storage.removeItem(this.metaKey(hostId)),
      this.storage.removeItem(this.pagesKey(hostId)),
      this.storage.removeItem(this.key(hostId)),
    ]);
  }
}
