import { isValidRunStatus, type ActiveRunStatus, type TerminalRunStatus } from './types';

export const SETTLED_OVERLAY_GRACE_MS = 3_000;
export const MAX_OVERLAY_STEPS = 80;
export const MAX_OVERLAY_STEP_NOTES = 80;
export const MAX_OVERLAY_UI_BLOCKS = 12;

export type OverlayRunStatus = ActiveRunStatus | TerminalRunStatus;

export type OverlaySubagentPreset = 'researcher' | 'reviewer' | 'planner' | 'worker';

export type OverlaySubagentToolProfile =
  | 'none'
  | 'web_only'
  | 'workspace_read'
  | 'research'
  | 'workspace_write'
  | 'inherit';

export interface OverlaySubagentMeta {
  subagentId: string;
  batchId: string;
  childRunId: string;
  role: string;
  preset?: OverlaySubagentPreset;
  toolProfile: OverlaySubagentToolProfile;
  mode: 'sync' | 'async';
  readOnly: boolean;
  harnessKind?: string;
  modelId?: string;
  stepsCount?: number;
  maxSteps?: number;
  latestActivity?: string;
  waitingAttentionId?: string;
  deliveryCheckPassed?: boolean;
  deliveryCheckSummary?: string;
  reworkAttempted?: boolean;
  worktreeBranch?: string;
  worktreeState?: string;
  worktreeFilesChanged?: number;
  worktreeInsertions?: number;
  worktreeDeletions?: number;
  worktreeCanCleanMerge?: boolean;
  worktreeConflictCount?: number;
  worktreeConflictFiles?: string[];
  stepLimitReached?: boolean;
  timedOut?: boolean;
}

export interface OverlayRunStepNote {
  id: string;
  text: string;
  createdAt: number;
  afterStepCount: number;
}

export interface OverlayRunSteeredInput {
  id: string;
  text: string;
  createdAt: number;
}

export interface OverlayToolPreparing {
  active: true;
  toolName?: string;
  targetPath?: string;
}

export interface OverlayToolPreparingSlice {
  toolPreparing?: OverlayToolPreparing;
  toolPreparingSeq?: number;
  toolPreparingClearedAtSeq?: number;
  settledAt?: number;
  lastSeq?: number;
}

export interface OverlayDeltaSegment {
  fromSeq: number;
  toSeq: number;
  text: string;
}

export interface OverlayStepLike {
  id: string;
  status?: string;
  error?: string;
  errorDetail?: string;
  summary?: string;
  name?: string;
  subagent?: Partial<OverlaySubagentMeta>;
}

export interface OverlayRunStep {
  id: string;
  kind: 'tool' | 'child_run';
  name: string;
  label: string;
  status: 'running' | 'confirmed' | 'failed' | 'unknown';
  startedAt: number;
  endedAt?: number;
  summary?: string;
  error?: string;
  errorDetail?: string;
  subagent?: OverlaySubagentMeta;
}

export interface OverlayUiBlockLike {
  id: string;
}

const RAW_EVENT_TYPE_MAP: Record<string, string> = {
  delta: 'run.delta',
  reasoning_delta: 'run.reasoning',
  step_note: 'run.stepNote',
  tool_preparing: 'run.toolPreparing',
  step: 'run.step',
  tool_start: 'run.step',
  tool_end: 'run.step',
  dag_steps: 'run.dagSteps',
  ui_block: 'run.uiBlock',
  steer_injected: 'run.steer',
  settled: 'run.settled',
};

const RAW_DEFAULT_STATUS_MAP: Record<string, OverlayRunStatus> = {
  preparing: 'preparing',
  started: 'running',
  waiting: 'waiting_approval',
  resumed: 'running',
  cancelling: 'cancelling',
};

export function isStepSucceededStatus(status: string | undefined): boolean {
  return status === 'confirmed' || status === 'succeeded' || status === 'completed';
}

