import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import type { Item, Store } from '../../shared/host';

export const WORKSPACE_DOC_SNAPSHOTS_TABLE = 'workspace_doc_snapshots';
const MAX_DELTA_DOC_CHARS = 3_200;

export interface WorkspaceInstructionsDoc {
  fileName: string;
  content: string;
  realPath?: string;
  digest: string;
}

export interface WorkspaceDocSnapshotRecord extends Item {
  scopeKind: 'bot_chat' | 'group_chat';
  botId: string;
  sessionId: string;
  compactionKey: string;
  workspacePath?: string;
  present: boolean;
  fileName?: string;
  content?: string;
  realPath?: string;
  digest: string;
  createdAt: number;
  lastUsedAt: number;
}

const CLI_NATIVE_INSTRUCTION_FILES: Record<string, readonly string[]> = {
  antigravity: ['AGENTS.md'],
  claude: ['CLAUDE.md'],
  codex: ['AGENTS.md'],
};

function snapshotKey(
  scopeKind: 'bot_chat' | 'group_chat',
  botId: string,
  sessionId: string,
  compactionKey: string,
  workspacePath: string,
): string {
  const wsHash = createHash('sha256').update(workspacePath).digest('hex').slice(0, 16);
  return `${scopeKind}:${botId}:${sessionId}:${compactionKey}:${wsHash}`;
}

/**
 * Freezes the initial workspace instructions document per `(scopeKind, botId, sessionId, compactionKey, workspacePath)`
 * for `resume_owned` sessions so mid-session edits to `AGENTS.md` / `CLAUDE.md` never bust
 * Layer-2 KV prefix caches. Unbinding or rebinding `workspacePath` immediately scopes away
 * from the previous workspace snapshot so stale instructions never leak across repositories.
 */
export function resolveFrozenWorkspaceInstructions(params: {
  store: Store;
  scopeKind: 'bot_chat' | 'group_chat';
  botId: string;
  sessionId: string;
  compactionKey: string;
  workspacePath?: string;
  sessionMode: 'new_owned' | 'resume_owned' | 'new_ephemeral';
  hasWatermark: boolean;
  watermarkDigest?: string;
  liveDoc?: WorkspaceInstructionsDoc;
  nowMs: number;
}): {
  frozenDoc?: { fileName: string; content: string; realPath?: string };
  deltaLines: string[];
  currentDigest: string;
} {
  const normalizedWorkspacePath = typeof params.workspacePath === 'string' ? params.workspacePath.trim() : '';
  if (!normalizedWorkspacePath) {
    return {
      frozenDoc: undefined,
      deltaLines: [],
      currentDigest: 'none',
    };
  }

  const currentDigest = params.liveDoc?.digest ?? 'none';

  if (params.sessionMode !== 'resume_owned') {
    return {
      ...(params.liveDoc
        ? {
            frozenDoc: {
              fileName: params.liveDoc.fileName,
              content: params.liveDoc.content,
              realPath: params.liveDoc.realPath,
            },
          }
        : {}),
      deltaLines: [],
      currentDigest,
    };
  }

  const key = snapshotKey(
    params.scopeKind,
    params.botId,
    params.sessionId,
    params.compactionKey,
    normalizedWorkspacePath,
  );
  let snapshot = params.store.get<WorkspaceDocSnapshotRecord>(WORKSPACE_DOC_SNAPSHOTS_TABLE, key);
  const createdFreshSnapshot = !snapshot;

  if (!snapshot) {
    snapshot = params.store.put<WorkspaceDocSnapshotRecord>(WORKSPACE_DOC_SNAPSHOTS_TABLE, {
      id: key,
      scopeKind: params.scopeKind,
      botId: params.botId,
      sessionId: params.sessionId,
      compactionKey: params.compactionKey,
      workspacePath: normalizedWorkspacePath,
      present: Boolean(params.liveDoc),
      ...(params.liveDoc
        ? {
            fileName: params.liveDoc.fileName,
            content: params.liveDoc.content,
            realPath: params.liveDoc.realPath,
          }
        : {}),
      digest: currentDigest,
      createdAt: params.nowMs,
      lastUsedAt: params.nowMs,
    });
  } else if (params.nowMs > snapshot.lastUsedAt) {
    params.store.put<WorkspaceDocSnapshotRecord>(WORKSPACE_DOC_SNAPSHOTS_TABLE, {
      ...snapshot,
      lastUsedAt: params.nowMs,
    });
  }

  const frozenDoc =
    snapshot.present && snapshot.fileName && snapshot.content
      ? {
          fileName: snapshot.fileName,
          content: snapshot.content,
          realPath: snapshot.realPath,
        }
      : undefined;

  const baselineDigest = params.hasWatermark ? (params.watermarkDigest ?? snapshot.digest) : snapshot.digest;
  const deltaLines: string[] = [];

  // Only emit mid-session delta for an already-frozen snapshot of the same workspace (never emit
  // spurious file-removed deltas immediately after rebinding to a different repository).
  if (!createdFreshSnapshot && params.hasWatermark && currentDigest !== baselineDigest) {
    if (params.liveDoc) {
      const truncated = params.liveDoc.content.length > MAX_DELTA_DOC_CHARS;
      const body = truncated
        ? `${params.liveDoc.content.slice(0, MAX_DELTA_DOC_CHARS)}\n[Truncated; read ${params.liveDoc.fileName} directly for the full text.]`
        : params.liveDoc.content;
      deltaLines.push(`Workspace instructions updated (${params.liveDoc.fileName}):`, body);
    } else if (snapshot.fileName) {
      deltaLines.push(
        `Workspace instructions file (${snapshot.fileName}) was removed from the workspace; follow the remaining active instructions.`,
      );
    }
  }

  return { frozenDoc, deltaLines, currentDigest };
}

