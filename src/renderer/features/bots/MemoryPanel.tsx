import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js';
import { createHostQuery, invoke, refreshHostViews } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { AnchoredMenuPortal, type AnchorPoint } from '../../ui/AnchoredMenuPortal';
import { ChoiceGroup, Empty, Field, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { CheckField, CommandButton, ErrorNotice, LiveForm, Loading, timestamp } from '../../ui/live';
import { createKeyedEffect } from '../../ui/reactivity';
import { StreamingIndicator } from '../../ui/StreamingIndicator';
import { toast } from '../../ui/toast';
import type {
  Bot,
  Conversation,
  Memory,
  MemoryBudget,
  MemoryCurationSettingsView,
  MemorySuggestion,
  MemoryTier,
} from './live-types';
import { CurationHistoryModal } from './memory/CurationHistoryModal';
import { MemoryCurationBanner } from './memory/MemoryCurationBanner';
import { MemoryEditorModal } from './memory/MemoryEditorModal';
import {
  filterVisibleMemorySourceRefs,
  formatKb,
  isCollapsibleMemoryText,
  isMacPlatform,
  localTodayIso,
} from './memory/memory-format';
import { type MemoryFilter, MemoryListItem } from './memory/MemoryListItem';
import { MemorySuggestionsStrip } from './memory/MemorySuggestionsStrip';

export { filterVisibleMemorySourceRefs, isCollapsibleMemoryText };

type Revision = { id: string; version: number; text: string; updatedAt: number };
type ReviewWriteMode = 'auto_searchable' | 'suggest_only' | 'off';
type ReviewSettings = {
  version?: number;
  enabled?: boolean;
  hour?: number;
  minute?: number;
  timezone?: string;
  sessionIds?: string[];
  eventDriven?: boolean;
  writeMode?: ReviewWriteMode;
};
type RowMenuState = {
  memory: Memory;
  anchorEl?: HTMLElement;
  anchorPoint?: AnchorPoint;
};
type PendingDeleteEntry = {
  memory: Memory;
  commit: () => void;
  undo: () => void;
};

const DELETE_UNDO_MS = 5_000;

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

export function MemoryPanel(props: { bot: Bot }) {
  const { t, formatError } = usePreferences();
  const remote = useRemoteContext();
  const lifecycleSupported = () =>
    !remote.isRemote() || Boolean(remote.activeHost()?.capabilities?.includes('memory-lifecycle-v1'));
  const optOutSupported = () =>
    !remote.isRemote() || Boolean(remote.activeHost()?.capabilities?.includes('memory-opt-out-v1'));
  const [query, setQuery] = createSignal('');
  const [debouncedQuery, setDebouncedQuery] = createSignal('');
  const [filter, setFilter] = createSignal<MemoryFilter>('active');
  const [editor, setEditor] = createSignal<Memory | 'new'>();
  const [history, setHistory] = createSignal<Memory>();
  const [candidate, setCandidate] = createSignal<MemorySuggestion>();
  const [review, setReview] = createSignal(false);
  const [curationHistory, setCurationHistory] = createSignal(false);
  const [curating, setCurating] = createSignal(false);
  const [toolbarMenuOpen, setToolbarMenuOpen] = createSignal(false);
  const [rowMenu, setRowMenu] = createSignal<RowMenuState>();
  const [expandedIds, setExpandedIds] = createSignal<ReadonlySet<string>>(new Set());
  const [hiddenDeleteIds, setHiddenDeleteIds] = createSignal<ReadonlyMap<string, Memory>>(new Map());
  const [pendingUndoCount, setPendingUndoCount] = createSignal(0);
  let toolbarMoreRef: HTMLButtonElement | undefined;

  const pendingDeletes = new Map<string, PendingDeleteEntry>();

  function syncPendingUndoCount() {
    setPendingUndoCount(pendingDeletes.size);
  }

  function flushPendingDeletes() {
    for (const entry of [...pendingDeletes.values()]) {
      entry.commit();
    }
  }

  onCleanup(() => {
    flushPendingDeletes();
  });

  createKeyedEffect(
    () => props.bot.id,
    () => {
      setRowMenu(undefined);
      setExpandedIds(new Set<string>());
      setQuery('');
      setDebouncedQuery('');
      setFilter('active');
      flushPendingDeletes();
      setHiddenDeleteIds(new Map<string, Memory>());
    },
  );

  // Support Cmd+Z / Ctrl+Z only while at least one undoable delete toast is active.
  createEffect(
    () => pendingUndoCount() > 0,
    (hasPending) => {
      if (!hasPending || typeof window === 'undefined') return;
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.defaultPrevented || isEditableElement(event.target)) return;
        if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey) return;
        if (event.key.toLowerCase() !== 'z') return;
        const latest = [...pendingDeletes.values()].at(-1);
        if (!latest) return;
        event.preventDefault();
        latest.undo();
      };
      window.addEventListener('keydown', onKeyDown);
      return () => window.removeEventListener('keydown', onKeyDown);
    },
  );

  createEffect(
    () => query(),
    (raw) => {
      const timer = setTimeout(() => setDebouncedQuery(raw), 220);
      return () => clearTimeout(timer);
    },
  );

  function toggleExpanded(id: string) {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function setPendingHidden(memory: Memory, hide: boolean) {
    setHiddenDeleteIds((prev) => {
      const next = new Map(prev);
      if (hide) next.set(memory.id, memory);
      else next.delete(memory.id);
      return next;
    });
  }

  async function runRowAction(fn: () => Promise<unknown>, successMessage?: string) {
    try {
      await fn();
      refreshHostViews();
      if (successMessage) toast.info(successMessage);
    } catch (err) {
      toast.error(formatError(err).message);
    }
  }

  async function dismissAutoMemory(memory: Memory) {
    const targetBotId = props.bot.id;
    try {
      const dismissed = await invoke<Memory>('memory.dismiss', {
        botId: targetBotId,
        id: memory.id,
        expectedVersion: memory.version,
      });
      refreshHostViews();
      toast.info(t('desktop.bots.memoryDismissedToast'), {
        id: `memory-dismiss-${targetBotId}-${memory.id}`,
        duration: DELETE_UNDO_MS,
        dismissible: true,
        action: {
          label: t('common.action.undo'),
          accent: true,
          onClick: () => {
            void runRowAction(
              () =>
                invoke('memory.restoreRetired', {
                  botId: targetBotId,
                  id: dismissed.id,
                  expectedVersion: dismissed.version,
                }),
              t('desktop.execution.memoryReads.resumedNotice'),
            );
          },
        },
      });
    } catch (err) {
      toast.error(formatError(err).message);
    }
  }

  function scheduleDelete(memory: Memory) {
    if (pendingDeletes.has(memory.id)) return;
    const targetBotId = props.bot.id;
    const toastId = `memory-delete-${targetBotId}-${memory.id}`;
    setPendingHidden(memory, true);

    let settled = false;
    function settle(): boolean {
      if (settled) return false;
      settled = true;
      pendingDeletes.delete(memory.id);
      syncPendingUndoCount();
      return true;
    }

    function undo() {
      if (!settle()) return;
      setPendingHidden(memory, false);
      toast.dismiss(toastId);
    }

    async function commit() {
      if (!settle()) return;
      // Immediately dismiss the Undo toast once an irreversible delete is committed
      // (for example on tab switch, inspector close, or BOT switch).
      toast.dismiss(toastId);
      try {
        await invoke('memory.delete', {
          botId: targetBotId,
          id: memory.id,
          expectedVersion: memory.version,
        });
        // Keep the item hidden until `list.data()` refreshes without it to avoid a flash-back.
        refreshHostViews();
      } catch (err) {
        if (props.bot.id === targetBotId) {
          setPendingHidden(memory, false);
        }
        toast.error(formatError(err).message);
      }
    }

    pendingDeletes.set(memory.id, {
      memory,
      commit: () => void commit(),
      undo,
    });
    syncPendingUndoCount();

    toast.info(t('desktop.bots.memoryDeletedToast'), {
      id: toastId,
      duration: DELETE_UNDO_MS,
      dismissible: true,
      action: {
        label: t('common.action.undo'),
        accent: true,
        shortcut: isMacPlatform() ? '⌘Z' : 'Ctrl+Z',
        onClick: undo,
      },
      onDismiss: () => void commit(),
    });
  }

  const list = createHostQuery<Memory[]>(
    'memory.list',
    () => ({
      botId: props.bot.id,
      query: debouncedQuery(),
      includeInactive: filter() !== 'retired',
      statusFilter: filter() === 'retired' ? 'retired' : undefined,
    }),
    true,
  );
  const budget = createHostQuery<MemoryBudget>('memory.budget', () => ({ botId: props.bot.id }), true);
  const suggestions = createHostQuery<MemorySuggestion[]>('memory.candidates', () => ({ botId: props.bot.id }), true);

  // Prune committed delete IDs once the refreshed server snapshot no longer contains them.
  createEffect(
    () => list.data(),
    (rows) => {
      if (!rows) return;
      const hidden = hiddenDeleteIds();
      if (hidden.size === 0) return;
      const liveIds = new Set(rows.map((row) => row.id));
      let changed = false;
      const next = new Map(hidden);
      for (const id of hidden.keys()) {
        if (!pendingDeletes.has(id) && !liveIds.has(id)) {
          next.delete(id);
          changed = true;
        }
      }
      if (changed) setHiddenDeleteIds(next);
    },
  );

  const pendingSuggestions = createMemo(() => (suggestions.data() ?? []).filter((item) => item.status === 'pending'));

  const filteredItems = createMemo(() => {
    const hidden = hiddenDeleteIds();
    const rows = (list.data() ?? []).filter((row) => !hidden.has(row.id));
    const currentFilter = filter();
    if (currentFilter === 'essential') return rows.filter((row) => (row.tier ?? 'essential') === 'essential');
    if (currentFilter === 'searchable') return rows.filter((row) => row.tier === 'searchable');
    return rows;
  });

  const filterCounts = createMemo(() => {
    const info = budget.data();
    if (!info) return undefined;
    let hiddenActive = 0;
    let hiddenEssential = 0;
    let hiddenSearchable = 0;
    let hiddenRetired = 0;
    for (const mem of hiddenDeleteIds().values()) {
      if (mem.status === 'retired') {
        hiddenRetired += 1;
      } else if (mem.status !== 'paused' && mem.enabled) {
        // Backend memory.budget only counts active (non-paused) entries in these buckets.
        hiddenActive += 1;
        if (mem.tier === 'searchable') hiddenSearchable += 1;
        else hiddenEssential += 1;
      }
    }
    return {
      active: Math.max(0, info.totalActiveCount - hiddenActive),
      essential: Math.max(0, info.essentialCount - hiddenEssential),
      searchable: Math.max(0, info.searchableCount - hiddenSearchable),
      retired: Math.max(0, (info.retiredCount ?? 0) - hiddenRetired),
    };
  });

  const pinnedPct = () => {
    const data = budget.data();
    if (!data || data.essentialLimit <= 0) return 0;
    return Math.min(100, Math.round(((data.pinnedBytes ?? 0) / data.essentialLimit) * 100));
  };

  const unpinnedEssentialPct = () => {
    const data = budget.data();
    if (!data || data.essentialLimit <= 0) return 0;
    const unpinnedBytes = Math.max(0, data.essentialBytes - (data.pinnedBytes ?? 0));
    return Math.min(100 - pinnedPct(), Math.round((unpinnedBytes / data.essentialLimit) * 100));
  };

  async function togglePin(memory: Memory) {
    const nextPinned = !memory.pinned;
    await runRowAction(
      () =>
        invoke('memory.setPinned', {
          botId: props.bot.id,
          id: memory.id,
          expectedVersion: memory.version,
          pinned: nextPinned,
        }),
      t(nextPinned ? 'desktop.bots.memoryPinnedToast' : 'desktop.bots.memoryUnpinnedToast'),
    );
  }

  async function runCurateNow() {
    if (curating() || !lifecycleSupported()) return;
    setCurating(true);
    try {
      const res = await invoke<{
        queued?: boolean;
        alreadyQueued?: boolean;
        expiryOnly?: boolean;
        batch?: { counts?: { expired?: number } };
      }>('memory.curateNow', { botId: props.bot.id });
      refreshHostViews();
      if (res?.queued) {
        toast.info(t('desktop.bots.memoryCurateQueued'));
      } else if (res?.alreadyQueued) {
        toast.info(t('desktop.bots.memoryCurateAlreadyQueued'));
      } else if (res?.expiryOnly && (res.batch?.counts?.expired ?? 0) > 0) {
        toast.success(t('desktop.bots.memoryCurateExpiredSwept', { count: res.batch?.counts?.expired ?? 0 }));
      } else {
        toast.info(t('desktop.bots.memoryCurateNothingToDo'));
      }
    } catch (err) {
      toast.error(formatError(err).message);
    } finally {
      setCurating(false);
    }
  }

  const today = createMemo(() => {
    list.data();
    return localTodayIso();
  });

  return (
    <>
      <section class="detail-section memory-panel-section">
        <Show when={budget.data()}>
          {(info) => (
            <div class="memory-budget-bar" aria-label={t('desktop.bots.essentialMemoryBudget')}>
              <div class="memory-budget-row">
                <span class="muted">
                  {t('desktop.bots.alwaysOn', {
                    essentialBytes: formatKb(info().essentialBytes),
                    essentialLimit: formatKb(info().essentialLimit),
                  })}
                </span>
                <span class="muted">
                  <Show when={info().searchableCount > 0}>
                    {t('desktop.bots.onDemand', { searchableCount: info().searchableCount })}
                  </Show>
                  <Show when={(info().retiredCount ?? 0) > 0}>
                    {info().searchableCount > 0 ? ' · ' : ''}
                    {t('desktop.bots.memoryRetiredCount', { retiredCount: info().retiredCount ?? 0 })}
                  </Show>
                </span>
              </div>
              <div
                class="memory-budget-track"
                title={
                  (info().pinnedBytes ?? 0) > 0
                    ? t('desktop.bots.memoryPinnedBudget', {
                        pinnedBytes: formatKb(info().pinnedBytes ?? 0),
                        pinnedLimit: formatKb(info().pinnedLimit ?? 6_144),
                      })
                    : undefined
                }
              >
                <div class="memory-budget-pinned" style={{ width: `${pinnedPct()}%` }} />
                <div class="memory-budget-fill" style={{ width: `${unpinnedEssentialPct()}%` }} />
              </div>
              <Show when={(info().pinnedBytes ?? 0) > 0}>
                <div class="memory-budget-subline muted">
                  {t('desktop.bots.memoryPinnedBudget', {
                    pinnedBytes: formatKb(info().pinnedBytes ?? 0),
                    pinnedLimit: formatKb(info().pinnedLimit ?? 6_144),
                  })}
                </div>
              </Show>
            </div>
          )}
        </Show>

        <div class="memory-toolbar">
          <label class="search-field compact-search memory-search">
            <Icon name="search" size="sm" />
            <input
              type="search"
              aria-label={t('desktop.base.search')}
              placeholder={t('desktop.bots.memorySearchPlaceholder')}
              value={query()}
              onInput={(event) => setQuery(event.currentTarget.value)}
            />
          </label>
          <button
            type="button"
            class="memory-add-btn"
            title={t('desktop.base.addMemory')}
            onClick={() => setEditor('new')}
          >
            <Icon name="plus" size="sm" />
            <span>{t('desktop.bots.memoryAddShort')}</span>
          </button>
          <button
            ref={toolbarMoreRef}
            type="button"
            class="icon-button memory-more-btn"
            aria-haspopup="menu"
            aria-expanded={toolbarMenuOpen() ? 'true' : 'false'}
            aria-label={t('desktop.bots.memoryMoreActions')}
            title={t('desktop.bots.memoryMoreActions')}
            onClick={() => setToolbarMenuOpen((v) => !v)}
          >
            <Icon name="more" size="sm" />
          </button>
        </div>

        <AnchoredMenuPortal
          open={toolbarMenuOpen()}
          anchorEl={toolbarMoreRef}
          align="end"
          minWidth={172}
          onClose={() => setToolbarMenuOpen(false)}
        >
          <Show when={lifecycleSupported()}>
            <button
              type="button"
              class="nav-link"
              disabled={curating()}
              onClick={() => {
                setToolbarMenuOpen(false);
                void runCurateNow();
              }}
            >
              <Icon name="sparkles" size="sm" />
              <span>{t('desktop.bots.memoryCurateNow')}</span>
            </button>
            <button
              type="button"
              class="nav-link"
              onClick={() => {
                setToolbarMenuOpen(false);
                setCurationHistory(true);
              }}
            >
              <Icon name="history" size="sm" />
              <span>{t('desktop.bots.memoryCurationHistory')}</span>
            </button>
          </Show>
          <button
            type="button"
            class="nav-link"
            disabled={remote.isRemote()}
            onClick={() => {
              setToolbarMenuOpen(false);
              setReview(true);
            }}
          >
            <Icon name="sliders" size="sm" />
            <span>{t('desktop.bots.reviewSettings')}</span>
          </button>
        </AnchoredMenuPortal>

        <div class="memory-filter-strip" role="tablist" aria-label={t('desktop.base.memory')}>
          {(
            [
              ['active', t('desktop.bots.memoryFilterActive')],
              ['essential', t('desktop.bots.memoryFilterEssential')],
              ['searchable', t('desktop.bots.memoryFilterSearchable')],
              ...(lifecycleSupported() ? ([['retired', t('desktop.bots.memoryFilterRetired')]] as const) : []),
            ] as ReadonlyArray<readonly [MemoryFilter, string]>
          ).map(([value, label]) => {
            const count = () => filterCounts()?.[value] ?? 0;
            return (
              <button
                type="button"
                role="tab"
                aria-selected={filter() === value ? 'true' : 'false'}
                class={`memory-filter-chip${filter() === value ? ' is-active' : ''}`}
                onClick={() => setFilter(value)}
              >
                <span>{label}</span>
                <Show when={count() > 0}>
                  <span class="memory-filter-count">{count()}</span>
                </Show>
              </button>
            );
          })}
        </div>

        <Show when={lifecycleSupported() && budget.data()?.latestUndoableBatch} keyed>
          {(batch) => <MemoryCurationBanner botId={props.bot.id} batch={batch} />}
        </Show>

        <Show when={curating()}>
          <div class="composer-status-bar memory-curating-bar" role="status" aria-live="polite">
            <StreamingIndicator compact label={t('desktop.bots.memoryCurating')} />
          </div>
        </Show>

        <MemorySuggestionsStrip
          botId={props.bot.id}
          suggestions={pendingSuggestions()}
          error={suggestions.error()}
          onRetry={suggestions.refresh}
          onReview={setCandidate}
        />

        <Loading active={list.loading()} />
        <ErrorNotice error={list.error()} onRetry={list.refresh} />
        <Show
          when={filteredItems().length}
          fallback={
            <Show when={!list.loading()}>
              <Empty icon="layers" compact label={t('desktop.base.noMemory')} />
            </Show>
          }
        >
          <ul class="memory-list">
            <For each={filteredItems()}>
              {(memory) => (
                <MemoryListItem
                  memory={memory}
                  filter={filter()}
                  today={today()}
                  lifecycleSupported={lifecycleSupported()}
                  expanded={expandedIds().has(memory.id)}
                  menuOpen={rowMenu()?.memory.id === memory.id}
                  onToggleExpand={() => toggleExpanded(memory.id)}
                  onTogglePin={() => void togglePin(memory)}
                  onEdit={() => setEditor(memory)}
                  onRestore={() =>
                    void runRowAction(
                      () =>
                        invoke('memory.restoreRetired', {
                          botId: props.bot.id,
                          id: memory.id,
                          expectedVersion: memory.version,
                        }),
                      t('desktop.execution.memoryReads.resumedNotice'),
                    )
                  }
                  onDismissAuto={optOutSupported() ? () => void dismissAutoMemory(memory) : undefined}
                  onRevertAutoUpdate={
                    optOutSupported()
                      ? () =>
                          void runRowAction(
                            () =>
                              invoke('memory.revertAutoUpdate', {
                                botId: props.bot.id,
                                id: memory.id,
                                expectedVersion: memory.version,
                              }),
                            t('desktop.bots.memoryRevertedToast'),
                          )
                      : undefined
                  }
                  onAckAutoUpdate={
                    optOutSupported()
                      ? () =>
                          void runRowAction(() =>
                            invoke('memory.ackAutoUpdate', {
                              botId: props.bot.id,
                              id: memory.id,
                              expectedVersion: memory.version,
                            }),
                          )
                      : undefined
                  }
                  onOpenMenu={(anchorEl) =>
                    setRowMenu((prev) => (prev?.memory.id === memory.id ? undefined : { memory, anchorEl }))
                  }
                  onContextMenu={(anchorPoint) => setRowMenu({ memory, anchorPoint })}
                />
              )}
            </For>
          </ul>
        </Show>

        <AnchoredMenuPortal
          open={Boolean(rowMenu())}
          anchorEl={rowMenu()?.anchorEl}
          anchorPoint={rowMenu()?.anchorPoint}
          align="end"
          minWidth={168}
          onClose={() => setRowMenu(undefined)}
        >
          <Show when={rowMenu()?.memory}>
            {(mem) => {
              const tier = (): MemoryTier => (mem().tier === 'searchable' ? 'searchable' : 'essential');
              const nextTier = (): MemoryTier => (tier() === 'essential' ? 'searchable' : 'essential');
              const isRetired = () => mem().status === 'retired';
              return (
                <Show
                  when={!isRetired()}
                  fallback={
                    <>
                      <button
                        type="button"
                        class="nav-link"
                        onClick={() => {
                          const target = mem();
                          setRowMenu(undefined);
                          void runRowAction(
                            () =>
                              invoke('memory.restoreRetired', {
                                botId: props.bot.id,
                                id: target.id,
                                expectedVersion: target.version,
                              }),
                            t('desktop.execution.memoryReads.resumedNotice'),
                          );
                        }}
                      >
                        <Icon name="restore" size="sm" />
                        <span>{t('desktop.bots.memoryRestore')}</span>
                      </button>
                      <button
                        type="button"
                        class="nav-link danger"
                        onClick={() => {
                          const target = mem();
                          setRowMenu(undefined);
                          scheduleDelete(target);
                        }}
                      >
                        <Icon name="trash" size="sm" />
                        <span>{t('common.action.delete')}</span>
                      </button>
                    </>
                  }
                >
                  <button
                    type="button"
                    class="nav-link"
                    onClick={() => {
                      const target = mem();
                      setRowMenu(undefined);
                      setEditor(target);
                    }}
                  >
                    <Icon name="edit" size="sm" />
                    <span>{t('desktop.base.edit')}</span>
                  </button>
                  <Show when={optOutSupported() && mem().lastAutoUpdate && mem().lastAutoUpdate?.acknowledged !== true}>
                    <button
                      type="button"
                      class="nav-link"
                      onClick={() => {
                        const target = mem();
                        setRowMenu(undefined);
                        void runRowAction(
                          () =>
                            invoke('memory.revertAutoUpdate', {
                              botId: props.bot.id,
                              id: target.id,
                              expectedVersion: target.version,
                            }),
                          t('desktop.bots.memoryRevertedToast'),
                        );
                      }}
                    >
                      <Icon name="undo" size="sm" />
                      <span>{t('desktop.bots.memoryRevertAutoUpdate')}</span>
                    </button>
                  </Show>
                  <Show
                    when={optOutSupported() && (mem().sourceKind === 'auto_chat' || mem().sourceKind === 'auto_review')}
                  >
                    <button
                      type="button"
                      class="nav-link"
                      onClick={() => {
                        const target = mem();
                        setRowMenu(undefined);
                        void dismissAutoMemory(target);
                      }}
                    >
                      <Icon name="close" size="sm" />
                      <span>{t('desktop.bots.memoryDismissAuto')}</span>
                    </button>
                  </Show>
                  <Show when={lifecycleSupported()}>
                    <button
                      type="button"
                      class="nav-link"
                      onClick={() => {
                        const target = mem();
                        setRowMenu(undefined);
                        void togglePin(target);
                      }}
                    >
                      <Icon name="pin" filled={Boolean(mem().pinned)} size="sm" />
                      <span>{mem().pinned ? t('desktop.bots.memoryUnpin') : t('desktop.bots.memoryPin')}</span>
                    </button>
                  </Show>
                  <button
                    type="button"
                    class="nav-link"
                    onClick={() => {
                      const target = mem();
                      const next = nextTier();
                      setRowMenu(undefined);
                      void runRowAction(
                        () =>
                          invoke('memory.setTier', {
                            botId: props.bot.id,
                            id: target.id,
                            expectedVersion: target.version,
                            tier: next,
                          }),
                        t(
                          next === 'searchable'
                            ? 'desktop.bots.memoryMovedToOnDemandToast'
                            : 'desktop.bots.memoryMovedToAlwaysOnToast',
                        ),
                      );
                    }}
                  >
                    <Icon name="layers" size="sm" />
                    <span>
                      {tier() === 'essential' ? t('desktop.bots.moveToOnDemand') : t('desktop.bots.pinAlwaysOn')}
                    </span>
                  </button>
                  <Show
                    when={
                      lifecycleSupported() &&
                      (!remote.isRemote() || remote.activeHost()?.effectiveAcl?.isOwner === true) &&
                      (!mem().ownerPrincipalId || mem().ownerPrincipalId === 'owner')
                    }
                  >
                    <button
                      type="button"
                      class="nav-link"
                      data-testid="memory-share-toggle-btn"
                      onClick={() => {
                        const target = mem();
                        const nextVis = target.visibility === 'shared' ? 'private' : 'shared';
                        setRowMenu(undefined);
                        void runRowAction(
                          () =>
                            invoke('memory.setVisibility', {
                              botId: props.bot.id,
                              id: target.id,
                              expectedVersion: target.version,
                              visibility: nextVis,
                            }),
                          t(
                            nextVis === 'shared' ? 'desktop.bots.memorySharedToast' : 'desktop.bots.memoryPrivateToast',
                          ),
                        );
                      }}
                    >
                      <Icon name="users" size="sm" />
                      <span>
                        {mem().visibility === 'shared'
                          ? t('desktop.bots.memoryMakePrivate')
                          : t('desktop.bots.memoryShareWithMembers')}
                      </span>
                    </button>
                  </Show>
                  <button
                    type="button"
                    class="nav-link"
                    onClick={() => {
                      const target = mem();
                      setRowMenu(undefined);
                      setHistory(target);
                    }}
                  >
                    <Icon name="history" size="sm" />
                    <span>{t('desktop.bots.versions')}</span>
                  </button>
                  <button
                    type="button"
                    class="nav-link"
                    onClick={() => {
                      const target = mem();
                      const nextEnabled = !target.enabled;
                      setRowMenu(undefined);
                      void runRowAction(
                        () =>
                          invoke('memory.setEnabled', {
                            botId: props.bot.id,
                            id: target.id,
                            expectedVersion: target.version,
                            enabled: nextEnabled,
                          }),
                        t(
                          nextEnabled
                            ? 'desktop.execution.memoryReads.resumedNotice'
                            : 'desktop.execution.memoryReads.pausedNotice',
                        ),
                      );
                    }}
                  >
                    <Icon name="clock" size="sm" />
                    <span>{mem().enabled ? t('desktop.bots.pause') : t('common.action.enable')}</span>
                  </button>
                  <div class="popover-divider" role="separator" />
                  <button
                    type="button"
                    class="nav-link danger"
                    onClick={() => {
                      const target = mem();
                      setRowMenu(undefined);
                      scheduleDelete(target);
                    }}
                  >
                    <Icon name="trash" size="sm" />
                    <span>{t('common.action.delete')}</span>
                  </button>
                </Show>
              );
            }}
          </Show>
        </AnchoredMenuPortal>
      </section>

      <Show when={editor()} keyed>
        {(item) => (
          <MemoryEditorModal
            botId={props.bot.id}
            memory={item === 'new' ? undefined : item}
            lifecycleSupported={lifecycleSupported()}
            onClose={() => setEditor(undefined)}
          />
        )}
      </Show>
      <Show when={history()} keyed>
        {(item) => <MemoryHistory botId={props.bot.id} memory={item} onClose={() => setHistory(undefined)} />}
      </Show>
      <Show when={candidate()} keyed>
        {(item) => (
          <MemoryEditorModal
            botId={props.bot.id}
            candidate={item}
            lifecycleSupported={lifecycleSupported()}
            onClose={() => setCandidate(undefined)}
          />
        )}
      </Show>
      <Show when={review()}>
        <ReviewEditor botId={props.bot.id} onClose={() => setReview(false)} />
      </Show>
      <Show when={curationHistory()}>
        <CurationHistoryModal botId={props.bot.id} onClose={() => setCurationHistory(false)} />
      </Show>
    </>
  );
}