export function isStaleOverlaySeq(cur: { lastSeq?: number } | undefined, seq: number | undefined): boolean {
  return typeof seq === 'number' && typeof cur?.lastSeq === 'number' && seq <= cur.lastSeq;
}

export function nextOverlaySeq(cur: { lastSeq?: number } | undefined, seq: number | undefined): number | undefined {
  if (typeof seq !== 'number') return cur?.lastSeq;
  return typeof cur?.lastSeq === 'number' ? Math.max(cur.lastSeq, seq) : seq;
}

export function parseDeltaFromSeq(payload: Record<string, unknown>, seq: number | undefined): number | undefined {
  const raw = payload.fromSeq;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return typeof seq === 'number' ? Math.min(raw, seq) : raw;
  }
  return typeof seq === 'number' ? seq : undefined;
}

/**
 * Parses subagent step metadata cleanly across Desktop and Mobile.
 * Defaults missing/blank `batchId` to `subagentId` so single-subagent or legacy payloads
 * are never silently dropped.
 */
export function parseSubagentStepMeta(raw: unknown): OverlaySubagentMeta | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const subagentId = typeof rec.subagentId === 'string' && rec.subagentId.trim() ? rec.subagentId.trim() : '';
  const childRunId = typeof rec.childRunId === 'string' && rec.childRunId.trim() ? rec.childRunId.trim() : '';
  const role = typeof rec.role === 'string' && rec.role.trim() ? rec.role.trim() : '';
  if (!subagentId || !childRunId || !role) return undefined;
  const batchId = typeof rec.batchId === 'string' && rec.batchId.trim() ? rec.batchId.trim() : subagentId;
  const toolProfile = (
    typeof rec.toolProfile === 'string' && rec.toolProfile.trim() ? rec.toolProfile.trim() : 'research'
  ) as OverlaySubagentToolProfile;
  const mode = rec.mode === 'async' ? 'async' : 'sync';
  const preset =
    rec.preset === 'researcher' || rec.preset === 'reviewer' || rec.preset === 'planner' || rec.preset === 'worker'
      ? (rec.preset as OverlaySubagentPreset)
      : undefined;
  return {
    subagentId,
    batchId,
    childRunId,
    role,
    ...(preset ? { preset } : {}),
    toolProfile,
    mode,
    readOnly: rec.readOnly === true,
    ...(typeof rec.harnessKind === 'string' && rec.harnessKind.trim() ? { harnessKind: rec.harnessKind.trim() } : {}),
    ...(typeof rec.maxSteps === 'number' && Number.isFinite(rec.maxSteps) ? { maxSteps: rec.maxSteps } : {}),
    ...(typeof rec.stepsCount === 'number' && Number.isFinite(rec.stepsCount) ? { stepsCount: rec.stepsCount } : {}),
    ...(typeof rec.modelId === 'string' && rec.modelId.trim() ? { modelId: rec.modelId.trim() } : {}),
    ...(typeof rec.latestActivity === 'string' && rec.latestActivity.trim()
      ? { latestActivity: rec.latestActivity.trim() }
      : {}),
    ...(typeof rec.waitingAttentionId === 'string' && rec.waitingAttentionId.trim()
      ? { waitingAttentionId: rec.waitingAttentionId.trim() }
      : {}),
    ...(typeof rec.deliveryCheckPassed === 'boolean' ? { deliveryCheckPassed: rec.deliveryCheckPassed } : {}),
    ...(typeof rec.deliveryCheckSummary === 'string' && rec.deliveryCheckSummary.trim()
      ? { deliveryCheckSummary: rec.deliveryCheckSummary.trim() }
      : {}),
    ...(rec.reworkAttempted === true ? { reworkAttempted: true } : {}),
    ...(typeof rec.worktreeBranch === 'string' && rec.worktreeBranch.trim()
      ? { worktreeBranch: rec.worktreeBranch.trim() }
      : {}),
    ...(typeof rec.worktreeState === 'string' && rec.worktreeState.trim()
      ? { worktreeState: rec.worktreeState.trim() }
      : {}),
    ...(typeof rec.worktreeFilesChanged === 'number' && Number.isFinite(rec.worktreeFilesChanged)
      ? { worktreeFilesChanged: rec.worktreeFilesChanged }
      : {}),
    ...(typeof rec.worktreeInsertions === 'number' && Number.isFinite(rec.worktreeInsertions)
      ? { worktreeInsertions: rec.worktreeInsertions }
      : {}),
    ...(typeof rec.worktreeDeletions === 'number' && Number.isFinite(rec.worktreeDeletions)
      ? { worktreeDeletions: rec.worktreeDeletions }
      : {}),
    ...(typeof rec.worktreeCanCleanMerge === 'boolean' ? { worktreeCanCleanMerge: rec.worktreeCanCleanMerge } : {}),
    ...(typeof rec.worktreeConflictCount === 'number' && Number.isFinite(rec.worktreeConflictCount)
      ? { worktreeConflictCount: rec.worktreeConflictCount }
      : {}),
    ...(Array.isArray(rec.worktreeConflictFiles)
      ? (() => {
          const files = rec.worktreeConflictFiles
            .filter((f): f is string => typeof f === 'string' && f.trim().length > 0)
            .map((f) => f.trim().slice(0, 160))
            .slice(0, 8);
          return files.length > 0 ? { worktreeConflictFiles: files } : {};
        })()
      : {}),
    ...(rec.stepLimitReached === true ? { stepLimitReached: true } : {}),
    ...(rec.timedOut === true ? { timedOut: true } : {}),
  };
}

