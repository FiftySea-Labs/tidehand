import { createMemo, createSignal } from 'solid-js';
import { createProjectChatDraft, type ProjectChatDraft } from '../../shared/composer/project-chat-draft';
import type { ProjectActiveEntity, ProjectActiveSelection } from './live-types';

export interface ProjectChatRequest {
  entity: ProjectActiveEntity;
  sessionId?: string;
  source?: string;
  entries?: readonly ProjectActiveSelection[];
  prompt?: string;
  sendImmediately?: boolean;
}

/** Each access partition has a fresh visit. Only drafts and dismissed topics survive tab navigation. */
export function createProjectChatVisit(partition: () => string) {
  return createMemo(() => {
    const scope = partition();
    const conversations = new Map<string, ProjectChatDraft>();
    const [dismissals, setDismissals] = createSignal(new Set<string>());
    const [pending, setPending] = createSignal<ProjectChatRequest>();
    let current: ProjectChatRequest | undefined;
    return {
      scope,
      dismissals,
      setDismissals,
      pending,
      draft(entity: ProjectActiveEntity, sessionId?: string) {
        const key = JSON.stringify([entity.kind, entity.id, sessionId]);
        let draft = conversations.get(key);
        if (!draft) {
          draft = createProjectChatDraft(scope, sessionId);
          conversations.set(key, draft);
        }
        return draft;
      },
      request(action: ProjectChatRequest) {
        current = action;
        setPending(action);
      },
      consume(action: ProjectChatRequest) {
        if (current !== action) return false;
        current = undefined;
        setPending(undefined);
        return true;
      },
      cancel() {
        current = undefined;
        setPending(undefined);
      },
    };
  });
}

export type ProjectChatVisit = ReturnType<ReturnType<typeof createProjectChatVisit>>;
