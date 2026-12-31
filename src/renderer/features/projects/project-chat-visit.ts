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
    // A list event may announce the first session before the send receipt arrives.
    // Only the receipt can associate it with this provisional draft.
    const [provisional, setProvisional] = createSignal(new Map<string, string | undefined>());
    const provisionalKey = (entity: ProjectActiveEntity) => JSON.stringify([entity.kind, entity.id, undefined]);
    const [dismissals, setDismissals] = createSignal(new Set<string>());
    const [pending, setPending] = createSignal<ProjectChatRequest>();
    let current: ProjectChatRequest | undefined;
    return {
      scope,
      dismissals,
      setDismissals,
      pending,
      defaultSession(entity: ProjectActiveEntity, fromList?: string) {
        const key = provisionalKey(entity);
        return provisional().has(key) ? provisional().get(key) : fromList;
      },
      finishSelecting(entity: ProjectActiveEntity, sessionId: string) {
        const key = provisionalKey(entity);
        if (provisional().get(key) !== sessionId) return;
        setProvisional((prev) => {
          const ids = new Map(prev);
          ids.delete(key);
          return ids;
        });
      },
      draft(entity: ProjectActiveEntity, sessionId?: string) {
        const key = JSON.stringify([entity.kind, entity.id, sessionId]);
        let draft = conversations.get(key);
        if (!draft) {
          const { kind, id } = entity;
          const bind = (resolved: string) => {
            if (!resolved || conversations.get(key) !== draft || !draft) return;
            const next = JSON.stringify([kind, id, resolved]);
            // Transfer the signals, including edits made while waiting for the host.
            // A manually selected destination may already have its own draft.
            if (!conversations.has(next)) {
              conversations.set(next, { ...draft, sessionId: resolved, firstSession: undefined });
              conversations.delete(key);
            }
            setProvisional((prev) => new Map(prev).set(key, resolved));
          };
          const start = () => setProvisional((prev) => new Map(prev).set(key, undefined));
          draft = createProjectChatDraft(scope, sessionId, sessionId ? undefined : { start, bind });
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
