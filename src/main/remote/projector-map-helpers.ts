/**
 * Compact projection helpers for `FlowStepExecutionState` and `mapProgress` so
 * `runs.list`, `runs.get`, and live `run.dagSteps` topic events stay safely
 * within the 700 KiB relay frame budget (550 KiB soft ceiling).
 */

export const RUN_EVENT_DAG_STEPS_MAX_BYTES = 550 * 1024;
const DAG_EVENT_STEP_OUTPUT_MAX_CHARS = 512;
const DAG_EVENT_STEP_ERROR_MAX_CHARS = 240;
const DAG_EVENT_STEP_TYPED_ANSWER_MAX_BYTES = 1024;
const RUN_DETAIL_STEP_TYPED_ANSWER_MAX_BYTES = 4096;

function clipTextSafe(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  let end = Math.max(0, maxChars);
  if (end > 0 && end < value.length) {
    const code = value.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return `${value.slice(0, end)}…`;
}

export function compactTypedAnswerValue(typedAnswer: unknown, maxBytes: number): unknown {
  if (!typedAnswer || typeof typedAnswer !== 'object' || Array.isArray(typedAnswer)) return undefined;
  try {
    if (Buffer.byteLength(JSON.stringify(typedAnswer), 'utf8') <= maxBytes) {
      return typedAnswer;
    }
  } catch {
    return undefined;
  }
  const entries = Object.entries(typedAnswer as Record<string, unknown>);
  if (entries.length === 0) return undefined;
  // Reserve headroom for JSON syntax & 3-byte UTF-8 CJK characters.
  const perFieldChars = Math.max(48, Math.floor(maxBytes / (4 * entries.length)));
  const compacted: Record<string, unknown> = {};
  for (const [key, val] of entries) {
    if (typeof val === 'string') {
      compacted[key] = clipTextSafe(val, perFieldChars);
    } else if (typeof val === 'number' || typeof val === 'boolean' || val === null) {
      compacted[key] = val;
    } else {
      try {
        const s = JSON.stringify(val);
        if (s && Buffer.byteLength(s, 'utf8') <= perFieldChars) {
          compacted[key] = val;
        }
      } catch {
        // Omit non-serializable nested values under byte pressure.
      }
    }
  }
  if (Object.keys(compacted).length === 0) return undefined;
  try {
    return Buffer.byteLength(JSON.stringify(compacted), 'utf8') <= maxBytes ? compacted : undefined;
  } catch {
    return undefined;
  }
}

export function compactStepResultsForDetail(
  stepResults: Record<string, unknown>,
  maxOutputChars: number,
  maxTypedAnswerBytes = RUN_DETAIL_STEP_TYPED_ANSWER_MAX_BYTES,
): Record<string, unknown> {
  const nextStepResults: Record<string, unknown> = {};
  for (const [stepId, entry] of Object.entries(stepResults)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      nextStepResults[stepId] = entry;
      continue;
    }
    const item = { ...(entry as Record<string, unknown>) };
    if (typeof item.output === 'string' && item.output.length > maxOutputChars) {
      item.output = clipTextSafe(item.output, maxOutputChars);
    }
    if (item.typedAnswer !== undefined) {
      const compactTyped = compactTypedAnswerValue(item.typedAnswer, maxTypedAnswerBytes);
      if (compactTyped !== undefined) {
        item.typedAnswer = compactTyped;
      } else {
        delete item.typedAnswer;
      }
    }
    nextStepResults[stepId] = item;
  }
  return nextStepResults;
}

function projectSingleDagStepForLiveEvent(
  entry: unknown,
  mode: 'compact' | 'no_payload' | 'counts_only' | 'minimal',
): unknown {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
  const item = entry as Record<string, unknown>;
  const mapProgress =
    mode === 'counts_only' || mode === 'minimal'
      ? projectMapProgressCountsOnly(item.mapProgress)
      : item.mapProgress !== undefined
        ? item.mapProgress
        : undefined;

  if (mode === 'minimal') {
    return {
      ...(item.status !== undefined ? { status: item.status } : {}),
      ...(typeof item.error === 'string' ? { error: clipTextSafe(item.error, 120) } : {}),
      ...(mapProgress ? { mapProgress } : {}),
    };
  }

  const out: Record<string, unknown> = {
    ...(item.status !== undefined ? { status: item.status } : {}),
    ...(item.required !== undefined ? { required: item.required } : {}),
    ...(item.branch !== undefined ? { branch: item.branch } : {}),
    ...(typeof item.error === 'string' ? { error: clipTextSafe(item.error, DAG_EVENT_STEP_ERROR_MAX_CHARS) } : {}),
    ...(item.iteration !== undefined ? { iteration: item.iteration } : {}),
    ...(item.cached !== undefined ? { cached: item.cached } : {}),
    ...(item.startedAt !== undefined ? { startedAt: item.startedAt } : {}),
    ...(item.endedAt !== undefined ? { endedAt: item.endedAt } : {}),
    ...(item.durationMs !== undefined ? { durationMs: item.durationMs } : {}),
    ...(item.usage !== undefined ? { usage: item.usage } : {}),
    ...(item.modelCalls !== undefined ? { modelCalls: item.modelCalls } : {}),
    ...(item.childRunId !== undefined ? { childRunId: item.childRunId } : {}),
    ...(mapProgress ? { mapProgress } : {}),
  };

  if (mode === 'compact') {
    if (typeof item.output === 'string' && item.output.length > 0) {
      out.output = clipTextSafe(item.output, DAG_EVENT_STEP_OUTPUT_MAX_CHARS);
    }
    if (item.typedAnswer !== undefined) {
      const compactTyped = compactTypedAnswerValue(item.typedAnswer, DAG_EVENT_STEP_TYPED_ANSWER_MAX_BYTES);
      if (compactTyped !== undefined) out.typedAnswer = compactTyped;
    }
  }
  return out;
}