/**
 * Upserts a step into a bounded list (default max 80), shallow-merging subagent metadata
 * and clearing stale error fields whenever a step transitions to a succeeded status.
 */
export function upsertOverlayStep<T extends OverlayStepLike>(
  steps: readonly T[],
  incoming: T,
  maxSteps = MAX_OVERLAY_STEPS,
): T[] {
  const index = steps.findIndex((item) => item.id === incoming.id);
  if (index >= 0) {
    return steps.map((item, i) => {
      if (i !== index) return item;
      const merged: T = {
        ...item,
        ...incoming,
        ...(incoming.summary === undefined && item.summary !== undefined ? { summary: item.summary } : {}),
        ...(incoming.name === undefined && item.name !== undefined ? { name: item.name } : {}),
        ...(incoming.subagent
          ? { subagent: { ...(item.subagent ?? {}), ...incoming.subagent } }
          : item.subagent
            ? { subagent: item.subagent }
            : {}),
      };
      if (isStepSucceededStatus(incoming.status) && !incoming.error) {
        delete merged.error;
        delete merged.errorDetail;
      }
      return merged;
    });
  }
  if (maxSteps <= 0) return [];
  return maxSteps <= 1 ? [incoming] : [...steps.slice(-(maxSteps - 1)), incoming];
}

export function mergeOverlaySteps<T extends OverlayStepLike>(
  base: readonly T[] | undefined,
  overlay: readonly T[] | undefined,
  maxSteps = MAX_OVERLAY_STEPS,
): T[] | undefined {
  if (!overlay || overlay.length === 0) return base ? [...base] : undefined;
  let merged = Array.isArray(base) ? [...base] : [];
  for (const step of overlay) {
    merged = upsertOverlayStep(merged, step, maxSteps);
  }
  return merged;
}

export function didOverlayStepNotesAdvance(
  existingNotes: readonly OverlayRunStepNote[] | undefined,
  incomingNotes: readonly OverlayRunStepNote[] | undefined,
): boolean {
  const existingLen = existingNotes?.length ?? 0;
  const incomingLen = incomingNotes?.length ?? 0;
  if (incomingLen === 0) return false;
  if (incomingLen > existingLen) return true;
  const latestIncomingId = incomingNotes![incomingLen - 1]?.id;
  if (!latestIncomingId) return false;
  return !(existingNotes ?? []).some((note) => note.id === latestIncomingId);
}

