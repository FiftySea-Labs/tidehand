import { createFirstSessionQueue } from '../../shared/composer/first-session';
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
    const alternates = new Map<string, ProjectChatDraft>();
    const [revision, notify] = createSignal(0);
    const draftKey = (entity: ProjectActiveEntity, sessionId?: string) =>
      JSON.stringify([entity.kind, entity.id, sessionId]);
    // A list event may announce the first session before the send receipt arrives.
    // Only the receipt can associate it with this provisional draft.
    const [provisional, setProvisional] = createSignal(new Map<string, string | undefined>());
    const provisionalKey = (entity: ProjectActiveEntity) => draftKey(entity);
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
      hasAlternate(entity: ProjectActiveEntity, sessionId?: string) {
        revision();
        return alternates.get(draftKey(entity, sessionId))?.hasContent() ?? false;
      },
      switchDraft(entity: ProjectActiveEntity, sessionId?: string) {
        const key = draftKey(entity, sessionId);
        const current = conversations.get(key);
        const alternate = alternates.get(key);
        if (!alternate || !current) return;
        conversations.set(key, alternate);
        // Optimistic clearing is temporary until the send settles. Keep the signal
        // owner reachable for rollback and hide the switch while the other draft is empty.
        alternates.set(key, current);
        notify((n) => n + 1);
      },
      draft(entity: ProjectActiveEntity, sessionId?: string) {
        revision();
        const key = draftKey(entity, sessionId);
        let draft = conversations.get(key);
        if (!draft) {
          const { kind, id } = entity;
          const bind = (resolved: string) => {
            if (!resolved || conversations.get(key) !== draft || !draft) return;
            const next = draftKey({ kind, id }, resolved);
            const destination = conversations.get(next);
            const promoted = { ...draft, sessionId: resolved, firstSession: undefined };
            // The host can announce a session before it acknowledges the send.
            // Preserve an intentionally edited destination, even if the user cleared it.
            if (!destination || (destination.version() === 0 && !destination.hasContent())) {
              conversations.set(next, promoted);
            } else {
              alternates.set(next, promoted);
            }
            conversations.delete(key);
            setProvisional((prev) => {
              const ids = new Map(prev);
              if (destination) ids.delete(key);
              else ids.set(key, resolved);
              return ids;
            });
            notify((n) => n + 1);
          };
          const start = () => setProvisional((prev) => new Map(prev).set(key, undefined));
          draft = createProjectChatDraft(
            scope,
            sessionId,
            sessionId ? undefined : { start, bind, queue: createFirstSessionQueue() },
          );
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