/**
 * Projects a `run.dagSteps` event payload so live topic events never exceed the
 * 550 KiB frame budget even on large multi-step CJK DAGs or 50-item map steps.
 */
export function projectDagStepsEventPayload(
  sanitizedPayload: Record<string, unknown>,
  maxBytes = RUN_EVENT_DAG_STEPS_MAX_BYTES,
): Record<string, unknown> {
  const rawStepResults = sanitizedPayload.stepResults;
  if (!rawStepResults || typeof rawStepResults !== 'object' || Array.isArray(rawStepResults)) {
    return sanitizedPayload;
  }
  const entries = Object.entries(rawStepResults as Record<string, unknown>);
  const modes: ReadonlyArray<'compact' | 'no_payload' | 'counts_only' | 'minimal'> = [
    'compact',
    'no_payload',
    'counts_only',
    'minimal',
  ];

  let latest: Record<string, unknown> = sanitizedPayload;
  for (const mode of modes) {
    const projectedSteps: Record<string, unknown> = {};
    for (const [stepId, entry] of entries) {
      projectedSteps[stepId] = projectSingleDagStepForLiveEvent(entry, mode);
    }
    latest = { ...sanitizedPayload, stepResults: projectedSteps };
    if (Buffer.byteLength(JSON.stringify(latest), 'utf8') <= maxBytes) {
      return latest;
    }
  }
  return latest;
}

export function projectSubagentMeta(raw: unknown, truncateText: (value: unknown, maxChars: number) => string): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.subagentId !== 'string' || typeof rec.childRunId !== 'string' || typeof rec.role !== 'string') {
    return undefined;
  }
  return {
    subagentId: rec.subagentId,
    ...(typeof rec.batchId === 'string' ? { batchId: rec.batchId } : {}),
    childRunId: rec.childRunId,
    role: truncateText(rec.role, 80),
    ...(typeof rec.preset === 'string' ? { preset: rec.preset } : {}),
    ...(typeof rec.toolProfile === 'string' ? { toolProfile: rec.toolProfile } : {}),
    ...(typeof rec.mode === 'string' ? { mode: rec.mode } : {}),
    ...(typeof rec.readOnly === 'boolean' ? { readOnly: rec.readOnly } : {}),
    ...(typeof rec.harnessKind === 'string' ? { harnessKind: truncateText(rec.harnessKind, 40) } : {}),
    ...(typeof rec.maxSteps === 'number' ? { maxSteps: rec.maxSteps } : {}),
    ...(typeof rec.stepsCount === 'number' ? { stepsCount: rec.stepsCount } : {}),
    ...(typeof rec.modelId === 'string' ? { modelId: truncateText(rec.modelId, 120) } : {}),
    ...(typeof rec.latestActivity === 'string' ? { latestActivity: truncateText(rec.latestActivity, 240) } : {}),
    ...(typeof rec.waitingAttentionId === 'string' ? { waitingAttentionId: rec.waitingAttentionId } : {}),
    ...(typeof rec.deliveryCheckPassed === 'boolean' ? { deliveryCheckPassed: rec.deliveryCheckPassed } : {}),
    ...(typeof rec.deliveryCheckSummary === 'string'
      ? { deliveryCheckSummary: truncateText(rec.deliveryCheckSummary, 240) }
      : {}),
    ...(rec.reworkAttempted === true ? { reworkAttempted: true } : {}),
    ...(typeof rec.worktreeBranch === 'string' ? { worktreeBranch: truncateText(rec.worktreeBranch, 120) } : {}),
    ...(typeof rec.worktreeState === 'string' ? { worktreeState: truncateText(rec.worktreeState, 40) } : {}),
    ...(typeof rec.worktreeFilesChanged === 'number' ? { worktreeFilesChanged: rec.worktreeFilesChanged } : {}),
    ...(typeof rec.worktreeInsertions === 'number' ? { worktreeInsertions: rec.worktreeInsertions } : {}),
    ...(typeof rec.worktreeDeletions === 'number' ? { worktreeDeletions: rec.worktreeDeletions } : {}),
    ...(typeof rec.worktreeCanCleanMerge === 'boolean' ? { worktreeCanCleanMerge: rec.worktreeCanCleanMerge } : {}),
    ...(typeof rec.worktreeConflictCount === 'number' ? { worktreeConflictCount: rec.worktreeConflictCount } : {}),
    ...(Array.isArray(rec.worktreeConflictFiles)
      ? {
          worktreeConflictFiles: rec.worktreeConflictFiles
            .filter((f): f is string => typeof f === 'string' && f.trim().length > 0)
            .slice(0, 8)
            .map((f) => truncateText(f, 160)),
        }
      : {}),
    ...(rec.stepLimitReached === true ? { stepLimitReached: true } : {}),
    ...(rec.timedOut === true ? { timedOut: true } : {}),
  };
}