function MemoryHistory(props: { botId: string; memory: Memory; onClose: () => void }) {
  const { language, t } = usePreferences();
  const revisions = createHostQuery<Revision[]>('memory.revisions', () => ({
    botId: props.botId,
    id: props.memory.id,
  }));
  return (
    <Modal title={t('desktop.bots.memoryVersions')} onClose={props.onClose}>
      <Loading active={revisions.loading()} />
      <ErrorNotice error={revisions.error()} onRetry={revisions.refresh} />
      <ul class="live-rows">
        <For each={revisions.data()}>
          {(item) => (
            <li class="live-row">
              <p>{item.text}</p>
              <span class="muted">{timestamp(item.updatedAt, language())}</span>
              <CommandButton
                action="memory.revert"
                label={t('desktop.bots.restoreThisVersion')}
                input={() => ({
                  botId: props.botId,
                  id: props.memory.id,
                  expectedVersion: props.memory.version,
                  revision: item.version,
                })}
                disabled={item.version === props.memory.version}
                onSuccess={props.onClose}
              />
            </li>
          )}
        </For>
      </ul>
    </Modal>
  );
}

function ReviewEditor(props: { botId: string; onClose: () => void }) {
  const { t } = usePreferences();
  const settings = createHostQuery<ReviewSettings>('memory.reviewSettings', () => ({ botId: props.botId }));
  const curation = createHostQuery<MemoryCurationSettingsView>('memory.curationSettings', () => ({
    botId: props.botId,
  }));
  const sessions = createHostQuery<Conversation[]>('conversations.list', () => ({ botId: props.botId }));
  return (
    <Modal title={t('desktop.bots.experienceReview')} onClose={props.onClose}>
      <Loading active={settings.loading() || sessions.loading() || curation.loading()} />
      <ErrorNotice
        error={settings.error() ?? sessions.error() ?? curation.error()}
        onRetry={() => {
          settings.refresh();
          curation.refresh();
          sessions.refresh();
        }}
      />
      <Show when={settings.data() && sessions.data() && curation.data()}>
        <ReviewFields
          botId={props.botId}
          settings={settings.data() ?? {}}
          curation={curation.data()!}
          sessions={sessions.data() ?? []}
          onClose={props.onClose}
        />
      </Show>
    </Modal>
  );
}

