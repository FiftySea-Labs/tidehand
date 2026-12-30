import type { DesktopStaticKey, DesktopTranslate } from '@tidehand/i18n/desktop';
import { createEffect, createMemo, createSignal, For, onCleanup, Show, untrack } from 'solid-js';
import type { ModelSelection } from '../../../shared/host';
import { createHostQuery, desktopBridge, invoke, refreshHostViews } from '../../app/host';
import { go, workspaceItems } from '../../app/navigation';
import { useRemoteContext } from '../../app/remote-context';
import { canCreateBotSessionForHost, canCreateGroupSessionForHost } from '../../app/remote-privilege-gates';
import { usePreferences } from '../../i18n/preferences';
import { useAppearance } from '../../theme/context';
import { Modal } from '../../ui/components';
import { Icon, type IconName } from '../../ui/icons';
import { GlidingHighlight } from '../../ui/motion/GlidingHighlight';
import { SectionErrorBoundary } from '../../ui/SectionErrorBoundary';
import { StreamingIndicator } from '../../ui/StreamingIndicator';
import { PROJECT_SHORTCUTS } from '../../app/shortcuts';
import { dispatchProjectCommand } from '../projects/useProjectPageCommands';
import { BatchModelSwitchModal } from '../settings/BatchModelSwitchModal';
import '../settings/settings-overview.css';
import type { ModelDirectory } from '../settings/model-types';
import { navigateToSetting } from '../settings/search/anchor';
import { buildSettingSearchDocuments, scoreTextMatch, searchSettingDocuments } from '../settings/search/matcher';
import { isPinyinMatcherReady, preloadPinyinMatcher } from '../settings/search/pinyin';
import type { SettingsSearchRuntimeContext } from '../settings/search/types';
import {
  parseScopedQuery,
  readRecentSearchIds,
  recordRecentSearchId,
  runSyncSearchProviders,
  splitHighlightSegments,
} from './engine';
import type { SearchHitItem, SearchProvider, SearchResultGroup, SearchScope } from './types';

import { buildSessionsRoute } from '../sessions/sessions-routing';

interface FtsSearchHit {
  groupChatId?: string;
  kind: 'bot' | 'group_chat' | 'flow' | 'session' | 'message' | 'schedule' | 'memory' | 'project' | 'project_file';
  id: string;
  title: string;
  snippet: string;
  path: string;
  botId?: string;
  projectId?: string;
  relPath?: string;
  sessionId?: string;
  messageId?: string;
}

function ftsKindIcon(kind: FtsSearchHit['kind']): IconName {
  switch (kind) {
    case 'bot':
    case 'group_chat':
    case 'message':
      return 'chat';
    case 'flow':
      return 'checklist';
    case 'session':
      return 'history';
    case 'schedule':
      return 'calendar';
    case 'memory':
      return 'sparkles';
    case 'project':
      return 'folder';
    case 'project_file':
      return 'file';
  }
}

function ftsKindLabel(kind: FtsSearchHit['kind'], t: DesktopTranslate): string {
  switch (kind) {
    case 'bot':
      return 'BOT';
    case 'group_chat':
      return t('desktop.nav.groupChat');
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
    case 'project':
      return t('desktop.projects.tabHome');
    case 'project_file':
      return t('desktop.projects.railFiles');
  }
}

function groupHeading(group: SearchResultGroup, t: DesktopTranslate): string {
  switch (group) {
    case 'recent':
      return t('desktop.search.group.recent');
    case 'settings':
      return t('desktop.search.group.settings');
    case 'actions':
      return t('desktop.search.group.actions');
    case 'models':
      return t('desktop.search.group.models');
    case 'entities':
      return t('desktop.search.group.entities');
    case 'fulltext':
      return t('desktop.search.group.fulltext');
  }
}

function isImeComposing(event: KeyboardEvent): boolean {
  return event.isComposing || event.keyCode === 229;
}

export interface UnifiedSearchModalProps {
  bots: readonly { id: string; name: string; title: string }[];
  flows: readonly { id: string; name: string; goal: string }[];
  groupChats?: readonly { id: string; name: string }[];
  currentPage?: string;
  initialQuery?: string;
  initialArchiveFilter?: 'active' | 'archived' | 'all';
  canManage?: boolean;
  onNew?: (kind: 'newBot' | 'newFlow') => void;
  onOpenGuidedCreate?: () => void;
  onClose: () => void;
}

