import { useState } from 'react';
import { projectTopicKey, projectTopicSuggestion } from '@tidehand/composer-kit';
import type { MobileProjectConversationSummary } from './projectClient';

/** ProjectVisit remounts on project, host or authorization changes. */
export function useProjectTopic(conversation: MobileProjectConversationSummary | undefined, file: string | undefined) {
  const [dismissed, setDismissed] = useState(() => new Set<string>());
  const candidate = conversation && !conversation.archived ? projectTopicSuggestion(conversation, file) : undefined;
  const key =
    conversation && candidate
      ? projectTopicKey(
          JSON.stringify([conversation.kind, conversation.entityId]),
          conversation.sessionId,
          candidate.newTargetDir,
        )
      : undefined;
  return {
    nudge: key && !dismissed.has(key) ? (candidate ?? null) : null,
    dismissTopic: () => {
      if (key) setDismissed((previous) => new Set(previous).add(key));
    },
  };
}
