import { offlineProjectSession, type SessionFilterTab } from '@tidehand/composer-kit';
import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
import type { Run } from '../../../shared/host';
import { activeRunStatuses, createHostAction, createHostQuery, invoke, refreshHostViews } from '../../app/host';
import { useProjectPartition } from './project-file-query';
import { useRemoteContext } from '../../app/remote-context';
import { go } from '../../app/navigation';
import { beginManualMarkUnreadSuppression } from '../../app/unread-suppression';
import { usePreferences } from '../../i18n/preferences';
import { AnchoredMenuPortal } from '../../ui/AnchoredMenuPortal';
import { Action, Empty, Field, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { LiveForm } from '../../ui/live';
import { createKeyedEffect } from '../../ui/reactivity';
import { SelectMenu } from '../../ui/SelectMenu';
import { toast } from '../../ui/toast';
import { exportBotSessionMarkdown } from '../bots/page/bot-page-actions';
import type { Bot } from '../bots/live-types';
import { formatCompactSessionTime, type SessionRecencyBucket } from '../bots/session-grouping';
import type { GroupChat } from '../groups/live-types';
import type { ProjectActiveEntity, ProjectConversationSummary, ProjectRecord } from './live-types';
import { ProjectConversationRow, ProjectDeleteConversationModal } from './ProjectConversationRow';
import {
  buildProjectConversationNoteFileName,
  partitionProjectConversations,
  resolveBotSessionVersion,
  resolveFallbackSessionAfterRemoval,
  resolveProjectConversationState,
} from './project-conversations';

export interface ProjectConversationsPanelProps {
  project: ProjectRecord;
  bots: readonly Bot[];
  groupChats: readonly GroupChat[];
  activeEntity: ProjectActiveEntity;
  activeSessionId?: string;
  openedFileRelPath?: string;
  inboxDir?: string;
  canWrite: boolean;
  onSelectConversation: (conv: ProjectConversationSummary) => void;
  onNewConversation: (targetEntity?: ProjectActiveEntity) => void;
  onConversationRemoved: (removedSessionId: string, fallbackSessionId: string | undefined) => void;
  onOpenFile?: (relPath: string) => void;
  onPromoteToFlow?: (conv: ProjectConversationSummary) => void;
  onFilesMutated?: () => void;
}

/**
 * Project Left Rail `Conversations` tab matching Desktop BOT `SessionPopover` parity
 * (live search across titles/files/messages, 4-way status filter pills with counts,
 * conditional multi-member & current-file filters, Pinned + Recency grouping, collapsible
 * Automation & source records, 6-state indicator dots, 0px-shift hover `···` & right-click
 * context menu, Project-space note saving & navigation, and redundant empty-chat cleanup).
 */
export function ProjectConversationsPanel(props: ProjectConversationsPanelProps) {
  const { t } = usePreferences();
  const [query, setQuery] = createSignal('');
  const [debouncedQuery, setDebouncedQuery] = createSignal('');
  const [filterTab, setFilterTab] = createSignal<SessionFilterTab>('all');
  const [entityFilter, setEntityFilter] = createSignal<string>('all');
  const [filterCurrentFile, setFilterCurrentFile] = createSignal(false);
  const [showSystem, setShowSystem] = createSignal(false);
  const [menuSessionId, setMenuSessionId] = createSignal<string>();
  const [railMenuOpen, setRailMenuOpen] = createSignal(false);
  const [renaming, setRenaming] = createSignal<ProjectConversationSummary>();
  const [titleDraft, setTitleDraft] = createSignal('');
  const [deleting, setDeleting] = createSignal<ProjectConversationSummary>();
  const [cleanupConfirmOpen, setCleanupConfirmOpen] = createSignal(false);
  const [cleaningEmpty, setCleaningEmpty] = createSignal(false);
  const [kbIdx, setKbIdx] = createSignal(-1);

  let listRef: HTMLDivElement | undefined;
  let searchInputRef: HTMLInputElement | undefined;
  let railMoreBtnRef: HTMLButtonElement | undefined;
  const rowAction = createHostAction();

  // Debounce server-side message-body search while filtering client-side immediately.
  createEffect(
    () => query().trim(),
    (trimmed) => {
      if (!trimmed) {
        setDebouncedQuery('');
        return;
      }
      const timer = setTimeout(() => setDebouncedQuery(trimmed), 160);
      return () => clearTimeout(timer);
    },
  );

  const partition = useProjectPartition(() => props.project.id);
  // A new access partition must not inherit open menus or search snippets.
  createKeyedEffect(partition, () => {
    setQuery('');
    setDebouncedQuery('');
    setFilterTab('all');
    setEntityFilter('all');
    setFilterCurrentFile(false);
    setShowSystem(false);
    setMenuSessionId(undefined);
    setRenaming(undefined);
    setDeleting(undefined);
    setCleanupConfirmOpen(false);
    setKbIdx(-1);
  });

  // Automatically turn off current-file filter if no file is open.
  createEffect(
    () => props.openedFileRelPath,
    (rel) => {
      if (!rel && filterCurrentFile()) setFilterCurrentFile(false);
    },
  );

  const allConversations = createHostQuery<{ conversations: ProjectConversationSummary[] }>(
    'projects.conversations.list',
    () => ({
      projectId: props.project.id,
      includeArchived: true,
      limit: 200,
    }),
    true,
    { partition },
  );

  const searchConversations = createHostQuery<{ conversations: ProjectConversationSummary[] }>(
    'projects.conversations.list',
    () =>
      debouncedQuery()
        ? {
            projectId: props.project.id,
            query: debouncedQuery(),
            includeArchived: true,
            limit: 120,
          }
        : undefined,
    true,
    { partition },
  );

  const boundEntities = createMemo(() => {
    const out: Array<{ kind: 'bot' | 'group'; id: string; name: string }> = [];
    const botIds = new Set([props.project.leadBotId, ...(props.project.memberBotIds ?? [])]);
    for (const bot of props.bots) {
      if (botIds.has(bot.id)) out.push({ kind: 'bot', id: bot.id, name: bot.name });
    }
    for (const gc of props.groupChats) {
      if (props.project.groupChatIds?.includes(gc.id)) out.push({ kind: 'group', id: gc.id, name: gc.name });
    }
    return out;
  });

  const botsById = createMemo(() => new Map(props.bots.map((b) => [b.id, b])));
  const hasQuery = () => query().trim().length > 0;

  // Use server-searched list (including message-body matches + matchedSnippet) ONLY when it matches
  // the current query and is not loading; otherwise fall back immediately to local filtering (P1-1).
  const isServerSearchFresh = () =>
    hasQuery() &&
    debouncedQuery() === query().trim() &&
    !searchConversations.loading() &&
    !searchConversations.error() &&
    Boolean(searchConversations.data()?.conversations);

  const remote = useRemoteContext();
  const offline = () => remote.isRemote() && remote.activeHost()?.connectionState?.kind !== 'online';
  const effectiveSourceConversations = createMemo(() => {
    const source = isServerSearchFresh() ? searchConversations : allConversations;
    const rows = source.data()?.conversations ?? [];
    return offline() ? rows.map(offlineProjectSession) : rows;
  });

  const isSystemExpanded = () => showSystem() || hasQuery();

  const partitioned = createMemo(() =>
    partitionProjectConversations({
      conversations: effectiveSourceConversations(),
      filterTab: filterTab(),
      entityFilter: entityFilter(),
      fileRelPathFilter: filterCurrentFile() ? props.openedFileRelPath : undefined,
      localQuery: hasQuery() && !isServerSearchFresh() ? query() : undefined,
      activeSessionId: props.activeSessionId,
      showSystemExpanded: isSystemExpanded(),
      hideRedundantEmpty: !hasQuery(),
    }),
  );

  // Compute global removable empty count from the unfiltered full list so cleanup stays predictable.
  const globalRemovableEmpty = createMemo(() =>
    offline()
      ? []
      : partitionProjectConversations({
          conversations: allConversations.data()?.conversations ?? [],
          filterTab: 'all',
          activeSessionId: props.activeSessionId,
        }).removableEmpty,
  );

  const kbFocusedSessionId = createMemo(() => {
    const idx = kbIdx();
    const ids = partitioned().navigableIds;
    return idx >= 0 && idx < ids.length ? ids[idx] : undefined;
  });

  createEffect(
    () => kbFocusedSessionId(),
    (id) => {
      if (!id || !listRef) return;
      const el = listRef.querySelector<HTMLElement>(`[data-session-id="${CSS.escape(id)}"]`);
      el?.scrollIntoView({ block: 'nearest' });
    },
  );

  const filterTabs = (): Array<{ id: SessionFilterTab; label: string; count: number }> => [
    { id: 'all', label: t('common.session.filterAll'), count: partitioned().counts.all },
    { id: 'active', label: t('common.session.filterActive'), count: partitioned().counts.active },
    { id: 'attention', label: t('common.session.filterAttention'), count: partitioned().counts.attention },
    { id: 'archived', label: t('common.session.filterArchived'), count: partitioned().counts.archived },
  ];

  const bucketLabel = (bucket: SessionRecencyBucket) => {
    if (bucket === 'today') return t('common.time.today');
    if (bucket === 'last7Days') return t('desktop.bots.previous7Days');
    return t('desktop.bots.earlier');
  };

  const compactTimeLabels = () => ({
    justNow: t('format.relative.justNow'),
    yesterday: t('common.time.yesterday'),
  });

  function refreshAll() {
    allConversations.refresh();
    if (debouncedQuery()) searchConversations.refresh();
    refreshHostViews();
  }

  function handleSearchKeyDown(e: KeyboardEvent) {
    if (e.isComposing || e.keyCode === 229) return;
    const ids = partitioned().navigableIds;
    if (e.key === 'Escape') {
      if (query()) {
        e.preventDefault();
        setQuery('');
      }
      setKbIdx(-1);
      return;
    }
    if (e.key === 'ArrowDown' && ids.length > 0) {
      e.preventDefault();
      setKbIdx((cur) => (cur + 1) % ids.length);
    } else if (e.key === 'ArrowUp' && ids.length > 0) {
      e.preventDefault();
      setKbIdx((cur) => (cur <= 0 ? ids.length - 1 : cur - 1));
    } else if (e.key === 'Enter' && ids.length > 0) {
      const targetId = kbIdx() >= 0 ? ids[kbIdx()] : ids[0];
      const match = effectiveSourceConversations().find((c) => c.sessionId === targetId);
      if (match) {
        e.preventDefault();
        props.onSelectConversation(match);
      }
    }
  }

  function handleNewClick() {
    const selectedMemberId = entityFilter();
    if (selectedMemberId !== 'all') {
      const target = boundEntities().find((e) => e.id === selectedMemberId);
      if (target) {
        props.onNewConversation({ kind: target.kind, id: target.id });
        return;
      }
    }
    props.onNewConversation();
  }

  async function handleStop(conv: ProjectConversationSummary) {
    setMenuSessionId(undefined);
    try {
      const raw = await invoke<Run[] | { runs?: Run[] }>('runs.list', {
        ...(conv.kind === 'bot'
          ? { botId: conv.entityId, sessionId: conv.sessionId }
          : { groupChatId: conv.entityId, groupSessionId: conv.sessionId }),
        limit: 20,
        projection: 'summary',
      });
      const runs = Array.isArray(raw) ? raw : (raw?.runs ?? []);
      const stoppable = runs.filter(
        (r) =>
          activeRunStatuses.has(r.status) &&
          (r.request.target.sessionId === conv.sessionId || r.request.target.groupSessionId === conv.sessionId),
      );
      for (const run of stoppable) {
        await invoke('runs.cancel', { runId: run.id });
      }
      refreshAll();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleTogglePin(conv: ProjectConversationSummary) {
    setMenuSessionId(undefined);
    const nextPinned = !conv.pinned;
    await rowAction.execute(async () => {
      if (conv.kind === 'bot') {
        await invoke('conversations.setPinned', {
          botId: conv.entityId,
          sessionId: conv.sessionId,
          pinned: nextPinned,
        });
      } else {
        await invoke('groupChats.sessions.setPinned', {
          groupChatId: conv.entityId,
          groupSessionId: conv.sessionId,
          pinned: nextPinned,
        });
      }
    }, refreshAll);
  }

  async function handleToggleReadState(conv: ProjectConversationSummary) {
    setMenuSessionId(undefined);
    const isUnread = Boolean(
      conv.runtimeSummary?.unreadDone ||
        conv.runtimeSummary?.hasUnreadMessage ||
        conv.runtimeSummary?.state === 'error',
    );
    await rowAction.execute(
      async () => {
        if (isUnread) {
          if (conv.kind === 'bot') {
            await invoke('conversations.markRead', {
              botId: conv.entityId,
              sessionId: conv.sessionId,
            });
          } else {
            await invoke('groupChats.sessions.markRead', {
              groupChatId: conv.entityId,
              groupSessionId: conv.sessionId,
            });
          }
          return;
        }
        const latch = beginManualMarkUnreadSuppression(conv.kind, conv.entityId, conv.sessionId);
        try {
          const res = await invoke<{
            id?: string;
            lastAssistantMessageAt?: number;
            lastBotMessageAt?: number;
            latestActivityAt?: number;
          } | null>(
            conv.kind === 'bot' ? 'conversations.markUnread' : 'groupChats.sessions.markUnread',
            conv.kind === 'bot'
              ? { botId: conv.entityId, sessionId: conv.sessionId }
              : { groupChatId: conv.entityId, groupSessionId: conv.sessionId },
          );
          const replyAt = conv.kind === 'bot' ? res?.lastAssistantMessageAt : res?.lastBotMessageAt;
          const activityAt = Math.max(replyAt ?? 0, res?.latestActivityAt ?? 0) || undefined;
          latch.confirm(res?.id ?? conv.sessionId, activityAt);
        } catch (err) {
          latch.rollback();
          throw err;
        }
      },
      refreshAll,
      {
        refreshScopes: conv.kind === 'bot' ? ['bot_sessions', 'inbox_triage'] : ['group_sessions', 'inbox_triage'],
      },
    );
  }

  async function handleCompact(conv: ProjectConversationSummary) {
    if (conv.kind !== 'bot') return;
    setMenuSessionId(undefined);
    try {
      await invoke('conversations.compact', {
        botId: conv.entityId,
        sessionId: conv.sessionId,
      });
      toast.success(t('desktop.projects.convCompactedToast'));
      refreshAll();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleExportMarkdown(conv: ProjectConversationSummary, copyOnly = false) {
    if (conv.kind !== 'bot') return;
    setMenuSessionId(undefined);
    try {
      const result = await exportBotSessionMarkdown({
        botId: conv.entityId,
        sessionId: conv.sessionId,
        invoke: (actionName, input) => invoke(actionName, input),
        copyOnly,
        writeClipboard: (text) => navigator.clipboard.writeText(text),
      });
      if (result.destination === 'file') {
        toast.success(t('desktop.projects.convExportedFileToast', { fileName: result.fileName }));
      } else if (result.destination === 'clipboard') {
        toast.success(t('desktop.projects.convExportedClipboardToast'));
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleSaveToProjectNote(conv: ProjectConversationSummary) {
    if (conv.kind !== 'bot' || !props.canWrite) return;
    setMenuSessionId(undefined);
    try {
      const exported = await invoke<{ fileName: string; markdown: string }>('conversations.exportMarkdown', {
        botId: conv.entityId,
        sessionId: conv.sessionId,
        includeSteps: false,
      });
      const now = new Date();
      const baseName = buildProjectConversationNoteFileName(conv.title, now);
      const timeSuffix = `${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}${String(now.getSeconds()).padStart(2, '0')}`;
      const attemptCreate = (parentRelDir: string, name: string) =>
        invoke<{ relPath: string }>('projects.files.createEntry', {
          projectId: props.project.id,
          parentRelDir,
          name,
          kind: 'md',
          initialContent: exported.markdown,
        });

      const targetDir = props.inboxDir ?? '';
      let created: { relPath: string };
      try {
        created = await attemptCreate(targetDir, baseName);
      } catch (firstErr) {
        const msg = firstErr instanceof Error ? firstErr.message : String(firstErr);
        const code = (firstErr as { code?: string })?.code ?? '';
        if (code === 'FILE_ALREADY_EXISTS' || msg.includes('FILE_ALREADY_EXISTS')) {
          const uniqueName = buildProjectConversationNoteFileName(conv.title, now, timeSuffix);
          created = await attemptCreate(targetDir, uniqueName);
        } else if (targetDir && (code === 'FILE_NOT_FOUND' || msg.includes('FILE_NOT_FOUND'))) {
          // Graceful fallback to project root when configured inboxDir is excluded by remote ACL.
          try {
            created = await attemptCreate('', baseName);
          } catch (rootErr) {
            const rootCode = (rootErr as { code?: string })?.code ?? '';
            const rootMsg = rootErr instanceof Error ? rootErr.message : String(rootErr);
            if (rootCode === 'FILE_ALREADY_EXISTS' || rootMsg.includes('FILE_ALREADY_EXISTS')) {
              created = await attemptCreate('', buildProjectConversationNoteFileName(conv.title, now, timeSuffix));
            } else {
              throw rootErr;
            }
          }
        } else {
          throw firstErr;
        }
      }

      props.onFilesMutated?.();
      toast.success(t('desktop.projects.convSavedToNote', { path: created.relPath }), {
        duration: 4500,
        action: props.onOpenFile
          ? {
              label: t('desktop.projects.convActionOpenNote'),
              accent: true,
              onClick: () => props.onOpenFile?.(created.relPath),
            }
          : undefined,
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleToggleArchive(conv: ProjectConversationSummary) {
    setMenuSessionId(undefined);
    const archiving = !conv.archived;
    try {
      let nextVersion: number | undefined;
      if (conv.kind === 'bot') {
        const expectedVersion = await resolveBotSessionVersion({
          botId: conv.entityId,
          sessionId: conv.sessionId,
          projectId: props.project.id,
          knownVersion: conv.version,
          invokeFn: (actionName, input) => invoke(actionName, input),
        });
        const updated = await invoke<{ version?: number }>(
          archiving ? 'conversations.archive' : 'conversations.restore',
          {
            botId: conv.entityId,
            sessionId: conv.sessionId,
            expectedVersion,
          },
        );
        nextVersion = updated?.version;
      } else {
        await invoke(archiving ? 'groupChats.sessions.archive' : 'groupChats.sessions.restore', {
          groupChatId: conv.entityId,
          groupSessionId: conv.sessionId,
        });
      }

      if (archiving && conv.sessionId === props.activeSessionId) {
        const fallback = resolveFallbackSessionAfterRemoval(
          allConversations.data()?.conversations ?? [],
          conv.sessionId,
          { kind: conv.kind, id: conv.entityId },
        );
        props.onConversationRemoved(conv.sessionId, fallback);
      }

      refreshAll();

      if (archiving) {
        toast.info(t('desktop.projects.convArchivedToast'), {
          id: `project-conv-archive:${conv.sessionId}`,
          duration: 5000,
          action: {
            label: t('common.action.undo'),
            accent: true,
            onClick: () => {
              void handleToggleArchive({ ...conv, archived: true, version: nextVersion });
            },
          },
        });
      } else {
        toast.success(t('desktop.projects.convRestoredToast'));
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleConfirmCleanupEmpty() {
    const targets = globalRemovableEmpty();
    if (targets.length === 0) {
      setCleanupConfirmOpen(false);
      return;
    }
    setCleaningEmpty(true);
    let removed = 0;
    try {
      for (const conv of targets) {
        try {
          if (conv.kind === 'bot') {
            const expectedVersion = await resolveBotSessionVersion({
              botId: conv.entityId,
              sessionId: conv.sessionId,
              projectId: props.project.id,
              knownVersion: conv.version,
              invokeFn: (actionName, input) => invoke(actionName, input),
            });
            await invoke('conversations.delete', {
              botId: conv.entityId,
              sessionId: conv.sessionId,
              expectedVersion,
              confirmed: true,
              confirmedHighRisk: true,
            });
          } else {
            await invoke('groupChats.sessions.delete', {
              groupChatId: conv.entityId,
              groupSessionId: conv.sessionId,
              confirmed: true,
              confirmedHighRisk: true,
            });
          }
          removed += 1;
        } catch {
          // Skip individual busy/conflicted sessions without aborting remaining cleanup.
        }
      }
      setCleanupConfirmOpen(false);
      refreshAll();
      if (removed > 0) {
        toast.success(t('desktop.projects.convCleanupEmptyDone', { count: removed }));
      }
    } finally {
      setCleaningEmpty(false);
    }
  }

  function startRename(conv: ProjectConversationSummary) {
    setMenuSessionId(undefined);
    setRenaming(conv);
    setTitleDraft(conv.title);
  }

  function startDelete(conv: ProjectConversationSummary) {
    setMenuSessionId(undefined);
    setDeleting(conv);
  }

  function handleOpenInFullPage(conv: ProjectConversationSummary) {
    setMenuSessionId(undefined);
    if (conv.kind === 'bot') go(`bots/${conv.entityId}/${conv.sessionId}`);
    else go(`groups/${conv.entityId}/${conv.sessionId}`);
  }

  function handleViewPrevious(conv: ProjectConversationSummary) {
    if (!conv.rolloverFromSessionId) return;
    setMenuSessionId(undefined);
    const prev = (allConversations.data()?.conversations ?? []).find((c) => c.sessionId === conv.rolloverFromSessionId);
    if (prev) {
      props.onSelectConversation(prev);
    } else {
      props.onSelectConversation({
        ...conv,
        sessionId: conv.rolloverFromSessionId,
        title: conv.entityName,
      });
    }
  }

  function renderRow(conv: ProjectConversationSummary, systemRecord = false) {
    const botRecord = () => (conv.kind === 'bot' ? botsById().get(conv.entityId) : undefined);
    const botArchived = () => Boolean(botRecord()?.archived);
    const state = () => resolveProjectConversationState(conv);
    return (
      <ProjectConversationRow
        conv={conv}
        runtimeState={state()}
        current={props.activeSessionId === conv.sessionId}
        kbFocused={kbFocusedSessionId() === conv.sessionId}
        systemRecord={systemRecord}
        canWrite={props.canWrite}
        menuOpen={menuSessionId() === conv.sessionId}
        compactTime={formatCompactSessionTime(conv.updatedAt, Date.now(), compactTimeLabels())}
        onToggleMenu={() => setMenuSessionId((cur) => (cur === conv.sessionId ? undefined : conv.sessionId))}
        onCloseMenu={() => setMenuSessionId(undefined)}
        onSelect={() => props.onSelectConversation(conv)}
        onStop={() => void handleStop(conv)}
        onTogglePin={() => void handleTogglePin(conv)}
        onRename={() => startRename(conv)}
        onToggleRead={() => void handleToggleReadState(conv)}
        onCompact={() => void handleCompact(conv)}
        onExport={(copyOnly) => void handleExportMarkdown(conv, copyOnly)}
        onSaveToNote={() => void handleSaveToProjectNote(conv)}
        onPromoteToFlow={
          conv.kind === 'bot' && props.onPromoteToFlow && !botArchived()
            ? () => {
                setMenuSessionId(undefined);
                props.onPromoteToFlow?.(conv);
              }
            : undefined
        }
        onOpenInFullPage={() => handleOpenInFullPage(conv)}
        onOpenRefFile={
          conv.referencedRelPaths.length > 0 && props.onOpenFile
            ? () => {
                setMenuSessionId(undefined);
                props.onOpenFile?.(conv.referencedRelPaths[0]!);
              }
            : undefined
        }
        onViewPrevious={conv.rolloverFromSessionId ? () => handleViewPrevious(conv) : undefined}
        onToggleArchive={() => void handleToggleArchive(conv)}
        onDelete={() => startDelete(conv)}
      />
    );
  }

  const hasAnyVisibleRows = () => {
    const p = partitioned();
    if (filterTab() === 'archived') return p.archivedGroups.length > 0;
    return p.pinned.length > 0 || p.recencyGroups.length > 0 || p.systemRecords.length > 0;
  };

  const showSecondaryFilterRow = () => boundEntities().length > 1 || Boolean(props.openedFileRelPath);

  return (
    <>
      {/* Top command row: quiet search input + guarded New button + conditional cleanup overflow */}
      <div class="project-conv-head">
        <div class="project-conv-search-box">
          <Icon name="search" size="xs" />
          <input
            ref={searchInputRef}
            type="search"
            aria-label={t('desktop.base.search')}
            placeholder={t('desktop.projects.convSearchPlaceholder')}
            value={query()}
            onInput={(e) => {
              setQuery(e.currentTarget.value);
              setKbIdx(-1);
            }}
            onKeyDown={handleSearchKeyDown}
          />
          <Show when={hasQuery()}>
            <button
              type="button"
              class="project-search-clear-btn"
              aria-label={t('desktop.base.close')}
              onClick={() => {
                setQuery('');
                searchInputRef?.focus();
              }}
            >
              <Icon name="close" size="xs" />
            </button>
          </Show>
        </div>

        <button
          type="button"
          class="icon-button project-conv-new-btn"
          title={t('desktop.projects.newConversation')}
          aria-label={t('desktop.projects.newConversation')}
          onClick={handleNewClick}
        >
          <Icon name="squarePen" size="sm" />
        </button>

        <Show when={globalRemovableEmpty().length >= 1}>
          <button
            ref={railMoreBtnRef}
            type="button"
            class="icon-button project-conv-rail-more"
            aria-expanded={railMenuOpen() ? 'true' : 'false'}
            aria-haspopup="menu"
            title={t('common.action.moreActions')}
            aria-label={t('common.action.moreActions')}
            onClick={() => setRailMenuOpen((v) => !v)}
          >
            <Icon name="more" size="sm" />
          </button>
          <AnchoredMenuPortal
            open={railMenuOpen()}
            anchorEl={railMoreBtnRef}
            align="end"
            class="session-row-more-menu"
            onClose={() => setRailMenuOpen(false)}
          >
            <button
              type="button"
              role="menuitem"
              class="nav-link danger-link"
              onClick={() => {
                setRailMenuOpen(false);
                setCleanupConfirmOpen(true);
              }}
            >
              <Icon name="trash" size="sm" />
              <span>{t('desktop.projects.convCleanupEmpty', { count: globalRemovableEmpty().length })}</span>
            </button>
          </AnchoredMenuPortal>
        </Show>
      </div>

      {/* 4-way status filter pills matching BOT SessionPopover */}
      <div class="project-conv-status-tabs" role="tablist">
        <For each={filterTabs()}>
          {(tab) => (
            <button
              type="button"
              role="tab"
              aria-selected={filterTab() === tab.id ? 'true' : 'false'}
              class={['session-filter-tab', { 'is-active': filterTab() === tab.id }]}
              onClick={() => {
                setFilterTab(tab.id);
                setKbIdx(-1);
              }}
            >
              <span>{tab.label}</span>
              <Show when={tab.count > 0}>
                <span class="session-filter-count">{tab.count}</span>
              </Show>
            </button>
          )}
        </For>
      </div>

      {/* Optional Project-space secondary filters: multi-member chips & current opened file */}
      <Show when={showSecondaryFilterRow()}>
        <div class="project-conv-scope-bar">
          <Show when={boundEntities().length > 1}>
            <Show
              when={boundEntities().length > 2}
              fallback={
                <>
                  <button
                    type="button"
                    class={['project-filter-pill', { 'is-active': entityFilter() === 'all' }]}
                    onClick={() => setEntityFilter('all')}
                  >
                    {t('desktop.projects.allMembers')}
                  </button>
                  <For each={boundEntities()}>
                    {(chip) => (
                      <button
                        type="button"
                        class={['project-filter-pill', { 'is-active': entityFilter() === chip.id }]}
                        onClick={() => setEntityFilter(chip.id)}
                      >
                        {chip.name}
                      </button>
                    )}
                  </For>
                </>
              }
            >
              <SelectMenu
                variant="compact"
                value={entityFilter()}
                options={[
                  { value: 'all', label: t('desktop.projects.allMembers') },
                  ...boundEntities().map((e) => ({ value: e.id, label: e.name })),
                ]}
                onChange={setEntityFilter}
                ariaLabel={t('desktop.projects.allMembers')}
              />
            </Show>
          </Show>
          <Show when={props.openedFileRelPath}>
            {(relPath) => (
              <button
                type="button"
                class={['project-filter-pill project-conv-file-chip', { 'is-active': filterCurrentFile() }]}
                title={relPath()}
                onClick={() => setFilterCurrentFile((v) => !v)}
              >
                <Icon name="file" size="xs" />
                <span>{t('desktop.projects.convFilterCurrentFile')}</span>
              </button>
            )}
          </Show>
        </div>
      </Show>

      {/* Scrollable grouped conversation list */}
      <div ref={listRef} class="project-rail-scroll project-conv-list">
        <Show
          when={hasAnyVisibleRows()}
          fallback={
            <Empty
              icon={hasQuery() ? 'search' : 'chat'}
              compact
              label={
                hasQuery()
                  ? t('desktop.base.noResults')
                  : filterTab() !== 'all' || filterCurrentFile() || entityFilter() !== 'all'
                    ? t('desktop.projects.convEmptyFiltered')
                    : t('desktop.projects.noConversations')
              }
            />
          }
        >
          <Show
            when={filterTab() !== 'archived'}
            fallback={
              <For each={partitioned().archivedGroups}>
                {(group) => (
                  <div class="session-group">
                    <div class="session-group-label">{bucketLabel(group.bucket)}</div>
                    <For each={group.items}>{(conv) => renderRow(conv)}</For>
                  </div>
                )}
              </For>
            }
          >
            <Show when={partitioned().pinned.length > 0}>
              <div class="session-group">
                <div class="session-group-label">{t('common.session.groupPinned')}</div>
                <For each={partitioned().pinned}>{(conv) => renderRow(conv)}</For>
              </div>
            </Show>

            <For each={partitioned().recencyGroups}>
              {(group) => (
                <div class="session-group">
                  <div class="session-group-label">{bucketLabel(group.bucket)}</div>
                  <For each={group.items}>{(conv) => renderRow(conv)}</For>
                </div>
              )}
            </For>

            <Show when={filterTab() === 'all' && partitioned().systemRecords.length > 0}>
              <button
                type="button"
                class="session-archive-toggle project-conv-system-toggle"
                aria-expanded={isSystemExpanded() ? 'true' : 'false'}
                onClick={() => setShowSystem((v) => !v)}
              >
                <span>
                  {t('desktop.bots.automationSourceRecords')} ({partitioned().systemRecords.length})
                </span>
                <Icon name={isSystemExpanded() ? 'up' : 'down'} size="xs" />
              </button>
              <Show when={isSystemExpanded()}>
                <div class="session-group">
                  <For each={partitioned().systemRecords}>{(conv) => renderRow(conv, true)}</For>
                </div>
              </Show>
            </Show>
          </Show>
        </Show>
      </div>

      {/* Rename conversation modal */}
      <Show when={renaming()} keyed>
        {(conv) => (
          <Modal title={t('desktop.bots.renameConversation')} onClose={() => setRenaming(undefined)}>
            <LiveForm
              disabled={!titleDraft().trim()}
              onSubmit={async () => {
                if (conv.kind === 'bot') {
                  const expectedVersion = await resolveBotSessionVersion({
                    botId: conv.entityId,
                    sessionId: conv.sessionId,
                    projectId: props.project.id,
                    knownVersion: conv.version,
                    invokeFn: (actionName, input) => invoke(actionName, input),
                  });
                  return invoke('conversations.rename', {
                    botId: conv.entityId,
                    sessionId: conv.sessionId,
                    expectedVersion,
                    title: titleDraft().trim(),
                  });
                }
                return invoke('groupChats.sessions.rename', {
                  groupChatId: conv.entityId,
                  groupSessionId: conv.sessionId,
                  title: titleDraft().trim(),
                });
              }}
              onSuccess={() => {
                setRenaming(undefined);
                refreshAll();
              }}
            >
              <Field label={t('desktop.base.name')} required value={titleDraft()} onInput={setTitleDraft} />
            </LiveForm>
          </Modal>
        )}
      </Show>

      {/* Delete conversation modal (BOT impact preview or Group confirmation) */}
      <Show when={deleting()} keyed>
        {(conv) => (
          <ProjectDeleteConversationModal
            conv={conv}
            onCancel={() => setDeleting(undefined)}
            onDeleted={() => {
              setDeleting(undefined);
              if (conv.sessionId === props.activeSessionId) {
                const fallback = resolveFallbackSessionAfterRemoval(
                  allConversations.data()?.conversations ?? [],
                  conv.sessionId,
                  { kind: conv.kind, id: conv.entityId },
                );
                props.onConversationRemoved(conv.sessionId, fallback);
              }
              refreshAll();
            }}
          />
        )}
      </Show>

      {/* Clean up redundant empty conversations modal */}
      <Show when={cleanupConfirmOpen()}>
        <Modal
          title={t('desktop.projects.convCleanupEmptyTitle')}
          onClose={() => !cleaningEmpty() && setCleanupConfirmOpen(false)}
        >
          <div class="live-form">
            <p>{t('desktop.projects.convCleanupEmptyDesc', { count: globalRemovableEmpty().length })}</p>
            <footer>
              <Action disabled={cleaningEmpty()} onClick={() => setCleanupConfirmOpen(false)}>
                {t('desktop.base.cancel')}
              </Action>
              <button
                type="button"
                class="project-neutral-cta"
                disabled={cleaningEmpty()}
                onClick={() => void handleConfirmCleanupEmpty()}
              >
                {t('desktop.projects.convCleanupEmpty', { count: globalRemovableEmpty().length })}
              </button>
            </footer>
          </div>
        </Modal>
      </Show>
    </>
  );
}