export function removeSessionWorkspaceDocSnapshots(store: Store, sessionId: string): void {
  const lanePrefix = `${sessionId}:`;
  for (const row of store.list<WorkspaceDocSnapshotRecord>(WORKSPACE_DOC_SNAPSHOTS_TABLE)) {
    if (row.sessionId === sessionId || row.sessionId.startsWith(lanePrefix)) {
      store.remove(WORKSPACE_DOC_SNAPSHOTS_TABLE, row.id);
    }
  }
}

export function removeBotWorkspaceDocSnapshots(store: Store, botId: string): void {
  for (const row of store.list<WorkspaceDocSnapshotRecord>(WORKSPACE_DOC_SNAPSHOTS_TABLE)) {
    if (row.botId === botId) {
      store.remove(WORKSPACE_DOC_SNAPSHOTS_TABLE, row.id);
    }
  }
}

/**
 * Returns `true` when the selected runtime CLI natively loads the exact workspace instruction file
 * (including symlink equivalence via `realpathSync`) because native workspace mode is active with
 * `cwd === workspacePath`. Used in `dispatch.ts` to deduplicate Layer-2 injection without breaking
 * fallback to direct-API runtimes such as `pi`.
 */
export function isWorkspaceInstructionsReadByCli(params: {
  runtimeKind: string;
  nativeWorkspaceEnabled: boolean;
  workspacePath?: string;
  docFileName?: string;
  docRealPath?: string;
}): boolean {
  if (!params.nativeWorkspaceEnabled || !params.workspacePath || !params.docFileName) return false;
  const nativeFiles = CLI_NATIVE_INSTRUCTION_FILES[params.runtimeKind];
  if (!nativeFiles || nativeFiles.length === 0) return false;
  if (nativeFiles.includes(params.docFileName)) return true;

  if (!params.docRealPath) return false;
  let workspaceRoot: string;
  try {
    workspaceRoot = realpathSync(params.workspacePath);
  } catch {
    return false;
  }
  for (const candidateName of nativeFiles) {
    const candidatePath = join(workspaceRoot, candidateName);
    if (!existsSync(candidatePath)) continue;
    try {
      if (realpathSync(candidatePath) === params.docRealPath) return true;
    } catch {
      // Ignore unreadable or broken symlink candidates.
    }
  }
  return false;
}
