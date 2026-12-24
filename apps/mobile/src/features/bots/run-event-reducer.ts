import {
  applyDeltaSegment,
  applySettledOverlayText,
  deriveMessageTriggerMeta,
  didOverlayStepNotesAdvance,
  isTerminalRunStatus,
  isValidRunStatus,
  mapRawRunEventType,
  MAX_OVERLAY_STEP_NOTES,
  MAX_OVERLAY_STEPS,
  MAX_OVERLAY_UI_BLOCKS,
  mergeOverlaySteeredInputs,
  mergeOverlayStepNotes,
  normalizeMessageTriggerMeta,
  parseDeltaFromSeq,
  parseOverlaySteerInput,
  parseOverlayStep,
  parseOverlayStepNote,
  parseOverlayToolPreparing,
  upsertOverlayStep,
  upsertOverlayUiBlocks,
  type FlowStepExecutionState,
  type MessageTriggerMeta,
  type OverlayToolPreparing,
} from '@tidehand/remote-protocol';
import type { MobileActiveRunStream, MobileRunErrorDetail, MobileRunStepNote } from './botChatStore';

/**
 * Returns true when an incoming snapshot's `stepNotes` contains a newer archived note
 * than `existingNotes`, including when both arrays sit at the 40-note summary projection cap.
 */
export function didStepNotesAdvance(
  existingNotes: readonly MobileRunStepNote[] | undefined,
  snapshotNotes: readonly MobileRunStepNote[] | undefined,
): boolean {
  return didOverlayStepNotesAdvance(existingNotes, snapshotNotes);
}

/**
 * Merges incoming snapshot stepNotes onto existing local notes without dropping newer
 * notes when the summary window is capped at 40 items.
 */
export function mergeMobileStepNotes(
  existingNotes: readonly MobileRunStepNote[] | undefined,
  snapshotNotes: readonly MobileRunStepNote[] | undefined,
): MobileRunStepNote[] | undefined {
  return mergeOverlayStepNotes(existingNotes, snapshotNotes, MAX_OVERLAY_STEP_NOTES);
}

export function parseMobileStepNotes(raw: unknown): MobileRunStepNote[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const parsed: MobileRunStepNote[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const row = item as Record<string, unknown>;
    const text = typeof row.text === 'string' ? row.text.trim() : '';
    if (!text) continue;
    parsed.push({
      id: typeof row.id === 'string' && row.id.trim() ? row.id.trim() : `note-${i}`,
      text,
      createdAt: typeof row.createdAt === 'number' ? row.createdAt : Date.now(),
      afterStepCount: typeof row.afterStepCount === 'number' ? row.afterStepCount : 0,
    });
  }
  return parsed.length > 0 ? parsed : undefined;
}

/**
 * Extracts normalized automated-trigger provenance and start timestamp from
 * a host Run DTO (`conversations.openBot` activeRuns or `runs.get` snapshots).
 */
export function extractRunTriggerMetadata(raw: Record<string, unknown>): {
  trigger?: MessageTriggerMeta;
  startedAt?: number;
} {
  const trigger = normalizeMessageTriggerMeta(raw.trigger) ?? deriveMessageTriggerMeta(raw.request);
  const startedAt =
    typeof raw.startedAt === 'number' && Number.isFinite(raw.startedAt)
      ? raw.startedAt
      : typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt)
        ? raw.createdAt
        : undefined;
  return {
    ...(trigger ? { trigger } : {}),
    ...(startedAt !== undefined ? { startedAt } : {}),
  };
}

export function parseMobileToolPreparing(raw: unknown): OverlayToolPreparing | undefined {
  return parseOverlayToolPreparing(raw);
}