export function projectMapProgressCountsOnly(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const mp = raw as Record<string, unknown>;
  if (typeof mp.total !== 'number' || !Number.isFinite(mp.total)) return undefined;
  return {
    total: mp.total,
    completed: typeof mp.completed === 'number' ? mp.completed : 0,
    succeeded: typeof mp.succeeded === 'number' ? mp.succeeded : 0,
    failed: typeof mp.failed === 'number' ? mp.failed : 0,
    skipped: typeof mp.skipped === 'number' ? mp.skipped : 0,
    running: typeof mp.running === 'number' ? mp.running : 0,
    concurrency: typeof mp.concurrency === 'number' ? mp.concurrency : 1,
    ...(typeof mp.errorPolicy === 'string' ? { errorPolicy: mp.errorPolicy } : {}),
  };
}

export function stripMapProgressItemsFromResult(result: unknown): unknown {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
  const res = result as Record<string, unknown>;
  if (!res.stepResults || typeof res.stepResults !== 'object' || Array.isArray(res.stepResults)) return result;
  let changed = false;
  const nextStepResults: Record<string, unknown> = {};
  for (const [stepId, entry] of Object.entries(res.stepResults as Record<string, unknown>)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      nextStepResults[stepId] = entry;
      continue;
    }
    const item = entry as Record<string, unknown>;
    if (item.mapProgress && typeof item.mapProgress === 'object' && !Array.isArray(item.mapProgress)) {
      const countsOnly = projectMapProgressCountsOnly(item.mapProgress);
      if (countsOnly) {
        changed = true;
        nextStepResults[stepId] = { ...item, mapProgress: countsOnly };
        continue;
      }
    }
    nextStepResults[stepId] = item;
  }
  return changed ? { ...res, stepResults: nextStepResults } : result;
}

export function projectRunToolPreparing(
  raw: unknown,
  truncateText: (value: unknown, maxChars: number) => string,
): { active: true; toolName?: string; targetPath?: string } | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  if (rec.active !== true) return undefined;
  const toolName = typeof rec.toolName === 'string' ? truncateText(rec.toolName.trim(), 120) : '';
  const targetPath = typeof rec.targetPath === 'string' ? truncateText(rec.targetPath.trim(), 160) : '';
  return {
    active: true,
    ...(toolName ? { toolName } : {}),
    ...(targetPath ? { targetPath } : {}),
  };
}

export function normalizeRunDetailToolPreparing(
  projected: Record<string, unknown>,
  truncateText: (value: unknown, maxChars: number) => string,
): void {
  if (projected.status === 'running') {
    const toolPreparing = projectRunToolPreparing(projected.toolPreparing, truncateText);
    if (toolPreparing) projected.toolPreparing = toolPreparing;
    else delete projected.toolPreparing;
  } else {
    delete projected.toolPreparing;
  }
}

export function projectRunStepNotes(
  rawNotes: readonly unknown[],
  maxItems: number,
  maxTextChars: number,
  truncateText: (value: unknown, maxChars: number) => string,
): { notes: unknown[]; truncated: boolean } {
  let truncated = rawNotes.length > maxItems;
  const notes = rawNotes.slice(-maxItems).map((note) => {
    if (!note || typeof note !== 'object' || Array.isArray(note)) return note;
    const n = note as Record<string, unknown>;
    let text: string | undefined;
    if (typeof n.text === 'string') {
      text = truncateText(n.text, maxTextChars);
      if (text.length < n.text.length) truncated = true;
    }
    return {
      ...(n.id !== undefined ? { id: n.id } : {}),
      ...(text !== undefined ? { text } : {}),
      ...(n.createdAt !== undefined ? { createdAt: n.createdAt } : {}),
      ...(n.afterStepCount !== undefined ? { afterStepCount: n.afterStepCount } : {}),
    };
  });
  return { notes, truncated };
}
