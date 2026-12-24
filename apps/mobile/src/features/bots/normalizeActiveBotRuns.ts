import { ACTIVE_RUN_STATUSES } from '@tidehand/remote-protocol';
import { extractMobileSubagentMeta, type MobileStepSubagentMeta } from './subagentStepMeta';
import type { MobileHydratedActiveRun, MobileRunErrorDetail, MobileRunStepNote } from './botChatTypes';
import { extractRunTriggerMetadata, parseMobileToolPreparing } from './run-event-reducer';

const ACTIVE_BOT_RUN_STATUSES: ReadonlySet<string> = ACTIVE_RUN_STATUSES;

function asErrorDetail(raw: unknown): MobileRunErrorDetail | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  return raw as MobileRunErrorDetail;
}

/**
 * Normalizes active runs returned by `conversations.openBot` into mobile live stream
 * snapshots so opening a BOT conversation immediately binds to in-flight runs started
 * via Flow handoff, Desktop, or schedules, while preserving `restorePaused` metadata
 * for post-restart paused queued turns.
 */
export function normalizeActiveBotRuns(rawActiveRuns: unknown): MobileHydratedActiveRun[] {
  if (!Array.isArray(rawActiveRuns)) return [];
  const out: MobileHydratedActiveRun[] = [];
  for (const item of rawActiveRuns) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const runId = typeof obj.id === 'string' ? obj.id.trim() : typeof obj.runId === 'string' ? obj.runId.trim() : '';
    const status = typeof obj.status === 'string' ? obj.status : '';
    if (!runId || !ACTIVE_BOT_RUN_STATUSES.has(status)) continue;
    const req =
      obj.request && typeof obj.request === 'object' && !Array.isArray(obj.request)
        ? (obj.request as Record<string, unknown>)
        : undefined;
    const target =
      req?.target && typeof req.target === 'object' && !Array.isArray(req.target)
        ? (req.target as Record<string, unknown>)
        : undefined;
    const sessionId =
      typeof target?.sessionId === 'string' && target.sessionId.trim()
        ? target.sessionId.trim()
        : typeof obj.sessionId === 'string' && obj.sessionId.trim()
          ? obj.sessionId.trim()
          : undefined;
    const rawSteps = Array.isArray(obj.steps) ? obj.steps : [];
    const steps: Array<{
      id: string;
      name?: string;
      title: string;
      status: string;
      summary?: string;
      subagent?: MobileStepSubagentMeta;
    }> = [];
    for (let i = 0; i < rawSteps.length; i += 1) {
      const s = rawSteps[i];
      if (!s || typeof s !== 'object' || Array.isArray(s)) continue;
      const row = s as Record<string, unknown>;
      const id = typeof row.id === 'string' && row.id.trim() ? row.id.trim() : `step-${i}`;
      const name = typeof row.name === 'string' && row.name.trim() ? row.name.trim() : undefined;
      const title =
        typeof row.label === 'string' && row.label.trim()
          ? row.label.trim()
          : typeof row.title === 'string' && row.title.trim()
            ? row.title.trim()
            : (name ?? 'Step');
      const stepStatus = typeof row.status === 'string' && row.status.trim() ? row.status.trim() : 'running';
      const summary = typeof row.summary === 'string' && row.summary.trim() ? row.summary : undefined;
      const subagent = extractMobileSubagentMeta(row.subagent);
      steps.push({
        id,
        ...(name ? { name } : {}),
        title,
        status: stepStatus,
        ...(summary ? { summary } : {}),
        ...(subagent ? { subagent } : {}),
      });
    }
    const rawStepNotes = Array.isArray(obj.stepNotes) ? obj.stepNotes : [];
    const stepNotes: MobileRunStepNote[] = [];
    for (let i = 0; i < rawStepNotes.length; i += 1) {
      const n = rawStepNotes[i];
      if (!n || typeof n !== 'object' || Array.isArray(n)) continue;
      const row = n as Record<string, unknown>;
      const noteText = typeof row.text === 'string' ? row.text.trim() : '';
      if (!noteText) continue;
      stepNotes.push({
        id: typeof row.id === 'string' && row.id.trim() ? row.id.trim() : `note-${i}`,
        text: noteText,
        createdAt: typeof row.createdAt === 'number' ? row.createdAt : Date.now(),
        afterStepCount: typeof row.afterStepCount === 'number' ? row.afterStepCount : 0,
      });
    }
    const uiBlocks = Array.isArray(obj.uiBlocks)
      ? obj.uiBlocks.filter((b): b is Record<string, unknown> =>
          Boolean(b && typeof b === 'object' && !Array.isArray(b)),
        )
      : undefined;
    const text = typeof obj.text === 'string' ? obj.text : '';
    const reasoningText =
      typeof obj.reasoning === 'string'
        ? obj.reasoning
        : typeof obj.reasoningText === 'string'
          ? obj.reasoningText
          : '';
    const lastSeq = typeof obj.lastSeq === 'number' && Number.isFinite(obj.lastSeq) ? obj.lastSeq : 0;
    const toolPreparing = status === 'running' ? parseMobileToolPreparing(obj.toolPreparing) : undefined;
    const detail = asErrorDetail(obj.errorDetail);
    const restorePaused = obj.restorePaused === true;
    const userPaused = obj.userPaused === true;
    const reqInput =
      req?.input && typeof req.input === 'object' && !Array.isArray(req.input)
        ? (req.input as Record<string, unknown>)
        : undefined;
    const queuedText =
      typeof reqInput?.text === 'string' && reqInput.text.trim()
        ? reqInput.text.trim()
        : typeof reqInput?.instruction === 'string' && reqInput.instruction.trim()
          ? reqInput.instruction.trim()
          : undefined;
    out.push({
      runId,
      ...(sessionId ? { sessionId } : {}),
      status,
      text,
      reasoningText,
      steps,
      ...(stepNotes.length > 0 ? { stepNotes } : {}),
      ...(toolPreparing ? { toolPreparing } : {}),
      ...(restorePaused ? { restorePaused: true } : {}),
      ...(userPaused ? { userPaused: true } : {}),
      ...(queuedText ? { queuedText } : {}),
      ...(uiBlocks && uiBlocks.length > 0 ? { uiBlocks } : {}),
      ...extractRunTriggerMetadata(obj),
      ...(typeof obj.error === 'string' && obj.error.trim() ? { error: obj.error.trim() } : {}),
      ...(detail ? { errorDetail: detail } : {}),
      ...(typeof obj.endedAt === 'number' ? { endedAt: obj.endedAt } : {}),
      lastSeq,
    });
  }
  return out;
}