export function resolveMobileSnapshotToolPreparing(params: {
  status: string;
  endedAt?: number;
  rawToolPreparing: unknown;
  existingToolPreparing?: MobileActiveRunStream['toolPreparing'];
  currentLastSeq: number;
  incomingLastSeq?: number;
  isNewerSnapshot: boolean;
}): MobileActiveRunStream['toolPreparing'] {
  const isRunning = !isTerminalRunStatus(params.status) && params.endedAt === undefined && params.status === 'running';
  if (!isRunning) return undefined;
  const parsed = parseMobileToolPreparing(params.rawToolPreparing);
  if (parsed) {
    return params.incomingLastSeq === undefined || params.incomingLastSeq >= params.currentLastSeq
      ? parsed
      : params.existingToolPreparing;
  }
  if (
    params.isNewerSnapshot ||
    (params.incomingLastSeq !== undefined &&
      params.incomingLastSeq === params.currentLastSeq &&
      params.incomingLastSeq > 0)
  ) {
    return undefined;
  }
  return params.existingToolPreparing;
}

/**
 * Merges a host-hydrated active run snapshot into an existing local stream
 * without rewinding `lastSeq`, while still enriching missing trigger/timing metadata.
 */
export function mergeHydratedActiveRunStream(
  existing: MobileActiveRunStream | undefined,
  snapshot: MobileActiveRunStream,
  clone: (s: MobileActiveRunStream) => MobileActiveRunStream,
): { merged: MobileActiveRunStream; changed: boolean } {
  if (!existing) {
    const next = clone(snapshot);
    const snapshotRunning =
      !isTerminalRunStatus(next.status) && next.endedAt === undefined && next.status === 'running';
    next.toolPreparing = snapshotRunning ? parseMobileToolPreparing(next.toolPreparing) : undefined;
    return { merged: next, changed: true };
  }
  if (existing.endedAt !== undefined || existing.lastSeq > snapshot.lastSeq) {
    const needsTrigger = !existing.trigger && Boolean(snapshot.trigger);
    const needsStartedAt = existing.startedAt === undefined && snapshot.startedAt !== undefined;
    if (!needsTrigger && !needsStartedAt) return { merged: existing, changed: false };
    return {
      merged: {
        ...clone(existing),
        ...(needsTrigger ? { trigger: snapshot.trigger } : {}),
        ...(needsStartedAt ? { startedAt: snapshot.startedAt } : {}),
      },
      changed: true,
    };
  }
  const notesAdvanced =
    didStepNotesAdvance(existing.stepNotes, snapshot.stepNotes) && snapshot.lastSeq > existing.lastSeq;
  const mergedStepNotes =
    snapshot.stepNotes && (notesAdvanced || snapshot.stepNotes.length >= (existing.stepNotes?.length ?? 0))
      ? mergeMobileStepNotes(existing.stepNotes, snapshot.stepNotes)
      : existing.stepNotes;
  const snapshotNewer = snapshot.lastSeq > existing.lastSeq;
  const nextToolPreparing = resolveMobileSnapshotToolPreparing({
    status: snapshot.status,
    endedAt: snapshot.endedAt,
    rawToolPreparing: snapshot.toolPreparing,
    existingToolPreparing: existing.toolPreparing,
    currentLastSeq: existing.lastSeq,
    incomingLastSeq: snapshot.lastSeq,
    isNewerSnapshot: snapshotNewer,
  });
  const textProtectedByReplacement =
    existing.textReplacedSeq !== undefined && snapshot.lastSeq <= existing.textReplacedSeq;
  return {
    merged: {
      ...clone(existing),
      status: snapshot.status,
      toolPreparing: nextToolPreparing,
      // Prefer newer snapshots even when shorter (e.g. retroactive secret redaction replacing a long token with [REDACTED]),
      // while never letting an equal-seq unredacted snapshot overwrite replaced/redacted text.
      text:
        !textProtectedByReplacement && (snapshotNewer || notesAdvanced || snapshot.text.length > existing.text.length)
          ? snapshot.text
          : existing.text,
      reasoningText:
        !textProtectedByReplacement && (snapshotNewer || snapshot.reasoningText.length > existing.reasoningText.length)
          ? snapshot.reasoningText
          : existing.reasoningText,
      steps: (snapshot.steps.length >= existing.steps.length ? [...snapshot.steps] : [...existing.steps]).slice(
        -MAX_OVERLAY_STEPS,
      ),
      ...(mergedStepNotes && mergedStepNotes.length > 0 ? { stepNotes: mergedStepNotes } : {}),
      ...(snapshot.uiBlocks && snapshot.uiBlocks.length >= (existing.uiBlocks?.length ?? 0)
        ? { uiBlocks: snapshot.uiBlocks.slice(-MAX_OVERLAY_UI_BLOCKS) }
        : {}),
      ...(snapshot.trigger ? { trigger: snapshot.trigger } : {}),
      ...(snapshot.startedAt !== undefined ? { startedAt: snapshot.startedAt } : {}),
      lastSeq: Math.max(existing.lastSeq, snapshot.lastSeq),
    },
    changed: true,
  };
}