/**
 * Merges incoming step notes onto existing notes without duplicating IDs, capped to `maxNotes` (default 80).
 */
export function mergeOverlayStepNotes(
  existing: readonly OverlayRunStepNote[] | undefined,
  incoming: readonly OverlayRunStepNote[] | undefined,
  maxNotes = MAX_OVERLAY_STEP_NOTES,
): OverlayRunStepNote[] | undefined {
  if (!incoming || incoming.length === 0) return existing ? [...existing] : undefined;
  const merged = Array.isArray(existing) ? [...existing] : [];
  for (const note of incoming) {
    if (!merged.some((item) => item.id === note.id)) {
      merged.push(note);
    }
  }
  return maxNotes > 0 ? merged.slice(-maxNotes) : [];
}

export function parseOverlayStepNote(
  payload: Record<string, unknown>,
  seq?: number,
  fallbackAfterStepCount = 0,
): OverlayRunStepNote | undefined {
  const raw =
    payload.note && typeof payload.note === 'object' && !Array.isArray(payload.note)
      ? (payload.note as Record<string, unknown>)
      : undefined;
  if (!raw) return undefined;
  const text = typeof raw.text === 'string' ? raw.text.trim() : '';
  if (!text) return undefined;
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : `note-${seq ?? Date.now()}`;
  const createdAt = typeof raw.createdAt === 'number' ? raw.createdAt : Date.now();
  const afterStepCount = typeof raw.afterStepCount === 'number' ? raw.afterStepCount : fallbackAfterStepCount;
  return { id, text, createdAt, afterStepCount };
}

/**
 * Upserts one or more UI blocks by `id`, bounded to `maxBlocks` (default 12).
 */
export function upsertOverlayUiBlocks<T extends { id?: unknown }>(
  blocks: readonly T[] | undefined,
  incoming: readonly T[] | T | undefined,
  maxBlocks = MAX_OVERLAY_UI_BLOCKS,
): T[] | undefined {
  if (!incoming) return blocks ? [...blocks] : undefined;
  const list = Array.isArray(incoming) ? incoming : [incoming];
  if (list.length === 0) return blocks ? [...blocks] : undefined;
  const merged = Array.isArray(blocks) ? [...blocks] : [];
  let changed = false;
  for (const block of list) {
    if (!block || typeof block !== 'object') continue;
    const blockId = typeof block.id === 'string' && block.id.length > 0 ? block.id : undefined;
    if (!blockId) continue;
    const idx = merged.findIndex((item) => item && typeof item === 'object' && item.id === blockId);
    if (idx >= 0) merged[idx] = block;
    else merged.push(block);
    changed = true;
  }
  if (!changed) return blocks ? [...blocks] : undefined;
  return maxBlocks > 0 ? merged.slice(-maxBlocks) : [];
}

const OPTIMISTIC_STEER_ID_PREFIXES = ['local-steer-', 'promote-'] as const;

function isOptimisticSteerInputId(id: string): boolean {
  return OPTIMISTIC_STEER_ID_PREFIXES.some((prefix) => id.startsWith(prefix));
}

export function mergeOverlaySteeredInputs(
  base: readonly OverlayRunSteeredInput[] | undefined,
  overlay: readonly OverlayRunSteeredInput[] | undefined,
): OverlayRunSteeredInput[] | undefined {
  if (!overlay || overlay.length === 0) return base ? [...base] : undefined;
  const merged = Array.isArray(base) ? [...base] : [];
  for (const entry of overlay) {
    if (merged.some((item) => item.id === entry.id)) continue;
    const trimmedText = entry.text.trim();
    const incomingOptimistic = isOptimisticSteerInputId(entry.id);
    if (!incomingOptimistic && trimmedText) {
      const optimisticIdx = merged.findIndex(
        (item) => isOptimisticSteerInputId(item.id) && item.text.trim() === trimmedText,
      );
      if (optimisticIdx >= 0) {
        merged[optimisticIdx] = entry;
        continue;
      }
    } else if (incomingOptimistic && trimmedText) {
      if (merged.some((item) => !isOptimisticSteerInputId(item.id) && item.text.trim() === trimmedText)) {
        continue;
      }
    }
    merged.push(entry);
  }
  return merged;
}

