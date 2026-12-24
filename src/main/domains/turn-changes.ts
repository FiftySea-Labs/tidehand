import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { applyPatch, createTwoFilesPatch, parsePatch, reversePatch } from 'diff';
import {
  HostError,
  type Handlers,
  type Run,
  type Store,
  type TurnChangeActionResult,
  type TurnChangeDiffHunk,
  type TurnChangeDiffLine,
  type TurnChangeFileDiff,
  type TurnChangeFileSummary,
  type TurnChangeIncompleteReason,
  type TurnChangeSetDetail,
  type TurnChangeSetSummary,
} from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { text } from './common';
import { queryTurnChangesForFlow, queryTurnChangesForSession } from '../storage/indexed-queries';
import { createGitShadowSavepoint, diffGitSavepoints, type GitSavepoint } from './git-savepoints';
import { within } from '../platform/safe-fs';
import { isSafeSshConfigOrPublicKeyPath, isSensitiveWorkspacePath } from '../policy/sensitive-paths';

export { isSafeSshConfigOrPublicKeyPath, isSensitiveWorkspacePath };

const MAX_CAPTURE_FILE_BYTES = 10 * 1024 * 1024;
const MAX_CAPTURE_TOTAL_BYTES = 12 * 1024 * 1024;

type CapturedFileState = {
  absolutePath: string;
  relativePath: string;
  beforeExists: boolean;
  beforeText: string;
  beforeSha256?: string;
  beforeMode?: number;
};

type PersistedFileSnapshot = {
  path: string;
  status: 'added' | 'modified' | 'deleted';
  beforeExists: boolean;
  beforeText: string;
  beforeSha256?: string;
  afterExists: boolean;
  afterText: string;
  afterSha256?: string;
  additions: number;
  deletions: number;
  unifiedDiff: string;
};

type PersistedTurnChangeDetail = {
  version: 1;
  reversibleFormat: 'exact-text-v1';
  id: string;
  botId: string;
  sessionId: string;
  runId: string;
  anchorMessageId: string;
  cwd: string;
  unifiedDiff: string;
  files: PersistedFileSnapshot[];
};

type PendingTurn = {
  id: string;
  botId: string;
  sessionId: string;
  runId: string;
  anchorMessageId: string;
  cwd: string;
  projectId?: string;
  createdAt: number;
  captured: Map<string, CapturedFileState>;
  capturedBytes: number;
  incompleteReasons: Set<TurnChangeIncompleteReason>;
  gitBefore?: GitSavepoint;
  gitBeforePromise?: Promise<void>;
  gitBeforeSettled?: boolean;
};

type InFlightFinalization = {
  id: string;
  botId: string;
  sessionId: string;
  anchorMessageId: string;
  cwd: string;
  cancelled: boolean;
  mutated: boolean;
  concurrentTainted: boolean;
};

export interface FinalizeTurnOptions {
  onAsyncChangeSet?: (summary: TurnChangeSetSummary) => void;
}