/**
 * Pure reducer applying a single host run event (either live topic event or
 * replayed `runs.events` record) onto a mutable `MobileActiveRunStream`.
 */
export function applyRunEventToStream(
  current: MobileActiveRunStream,
  seq: number,
  rawType: string,
  rawPayload: Record<string, unknown>,
  asErrorDetail: (raw: unknown) => MobileRunErrorDetail | undefined,
  options?: { isCatchUpReplay?: boolean; nowMs?: number },
): void {
  const isCatchUpReplay = Boolean(options?.isCatchUpReplay);
  const mapped = mapRawRunEventType(rawType, rawPayload);
  const type = mapped ? mapped.type : rawType;
  const payload = mapped ? mapped.payload : rawPayload;

  // Hold all live non-settled events while catch-up is pending so non-delta events
  // never advance `lastSeq` before missing coalesced text is replayed.
  if (!isCatchUpReplay && current.needsCatchUp && type !== 'run.settled') {
    if (seq > 0) {
      current.catchUpTargetSeq = Math.max(current.catchUpTargetSeq ?? 0, seq);
    }
    return;
  }

  if (type === 'run.toolPreparing') {
    if (isTerminalRunStatus(current.status)) return;
    if (seq > 0 && seq < current.lastSeq) return;
    current.toolPreparing = parseMobileToolPreparing(payload);
    return;
  }

  if (type === 'run.delta' || type === 'run.reasoning') {
    const isText = type === 'run.delta';
    const chunk = isText
      ? typeof payload.text === 'string'
        ? payload.text
        : typeof payload.delta === 'string'
          ? payload.delta
          : ''
      : typeof payload.text === 'string'
        ? payload.text
        : '';
    const fromSeq = parseDeltaFromSeq(payload, seq > 0 ? seq : undefined);
    const result = applyDeltaSegment({
      chunk,
      replace: payload.replace === true,
      seq: seq > 0 ? seq : undefined,
      fromSeq,
      currentText: isText ? current.text : current.reasoningText,
      cursorSeq: !isCatchUpReplay && current.lastSeq > 0 ? current.lastSeq : undefined,
    });
    if (result.kind === 'overlap') {
      current.needsCatchUp = true;
      current.catchUpTargetSeq = Math.max(current.catchUpTargetSeq ?? 0, result.targetSeq);
      return;
    }
    current.toolPreparing = undefined;
    current.lastSeq = Math.max(current.lastSeq, seq);
    if (result.hasContent) {
      if (isText) {
        current.text = result.text ?? '';
        if (result.replacedSeq !== undefined) current.textReplacedSeq = result.replacedSeq;
      } else {
        current.reasoningText = result.text ?? '';
      }
    }
    if (isText && typeof payload.reasoning === 'string' && payload.reasoning) {
      current.reasoningText += payload.reasoning;
    }
  } else if (type === 'run.stepNote') {
    current.lastSeq = Math.max(current.lastSeq, seq);
    if (payload.resetText === true) current.text = '';
    const note = parseOverlayStepNote(payload, seq, current.steps.length);
    if (note) {
      current.stepNotes = mergeOverlayStepNotes(current.stepNotes, [note], MAX_OVERLAY_STEP_NOTES);
    }
  } else if (type === 'run.step') {
    current.toolPreparing = undefined;
    current.lastSeq = Math.max(current.lastSeq, seq);
    const parsed = parseOverlayStep(payload, seq, { defaultStatus: 'confirmed', nowMs: options?.nowMs });
    if (parsed) {
      const explicitName = typeof payload.name === 'string' && payload.name.trim() ? payload.name.trim() : undefined;
      const rawStatus =
        typeof payload.status === 'string' && payload.status.trim() ? payload.status.trim() : parsed.status;
      current.steps = upsertOverlayStep(
        current.steps,
        {
          id: parsed.id,
          ...(explicitName ? { name: explicitName } : {}),
          title: parsed.label,
          status: rawStatus,
          ...(parsed.summary !== undefined ? { summary: parsed.summary } : {}),
          ...(parsed.error !== undefined ? { error: parsed.error } : {}),
          ...(parsed.errorDetail !== undefined ? { errorDetail: parsed.errorDetail } : {}),
          ...(parsed.subagent ? { subagent: parsed.subagent } : {}),
        },
        MAX_OVERLAY_STEPS,
      );
    }
  } else if (type === 'run.dagSteps') {
    current.lastSeq = Math.max(current.lastSeq, seq);
    const nextStepResults = payload.stepResults;
    if (nextStepResults && typeof nextStepResults === 'object' && !Array.isArray(nextStepResults)) {
      current.stepResults = nextStepResults as Record<string, FlowStepExecutionState>;
    }
  } else if (type === 'run.uiBlock') {
    current.lastSeq = Math.max(current.lastSeq, seq);
    const candidate = payload.block ?? payload;
    if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
      current.uiBlocks = upsertOverlayUiBlocks(
        current.uiBlocks,
        candidate as Record<string, unknown>,
        MAX_OVERLAY_UI_BLOCKS,
      );
    }
  } else if (type === 'run.steer') {
    current.lastSeq = Math.max(current.lastSeq, seq);
    const entry = parseOverlaySteerInput(payload, seq > 0 ? seq : undefined, options?.nowMs);
    if (entry) {
      current.steeredInputs = mergeOverlaySteeredInputs(current.steeredInputs, [entry]);
    }
  } else if (type === 'run.settled') {
    current.toolPreparing = undefined;
    const incomingSeq = seq > 0 ? seq : undefined;
    const settledText = applySettledOverlayText({
      currentText: current.text,
      incomingText: payload.text,
      currentLastSeq: current.lastSeq > 0 ? current.lastSeq : undefined,
      incomingSeq,
      replace: payload.replace === true,
    });
    current.lastSeq = Math.max(current.lastSeq, seq);
    const statusCandidate = payload.runStatus ?? payload.status;
    current.status = typeof statusCandidate === 'string' ? statusCandidate : 'succeeded';
    if (settledText.replaced && settledText.text !== undefined) {
      current.text = settledText.text;
      if (settledText.textReplacedSeq !== undefined) {
        current.textReplacedSeq = settledText.textReplacedSeq;
      }
    }
    if (typeof payload.error === 'string' && payload.error.trim()) {
      current.error = payload.error.trim();
    }
    const detail = asErrorDetail(payload.errorDetail);
    if (detail) {
      current.errorDetail = detail;
    }
    current.needsCatchUp = undefined;
    current.catchUpTargetSeq = undefined;
    current.endedAt = options?.nowMs ?? Date.now();
  } else if (type === 'run.status') {
    current.lastSeq = Math.max(current.lastSeq, seq);
    const candidate = payload.runStatus ?? payload.status;
    if (isValidRunStatus(candidate) && !isTerminalRunStatus(current.status)) {
      current.status = candidate;
      if (candidate !== 'running') {
        current.toolPreparing = undefined;
      }
    }
  } else {
    current.lastSeq = Math.max(current.lastSeq, seq);
  }

  if (
    isCatchUpReplay &&
    current.needsCatchUp &&
    (current.catchUpTargetSeq === undefined || current.lastSeq >= current.catchUpTargetSeq)
  ) {
    current.needsCatchUp = undefined;
    current.catchUpTargetSeq = undefined;
  }
}
