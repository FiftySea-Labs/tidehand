import type { Run } from '../../../shared/host';
import { isOptimisticRunId } from './page/optimistic-send';

/**
 * Strips inline Markdown markers and collapses whitespace so single-line
 * status previews (such as background delegation rows or queued drafts) read
 * cleanly without raw `**` or newline breaks.
 */
export function formatInlinePreviewText(raw: string): string {
  return raw
    .replace(/\r?\n+/gu, ' ')
    .replace(/(^|\s)#{1,6}\s+/gu, '$1')
    .replace(/\*\*(.+?)\*\*/gu, '$1')
    .replace(/__(.+?)__/gu, '$1')
    .replace(/`([^`]+)`/gu, '$1')
    .replace(/\s+/gu, ' ')
    .trim();
}

/**
 * Returns true for internal background proactive reflection runs (`heartbeat_bootstrap`,
 * `loop_capture`) that emit machine-parsed JSON and must stay hidden from live chat
 * streams, queued run lists, and BOT activity indicators.
 */
export function isInternalProactiveReflectionRun(run: Run): boolean {
  if (run.request?.trigger !== 'proactive') return false;
  const originKind = run.request.origin?.kind;
  if (originKind === 'heartbeat_bootstrap' || originKind === 'loop_capture') return true;
  const inputMode = (run.request.input as Record<string, unknown> | undefined)?.mode;
  return inputMode === 'heartbeat_bootstrap' || inputMode === 'loop_capture';
}

/**
 * Selects the currently executing active run for a BOT session.
 * Prefers non-queued in-flight runs and never selects `restorePaused` queued runs
 * or internal proactive reflection runs so post-restart paused turns stay in
 * `ComposerQueueCollar` and background reflection JSON never flashes in chat.
 */
export function selectActiveSessionRun(runs: readonly Run[], activeStatuses: ReadonlySet<string>): Run | undefined {
  return (
    runs.find((r) => !isInternalProactiveReflectionRun(r) && activeStatuses.has(r.status) && r.status !== 'queued') ??
    runs.find(
      (r) =>
        !isInternalProactiveReflectionRun(r) &&
        activeStatuses.has(r.status) &&
        r.restorePaused !== true &&
        r.userPaused !== true &&
        !isOptimisticRunId(r.id),
    )
  );
}

/**
 * Returns true only for user-authored queued chat messages that belong in the
 * editable/reorderable composer queue collar. Internal system wakeups
 * (`delegationWakeup`, `wait_wake`) and scheduled/proactive runs execute
 * automatically without polluting the user's message queue.
 */
export function isUserQueuedMessageRun(run: Run): boolean {
  if (isInternalProactiveReflectionRun(run)) return false;
  if (run.status !== 'queued') return false;
  if (run.request.trigger !== 'bot_message') return false;
  if (run.request.origin?.delegationWakeup === true) return false;
  if (run.request.origin?.kind === 'wait_wake') return false;
  return true;
}

/**
 * Selects and orders user-authored queued runs for a session, reusing `prev`
 * whenever element identities match so SolidJS memos avoid prop churn during streaming.
 */
export function selectQueuedSessionRuns(runs: readonly Run[], activeRunId: string | undefined, prev?: Run[]): Run[] {
  const next = runs
    .filter((r) => isUserQueuedMessageRun(r) && r.id !== activeRunId)
    .sort((a, b) => (a.queueOrder ?? a.createdAt) - (b.queueOrder ?? b.createdAt) || a.createdAt - b.createdAt);
  if (prev && prev.length === next.length && prev.every((item, idx) => item === next[idx])) {
    return prev;
  }
  return next;
}

/**
 * Resolves a non-empty single-line preview label for a queued run, falling
 * back cleanly across `text`, `instruction`, and attachment counts.
 */
export function formatQueuedRunPreview(run: Run, attachmentFallback?: string): string {
  const input = run.request.input;
  const primary =
    typeof input?.text === 'string' && input.text.trim()
      ? input.text
      : typeof input?.instruction === 'string' && input.instruction.trim()
        ? input.instruction
        : '';
  const cleaned = formatInlinePreviewText(primary);
  if (cleaned) return cleaned;
  const refCount = run.request.inputRefs?.length ?? 0;
  if (refCount > 0) return attachmentFallback ?? `[${refCount} attachment${refCount > 1 ? 's' : ''}]`;
  return '';
}
