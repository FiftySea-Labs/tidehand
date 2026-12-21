import {
  deriveMessageTriggerMeta,
  isTerminalRunStatus,
  isValidRunStatus,
  normalizeMessageTriggerMeta,
  type FlowStepExecutionState,
  type MessageTriggerMeta,
} from '@tidehand/remote-protocol';
import { extractMobileSubagentMeta } from './subagentStepMeta';
import type { MobileActiveRunStream, MobileRunErrorDetail, MobileRunStepNote } from './botChatStore';

/**
 * Returns true when an incoming snapshot's `stepNotes` contains a newer archived note
 * than `existingNotes`, including when both arrays sit at the 40-note summary projection cap.
 */
export function didStepNotesAdvance(
  existingNotes: readonly MobileRunStepNote[] | undefined,
  snapshotNotes: readonly MobileRunStepNote[] | undefined,
): boolean {
  const existingLen = existingNotes?.length ?? 0;
  const snapshotLen = snapshotNotes?.length ?? 0;
  if (snapshotLen === 0) return false;
  if (snapshotLen > existingLen) return true;
  const latestSnapshotId = snapshotNotes![snapshotLen - 1]?.id;
  if (!latestSnapshotId) return false;
  return !(existingNotes ?? []).some((note) => note.id === latestSnapshotId);
}

/**
 * Merges incoming snapshot stepNotes onto existing local notes without dropping newer
 * notes when the summary window is capped at 40 items.
 */
