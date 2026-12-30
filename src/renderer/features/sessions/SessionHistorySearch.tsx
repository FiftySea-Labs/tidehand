import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
import { invoke } from '../../app/host';
import { go } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { historyAccess, scheduleHistoryJump } from './history-jump';
import { buildSessionsRoute } from './sessions-routing';
import type { SessionsSidebarProps } from './SessionsSidebar';

type Hit = {
  messageId: string;
  sessionId: string;
  projectId?: string;
  botId?: string;
  groupChatId?: string;
  title: string;
  snippet: string;
};
type Page = { indexState: 'ready' | 'building' | 'stale'; nextCursor?: string; items: Hit[] };

export function SessionHistorySearch(props: { sidebar: SessionsSidebarProps; query: string }) {
  const { t, formatError } = usePreferences();
  const host = () => props.sidebar.remoteHosts.find((entry) => entry.hostId === props.sidebar.activeHostId);
  const access = createMemo(() => historyAccess(props.sidebar.activeHostId, host()?.effectiveAcl));
  const supported = () =>
    props.sidebar.activeHostId === 'local' || host()?.capabilities?.includes('sessions-history-search-v1');
  const [open, setOpen] = createSignal(false);
  const [query, setQuery] = createSignal('');
  const [composing, setComposing] = createSignal(false);
  const [limitEntity, setLimitEntity] = createSignal(true);
  const [attempt, setAttempt] = createSignal(0);
  const [page, setPage] = createSignal<{ key: string; data?: Page; error?: unknown }>();
  const [cursor, setCursor] = createSignal<string>();
  const entity = createMemo(() =>
    props.sidebar.overview?.items.find(
      (item) =>
        item.sessionId === props.sidebar.selectedSessionId &&
        (!props.sidebar.selectedKind || item.kind === props.sidebar.selectedKind),
    ),
  );
  const key = createMemo(() =>
    JSON.stringify([
      access(),
      open(),
      query().trim(),
      composing(),
      cursor(),
      attempt(),
      supported(),
      entity()?.entityId,
      entity()?.kind,
      entity()?.projectId,
      limitEntity(),
      props.sidebar.statusFilter,
    ]),
  );
  const active = () => (page()?.key === key() ? page() : undefined);
  const close = () => {
    setOpen(false);
    setCursor(undefined);
    setPage(undefined);
    setQuery('');
    setComposing(false);
  };
  createEffect(access, close);
  createEffect(key, (request) => {
    setPage(undefined);
    if (!open() || !supported() || !query().trim() || composing()) return;
    let cancelled = false;
    const current = () => !cancelled && request === key();
    const selected = limitEntity() ? entity() : undefined;
    const status = props.sidebar.statusFilter;
    const args = {
      scope: 'message_history',
      query: query().trim(),
      cursor: cursor(),
      limit: 30,
      entityId: selected?.entityId,
      entityKind: selected?.kind,
      projectId: selected?.projectId,
      archiveFilter: status === 'all' || status === 'archived' ? status : 'active',
    };
    const timer = setTimeout(() => {
      void invoke<Page>('search.global', args)
        .then((data) => {
          if (current()) setPage({ key: request, data });
        })
        .catch((error) => {
          if (current()) setPage({ key: request, error });
        });
    }, 150);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  });
  const jump = (hit: Hit) => {
    const entityId = hit.groupChatId ?? hit.botId;
    if (!entityId || !active()?.data?.items.includes(hit)) return;
    const kind = hit.groupChatId ? 'group' : 'bot';
    scheduleHistoryJump({ kind, access: access(), entityId, sessionId: hit.sessionId, messageId: hit.messageId });
    close();
    props.sidebar.onNavigate();
    go(buildSessionsRoute({ kind, entityId, sessionId: hit.sessionId, projectId: hit.projectId }));
  };
  return (
    <>
      <button
        type="button"
        class="sessions-history-trigger"
        onClick={() => {
          setQuery(props.query);
          setLimitEntity(true);
          setOpen(true);
        }}
      >
        <Icon name="search" size="xs" />
        {t('desktop.projects.historySearch')}
      </button>
      <Show when={open()}>
        <Modal title={t('desktop.projects.historySearch')} class="sessions-history-dialog" onClose={close}>
          <Show when={supported()} fallback={<p class="muted">{t('desktop.projects.historyUnsupported')}</p>}>
            <input
              type="search"
              autofocus
              maxlength={200}
              value={query()}
              aria-label={t('desktop.projects.historySearch')}
              onCompositionStart={() => setComposing(true)}
              onCompositionEnd={() => setComposing(false)}
              onInput={(e) => {
                setCursor(undefined);
                setQuery(e.currentTarget.value);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.repeat && !e.isComposing && e.keyCode !== 229 && !composing()) {
                  const hit = active()?.data?.items[0];
                  if (hit) jump(hit);
                }
              }}
            />
            <div class="sessions-history-tools">
              <span>
                {t(
                  props.sidebar.statusFilter === 'archived'
                    ? 'desktop.search.archiveArchived'
                    : props.sidebar.statusFilter === 'all'
                      ? 'desktop.search.archiveAll'
                      : 'desktop.search.archiveActive',
                )}
              </span>
              <Show when={entity()}>
                <button
                  type="button"
                  class="sessions-empty-action"
                  title={t('desktop.projects.historyEntity')}
                  onClick={() => {
                    setCursor(undefined);
                    setLimitEntity((on) => !on);
                  }}
                >
                  {limitEntity() ? entity()?.entityName : t('desktop.projects.historyAll')}{' '}
                  <Icon name="down" size="xs" />
                </button>
              </Show>
            </div>
            <div class="sessions-history-results">
              <Show when={query().trim() && !composing() && !active()}>
                <p class="muted">{t('desktop.sessions.searching')}</p>
              </Show>
              <Show when={active() && active()?.data?.indexState !== 'ready'}>
                <p role="status">
                  {active()?.error
                    ? formatError(active()?.error).message
                    : t(
                        active()?.data?.indexState === 'stale'
                          ? 'desktop.projects.searchChanged'
                          : 'desktop.projects.indexBuilding',
                      )}
                </p>
                <button
                  type="button"
                  class="sessions-empty-action"
                  onClick={() => {
                    setCursor(undefined);
                    setAttempt((n) => n + 1);
                  }}
                >
                  {t('common.action.retry')}
                </button>
              </Show>
              <Show when={active()?.data?.indexState === 'ready'}>
                <For
                  each={active()?.data?.items ?? []}
                  fallback={<p class="muted">{t('desktop.projects.historyEmpty')}</p>}
                >
                  {(hit) => (
                    <button class="sessions-history-hit" type="button" onClick={() => jump(hit)}>
                      <b>{hit.title}</b>
                      <span>{hit.snippet}</span>
                    </button>
                  )}
                </For>
                <Show when={active()?.data?.nextCursor}>
                  <button
                    class="sessions-empty-action"
                    type="button"
                    onClick={() => setCursor(active()?.data?.nextCursor)}
                  >
                    {t('desktop.projects.searchNext')}
                  </button>
                </Show>
              </Show>
            </div>
          </Show>
        </Modal>
      </Show>
    </>
  );
}