export function UnifiedSearchModal(props: UnifiedSearchModalProps) {
  const { t, language, setLanguage } = usePreferences();
  const appearance = useAppearance();
  const remote = useRemoteContext();

  const [rawQuery, setRawQuery] = createSignal(untrack(() => props.initialQuery ?? ''));
  const [selectedScope, setSelectedScope] = createSignal<SearchScope>('all');
  const [archiveFilter, setArchiveFilter] = createSignal<'active' | 'archived' | 'all'>(
    untrack(() => props.initialArchiveFilter ?? 'active'),
  );
  const [activeIndex, setActiveIndex] = createSignal(0);
  const [pointerNav, setPointerNav] = createSignal(false);
  const [ftsHits, setFtsHits] = createSignal<FtsSearchHit[]>([]);
  const [searchingFts, setSearchingFts] = createSignal(false);
  const [batchModalTarget, setBatchModalTarget] = createSignal<ModelSelection | null | undefined>(undefined);

  let inputEl: HTMLInputElement | undefined;
  let listEl: HTMLDivElement | undefined;
  const openerEl = typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null;
  let skipFocusRestore = false;

  const isDesktop = () => Boolean(desktopBridge());
  const inSettings = () => props.currentPage === 'settings';
  const canManage = () => props.canManage !== false && !remote.isRemote();

  const modelsDir = createHostQuery<ModelDirectory>(
    'models.list',
    () => (isDesktop() && !remote.isRemote() ? {} : undefined),
    false,
  );

  createEffect(
    () => true,
    () => {
      void preloadPinyinMatcher();
      queueMicrotask(() => inputEl?.focus({ preventScroll: true }));
    },
  );

  onCleanup(() => {
    if (!skipFocusRestore && openerEl && typeof openerEl.focus === 'function' && openerEl.isConnected) {
      queueMicrotask(() => openerEl.focus({ preventScroll: true }));
    }
  });

  const parsed = createMemo(() => parseScopedQuery(rawQuery(), selectedScope()));
  const recentIds = createMemo(() => new Set(readRecentSearchIds()));

  const settingsCtx = createMemo<SettingsSearchRuntimeContext>(() => ({
    platform:
      typeof navigator !== 'undefined' && /mac/i.test(navigator.platform || navigator.userAgent) ? 'darwin' : 'web',
    isDesktop: isDesktop(),
    isRemoteHost: remote.isRemote(),
    canManage: canManage(),
  }));

  const settingDocs = createMemo(() => buildSettingSearchDocuments(language(), settingsCtx()));

  function navigateSession(path: string) {
    props.onClose();
    go(path);
  }

  function runHit(hit: SearchHitItem) {
    skipFocusRestore = true;
    recordRecentSearchId(hit.id);
    void hit.execute();
  }

  // Asynchronous FTS5 full-text search with debounce and stale-request cancellation
  let ftsSeq = 0;
  createEffect(
    () => ({ term: parsed().query, scope: parsed().scope, archive: archiveFilter() }),
    ({ term, scope, archive }) => {
      const seq = ++ftsSeq;
      if (!isDesktop() || !term || (scope !== 'all' && scope !== 'entities')) {
        setFtsHits([]);
        setSearchingFts(false);
        return;
      }
      setFtsHits([]);
      setSearchingFts(true);
      const includeArchived = archive === 'all' ? true : archive === 'archived' ? 'only' : false;
      const timer = setTimeout(() => {
        void invoke<{ items: FtsSearchHit[] }>('search.global', { query: term, limit: 10, includeArchived })
          .then((res) => {
            if (seq === ftsSeq) setFtsHits(res.items ?? []);
          })
          .catch(() => {
            if (seq === ftsSeq) setFtsHits([]);
          })
          .finally(() => {
            if (seq === ftsSeq) setSearchingFts(false);
          });
      }, 110);
      return () => {
        clearTimeout(timer);
      };
    },
  );

  // Build command catalog for instant actions
  const commandDefinitions = createMemo(() => {
    const list: Array<{
      id: string;
      title: string;
      keywords: string;
      icon: IconName;
      accentIcon?: boolean;
      execute: () => void;
    }> = [
      {
        id: 'cmd:overview',
        title: t('desktop.search.action.openOverview'),
        keywords: 'overview settings health status dashboard',
        icon: 'compass',
        execute: () => {
          props.onClose();
          go('settings/overview');
        },
      },
      {
        id: 'cmd:theme-light',
        title: t('desktop.search.action.toggleThemeLight'),
        keywords: `light theme appearance mode ${t('desktop.search.synonyms.darkMode')}`,
        icon: 'sun',
        execute: () => {
          void appearance.update({ mode: 'light' });
          props.onClose();
        },
      },
      {
        id: 'cmd:theme-dark',
        title: t('desktop.search.action.toggleThemeDark'),
        keywords: `dark night theme appearance mode ${t('desktop.search.synonyms.darkMode')}`,
        icon: 'moon',
        execute: () => {
          void appearance.update({ mode: 'dark' });
          props.onClose();
        },
      },
      {
        id: 'cmd:theme-auto',
        title: t('desktop.search.action.toggleThemeAuto'),
        keywords: `auto system theme appearance mode ${t('desktop.search.synonyms.darkMode')}`,
        icon: 'palette',
        execute: () => {
          void appearance.update({ mode: 'auto' });
          props.onClose();
        },
      },
      {
        id: 'cmd:lang-en',
        title: t('desktop.search.action.switchToEnglish'),
        keywords: `english language locale en ${t('desktop.search.synonyms.language')}`,
        icon: 'globe',
        execute: () => {
          setLanguage('en');
          props.onClose();
        },
      },
      {
        id: 'cmd:lang-zh',
        title: t('desktop.search.action.switchToChinese'),
        keywords: `chinese language locale zh ${t('desktop.search.synonyms.language')}`,
        icon: 'globe',
        execute: () => {
          setLanguage('zh-CN');
          props.onClose();
        },
      },
      {
        id: 'cmd:updates',
        title: t('desktop.search.action.checkUpdates'),
        keywords: `update upgrade version release ${t('desktop.search.synonyms.updates')}`,
        icon: 'download',
        execute: () => {
          props.onClose();
          go('settings/updates');
        },
      },
      {
        id: 'cmd:diagnostics',
        title: t('desktop.search.action.exportDiagnostics'),
        keywords: `diagnostics logs crash debug ${t('desktop.search.synonyms.diagnostics')}`,
        icon: 'terminal',
        execute: () => {
          props.onClose();
          go('settings/diagnostics');
        },
      },
    ];

    const hashParts = window.location.hash.replace(/^#\/?/, '').split('/').filter(Boolean);
    if (hashParts[0] === 'bots' && hashParts[1]) {
      const activeBot = props.bots.find((b) => b.id === hashParts[1]);
      if (
        activeBot &&
        !(activeBot as { archived?: boolean }).archived &&
        canCreateBotSessionForHost(remote.activeHost(), activeBot)
      ) {
        list.unshift({
          id: `cmd:new-conv-bot:${activeBot.id}`,
          title: t('desktop.nav.newConversationInCurrent', { name: activeBot.name }),
          keywords: `new conversation chat session fresh clear ${activeBot.name}`,
          icon: 'squarePen',
          accentIcon: true,
          execute: () => {
            props.onClose();
            go(`bots/${activeBot.id}/new`);
          },
        });
      }
    } else if (hashParts[0] === 'groups' && hashParts[1]) {
      const activeGroup = (props.groupChats ?? []).find((g) => g.id === hashParts[1]);
      if (
        activeGroup &&
        !(activeGroup as { archived?: boolean }).archived &&
        canCreateGroupSessionForHost(remote.activeHost(), activeGroup)
      ) {
        list.unshift({
          id: `cmd:new-conv-group:${activeGroup.id}`,
          title: t('desktop.nav.newConversationInCurrent', { name: activeGroup.name }),
          keywords: `new conversation chat group session fresh clear ${activeGroup.name}`,
          icon: 'squarePen',
          accentIcon: true,
          execute: () => {
            props.onClose();
            void invoke<{ id?: string }>('groupChats.sessions.create', { groupChatId: activeGroup.id })
              .then((created) => {
                if (created?.id) {
                  go(`groups/${activeGroup.id}/${created.id}`);
                  refreshHostViews();
                }
              })
              .catch(() => {});
          },
        });
      }
    }

    if (canManage() && isDesktop() && props.bots.length > 0) {
      list.push({
        id: 'cmd:batch-switch',
        title: t('desktop.search.action.batchSwitchModels'),
        keywords: `batch switch models bots route ${t('desktop.search.synonyms.models')}`,
        icon: 'sliders',
        accentIcon: true,
        execute: () => {
          setBatchModalTarget(null);
        },
      });
    }

    if (canManage() && props.onOpenGuidedCreate) {
      list.push({
        id: 'cmd:guided-create',
        title: t('desktop.onboarding.describeCreateMenu'),
        keywords: 'guided onboarding create bot flow assistant',
        icon: 'sparkles',
        accentIcon: true,
        execute: () => {
          props.onClose();
          props.onOpenGuidedCreate?.();
        },
      });
    }

    if (props.currentPage?.startsWith('projects/')) {
      const activeProjectId = props.currentPage.slice('projects/'.length).split('?')[0];
      for (const command of PROJECT_SHORTCUTS) {
        list.push({
          id: 'cmd:' + command.id,
          title: t(command.labelKey),
          keywords: 'project ' + command.id,
          icon: 'folder',
          execute: () => {
            props.onClose();
            dispatchProjectCommand({ action: command.id, projectId: activeProjectId });
          },
        });
      }
      list.push(
        {
          id: 'cmd:project-today-journal',
          title: t('desktop.projects.openTodayJournalTooltip'),
          keywords: 'daily journal today note riji meiri',
          icon: 'calendar',
          execute: () => {
            props.onClose();
            dispatchProjectCommand({ action: 'open_today_journal', projectId: activeProjectId });
          },
        },
        {
          id: 'cmd:project-tasks-tags',
          title: t('desktop.projects.railTagsTasks'),
          keywords: 'tasks tags todo renwu biaoqian',
          icon: 'checklist',
          execute: () => {
            props.onClose();
            dispatchProjectCommand({ action: 'open_tasks_tags', projectId: activeProjectId });
          },
        },
        {
          id: 'cmd:project-zen-mode',
          title: t('desktop.projects.zenModeEnter'),
          keywords: 'zen focus mode chan zhuanzhu',
          icon: 'expand',
          execute: () => {
            props.onClose();
            dispatchProjectCommand({ action: 'toggle_zen', projectId: activeProjectId });
          },
        },
        {
          id: 'cmd:project-search-files',
          title: t('desktop.projects.searchProjectTitle'),
          keywords: 'search files project switcher sousuo wenjian',
          icon: 'search',
          execute: () => {
            props.onClose();
            dispatchProjectCommand({ action: 'open_search', projectId: activeProjectId });
          },
        },
      );
    }

    if (canManage() && props.onNew) {
      list.push(
        {
          id: 'cmd:new-bot',
          title: t('desktop.search.action.newBot'),
          keywords: 'new create bot',
          icon: 'plus',
          execute: () => {
            props.onClose();
            props.onNew?.('newBot');
          },
        },
        {
          id: 'cmd:new-flow',
          title: t('desktop.search.action.newFlow'),
          keywords: 'new create flow',
          icon: 'plus',
          execute: () => {
            props.onClose();
            props.onNew?.('newFlow');
          },
        },
      );
    }

    return list;
  });

  const providers = createMemo<SearchProvider[]>(() => {
    // Re-evaluate automatically once lazy pinyin-pro finishes loading
    void isPinyinMatcherReady();

    const settingsProvider: SearchProvider = {
      id: 'settings',
      scopes: ['all', 'settings'],
      searchSync: (input) => {
        const docs = settingDocs();
        if (!input.query) {
          const quickIds = [
            'overview.home',
            'models.providers',
            'appearance.mode',
            'channels.list',
            'shortcuts.list',
            'usage.summary',
          ];
          return quickIds
            .map((id) => docs.find((d) => d.entry.id === id))
            .filter((d): d is NonNullable<typeof d> => Boolean(d))
            .map((doc, idx) => ({
              id: `setting:${doc.entry.id}`,
              group: 'settings' as const,
              title: doc.displayTitle,
              subtitle:
                doc.displaySection === doc.displayPlace
                  ? doc.displayPlace
                  : `${doc.displayPlace} · ${doc.displaySection}`,
              icon: 'settings' as const,
              score: 500 - idx,
              execute: () => {
                props.onClose();
                navigateToSetting({
                  placeId: doc.entry.placeId,
                  subTab: doc.entry.subTab,
                  anchorId: doc.entry.anchorId,
                  fallbackAnchorId: doc.entry.fallbackAnchorId,
                  expandSectionId: doc.entry.expandSectionId,
                });
              },
            }));
        }

        return searchSettingDocuments(docs, input.query, {
          limit: input.scope === 'settings' ? 20 : 8,
          contextBoost: input.inSettings ? 120 : 0,
          recentIds: input.recentIds,
        }).map((hit) => ({
          id: `setting:${hit.doc.entry.id}`,
          group: 'settings' as const,
          title: hit.doc.displayTitle,
          subtitle:
            hit.doc.displaySection === hit.doc.displayPlace
              ? hit.doc.displayPlace
              : `${hit.doc.displayPlace} · ${hit.doc.displaySection}`,
          icon: 'settings' as const,
          score: hit.score,
          titleHighlights: hit.titleHighlights,
          execute: () => {
            props.onClose();
            navigateToSetting({
              placeId: hit.doc.entry.placeId,
              subTab: hit.doc.entry.subTab,
              anchorId: hit.doc.entry.anchorId,
              fallbackAnchorId: hit.doc.entry.fallbackAnchorId,
              expandSectionId: hit.doc.entry.expandSectionId,
            });
          },
        }));
      },
    };

    const commandProvider: SearchProvider = {
      id: 'commands',
      scopes: ['all', 'commands'],
      searchSync: (input) => {
        const defs = commandDefinitions();
        if (!input.query) {
          return defs.slice(0, input.scope === 'commands' ? defs.length : 4).map((cmd, idx) => ({
            id: cmd.id,
            group: 'actions' as const,
            title: cmd.title,
            icon: cmd.icon,
            accentIcon: cmd.accentIcon,
            score: 400 - idx,
            execute: cmd.execute,
          }));
        }
        const results: SearchHitItem[] = [];
        for (const cmd of defs) {
          const m = scoreTextMatch(cmd.title, cmd.keywords, input.query);
          if (!m) continue;
          results.push({
            id: cmd.id,
            group: 'actions',
            title: cmd.title,
            icon: cmd.icon,
            accentIcon: cmd.accentIcon,
            score: m.score + (input.recentIds.has(cmd.id) ? 60 : 0),
            titleHighlights: m.highlights,
            execute: cmd.execute,
          });
        }
        return results;
      },
    };

    const modelProvider: SearchProvider = {
      id: 'models',
      scopes: ['all', 'commands', 'settings'],
      searchSync: (input) => {
        const dir = modelsDir.data();
        if (!dir || !input.query) return [];
        const activeConns = new Map(
          dir.connections.filter((c) => !c.removed && c.enabled && !c.disconnected).map((c) => [c.id, c]),
        );
        const hits: SearchHitItem[] = [];

        for (const model of dir.models) {
          if (model.available === false || model.disabled || model.hidden) continue;
          const conn = activeConns.get(model.connectionId);
          if (!conn) continue;
          const label = model.overrides?.name || model.name || model.modelKey;
          const matched = scoreTextMatch(label, `${model.modelKey} ${conn.name} ${conn.kind}`, input.query);
          if (!matched) continue;

          const selection: ModelSelection = { kind: 'direct', connectionId: conn.id, modelId: model.id };
          if (canManage() && props.bots.length > 0) {
            hits.push({
              id: `model-switch:${conn.id}:${model.id}`,
              group: 'models',
              title: t('desktop.search.action.switchBotsTo', { model: label }),
              subtitle: conn.name,
              icon: 'sliders',
              accentIcon: true,
              score: matched.score + 20,
              execute: () => {
                setBatchModalTarget(selection);
              },
            });
          }
          hits.push({
            id: `model:${conn.id}:${model.id}`,
            group: 'models',
            title: label,
            subtitle: `${conn.name} · ${t('desktop.search.action.openProvider')}`,
            icon: 'link',
            score: matched.score,
            titleHighlights: matched.highlights,
            execute: () => {
              props.onClose();
              navigateToSetting({ placeId: 'models', focusEntityId: conn.id });
            },
          });
        }

        for (const route of dir.routes) {
          if (route.removed || !route.enabled || route.kind !== 'modelRoute') continue;
          const matched = scoreTextMatch(route.name, `${route.kind} route`, input.query);
          if (!matched) continue;
          const selection: ModelSelection = { kind: 'modelRoute', routeId: route.id };
          if (canManage() && props.bots.length > 0) {
            hits.push({
              id: `route-switch:${route.id}`,
              group: 'models',
              title: t('desktop.search.action.switchBotsTo', { model: route.name }),
              subtitle: t('desktop.base.routes'),
              icon: 'sliders',
              accentIcon: true,
              score: matched.score + 20,
              execute: () => {
                setBatchModalTarget(selection);
              },
            });
          }
        }

        return hits;
      },
    };

    const entityProvider: SearchProvider = {
      id: 'entities',
      scopes: ['all', 'entities'],
      searchSync: (input) => {
        if (archiveFilter() === 'archived') return [];
        const hits: SearchHitItem[] = [];

        if (!input.query) {
          for (const bot of props.bots.slice(0, 4)) {
            hits.push({
              id: `bot:${bot.id}`,
              group: 'entities',
              title: bot.name,
              subtitle: bot.title,
              badge: 'BOT',
              icon: 'chat',
              score: 350,
              execute: () => navigateSession(`bots/${bot.id}`),
            });
          }
          for (const flow of props.flows.slice(0, 2)) {
            hits.push({
              id: `flow:${flow.id}`,
              group: 'entities',
              title: flow.name,
              subtitle: flow.goal,
              badge: t('desktop.nav.flow'),
              icon: 'checklist',
              score: 340,
              execute: () => navigateSession(`flows/${flow.id}`),
            });
          }
          return hits;
        }

        for (const bot of props.bots) {
          const m = scoreTextMatch(bot.name, bot.title, input.query);
          if (!m) continue;
          hits.push({
            id: `bot:${bot.id}`,
            group: 'entities',
            title: bot.name,
            subtitle: bot.title,
            badge: 'BOT',
            icon: 'chat',
            score: m.score + (input.recentIds.has(`bot:${bot.id}`) ? 60 : 0),
            titleHighlights: m.highlights,
            execute: () => navigateSession(`bots/${bot.id}`),
          });
        }
        for (const group of props.groupChats ?? []) {
          const m = scoreTextMatch(group.name, t('desktop.nav.groupChat'), input.query);
          if (!m) continue;
          hits.push({
            id: `group:${group.id}`,
            group: 'entities',
            title: group.name,
            badge: t('desktop.nav.groupChat'),
            icon: 'chat',
            score: m.score,
            titleHighlights: m.highlights,
            execute: () => navigateSession(`groups/${group.id}`),
          });
        }
        for (const flow of props.flows) {
          const m = scoreTextMatch(flow.name, flow.goal, input.query);
          if (!m) continue;
          hits.push({
            id: `flow:${flow.id}`,
            group: 'entities',
            title: flow.name,
            subtitle: flow.goal,
            badge: t('desktop.nav.flow'),
            icon: 'checklist',
            score: m.score + (input.recentIds.has(`flow:${flow.id}`) ? 60 : 0),
            titleHighlights: m.highlights,
            execute: () => navigateSession(`flows/${flow.id}`),
          });
        }
        for (const ws of workspaceItems) {
          const label = t(`desktop.base.${ws.key}`);
          const m = scoreTextMatch(label, ws.key, input.query);
          if (!m) continue;
          hits.push({
            id: `workspace:${ws.key}`,
            group: 'entities',
            title: label,
            icon: ws.icon,
            score: m.score - 40,
            titleHighlights: m.highlights,
            execute: () => navigateSession(ws.key),
          });
        }
        return hits;
      },
    };

    return [settingsProvider, commandProvider, modelProvider, entityProvider];
  });

  const allHits = createMemo<SearchHitItem[]>(() => {
    const sync = runSyncSearchProviders(providers(), {
      rawQuery: rawQuery(),
      query: parsed().query,
      scope: parsed().scope,
      inSettings: inSettings(),
      recentIds: recentIds(),
    });

    const fts = ftsHits().map<SearchHitItem>((hit) => ({
      id: `fts:${hit.kind}:${hit.id}`,
      group: 'fulltext',
      title: hit.title,
      subtitle: hit.snippet,
      badge: ftsKindLabel(hit.kind, t),
      icon: ftsKindIcon(hit.kind),
      score: 100,
      execute: () => {
        const entityId = hit.groupChatId ?? hit.botId;
        if (hit.sessionId && entityId) {
          navigateSession(
            buildSessionsRoute({
              kind: hit.groupChatId ? 'group' : 'bot',
              entityId,
              sessionId: hit.sessionId,
              projectId: hit.projectId,
            }),
          );
        } else navigateSession(hit.path);
      },
    }));

    return [...sync, ...fts];
  });

  createEffect(
    () => ({ q: rawQuery(), scope: selectedScope(), len: allHits().length }),
    () => {
      setActiveIndex((cur) => {
        const total = allHits().length;
        if (total === 0) return 0;
        return Math.min(cur, total - 1);
      });
    },
  );

  createEffect(
    () => activeIndex(),
    (idx) => {
      const el = listEl?.querySelector<HTMLElement>(`#unified-search-opt-${idx}`);
      el?.scrollIntoView?.({ block: 'nearest' });
    },
  );

  function handleKeyDown(event: KeyboardEvent) {
    if (isImeComposing(event)) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      props.onClose();
      return;
    }
    const items = allHits();
    if (items.length === 0) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setPointerNav(false);
      setActiveIndex((cur) => (cur + 1) % items.length);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setPointerNav(false);
      setActiveIndex((cur) => (cur - 1 + items.length) % items.length);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const target = items[activeIndex()] ?? items[0];
      if (target) runHit(target);
    }
  }

  const scopeOptions: { value: SearchScope; labelKey: DesktopStaticKey }[] = [
    { value: 'all', labelKey: 'desktop.search.scopeAll' },
    { value: 'settings', labelKey: 'desktop.search.scopeSettings' },
    { value: 'commands', labelKey: 'desktop.search.scopeCommands' },
    { value: 'entities', labelKey: 'desktop.search.scopeEntities' },
  ];
  const archiveOptions: { value: 'active' | 'archived' | 'all'; labelKey: DesktopStaticKey }[] = [
    { value: 'active', labelKey: 'desktop.search.archiveActive' },
    { value: 'archived', labelKey: 'desktop.search.archiveArchived' },
    { value: 'all', labelKey: 'desktop.search.archiveAll' },
  ];

  return (
    <>
      <Show when={batchModalTarget() === undefined}>
        <Modal title={t('desktop.base.search')} onClose={props.onClose}>
          <SectionErrorBoundary scope="unified-search" onFallbackClose={props.onClose}>
            <div class="unified-search-root">
              <div class="search-field unified-search-field">
                <Icon name="search" size="md" />
                <input
                  ref={inputEl}
                  autofocus
                  type="text"
                  role="combobox"
                  aria-expanded={allHits().length > 0 ? 'true' : 'false'}
                  aria-controls="unified-search-listbox"
                  aria-autocomplete="list"
                  aria-activedescendant={allHits().length > 0 ? `unified-search-opt-${activeIndex()}` : undefined}
                  placeholder={t('desktop.search.placeholder')}
                  aria-label={t('desktop.base.searchHint')}
                  value={rawQuery()}
                  autocomplete="off"
                  spellcheck={false}
                  onInput={(event) => {
                    setRawQuery(event.currentTarget.value);
                    setActiveIndex(0);
                  }}
                  onKeyDown={handleKeyDown}
                />
                <Show when={rawQuery()}>
                  <button
                    type="button"
                    class="settings-nav-search-clear"
                    aria-label={t('desktop.settingsGeneral.clearKey')}
                    onClick={() => {
                      setRawQuery('');
                      setActiveIndex(0);
                      inputEl?.focus();
                    }}
                  >
                    <Icon name="close" size="sm" />
                  </button>
                </Show>
              </div>

              <div class="unified-search-scopes" role="tablist" aria-label={t('desktop.base.search')}>
                <For each={scopeOptions}>
                  {(opt) => (
                    <button
                      type="button"
                      role="tab"
                      class="unified-scope-pill"
                      aria-selected={parsed().scope === opt.value ? 'true' : 'false'}
                      onClick={() => {
                        if (parsed().explicitPrefix) setRawQuery(parsed().query);
                        setSelectedScope(opt.value);
                        setActiveIndex(0);
                        inputEl?.focus();
                      }}
                    >
                      {t(opt.labelKey)}
                    </button>
                  )}
                </For>
                <span class="unified-scope-sep" aria-hidden="true" />
                <For each={archiveOptions}>
                  {(opt) => (
                    <button
                      type="button"
                      role="tab"
                      data-archive-filter={opt.value}
                      class="unified-scope-pill"
                      aria-selected={archiveFilter() === opt.value ? 'true' : 'false'}
                      onClick={() => {
                        setArchiveFilter(opt.value);
                        setActiveIndex(0);
                        inputEl?.focus();
                      }}
                    >
                      {t(opt.labelKey)}
                    </button>
                  )}
                </For>
              </div>

              <div
                ref={listEl}
                id="unified-search-listbox"
                role="listbox"
                aria-label={t('desktop.base.search')}
                class={['unified-search-list', { 'has-glider': allHits().length > 0 }]}
              >
                <GlidingHighlight
                  container={() => listEl}
                  activeSelector={() => (allHits().length > 0 ? `#unified-search-opt-${activeIndex()}` : undefined)}
                  instant={pointerNav}
                  layoutKey={() => `${allHits().length}:${parsed().scope}:${archiveFilter()}:${rawQuery()}`}
                />
                <For each={allHits()}>
                  {(hit, index) => {
                    const showGroupHeader = () => index() === 0 || allHits()[index() - 1]?.group !== hit.group;
                    const isSelected = () => activeIndex() === index();
                    return (
                      <>
                        <Show when={showGroupHeader()}>
                          <div class="unified-search-group-label" role="presentation">
                            {groupHeading(hit.group, t)}
                          </div>
                        </Show>
                        <button
                          id={`unified-search-opt-${index()}`}
                          type="button"
                          role="option"
                          tabindex={-1}
                          aria-selected={isSelected() ? 'true' : 'false'}
                          class="unified-search-row"
                          data-active={isSelected() ? 'true' : undefined}
                          onMouseMove={() => {
                            if (activeIndex() !== index()) {
                              setPointerNav(true);
                              setActiveIndex(index());
                            }
                          }}
                          onClick={() => runHit(hit)}
                        >
                          <span
                            class="unified-search-row-icon"
                            data-tone={hit.accentIcon ? 'accent' : undefined}
                            aria-hidden="true"
                          >
                            <Icon name={hit.icon} size="sm" />
                          </span>
                          <span class="unified-search-row-copy">
                            <span class="unified-search-row-head">
                              <strong class="unified-search-row-title">
                                <For each={splitHighlightSegments(hit.title, hit.titleHighlights)}>
                                  {(seg) => (seg.highlighted ? <mark class="search-mark">{seg.text}</mark> : seg.text)}
                                </For>
                              </strong>
                              <Show when={hit.badge}>
                                <span class="status-chip">{hit.badge}</span>
                              </Show>
                            </span>
                            <Show when={hit.subtitle}>
                              <span class="muted unified-search-row-sub">{hit.subtitle}</span>
                            </Show>
                          </span>
                          <Icon name="next" size="xs" />
                        </button>
                      </>
                    );
                  }}
                </For>

                <Show when={searchingFts() && parsed().query}>
                  <div class="unified-search-group-label muted">
                    <StreamingIndicator compact label={t('desktop.nav.searchingFullTextIndex')} />
                  </div>
                </Show>

                <Show when={allHits().length === 0 && !searchingFts()}>
                  <p class="muted unified-search-empty">{t('desktop.base.noMatches')}</p>
                </Show>
              </div>

              <div class="unified-search-footer muted" aria-hidden="true">
                <span>{t('desktop.search.footerNavigate')}</span>
                <span>{t('desktop.search.footerOpen')}</span>
                <span>{t('desktop.search.footerClose')}</span>
              </div>
            </div>
          </SectionErrorBoundary>
        </Modal>
      </Show>

      <Show when={batchModalTarget() !== undefined}>
        <BatchModelSwitchModal
          initialTarget={batchModalTarget() ?? undefined}
          onClose={() => {
            setBatchModalTarget(undefined);
            props.onClose();
          }}
        />
      </Show>
    </>
  );
}