export function parseOverlaySteerInput(
  payload: Record<string, unknown>,
  seq?: number,
  nowMs = Date.now(),
): OverlayRunSteeredInput | undefined {
  if (typeof payload.text !== 'string') return undefined;
  const id = typeof payload.messageId === 'string' && payload.messageId ? payload.messageId : `steer-${seq ?? nowMs}`;
  return { id, text: payload.text, createdAt: nowMs };
}

export function parseOverlayStep(
  payload: Record<string, unknown>,
  seq?: number,
  options?: { defaultStatus?: OverlayRunStep['status']; nowMs?: number },
): OverlayRunStep | undefined {
  const rawId =
    typeof payload.stepId === 'string' && payload.stepId.trim()
      ? payload.stepId.trim()
      : typeof payload.id === 'string' && payload.id.trim()
        ? payload.id.trim()
        : seq !== undefined
          ? `step-${seq}`
          : '';
  if (!rawId) return undefined;
  const rawStatus = typeof payload.status === 'string' && payload.status.trim() ? payload.status.trim() : undefined;
  const status: OverlayRunStep['status'] =
    rawStatus === 'running' || rawStatus === 'confirmed' || rawStatus === 'failed' || rawStatus === 'unknown'
      ? rawStatus
      : rawStatus === 'succeeded' || rawStatus === 'completed'
        ? 'confirmed'
        : (options?.defaultStatus ?? 'running');
  const label =
    typeof payload.label === 'string' && payload.label.trim()
      ? payload.label.trim()
      : typeof payload.title === 'string' && payload.title.trim()
        ? payload.title.trim()
        : typeof payload.name === 'string' && payload.name.trim()
          ? payload.name.trim()
          : 'Step';
  const name = typeof payload.name === 'string' && payload.name.trim() ? payload.name.trim() : label;
  const kind: OverlayRunStep['kind'] = payload.kind === 'child_run' ? 'child_run' : 'tool';
  const startedAt = typeof payload.startedAt === 'number' ? payload.startedAt : (options?.nowMs ?? Date.now());
  const endedAt = typeof payload.endedAt === 'number' ? payload.endedAt : undefined;
  const summary = typeof payload.summary === 'string' && payload.summary.trim() ? payload.summary.trim() : undefined;
  // Only strip error fields when the raw status itself is genuinely a succeeded status
  // (or when status was omitted and defaulted to a succeeded status); never strip errors
  // when an unrecognized non-empty failure status (e.g. 'denied', 'cancelled', 'error')
  // fell back to defaultStatus.
  const succeeded = rawStatus !== undefined ? isStepSucceededStatus(rawStatus) : isStepSucceededStatus(status);
  const error =
    !succeeded && typeof payload.error === 'string' && payload.error.trim() ? payload.error.trim() : undefined;
  const errorDetail =
    !succeeded && typeof payload.errorDetail === 'string' && payload.errorDetail.trim()
      ? payload.errorDetail.trim()
      : undefined;
  const subagent = parseSubagentStepMeta(payload.subagent);
  return {
    id: rawId,
    kind,
    name,
    label,
    status,
    startedAt,
    ...(endedAt !== undefined ? { endedAt } : {}),
    ...(summary ? { summary } : {}),
    ...(error ? { error } : {}),
    ...(errorDetail ? { errorDetail } : {}),
    ...(subagent ? { subagent } : {}),
  };
}

export function parseOverlayToolPreparing(raw: unknown): OverlayToolPreparing | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  if (rec.active !== true) return undefined;
  const toolName = typeof rec.toolName === 'string' && rec.toolName.trim() ? rec.toolName.trim() : undefined;
  const targetPath = typeof rec.targetPath === 'string' && rec.targetPath.trim() ? rec.targetPath.trim() : undefined;
  return {
    active: true,
    ...(toolName ? { toolName } : {}),
    ...(targetPath ? { targetPath } : {}),
  };
}

