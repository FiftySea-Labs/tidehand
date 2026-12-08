import type { Run } from '../../../shared/host';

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
 * Selects the currently executing active run for a BOT session.
 * Prefers non-queued in-flight runs and never selects `restorePaused` queued runs
 * so post-restart paused turns stay in `ComposerQueueCollar` with Resume/Cancel controls
 * instead of locking the session composer in `inProgress` state.
 */
export function selectActiveSessionRun(runs: readonly Run[], activeStatuses: ReadonlySet<string>): Run | undefined {
  return (
    runs.find((r) => activeStatuses.has(r.status) && r.status !== 'queued') ??
    runs.find((r) => activeStatuses.has(r.status) && r.restorePaused !== true)
  );
}

/**
 * Returns true only for user-authored queued chat messages that belong in the
 * editable/reorderable composer queue collar. Internal system wakeups
 * (`delegationWakeup`, `wait_wake`) and scheduled/proactive runs execute
 * automatically without polluting the user's message queue.
 */
export function isUserQueuedMessageRun(run: Run): boolean {
  if (run.status !== 'queued') return false;
  if (run.request.trigger !== 'bot_message') return false;
  if (run.request.origin?.delegationWakeup === true) return false;
  if (run.request.origin?.kind === 'wait_wake') return false;
  return true;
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
