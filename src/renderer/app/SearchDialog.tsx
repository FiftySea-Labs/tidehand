import type { DesktopTranslate } from '@tidehand/i18n/desktop';
import { createEffect, createSignal, For, onCleanup, Show } from 'solid-js';
import { usePreferences } from '../i18n/preferences';
import { Modal } from '../ui/components';
import { Icon, type IconName } from '../ui/icons';
import { desktopBridge, invoke } from './host';
import { go, settingsItems, workspaceItems } from './navigation';

interface GlobalSearchHit {
  kind: 'bot' | 'flow' | 'session' | 'message' | 'schedule' | 'memory';
  id: string;
  title: string;
  snippet: string;
  path: string;
  botId?: string;
  sessionId?: string;
  messageId?: string;
}

function kindIcon(kind: GlobalSearchHit['kind']): IconName {
  switch (kind) {
    case 'bot':
      return 'chat';
    case 'flow':
      return 'checklist';
    case 'session':
      return 'history';
    case 'message':
      return 'chat';
    case 'schedule':
      return 'calendar';
    case 'memory':
      return 'sparkles';
  }
}

function kindLabel(kind: GlobalSearchHit['kind'], t: DesktopTranslate): string {
  switch (kind) {
    case 'bot':
      return 'BOT';
    case 'flow':
      return t('desktop.nav.flow');
    case 'session':
      return t('desktop.nav.session');
    case 'message':
      return t('desktop.nav.message');
    case 'schedule':
      return t('desktop.nav.schedule');
    case 'memory':
      return t('desktop.nav.memory');
  }
}

export function SearchDialog(props: {
  bots: readonly { id: string; name: string; title: string }[];
  flows: readonly { id: string; name: string; goal: string }[];
  onClose: () => void;
}) {
  const { t } = usePreferences();
  const [query, setQuery] = createSignal('');
  const [ftsHits, setFtsHits] = createSignal<GlobalSearchHit[]>([]);
  const [searching, setSearching] = createSignal(false);
  const isDesktop = () => Boolean(desktopBridge());

  createEffect(
    () => query().trim(),
    (term) => {
      if (!isDesktop() || !term) {
        setFtsHits([]);
        setSearching(false);
        return;
      }
      let cancelled = false;
      setSearching(true);
      const timer = setTimeout(() => {
        void invoke<{ items: GlobalSearchHit[] }>('search.global', { query: term, limit: 12 })
          .then((res) => {
            if (!cancelled) setFtsHits(res.items ?? []);
          })
          .catch(() => {
            if (!cancelled) setFtsHits([]);
          })
          .finally(() => {
            if (!cancelled) setSearching(false);
          });
      }, 110);
      onCleanup(() => {
        cancelled = true;
        clearTimeout(timer);
      });
    },
  );

  const localResults = () => {
    const term = query().trim().toLowerCase();
    const pages: { path: string; title: string; icon: IconName; terms?: string }[] = [
      ...workspaceItems.map((item) => ({ path: item.key, title: t(`desktop.base.${item.key}`), icon: item.icon })),
      { path: 'settings/general', title: t('desktop.base.settings'), icon: 'settings' },
      ...settingsItems
        .filter((item) => item.key !== 'general')
        .map((item) => ({ path: `settings/${item.key}`, title: t(`desktop.base.${item.key}`), icon: item.icon })),
      ...props.bots.map((bot) => ({
        path: `bots/${bot.id}`,
        title: bot.name,
        icon: 'chat' as const,
        terms: bot.title,
      })),
      ...props.flows.map((flow) => ({
        path: `flows/${flow.id}`,
        title: flow.name,
        icon: 'checklist' as const,
        terms: flow.goal,
      })),
    ];
    return pages
      .filter((item) => `${item.title} ${item.terms ?? ''}`.toLowerCase().includes(term))
      .slice(0, term ? 5 : 8);
  };

  function choose(path: string, sessionId?: string) {
    if (sessionId) {
      try {
        sessionStorage.setItem('tidehand:jump-session', sessionId);
      } catch {
        // Ignore storage restrictions.
      }
    }
    props.onClose();
    go(path);
  }

  return (
    <Modal title={t('desktop.base.search')} onClose={props.onClose}>
      <div class="search-field">
        <Icon name="search" />
        <input
          autofocus
          type="search"
          placeholder={t('desktop.nav.searchBotsFlowsMessagesSessions')}
          aria-label={t('desktop.base.searchHint')}
          onInput={(event) => setQuery(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Enter') return;
            const firstHit = ftsHits()[0];
            const firstLocal = localResults()[0];
            if (firstLocal) choose(firstLocal.path);
            else if (firstHit) choose(firstHit.path, firstHit.sessionId);
          }}
        />
      </div>
      <div class="entry-list dialog-list">
        <Show when={localResults().length > 0}>
          <For each={localResults()}>
            {(item) => (
              <button type="button" class="entry" onClick={() => choose(item.path)}>
                <Icon name={item.icon} />
                <strong>{item.title}</strong>
                <Icon name="next" />
              </button>
            )}
          </For>
        </Show>
        <Show when={query().trim() && (ftsHits().length > 0 || searching())}>
          <div class="search-section-label muted">
            {searching() ? t('desktop.nav.searchingFullTextIndex') : t('desktop.nav.fullTextMatches')}
          </div>
          <For each={ftsHits()}>
            {(hit) => (
              <button type="button" class="entry search-fts-entry" onClick={() => choose(hit.path, hit.sessionId)}>
                <Icon name={kindIcon(hit.kind)} />
                <span class="search-fts-copy">
                  <span class="search-fts-head">
                    <strong>{hit.title}</strong>
                    <span class="status-chip">{kindLabel(hit.kind, t)}</span>
                  </span>
                  <Show when={hit.snippet}>
                    <span class="muted search-fts-snippet">{hit.snippet}</span>
                  </Show>
                </span>
                <Icon name="next" />
              </button>
            )}
          </For>
        </Show>
        <Show when={localResults().length === 0 && ftsHits().length === 0 && !searching()}>
          <p class="muted">{t('desktop.base.noMatches')}</p>
        </Show>
      </div>
    </Modal>
  );
}