function sha256Text(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function isBinaryBuffer(buf: Buffer): boolean {
  const sample = buf.subarray(0, Math.min(buf.length, 8_192));
  return sample.includes(0);
}

function countDiffStats(unified: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  const parsed = parsePatch(unified);
  for (const patch of parsed) {
    for (const hunk of patch.hunks) {
      for (const line of hunk.lines) {
        if (line.startsWith('+')) additions++;
        else if (line.startsWith('-')) deletions++;
      }
    }
  }
  return { additions, deletions };
}

function parseHunksFromUnified(unified: string): TurnChangeDiffHunk[] {
  const parsed = parsePatch(unified);
  const hunks: TurnChangeDiffHunk[] = [];
  for (const patch of parsed) {
    for (const hunk of patch.hunks) {
      let oldLine = hunk.oldStart;
      let newLine = hunk.newStart;
      const lines: TurnChangeDiffLine[] = [];
      for (const raw of hunk.lines) {
        if (raw.startsWith('\\')) continue;
        if (raw.startsWith('+')) {
          lines.push({ type: 'add', newLine: newLine++, text: raw.slice(1) });
        } else if (raw.startsWith('-')) {
          lines.push({ type: 'del', oldLine: oldLine++, text: raw.slice(1) });
        } else {
          lines.push({ type: 'context', oldLine: oldLine++, newLine: newLine++, text: raw.slice(1) });
        }
      }
      hunks.push({
        header: `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`,
        oldStart: hunk.oldStart,
        oldLines: hunk.oldLines,
        newStart: hunk.newStart,
        newLines: hunk.newLines,
        lines,
      });
    }
  }
  return hunks;
}

function safeResolveTarget(cwd: string, relPath: string): string {
  const realRoot = realpathSync(cwd);
  const full = resolve(realRoot, relPath);
  if (!within(realRoot, full)) throw new HostError('RESOURCE_OUT_OF_SCOPE');
  return full;
}

function readCurrentDiskState(fullPath: string): { exists: boolean; text?: string; sha256?: string; binary?: boolean } {
  if (!existsSync(fullPath)) return { exists: false };
  const stat = statSync(fullPath);
  if (!stat.isFile()) return { exists: true, binary: true };
  if (stat.size > MAX_CAPTURE_FILE_BYTES) return { exists: true, binary: true };
  const buf = readFileSync(fullPath);
  if (isBinaryBuffer(buf)) return { exists: true, binary: true };
  const content = buf.toString('utf8');
  return { exists: true, text: content, sha256: sha256Text(content) };
}

/**
 * Manages per-turn workspace file change capture (L1 controlled CoW + jsdiff + L2 Git shadow savepoints),
 * unified diff inspection, conflict-safe Undo/Reapply, and Rewind file rollback with pre-rollback snapshots.
 */
export function createTurnChanges(
  store: Store,
  root?: string,
  assertSession?: (botId: string, sessionId: string) => void,
  assertFlow?: (flowId: string) => void,
  options?: { onChange?: (summary: TurnChangeSetSummary) => void },
) {
  const pendingByRun = new Map<string, PendingTurn>();
  const activeCountByWorkspace = new Map<string, number>();
  const pendingGitTasks = new Set<Promise<void>>();
  const gitQueueByCwd = new Map<string, Promise<void>>();
  const inFlightFinalizations = new Map<string, InFlightFinalization>();

  function trackGitTask(task: Promise<void>): Promise<void> {
    pendingGitTasks.add(task);
    void task.finally(() => {
      pendingGitTasks.delete(task);
    });
    return task;
  }

  function enqueueGitOp<T>(cwd: string, fn: () => Promise<T>): Promise<T> {
    const prev = gitQueueByCwd.get(cwd) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    gitQueueByCwd.set(cwd, tail);
    void trackGitTask(tail);
    void tail.finally(() => {
      if (gitQueueByCwd.get(cwd) === tail) {
        gitQueueByCwd.delete(cwd);
      }
    });
    return run;
  }

  async function flushPendingGitTasks(): Promise<void> {
    while (pendingGitTasks.size > 0) {
      await Promise.allSettled([...pendingGitTasks]);
    }
  }
  const memoryDetails = new Map<string, PersistedTurnChangeDetail>();
  const dir = root ? join(root, 'turn-changes') : undefined;
  if (dir) mkdirSync(dir, { recursive: true, mode: 0o700 });

  function detailPath(sessionId: string, changeSetId: string): string | undefined {
    if (!dir) return undefined;
    const safeSession = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80);
    const safeId = changeSetId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80);
    return join(dir, safeSession, `${safeId}.json`);
  }

  function writeDetail(detail: PersistedTurnChangeDetail): void {
    const dest = detailPath(detail.sessionId, detail.id);
    if (!dest) {
      memoryDetails.set(detail.id, detail);
      return;
    }
    mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
    writeFileSync(dest, JSON.stringify(detail), { encoding: 'utf8', mode: 0o600 });
  }

  function legacyFlowDetailPath(sessionId: string, changeSetId: string): string | undefined {
    if (!sessionId.startsWith('flow-run:')) return undefined;
    return detailPath(`task-run:${sessionId.slice('flow-run:'.length)}`, changeSetId);
  }

  function normalizeLoadedDetail(detail: PersistedTurnChangeDetail): PersistedTurnChangeDetail {
    const normalizedBotId = detail.botId.startsWith('task:')
      ? `flow:${detail.botId.slice('task:'.length)}`
      : detail.botId;
    const normalizedSessionId = detail.sessionId.startsWith('task-run:')
      ? `flow-run:${detail.sessionId.slice('task-run:'.length)}`
      : detail.sessionId;
    if (normalizedBotId === detail.botId && normalizedSessionId === detail.sessionId) {
      return detail;
    }
    return {
      ...detail,
      botId: normalizedBotId,
      sessionId: normalizedSessionId,
    };
  }

  function readDetail(sessionId: string, changeSetId: string): PersistedTurnChangeDetail | undefined {
    const dest = detailPath(sessionId, changeSetId);
    if (!dest) {
      const mem = memoryDetails.get(changeSetId);
      return mem ? normalizeLoadedDetail(mem) : undefined;
    }
    const candidate = existsSync(dest) ? dest : legacyFlowDetailPath(sessionId, changeSetId);
    if (!candidate || !existsSync(candidate)) return undefined;
    try {
      const parsed = JSON.parse(readFileSync(candidate, 'utf8')) as PersistedTurnChangeDetail;
      return normalizeLoadedDetail(parsed);
    } catch {
      return undefined;
    }
  }

  function removeDetail(sessionId: string, changeSetId: string): void {
    const dest = detailPath(sessionId, changeSetId);
    if (!dest) {
      memoryDetails.delete(changeSetId);
      return;
    }
    rmSync(dest, { force: true });
    const legacy = legacyFlowDetailPath(sessionId, changeSetId);
    if (legacy) rmSync(legacy, { force: true });
  }

  function beginTurn(params: {
    botId: string;
    sessionId: string;
    runId: string;
    anchorMessageId?: string;
    workspacePath?: string;
    projectId?: string;
  }): void {
    if (!params.workspacePath || !params.anchorMessageId) return;
    let realCwd: string;
    try {
      realCwd = realpathSync(params.workspacePath);
    } catch {
      return;
    }
    const priorActive = activeCountByWorkspace.get(realCwd) ?? 0;
    activeCountByWorkspace.set(realCwd, priorActive + 1);

    const incompleteReasons = new Set<TurnChangeIncompleteReason>();
    if (priorActive > 0) {
      incompleteReasons.add('concurrent-workspace');
      // Also taint any other concurrent active pending turn sharing this workspace.
      for (const other of pendingByRun.values()) {
        if (other.cwd === realCwd) other.incompleteReasons.add('concurrent-workspace');
      }
    }

    const pending: PendingTurn = {
      id: randomUUID(),
      botId: params.botId,
      sessionId: params.sessionId,
      runId: params.runId,
      anchorMessageId: params.anchorMessageId,
      cwd: realCwd,
      ...(params.projectId ? { projectId: params.projectId } : {}),
      createdAt: Date.now(),
      captured: new Map(),
      capturedBytes: 0,
      incompleteReasons,
      gitBeforeSettled: priorActive > 0,
    };
    pendingByRun.set(params.runId, pending);

    if (priorActive === 0) {
      pending.gitBeforePromise = enqueueGitOp(realCwd, async () => {
        try {
          const snap = await createGitShadowSavepoint(realCwd, params.sessionId, `before:${params.runId}`, {
            refSuffix: params.runId,
          });
          if (snap.savepoint) pending.gitBefore = snap.savepoint;
          else if (snap.blockedReason) pending.incompleteReasons.add('git-state-blocked');
        } catch {
          pending.incompleteReasons.add('git-state-blocked');
        } finally {
          pending.gitBeforeSettled = true;
        }
      });
    }
  }

  function beginFlowRun(params: { flowId: string; runId: string; workspacePath?: string; projectId?: string }): void {
    beginTurn({
      botId: `flow:${params.flowId}`,
      sessionId: `flow-run:${params.runId}`,
      runId: params.runId,
      anchorMessageId: params.runId,
      workspacePath: params.workspacePath,
      projectId: params.projectId,
    });
  }

  function setPendingProjectId(runId: string, projectId: string): void {
    const pending = pendingByRun.get(runId);
    if (pending && projectId) {
      pending.projectId = projectId;
    }
  }

  function capturePreimage(runId: string, absolutePath: string): void {
    const pending = pendingByRun.get(runId);
    if (!pending) return;
    if (!isAbsolute(absolutePath)) {
      pending.incompleteReasons.add('outside-workspace');
      return;
    }
    const normalized = resolve(absolutePath);
    if (!within(pending.cwd, normalized)) {
      pending.incompleteReasons.add('outside-workspace');
      return;
    }
    // If an earlier turn still has an in-flight background L2 Git finalization on this workspace,
    // mark that earlier finalization tainted so it does not absorb this turn's disk edits,
    // without tainting the current sequential turn.
    for (const inflight of inFlightFinalizations.values()) {
      if (inflight.cwd === pending.cwd) inflight.concurrentTainted = true;
    }
    const relPath = relative(pending.cwd, normalized).replace(/\\/g, '/');
    if (pending.captured.has(relPath)) return;
    if (isSensitiveWorkspacePath(relPath)) {
      pending.incompleteReasons.add('sensitive-file');
      return;
    }
    if (!existsSync(normalized)) {
      pending.captured.set(relPath, {
        absolutePath: normalized,
        relativePath: relPath,
        beforeExists: false,
        beforeText: '',
      });
      return;
    }
    try {
      const stat = statSync(normalized);
      if (stat.size > MAX_CAPTURE_FILE_BYTES) {
        pending.incompleteReasons.add('file-too-large');
        return;
      }
      if (pending.capturedBytes + stat.size > MAX_CAPTURE_TOTAL_BYTES) {
        pending.incompleteReasons.add('diff-too-large');
        return;
      }
      const buf = readFileSync(normalized);
      if (isBinaryBuffer(buf)) {
        pending.incompleteReasons.add('binary-file');
        return;
      }
      const content = buf.toString('utf8');
      pending.capturedBytes += buf.byteLength;
      pending.captured.set(relPath, {
        absolutePath: normalized,
        relativePath: relPath,
        beforeExists: true,
        beforeText: content,
        beforeSha256: sha256Text(content),
        beforeMode: stat.mode,
      });
    } catch {
      pending.incompleteReasons.add('read-failed');
    }
  }

  function finalizeTurnInternal(
    run: Run,
    finalizeOpts?: FinalizeTurnOptions,
  ): {
    initialSummary?: TurnChangeSetSummary;
    completionPromise?: Promise<TurnChangeSetSummary | undefined>;
  } {
    const pendingEntry = pendingByRun.get(run.id);
    if (!pendingEntry) return {};
    const pending: PendingTurn = pendingEntry;
    pendingByRun.delete(run.id);

    let workspaceReleased = false;
    const releaseWorkspace = () => {
      if (workspaceReleased) return;
      workspaceReleased = true;
      const nextCount = Math.max(0, (activeCountByWorkspace.get(pending.cwd) ?? 1) - 1);
      if (nextCount === 0) activeCountByWorkspace.delete(pending.cwd);
      else activeCountByWorkspace.set(pending.cwd, nextCount);
    };
    // Release active workspace occupancy synchronously once the turn finishes executing so
    // immediate sequential turns are never misclassified as concurrent. Git shadow savepoints
    // remain strictly FIFO-serialized per workspace via `enqueueGitOp(pending.cwd, ...)`.
    releaseWorkspace();

    const fileSnapshots: PersistedFileSnapshot[] = [];
    const seenPaths = new Set<string>();
    let totalAdditions = 0;
    let totalDeletions = 0;
    const diffChunks: string[] = [];

    // 1. Collect L1 controlled copy-on-write diffs.
    for (const [relPath, pre] of pending.captured.entries()) {
      const after = readCurrentDiskState(pre.absolutePath);
      if (after.binary) {
        pending.incompleteReasons.add('binary-file');
        continue;
      }
      const afterExists = after.exists;
      const afterText = after.text ?? '';
      if (!pre.beforeExists && !afterExists) continue;
      if (pre.beforeExists && afterExists && pre.beforeText === afterText) continue;

      const status: 'added' | 'modified' | 'deleted' =
        !pre.beforeExists && afterExists ? 'added' : pre.beforeExists && !afterExists ? 'deleted' : 'modified';
      const patch = createTwoFilesPatch(
        pre.beforeExists ? `a/${relPath}` : '/dev/null',
        afterExists ? `b/${relPath}` : '/dev/null',
        pre.beforeText,
        afterText,
        '',
        '',
        { context: 3 },
      );
      const stats = countDiffStats(patch);
      totalAdditions += stats.additions;
      totalDeletions += stats.deletions;
      diffChunks.push(patch);
      seenPaths.add(relPath);
      fileSnapshots.push({
        path: relPath,
        status,
        beforeExists: pre.beforeExists,
        beforeText: pre.beforeText,
        beforeSha256: pre.beforeSha256,
        afterExists,
        afterText,
        afterSha256: afterExists ? sha256Text(afterText) : undefined,
        additions: stats.additions,
        deletions: stats.deletions,
        unifiedDiff: patch,
      });
    }

    function persistChangeSet(
      usedGit: boolean,
      workspaceState: 'applied' | 'undone' = 'applied',
    ): TurnChangeSetSummary | undefined {
      if (fileSnapshots.length === 0) return undefined;

      const unifiedDiff = diffChunks.join('\n');
      if (Buffer.byteLength(unifiedDiff, 'utf8') > MAX_CAPTURE_TOTAL_BYTES) {
        pending.incompleteReasons.add('diff-too-large');
      }

      const incompleteReasons = [...pending.incompleteReasons];
      const isReversible =
        !pending.incompleteReasons.has('concurrent-workspace') &&
        !pending.incompleteReasons.has('opaque-tool') &&
        !pending.incompleteReasons.has('diff-too-large') &&
        fileSnapshots.every((f) => f.beforeExists || f.afterExists);

      const summary: TurnChangeSetSummary = {
        id: pending.id,
        botId: pending.botId,
        sessionId: pending.sessionId,
        runId: pending.runId,
        anchorMessageId: pending.anchorMessageId,
        cwd: pending.cwd,
        ...(pending.projectId ? { projectId: pending.projectId } : {}),
        source: seenPaths.size > 0 && usedGit ? 'hybrid' : usedGit ? 'git-shadow' : 'controlled-cow',
        state: incompleteReasons.length === 0 ? 'complete' : 'partial',
        workspaceState,
        isReversible,
        incompleteReasons,
        files: fileSnapshots.map<TurnChangeFileSummary>((f) => ({
          path: f.path,
          status: f.status,
          additions: f.additions,
          deletions: f.deletions,
          beforeSha256: f.beforeSha256,
          afterSha256: f.afterSha256,
        })),
        fileCount: fileSnapshots.length,
        additions: totalAdditions,
        deletions: totalDeletions,
        createdAt: pending.createdAt,
        completedAt: Date.now(),
      };

      writeDetail({
        version: 1,
        reversibleFormat: 'exact-text-v1',
        id: summary.id,
        botId: summary.botId,
        sessionId: summary.sessionId,
        runId: summary.runId,
        anchorMessageId: summary.anchorMessageId,
        cwd: summary.cwd,
        unifiedDiff,
        files: fileSnapshots,
      });
      store.put<TurnChangeSetSummary>(STORE_TABLES.turn_change_sets, summary);
      return summary;
    }

    const initialSummary = persistChangeSet(false, 'applied');

    // 2. Asynchronously merge L2 Git shadow savepoint diffs for opaque external edits on the
    //    per-cwd serial Git queue so the terminal settlement transaction never blocks on Git I/O.
    const needsAsyncGit =
      (Boolean(pending.gitBefore) || (Boolean(pending.gitBeforePromise) && !pending.gitBeforeSettled)) &&
      !pending.incompleteReasons.has('concurrent-workspace');

    if (!needsAsyncGit) {
      if (pending.gitBeforePromise && !pending.gitBeforeSettled) {
        const waitPromise = trackGitTask(pending.gitBeforePromise).then(() => undefined);
        return { initialSummary, completionPromise: waitPromise };
      }
      return { initialSummary };
    }

    const inflight: InFlightFinalization = {
      id: pending.id,
      botId: pending.botId,
      sessionId: pending.sessionId,
      anchorMessageId: pending.anchorMessageId,
      cwd: pending.cwd,
      cancelled: false,
      mutated: false,
      concurrentTainted: false,
    };
    inFlightFinalizations.set(pending.id, inflight);

    const completionPromise = enqueueGitOp<TurnChangeSetSummary | undefined>(pending.cwd, async () => {
      try {
        if (inflight.cancelled || !pending.gitBefore) return undefined;
        if (inflight.concurrentTainted) {
          pending.incompleteReasons.add('concurrent-workspace');
          return undefined;
        }
        const afterSnap = await createGitShadowSavepoint(pending.cwd, pending.sessionId, `after:${run.id}`, {
          refSuffix: run.id,
        });
        let usedGit = false;
        let changed = false;
        if (afterSnap.blockedReason) {
          if (!pending.incompleteReasons.has('git-state-blocked')) {
            pending.incompleteReasons.add('git-state-blocked');
            changed = true;
          }
        } else if (afterSnap.savepoint) {
          const gitDiff = await diffGitSavepoints(pending.gitBefore, afterSnap.savepoint);
          for (const gf of gitDiff.files) {
            if (seenPaths.has(gf.path) || isSensitiveWorkspacePath(gf.path)) continue;
            usedGit = true;
            changed = true;
            totalAdditions += gf.additions;
            totalDeletions += gf.deletions;
            // L2-only external diffs are reviewable; full text preimage for exact reversal is not guaranteed.
            pending.incompleteReasons.add('opaque-tool');
            fileSnapshots.push({
              path: gf.path,
              status: gf.status,
              beforeExists: gf.status !== 'added',
              beforeText: '',
              afterExists: gf.status !== 'deleted',
              afterText: '',
              additions: gf.additions,
              deletions: gf.deletions,
              unifiedDiff: gitDiff.unifiedDiff,
            });
          }
          if (usedGit && gitDiff.unifiedDiff) diffChunks.push(gitDiff.unifiedDiff);
        }
        if (!changed) return undefined;

        // Re-verify that the session/turn was not deleted, rewound, or already undone while Git I/O ran.
        if (inflight.cancelled) return undefined;
        try {
          if (pending.botId.startsWith('flow:')) assertFlow?.(pending.botId.slice(5));
          else assertSession?.(pending.botId, pending.sessionId);
        } catch {
          return undefined;
        }
        const liveSummary = store.get<TurnChangeSetSummary>(STORE_TABLES.turn_change_sets, pending.id);
        if (initialSummary && !liveSummary) return undefined;
        if (inflight.mutated || (liveSummary && liveSummary.workspaceState !== 'applied')) {
          return undefined;
        }
        if (inflight.concurrentTainted) {
          pending.incompleteReasons.add('concurrent-workspace');
          return undefined;
        }

        const persisted = persistChangeSet(usedGit, liveSummary?.workspaceState ?? 'applied');
        if (persisted) {
          finalizeOpts?.onAsyncChangeSet?.(persisted);
          options?.onChange?.(persisted);
        }
        return persisted;
      } catch {
        // Best-effort async L2 Git diff enrichment; L1 exact-text snapshots remain authoritative.
        return undefined;
      } finally {
        inFlightFinalizations.delete(pending.id);
      }
    });

    return { initialSummary, completionPromise };
  }

  function finalizeTurn(run: Run, finalizeOpts?: FinalizeTurnOptions): TurnChangeSetSummary | undefined {
    return finalizeTurnInternal(run, finalizeOpts).initialSummary;
  }

  async function finalizeTurnAsync(
    run: Run,
    finalizeOpts?: FinalizeTurnOptions,
  ): Promise<TurnChangeSetSummary | undefined> {
    const { initialSummary, completionPromise } = finalizeTurnInternal(run, finalizeOpts);
    if (!completionPromise) return initialSummary;
    const asyncSummary = await completionPromise;
    return asyncSummary ?? initialSummary;
  }

  function listForSession(botId: string, sessionId: string): TurnChangeSetSummary[] {
    return queryTurnChangesForSession(store, botId, sessionId);
  }

  function listForFlow(flowId: string, runId?: string): TurnChangeSetSummary[] {
    return queryTurnChangesForFlow(store, flowId, runId);
  }

  function checkFileForAction(
    cwd: string,
    file: PersistedFileSnapshot,
    action: 'undo' | 'reapply',
  ): { ok: true; nextExists: boolean; nextText: string } | { ok: false; reason: string } {
    let fullPath: string;
    try {
      fullPath = safeResolveTarget(cwd, file.path);
    } catch {
      return { ok: false, reason: 'Path outside workspace' };
    }
    const disk = readCurrentDiskState(fullPath);
    if (disk.binary) return { ok: false, reason: 'File is binary or too large' };

    if (action === 'undo') {
      if (file.status === 'added') {
        if (!disk.exists) return { ok: true, nextExists: false, nextText: '' };
        if (disk.sha256 === file.afterSha256) return { ok: true, nextExists: false, nextText: '' };
        return { ok: false, reason: 'File was modified externally after creation' };
      }
      if (file.status === 'deleted') {
        if (!disk.exists) return { ok: true, nextExists: true, nextText: file.beforeText };
        if (disk.sha256 === file.beforeSha256) return { ok: true, nextExists: true, nextText: file.beforeText };
        return { ok: false, reason: 'A different file now exists at the deleted path' };
      }
      // modified
      if (!disk.exists) return { ok: false, reason: 'File was deleted externally' };
      if (disk.sha256 === file.afterSha256) return { ok: true, nextExists: true, nextText: file.beforeText };
      const parsed = parsePatch(file.unifiedDiff)[0];
      if (parsed && disk.text !== undefined) {
        const reversed = reversePatch(parsed);
        const patched = applyPatch(disk.text, reversed, { fuzzFactor: 0 });
        if (patched !== false) return { ok: true, nextExists: true, nextText: patched };
      }
      return { ok: false, reason: 'File was modified externally and conflicts with recorded diff' };
    }

    // reapply
    if (file.status === 'added') {
      if (!disk.exists) return { ok: true, nextExists: true, nextText: file.afterText };
      if (disk.sha256 === file.afterSha256) return { ok: true, nextExists: true, nextText: file.afterText };
      return { ok: false, reason: 'A different file exists at target path' };
    }
    if (file.status === 'deleted') {
      if (!disk.exists) return { ok: true, nextExists: false, nextText: '' };
      if (disk.sha256 === file.beforeSha256) return { ok: true, nextExists: false, nextText: '' };
      return { ok: false, reason: 'File was modified externally before reapply delete' };
    }
    if (!disk.exists) return { ok: false, reason: 'File was deleted externally' };
    if (disk.sha256 === file.beforeSha256) return { ok: true, nextExists: true, nextText: file.afterText };
    const parsed = parsePatch(file.unifiedDiff)[0];
    if (parsed && disk.text !== undefined) {
      const patched = applyPatch(disk.text, parsed, { fuzzFactor: 0 });
      if (patched !== false) return { ok: true, nextExists: true, nextText: patched };
    }
    return { ok: false, reason: 'File was modified externally and conflicts with recorded diff' };
  }

  function applyAction(
    botId: string,
    sessionId: string,
    changeSetId: string,
    action: 'undo' | 'reapply',
  ): TurnChangeActionResult {
    if (botId.startsWith('flow:')) assertFlow?.(botId.slice(5));
    else assertSession?.(botId, sessionId);
    const summary = store.get<TurnChangeSetSummary>(STORE_TABLES.turn_change_sets, changeSetId);
    if (!summary || summary.botId !== botId || summary.sessionId !== sessionId) {
      throw new HostError('TURN_CHANGE_NOT_FOUND');
    }
    if (!summary.isReversible) throw new HostError('TURN_CHANGE_NOT_REVERSIBLE');
    const desiredState = action === 'undo' ? 'undone' : 'applied';
    if (summary.workspaceState === desiredState) {
      return { action, changed: false, summary };
    }
    const detail = readDetail(sessionId, changeSetId);
    if (!detail) throw new HostError('TURN_CHANGE_DETAIL_UNAVAILABLE');

    // Phase 1: Validate every file before mutating anything on disk (all-or-nothing conflict check).
    const plan: Array<{ fullPath: string; nextExists: boolean; nextText: string }> = [];
    const conflicts: Array<{ path: string; reason: string }> = [];
    for (const file of detail.files) {
      const check = checkFileForAction(detail.cwd, file, action);
      if (!check.ok) {
        conflicts.push({ path: file.path, reason: check.reason });
      } else {
        plan.push({
          fullPath: safeResolveTarget(detail.cwd, file.path),
          nextExists: check.nextExists,
          nextText: check.nextText,
        });
      }
    }
    if (conflicts.length > 0) {
      throw new HostError('TURN_CHANGE_CONFLICT', { conflicts });
    }

    // Phase 2: Apply all validated file writes/removals.
    for (const step of plan) {
      if (step.nextExists) {
        mkdirSync(dirname(step.fullPath), { recursive: true });
        writeFileSync(step.fullPath, step.nextText, 'utf8');
      } else if (existsSync(step.fullPath)) {
        rmSync(step.fullPath, { force: true });
      }
    }

    const inflight = inFlightFinalizations.get(changeSetId);
    if (inflight) inflight.mutated = true;
    const updated: TurnChangeSetSummary = { ...summary, workspaceState: desiredState };
    store.put<TurnChangeSetSummary>(STORE_TABLES.turn_change_sets, updated);
    return { action, changed: true, summary: updated };
  }

  /**
   * Reverts a single diff hunk within a modified file of a reversible change set
   * using exact zero-fuzz reverse patching (`fuzzFactor: 0`) so unaffected hunks stay intact.
   */
  function revertHunk(
    botId: string,
    sessionId: string,
    changeSetId: string,
    filePath: string,
    hunkIndex: number,
  ): TurnChangeSetDetail {
    if (botId.startsWith('flow:')) assertFlow?.(botId.slice(5));
    else assertSession?.(botId, sessionId);
    const summary = store.get<TurnChangeSetSummary>(STORE_TABLES.turn_change_sets, changeSetId);
    if (!summary || summary.botId !== botId || summary.sessionId !== sessionId) {
      throw new HostError('TURN_CHANGE_NOT_FOUND');
    }
    if (!summary.isReversible) throw new HostError('TURN_CHANGE_NOT_REVERSIBLE');
    const detail = readDetail(sessionId, changeSetId);
    if (!detail) throw new HostError('TURN_CHANGE_DETAIL_UNAVAILABLE');

    const fileIdx = detail.files.findIndex((f) => f.path === filePath);
    if (fileIdx < 0) throw new HostError('TURN_CHANGE_FILE_NOT_FOUND');
    const file = detail.files[fileIdx]!;
    if (file.status !== 'modified') {
      throw new HostError('TURN_CHANGE_HUNK_UNSUPPORTED');
    }

    const parsed = parsePatch(file.unifiedDiff)[0];
    if (!parsed || !Number.isInteger(hunkIndex) || hunkIndex < 0 || hunkIndex >= parsed.hunks.length) {
      throw new HostError('INVALID_FIELD', { field: 'hunkIndex' });
    }

    const fullPath = safeResolveTarget(detail.cwd, file.path);
    const disk = readCurrentDiskState(fullPath);
    if (!disk.exists || disk.binary || disk.text === undefined) {
      throw new HostError('TURN_CHANGE_CONFLICT', {
        conflicts: [{ path: file.path, reason: 'File is missing, binary, or unreadable' }],
      });
    }

    const singleHunkPatch = { ...parsed, hunks: [parsed.hunks[hunkIndex]!] };
    const reversed = reversePatch(singleHunkPatch);
    const nextText = applyPatch(disk.text, reversed, { fuzzFactor: 0 });
    if (nextText === false) {
      throw new HostError('TURN_CHANGE_CONFLICT', {
        conflicts: [{ path: file.path, reason: 'Hunk conflicts with current file contents on disk' }],
      });
    }

    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, nextText, 'utf8');

    const updatedDiff = createTwoFilesPatch(
      `a/${file.path}`,
      `b/${file.path}`,
      file.beforeText,
      nextText,
      undefined,
      undefined,
      { context: 3 },
    );
    const stats = countDiffStats(updatedDiff);
    const nextFileSnapshot: PersistedFileSnapshot = {
      ...file,
      afterText: nextText,
      afterSha256: sha256Text(nextText),
      additions: stats.additions,
      deletions: stats.deletions,
      unifiedDiff: updatedDiff,
    };
    const nextFiles = detail.files.map((item, i) => (i === fileIdx ? nextFileSnapshot : item));
    const nextUnified = nextFiles
      .map((f) => f.unifiedDiff)
      .filter(Boolean)
      .join('\n');
    const nextDetail: PersistedTurnChangeDetail = {
      ...detail,
      unifiedDiff: nextUnified,
      files: nextFiles,
    };
    writeDetail(nextDetail);

    const totalAdditions = nextFiles.reduce((sum, f) => sum + f.additions, 0);
    const totalDeletions = nextFiles.reduce((sum, f) => sum + f.deletions, 0);
    const allZero = totalAdditions === 0 && totalDeletions === 0;
    const nextSummary: TurnChangeSetSummary = {
      ...summary,
      additions: totalAdditions,
      deletions: totalDeletions,
      workspaceState: allZero ? 'undone' : summary.workspaceState,
      files: nextFiles.map((f) => ({
        path: f.path,
        status: f.status,
        additions: f.additions,
        deletions: f.deletions,
        beforeSha256: f.beforeSha256,
        afterSha256: f.afterSha256,
      })),
    };
    const inflight = inFlightFinalizations.get(changeSetId);
    if (inflight) inflight.mutated = true;
    store.put<TurnChangeSetSummary>(STORE_TABLES.turn_change_sets, nextSummary);

    return { ...nextSummary, unifiedDiff: nextUnified, diffs: buildFileDiffs(nextFiles) } satisfies TurnChangeSetDetail;
  }

  function previewRewindFiles(
    botId: string,
    sessionId: string,
    removedMessageIds: Set<string>,
  ): {
    affectedChangeSets: TurnChangeSetSummary[];
    filesToRevert: Array<{
      path: string;
      status: 'added' | 'modified' | 'deleted';
      conflict?: boolean;
      conflictReason?: string;
    }>;
    hasConflicts: boolean;
  } {
    const affected = listForSession(botId, sessionId).filter(
      (cs) => removedMessageIds.has(cs.anchorMessageId) && cs.workspaceState === 'applied',
    );
    const filesMap = new Map<
      string,
      { path: string; status: 'added' | 'modified' | 'deleted'; conflict?: boolean; conflictReason?: string }
    >();
    let hasConflicts = false;

    // Inspect in reverse chronological order (matching actual rollback order).
    for (const cs of [...affected].reverse()) {
      const detail = readDetail(sessionId, cs.id);
      if (!cs.isReversible || !detail) {
        hasConflicts = true;
        for (const f of cs.files) {
          filesMap.set(f.path, {
            path: f.path,
            status: f.status,
            conflict: true,
            conflictReason: 'Change set is not reversible',
          });
        }
        continue;
      }
      for (const f of detail.files) {
        if (filesMap.has(f.path)) continue;
        const check = checkFileForAction(detail.cwd, f, 'undo');
        if (!check.ok) {
          hasConflicts = true;
          filesMap.set(f.path, { path: f.path, status: f.status, conflict: true, conflictReason: check.reason });
        } else {
          filesMap.set(f.path, { path: f.path, status: f.status });
        }
      }
    }

    return {
      affectedChangeSets: affected,
      filesToRevert: [...filesMap.values()],
      hasConflicts,
    };
  }

  /**
   * Reverts workspace files for the specified rewound turns in reverse chronological order,
   * awaiting a pre-rollback safety snapshot (L1 file + serialized L2 Git savepoint) first
   * so no half-reverted disk state is ever captured and no user data is silently lost.
   */
  async function revertForRewind(
    botId: string,
    sessionId: string,
    removedMessageIds: Set<string>,
  ): Promise<{ revertedChangeSetCount: number; revertedFileCount: number; preRollbackSnapshotId?: string }> {
    const affected = listForSession(botId, sessionId).filter(
      (cs) => removedMessageIds.has(cs.anchorMessageId) && cs.workspaceState === 'applied',
    );
    if (affected.length === 0) return { revertedChangeSetCount: 0, revertedFileCount: 0 };

    const preRollbackSnapshotId = `pre-rollback-${Date.now()}-${randomUUID().slice(0, 8)}`;
    const preRollbackBackup: Array<{ path: string; exists: boolean; text: string }> = [];
    const seenPaths = new Set<string>();
    const cwd = affected[0]!.cwd;

    for (const cs of [...affected].reverse()) {
      const detail = readDetail(sessionId, cs.id);
      if (!cs.isReversible || !detail) {
        throw new HostError('TURN_CHANGE_NOT_REVERSIBLE', { changeSetId: cs.id });
      }
      for (const f of detail.files) {
        if (seenPaths.has(f.path)) continue;
        seenPaths.add(f.path);
        const fullPath = safeResolveTarget(detail.cwd, f.path);
        const disk = readCurrentDiskState(fullPath);
        preRollbackBackup.push({ path: f.path, exists: disk.exists, text: disk.text ?? '' });
      }
    }

    // Persist pre-rollback safety snapshot (L1 file + awaited L2 Git shadow savepoint before disk mutation).
    if (dir) {
      const safeSession = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80);
      const snapFile = join(dir, safeSession, `${preRollbackSnapshotId}.json`);
      mkdirSync(dirname(snapFile), { recursive: true, mode: 0o700 });
      writeFileSync(
        snapFile,
        JSON.stringify({ id: preRollbackSnapshotId, createdAt: Date.now(), cwd, files: preRollbackBackup }),
        {
          encoding: 'utf8',
          mode: 0o600,
        },
      );
    }
    try {
      await enqueueGitOp(cwd, () =>
        createGitShadowSavepoint(cwd, sessionId, preRollbackSnapshotId, {
          refSuffix: preRollbackSnapshotId,
        }),
      );
    } catch {
      // Best-effort L2 Git savepoint; L1 pre-rollback JSON backup is already written to disk.
    }

    // Apply undo in reverse chronological order; if a step fails mid-way, restore from preRollbackBackup.
    const revertedFiles = new Set<string>();
    try {
      for (const cs of [...affected].reverse()) {
        applyAction(botId, sessionId, cs.id, 'undo');
        for (const f of cs.files) revertedFiles.add(f.path);
      }
    } catch (error) {
      for (const backup of preRollbackBackup) {
        try {
          const fullPath = safeResolveTarget(cwd, backup.path);
          if (backup.exists) {
            mkdirSync(dirname(fullPath), { recursive: true });
            writeFileSync(fullPath, backup.text, 'utf8');
          } else if (existsSync(fullPath)) {
            rmSync(fullPath, { force: true });
          }
        } catch {
          // Best-effort restore of pre-rollback backup.
        }
      }
      throw error;
    }

    return {
      revertedChangeSetCount: affected.length,
      revertedFileCount: revertedFiles.size,
      preRollbackSnapshotId,
    };
  }

  function removeForMessages(botId: string, sessionId: string, removedMessageIds: Set<string>): void {
    for (const inflight of inFlightFinalizations.values()) {
      if (
        inflight.botId === botId &&
        inflight.sessionId === sessionId &&
        removedMessageIds.has(inflight.anchorMessageId)
      ) {
        inflight.cancelled = true;
      }
    }
    for (const cs of listForSession(botId, sessionId)) {
      if (removedMessageIds.has(cs.anchorMessageId)) {
        store.remove(STORE_TABLES.turn_change_sets, cs.id);
        removeDetail(sessionId, cs.id);
      }
    }
  }

  function removeForSession(botId: string, sessionId: string): void {
    for (const inflight of inFlightFinalizations.values()) {
      if (inflight.botId === botId && inflight.sessionId === sessionId) {
        inflight.cancelled = true;
      }
    }
    for (const cs of listForSession(botId, sessionId)) {
      store.remove(STORE_TABLES.turn_change_sets, cs.id);
      removeDetail(sessionId, cs.id);
    }
  }

  function buildFileDiffs(files: readonly PersistedFileSnapshot[]): TurnChangeFileDiff[] {
    return files.map((f) => ({
      path: f.path,
      status: f.status,
      additions: f.additions,
      deletions: f.deletions,
      beforeSha256: f.beforeSha256,
      afterSha256: f.afterSha256,
      unifiedDiff: f.unifiedDiff,
      hunks: parseHunksFromUnified(f.unifiedDiff),
    }));
  }

  function getDetail(botId: string, sessionId: string, changeSetId: string): TurnChangeSetDetail {
    if (botId.startsWith('flow:')) assertFlow?.(botId.slice(5));
    else assertSession?.(botId, sessionId);
    const summary = store.get<TurnChangeSetSummary>(STORE_TABLES.turn_change_sets, changeSetId);
    if (!summary || summary.botId !== botId || summary.sessionId !== sessionId) {
      throw new HostError('TURN_CHANGE_NOT_FOUND');
    }
    const detail = readDetail(summary.sessionId, changeSetId);
    if (!detail) throw new HostError('TURN_CHANGE_DETAIL_UNAVAILABLE');
    return {
      ...summary,
      unifiedDiff: detail.unifiedDiff,
      diffs: buildFileDiffs(detail.files),
    } satisfies TurnChangeSetDetail;
  }

  const handlers: Handlers = {
    'turnChanges.list': (input) => {
      if (typeof input.flowId === 'string' && input.flowId.trim()) {
        const flowId = text(input.flowId, 'flowId', 200);
        const runId =
          typeof input.runId === 'string' && input.runId.trim() ? text(input.runId, 'runId', 200) : undefined;
        assertFlow?.(flowId);
        return listForFlow(flowId, runId);
      }
      const botId = text(input.botId, 'botId', 200);
      const sessionId = text(input.sessionId, 'sessionId', 200);
      assertSession?.(botId, sessionId);
      return listForSession(botId, sessionId);
    },
    'turnChanges.get': (input) => {
      const changeSetId = text(input.changeSetId ?? input.id, 'changeSetId', 200);
      if (typeof input.flowId === 'string' && input.flowId.trim()) {
        const flowId = text(input.flowId, 'flowId', 200);
        assertFlow?.(flowId);
        const found = store.get<TurnChangeSetSummary>(STORE_TABLES.turn_change_sets, changeSetId);
        if (!found || found.botId !== `flow:${flowId}`) throw new HostError('TURN_CHANGE_NOT_FOUND');
        return getDetail(`flow:${flowId}`, found.sessionId, changeSetId);
      }
      const botId = text(input.botId, 'botId', 200);
      const sessionId = text(input.sessionId, 'sessionId', 200);
      return getDetail(botId, sessionId, changeSetId);
    },
    'turnChanges.applyAction': (input) => {
      const changeSetId = text(input.changeSetId ?? input.id, 'changeSetId', 200);
      const action = input.action === 'undo' || input.action === 'reapply' ? input.action : undefined;
      if (!action) throw new HostError('INVALID_FIELD', { field: 'action' });
      if (typeof input.flowId === 'string' && input.flowId.trim()) {
        const flowId = text(input.flowId, 'flowId', 200);
        assertFlow?.(flowId);
        const found = store.get<TurnChangeSetSummary>(STORE_TABLES.turn_change_sets, changeSetId);
        if (!found || found.botId !== `flow:${flowId}`) throw new HostError('TURN_CHANGE_NOT_FOUND');
        return applyAction(`flow:${flowId}`, found.sessionId, changeSetId, action);
      }
      const botId = text(input.botId, 'botId', 200);
      const sessionId = text(input.sessionId, 'sessionId', 200);
      return applyAction(botId, sessionId, changeSetId, action);
    },
    'turnChanges.revertHunk': (input) => {
      const changeSetId = text(input.changeSetId ?? input.id, 'changeSetId', 200);
      const filePath = text(input.path, 'path', 4096);
      const hunkIndex = typeof input.hunkIndex === 'number' ? input.hunkIndex : -1;
      if (typeof input.flowId === 'string' && input.flowId.trim()) {
        const flowId = text(input.flowId, 'flowId', 200);
        assertFlow?.(flowId);
        const found = store.get<TurnChangeSetSummary>(STORE_TABLES.turn_change_sets, changeSetId);
        if (!found || found.botId !== `flow:${flowId}`) throw new HostError('TURN_CHANGE_NOT_FOUND');
        return revertHunk(`flow:${flowId}`, found.sessionId, changeSetId, filePath, hunkIndex);
      }
      const botId = text(input.botId, 'botId', 200);
      const sessionId = text(input.sessionId, 'sessionId', 200);
      return revertHunk(botId, sessionId, changeSetId, filePath, hunkIndex);
    },
  };

  return {
    handlers,
    beginTurn,
    beginFlowRun,
    setPendingProjectId,
    capturePreimage,
    finalizeTurn,
    finalizeTurnAsync,
    listForSession,
    listForFlow,
    getDetail,
    applyAction,
    revertHunk,
    previewRewindFiles,
    revertForRewind,
    removeForMessages,
    removeForSession,
    flushPendingGitTasks,
  };
}

export type TurnChanges = ReturnType<typeof createTurnChanges>;
