import { createEffect, onCleanup } from 'solid-js';
import { invoke } from '../../app/host';
import {
  consumeSubagentMergeAssist,
  pendingSubagentMergeAssist,
} from '../../shared/execution/subagent-drilldown-store';

const TYPING_HEARTBEAT_INTERVAL_MS = 2_500;

/**
 * Emits throttled `sessions.typingSignal` heartbeats whenever the user edits a composer
 * draft while background tasks are active, and guarantees `active: false` is sent to the
 * previous `(botId, sessionId)` on session switch, draft clear, or unmount.
 * Also consumes pending subagent merge-assist requests into the active composer draft.
 */
export function useSessionTypingSignal(params: {
  readonly botId: () => string;
  readonly sessionId: () => string | undefined;
  readonly draft: () => string;
  readonly hasActiveTasks?: () => boolean;
  readonly onMergeAssist?: (prompt: string) => void;
}): void {
  createEffect(pendingSubagentMergeAssist, (req) => {
    if (!req || !params.onMergeAssist) return;
    consumeSubagentMergeAssist(req.id);
    params.onMergeAssist(req.prompt);
  });
  let lastSentAt = 0;
  let activeTarget: { botId: string; sessionId: string } | undefined;

  const clearPrevious = (target: { botId: string; sessionId: string } | undefined) => {
    if (!target) return;
    void invoke('sessions.typingSignal', {
      botId: target.botId,
      sessionId: target.sessionId,
      active: false,
    }).catch(() => {});
  };

  createEffect(
    () => ({
      botId: params.botId(),
      sessionId: params.sessionId(),
      draft: params.draft(),
      hasTasks: params.hasActiveTasks ? params.hasActiveTasks() : true,
    }),
    ({ botId, sessionId, draft, hasTasks }) => {
      if (activeTarget && (activeTarget.botId !== botId || activeTarget.sessionId !== sessionId)) {
        clearPrevious(activeTarget);
        activeTarget = undefined;
        lastSentAt = 0;
      }

      if (!sessionId) return;
      const hasDraft = draft.trim().length > 0;
      if (!hasDraft || !hasTasks) {
        if (activeTarget) {
          clearPrevious(activeTarget);
          activeTarget = undefined;
          lastSentAt = 0;
        }
        return;
      }

      const now = Date.now();
      if (!activeTarget || now - lastSentAt >= TYPING_HEARTBEAT_INTERVAL_MS) {
        activeTarget = { botId, sessionId };
        lastSentAt = now;
        void invoke('sessions.typingSignal', { botId, sessionId, active: true }).catch(() => {});
      }
    },
  );

  onCleanup(() => {
    clearPrevious(activeTarget);
    activeTarget = undefined;
  });
}
