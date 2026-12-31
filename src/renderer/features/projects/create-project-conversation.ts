import { createKeyedEffect } from '../../ui/reactivity';
import { onCleanup } from 'solid-js';
import { invoke, refreshHostViews } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { toast } from '../../ui/toast';
import type { ProjectActiveEntity, ProjectConversationSummary } from './live-types';
import { isProjectSessionEmptyForCreation, resolveDefaultProjectSessionId } from './project-conversations';

export function createProjectConversation(page: {
  projectId: () => string;
  scope: () => string;
  interaction: () => string;
  activeEntity: () => ProjectActiveEntity;
  activeSessionId: () => string | undefined;
  setActiveEntity: (entity: ProjectActiveEntity) => void;
  setActiveSessionId: (id: string | undefined) => void;
  reveal: () => void;
}) {
  const { t, formatError } = usePreferences();
  let disposed = false;
  let pending = false;
  onCleanup(() => {
    disposed = true;
  });
  const key = () => JSON.stringify([page.scope(), page.projectId(), page.activeEntity(), page.activeSessionId()]);
  let generation = 0;
  createKeyedEffect(
    () => JSON.stringify([key(), page.interaction()]),
    () => {
      generation++;
    },
  );
  return async (target?: ProjectActiveEntity) => {
    if (pending || disposed) return;
    const origin = key();
    const ticket = generation;
    const current = () => !disposed && ticket === generation && origin === key();
    const projectId = page.projectId();
    const entity = target ?? page.activeEntity();
    const switching = entity.kind !== page.activeEntity().kind || entity.id !== page.activeEntity().id;
    pending = true;
    try {
      const result = await invoke<{ conversations: ProjectConversationSummary[] }>('projects.conversations.list', {
        projectId,
        entityId: entity.id,
        includeArchived: true,
        limit: 200,
      });
      if (!current()) return;
      const rows = result.conversations;
      const sid = (!switching ? page.activeSessionId() : undefined) ?? resolveDefaultProjectSessionId(rows, entity);
      const existing = rows.find((row) => row.sessionId === sid);
      // A session outside the returned page may have messages. Only reuse known empty conversations.
      if (!sid || (existing && isProjectSessionEmptyForCreation(existing))) {
        if (switching) {
          page.setActiveEntity(entity);
          page.setActiveSessionId(sid);
        }
        page.reveal();
        if (!switching || sid) toast.info(t('common.session.alreadyEmptyHint'), { id: 'empty-session-guard' });
        return;
      }
      type Created = { id?: string; session?: { id: string } };
      const created =
        entity.kind === 'bot'
          ? await invoke<Created>('conversations.create', { projectId, botId: entity.id })
          : await invoke<Created>('groupChats.sessions.create', { projectId, groupChatId: entity.id });
      if (!current()) return;
      const id = created.session?.id ?? created.id;
      if (!id) return;
      page.setActiveEntity(entity);
      page.setActiveSessionId(id);
      page.reveal();
      refreshHostViews();
      return id;
    } catch (error) {
      if (current()) toast.error(formatError(error).message);
    } finally {
      pending = false;
    }
  };
}