export function buildToolPreparingClearPatch(clearedAtSeq: number) {
  return {
    toolPreparing: undefined,
    toolPreparingSeq: undefined,
    toolPreparingClearedAtSeq: clearedAtSeq,
  } as const;
}

export function resolveMergedToolPreparing(
  item: { lastSeq?: number; toolPreparing?: { active?: boolean; toolName?: string; targetPath?: string } },
  overlay: OverlayToolPreparingSlice,
  itemTerminal: boolean,
  effectiveStatus: string,
): OverlayToolPreparing | undefined {
  if (itemTerminal || overlay.settledAt !== undefined || effectiveStatus !== 'running') return undefined;
  if (overlay.toolPreparing?.active) {
    if (
      typeof item.lastSeq === 'number' &&
      typeof overlay.toolPreparingSeq === 'number' &&
      item.lastSeq > overlay.toolPreparingSeq
    ) {
      return parseOverlayToolPreparing(item.toolPreparing);
    }
    return overlay.toolPreparing;
  }
  if (
    overlay.toolPreparingClearedAtSeq !== undefined &&
    (typeof item.lastSeq !== 'number' || overlay.toolPreparingClearedAtSeq >= item.lastSeq)
  ) {
    return undefined;
  }
  if (typeof overlay.lastSeq === 'number' && typeof item.lastSeq === 'number' && overlay.lastSeq > item.lastSeq) {
    return undefined;
  }
  return parseOverlayToolPreparing(item.toolPreparing);
}

export function pruneOverlayToolPreparing<T extends OverlayToolPreparingSlice>(
  overlay: T,
  authoritative: { status: string; lastSeq?: number } | undefined,
): { overlay: T; changed: boolean } {
  if (!authoritative) return { overlay, changed: false };
  const authSeq = typeof authoritative.lastSeq === 'number' ? authoritative.lastSeq : undefined;
  const clearPreparing =
    Boolean(overlay.toolPreparing) &&
    (authoritative.status !== 'running' ||
      (authSeq !== undefined && typeof overlay.toolPreparingSeq === 'number' && authSeq > overlay.toolPreparingSeq));
  const clearClearedAt =
    overlay.toolPreparingClearedAtSeq !== undefined &&
    authSeq !== undefined &&
    authSeq > overlay.toolPreparingClearedAtSeq;
  if (!clearPreparing && !clearClearedAt) return { overlay, changed: false };
  return {
    overlay: {
      ...overlay,
      ...(clearPreparing ? { toolPreparing: undefined, toolPreparingSeq: undefined } : {}),
      ...(clearClearedAt ? { toolPreparingClearedAtSeq: undefined } : {}),
    },
    changed: true,
  };
}

export function mapRawRunEventType(
  rawType: string,
  payload: Record<string, unknown>,
): { type: string; payload: Record<string, unknown> } | null {
  if (rawType.startsWith('run.')) return { type: rawType, payload };
  const mapped = RAW_EVENT_TYPE_MAP[rawType];
  if (mapped) {
    if (rawType === 'tool_start' && typeof payload.status !== 'string') {
      return { type: mapped, payload: { ...payload, status: 'running' } };
    }
    if (rawType === 'tool_end' && typeof payload.status !== 'string') {
      return { type: mapped, payload: { ...payload, status: 'confirmed' } };
    }
    return { type: mapped, payload };
  }
  const defaultStatus = RAW_DEFAULT_STATUS_MAP[rawType];
  if (defaultStatus || (rawType === 'attempt_phase' && typeof payload.runStatus === 'string')) {
    const hasExplicitStatus = isValidRunStatus(payload.runStatus) || isValidRunStatus(payload.status);
    return {
      type: 'run.status',
      payload: hasExplicitStatus || !defaultStatus ? payload : { ...payload, status: defaultStatus },
    };
  }
  return null;
}