export function mergeMobileStepNotes(
  existingNotes: readonly MobileRunStepNote[] | undefined,
  snapshotNotes: readonly MobileRunStepNote[] | undefined,
): MobileRunStepNote[] | undefined {
  if (!snapshotNotes || snapshotNotes.length === 0) return existingNotes ? [...existingNotes] : undefined;
  const merged = existingNotes ? [...existingNotes] : [];
  for (const note of snapshotNotes) {
    if (!merged.some((item) => item.id === note.id)) {
      merged.push(note);
    }
  }
  return merged.slice(-80);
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

/**
 * Merges a host-hydrated active run snapshot into an existing local stream
 * without rewinding `lastSeq`, while still enriching missing trigger/timing metadata.
 */
export function mergeHydratedActiveRunStream(
  existing: MobileActiveRunStream | undefined,
  snapshot: MobileActiveRunStream,
  clone: (s: MobileActiveRunStream) => MobileActiveRunStream,
): { merged: MobileActiveRunStream; changed: boolean } {
  if (!existing) return { merged: clone(snapshot), changed: true };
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
  return {
    merged: {
      ...clone(existing),
      status: snapshot.status,
      // Prefer newer snapshots even when shorter (e.g. retroactive secret redaction replacing a long token with [REDACTED]).
      text:
        snapshotNewer || notesAdvanced || snapshot.text.length > existing.text.length ? snapshot.text : existing.text,
      reasoningText:
        snapshotNewer || snapshot.reasoningText.length > existing.reasoningText.length
          ? snapshot.reasoningText
          : existing.reasoningText,
      steps: snapshot.steps.length >= existing.steps.length ? [...snapshot.steps] : [...existing.steps],
      ...(mergedStepNotes && mergedStepNotes.length > 0 ? { stepNotes: mergedStepNotes } : {}),
      ...(snapshot.uiBlocks && snapshot.uiBlocks.length >= (existing.uiBlocks?.length ?? 0)
        ? { uiBlocks: [...snapshot.uiBlocks] }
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
  type: string,
  payload: Record<string, unknown>,
  asErrorDetail: (raw: unknown) => MobileRunErrorDetail | undefined,
): void {
  current.lastSeq = Math.max(current.lastSeq, seq);

  if (type === 'delta' || type === 'run.delta') {
    const chunk =
      typeof payload.text === 'string' ? payload.text : typeof payload.delta === 'string' ? payload.delta : '';
    if (payload.replace === true) {
      current.text = chunk;
    } else if (chunk) {
      current.text += chunk;
    }
    const reasoning = typeof payload.reasoning === 'string' ? payload.reasoning : '';
    if (reasoning) current.reasoningText += reasoning;
  } else if (type === 'reasoning_delta' || type === 'run.reasoning') {
    const reasoning = typeof payload.text === 'string' ? payload.text : '';
    if (payload.replace === true) {
      current.reasoningText = reasoning;
    } else if (reasoning) {
      current.reasoningText += reasoning;
    }
  } else if (type === 'step_note' || type === 'run.stepNote') {
    if (payload.resetText === true) {
      current.text = '';
    }
    const rawNote = payload.note;
    if (rawNote && typeof rawNote === 'object' && !Array.isArray(rawNote)) {
      const row = rawNote as Record<string, unknown>;
      const noteText = typeof row.text === 'string' ? row.text.trim() : '';
      if (noteText) {
        const noteId = typeof row.id === 'string' && row.id.trim() ? row.id.trim() : `note-${seq}`;
        const existingNotes = current.stepNotes ?? [];
        if (!existingNotes.some((n) => n.id === noteId)) {
          current.stepNotes = [
            ...existingNotes,
            {
              id: noteId,
              text: noteText,
              createdAt: typeof row.createdAt === 'number' ? row.createdAt : Date.now(),
              afterStepCount: typeof row.afterStepCount === 'number' ? row.afterStepCount : current.steps.length,
            },
          ];
        }
      }
    }
  } else if (type === 'step' || type === 'run.step' || type === 'tool_start' || type === 'tool_end') {
    const stepId =
      typeof payload.stepId === 'string' && payload.stepId.trim()
        ? payload.stepId.trim()
        : typeof payload.id === 'string' && payload.id.trim()
          ? payload.id.trim()
          : `step-${seq}`;
    const name = typeof payload.name === 'string' && payload.name.trim() ? payload.name.trim() : undefined;
    const title =
      typeof payload.label === 'string' && payload.label.trim()
        ? payload.label.trim()
        : typeof payload.title === 'string' && payload.title.trim()
          ? payload.title.trim()
          : (name ?? 'Step');
    const status =
      typeof payload.status === 'string' ? payload.status : type === 'tool_start' ? 'running' : 'confirmed';
    const summary = typeof payload.summary === 'string' && payload.summary.trim() ? payload.summary.trim() : undefined;
    const isSucceededStatus = status === 'confirmed' || status === 'succeeded' || status === 'completed';
    const error =
      !isSucceededStatus && typeof payload.error === 'string' && payload.error.trim()
        ? payload.error.trim()
        : undefined;
    const errorDetail =
      !isSucceededStatus && typeof payload.errorDetail === 'string' && payload.errorDetail.trim()
        ? payload.errorDetail.trim()
        : undefined;
    const subagent = extractMobileSubagentMeta(payload.subagent);
    const idx = current.steps.findIndex((s) => s.id === stepId);
    const prev = idx >= 0 ? current.steps[idx] : undefined;
    const nextStep = {
      id: stepId,
      ...(name || prev?.name ? { name: name ?? prev?.name } : {}),
      title,
      status,
      ...(summary !== undefined ? { summary } : prev?.summary !== undefined ? { summary: prev.summary } : {}),
      ...(error !== undefined ? { error } : !isSucceededStatus && prev?.error ? { error: prev.error } : {}),
      ...(errorDetail !== undefined
        ? { errorDetail }
        : !isSucceededStatus && prev?.errorDetail
          ? { errorDetail: prev.errorDetail }
          : {}),
      ...(subagent ? { subagent } : prev?.subagent ? { subagent: prev.subagent } : {}),
    };
    if (idx >= 0) current.steps[idx] = nextStep;
    else current.steps.push(nextStep);
  } else if (type === 'dag_steps' || type === 'run.dagSteps') {
    const nextStepResults = payload.stepResults;
    if (nextStepResults && typeof nextStepResults === 'object' && !Array.isArray(nextStepResults)) {
      current.stepResults = nextStepResults as Record<string, FlowStepExecutionState>;
    }
  } else if (type === 'ui_block' || type === 'run.uiBlock') {
    const candidate = payload.block ?? payload;
    if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
      const block = candidate as Record<string, unknown>;
      const blockId = typeof block.id === 'string' && block.id.length > 0 ? block.id : undefined;
      if (blockId) {
        const existingBlocks = current.uiBlocks ?? [];
        const idx = existingBlocks.findIndex((item) => item && typeof item === 'object' && item.id === blockId);
        current.uiBlocks =
          idx >= 0 ? existingBlocks.map((item, i) => (i === idx ? block : item)) : [...existingBlocks, block];
      }
    }
  } else if (type === 'settled' || type === 'run.settled') {
    current.status = typeof payload.status === 'string' ? payload.status : 'succeeded';
    if (typeof payload.text === 'string' && payload.text.length > current.text.length) {
      current.text = payload.text;
    }
    if (typeof payload.error === 'string' && payload.error.trim()) {
      current.error = payload.error.trim();
    }
    const detail = asErrorDetail(payload.errorDetail);
    if (detail) {
      current.errorDetail = detail;
    }
    current.endedAt = Date.now();
  } else if (
    type === 'run.status' ||
    type === 'preparing' ||
    type === 'started' ||
    type === 'waiting' ||
    type === 'resumed' ||
    type === 'cancelling' ||
    type === 'attempt_phase'
  ) {
    const candidate =
      payload.runStatus ??
      payload.status ??
      (type === 'started'
        ? 'running'
        : type === 'preparing'
          ? 'preparing'
          : type === 'cancelling'
            ? 'cancelling'
            : undefined);
    if (isValidRunStatus(candidate) && !isTerminalRunStatus(current.status)) {
      current.status = candidate;
    }
  }
}