function ReviewFields(props: {
  botId: string;
  settings: ReviewSettings;
  curation: MemoryCurationSettingsView;
  sessions: Conversation[];
  onClose: () => void;
}) {
  const { t } = usePreferences();
  const [writeMode, setWriteMode] = createSignal<ReviewWriteMode>(
    props.settings.writeMode ??
      (props.settings.eventDriven === false && !props.settings.enabled ? 'off' : 'auto_searchable'),
  );
  const [enabled, setEnabled] = createSignal(props.settings.enabled ?? false);
  const [time, setTime] = createSignal(
    `${String(props.settings.hour ?? 20).padStart(2, '0')}:${String(props.settings.minute ?? 0).padStart(2, '0')}`,
  );
  const [timezone, setTimezone] = createSignal(
    props.settings.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone,
  );
  const [selected, setSelected] = createSignal(props.settings.sessionIds ?? []);
  const [curationCadence, setCurationCadence] = createSignal<'daily' | 'weekly' | 'off'>(props.curation.cadence);
  const [savedCurationVersion, setSavedCurationVersion] = createSignal(props.curation.version);
  const [savedCurationCadence, setSavedCurationCadence] = createSignal(props.curation.cadence);

  return (
    <LiveForm
      onSubmit={async () => {
        const [hour, minute] = time().split(':').map(Number);
        if (curationCadence() !== savedCurationCadence()) {
          const updatedCuration = await invoke<MemoryCurationSettingsView>('memory.saveCurationSettings', {
            botId: props.botId,
            expectedVersion: savedCurationVersion(),
            enabled: curationCadence() !== 'off',
            cadence: curationCadence(),
          });
          setSavedCurationVersion(updatedCuration.version);
          setSavedCurationCadence(updatedCuration.cadence);
        }
        const effectiveScheduledEnabled = writeMode() === 'off' ? false : enabled();
        return invoke('memory.saveReviewSettings', {
          botId: props.botId,
          expectedVersion: props.settings.version,
          writeMode: writeMode(),
          eventDriven: writeMode() !== 'off',
          enabled: effectiveScheduledEnabled,
          hour,
          minute,
          timezone: timezone().trim(),
          sessionIds: selected(),
        });
      }}
      disabled={writeMode() !== 'off' && enabled() && (!time() || !timezone().trim())}
      onSuccess={props.onClose}
    >
      <div class="field">
        <span>{t('desktop.bots.memoryReviewWriteMode')}</span>
        <ChoiceGroup<ReviewWriteMode>
          label={t('desktop.bots.memoryReviewWriteMode')}
          value={writeMode()}
          items={[
            { value: 'auto_searchable', label: t('desktop.bots.memoryReviewModeAuto') },
            { value: 'suggest_only', label: t('desktop.bots.memoryReviewModeSuggest') },
            { value: 'off', label: t('desktop.bots.memoryReviewModeOff') },
          ]}
          onChange={setWriteMode}
        />
      </div>
      <div class="field">
        <span>{t('desktop.bots.memoryCurationCadence')}</span>
        <ChoiceGroup<'daily' | 'weekly' | 'off'>
          label={t('desktop.bots.memoryCurationCadence')}
          value={curationCadence()}
          items={[
            { value: 'daily', label: t('desktop.bots.memoryCurationDaily') },
            { value: 'weekly', label: t('desktop.bots.memoryCurationWeekly') },
            { value: 'off', label: t('desktop.bots.memoryCurationOff') },
          ]}
          onChange={setCurationCadence}
        />
      </div>
      <Show when={writeMode() !== 'off'}>
        <CheckField label={t('desktop.bots.enableExperienceReview')} checked={enabled()} onChange={setEnabled} />
        <Show when={enabled()}>
          <div class="field-grid">
            <Field label={t('desktop.base.time')} type="time" required value={time()} onInput={setTime} />
            <Field label={t('desktop.base.timezone')} required value={timezone()} onInput={setTimezone} />
          </div>
          <Show when={props.sessions.length > 0}>
            <fieldset class="live-fieldset">
              <legend>{t('desktop.base.conversations')}</legend>
              <For each={props.sessions}>
                {(session) => (
                  <CheckField
                    label={session.title}
                    checked={selected().includes(session.id)}
                    onChange={(checked) =>
                      setSelected((items) =>
                        checked ? [...items, session.id] : items.filter((id) => id !== session.id),
                      )
                    }
                  />
                )}
              </For>
            </fieldset>
          </Show>
        </Show>
      </Show>
    </LiveForm>
  );
}
