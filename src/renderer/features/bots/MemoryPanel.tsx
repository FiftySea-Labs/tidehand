import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js';
import { createHostQuery, invoke, refreshHostViews } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { AnchoredMenuPortal } from '../../ui/AnchoredMenuPortal';
import { Action, ChoiceGroup, Empty, Field, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { CheckField, CommandButton, ErrorNotice, LiveForm, Loading, Status, timestamp } from '../../ui/live';
import { StreamingIndicator } from '../../ui/StreamingIndicator';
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

type Revision = { id: string; version: number; text: string; updatedAt: number };
type MemoryFilter = 'active' | 'essential' | 'searchable' | 'retired';
type ReviewSettings = {
  version?: number;
  enabled?: boolean;
  hour?: number;
  minute?: number;
  timezone?: string;
  sessionIds?: string[];
};

const OPAQUE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function filterVisibleMemorySourceRefs(refs?: readonly string[]): string[] {
  if (!refs?.length) return [];
  return refs.map((ref) => ref.trim()).filter((ref) => ref.length > 0 && !OPAQUE_UUID_RE.test(ref));
}

export function isCollapsibleMemoryText(text: string): boolean {
  return text.length > 130 || text.split('\n').length > 3;
}

function formatKb(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function localTodayIso(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function MemoryPanel(props: { bot: Bot }) {
  const { t, language } = usePreferences();
  const remote = useRemoteContext();
  const lifecycleSupported = () =>
    !remote.isRemote() || Boolean(remote.activeHost()?.capabilities?.includes('memory-lifecycle-v1'));
  const [query, setQuery] = createSignal('');
  const [debouncedQuery, setDebouncedQuery] = createSignal('');
  const [filter, setFilter] = createSignal<MemoryFilter>('active');
  const [editor, setEditor] = createSignal<Memory | 'new'>();
  const [history, setHistory] = createSignal<Memory>();
  const [candidate, setCandidate] = createSignal<MemorySuggestion>();
  const [deleteTarget, setDeleteTarget] = createSignal<Memory>();
  const [review, setReview] = createSignal(false);
  const [curationHistory, setCurationHistory] = createSignal(false);
  const [actionError, setActionError] = createSignal<unknown>();
  const [curating, setCurating] = createSignal(false);
  const [curateNotice, setCurateNotice] = createSignal<string>();
  const [toolbarMenuOpen, setToolbarMenuOpen] = createSignal(false);
  const [rowMenu, setRowMenu] = createSignal<{ memory: Memory; anchorEl: HTMLElement }>();
  const [expandedIds, setExpandedIds] = createSignal<ReadonlySet<string>>(new Set());
  let toolbarMoreRef: HTMLButtonElement | undefined;
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;

  onCleanup(() => {
    if (noticeTimer) clearTimeout(noticeTimer);
  });

  function showNotice(msg: string) {
    setCurateNotice(msg);
    if (noticeTimer) clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => {
      noticeTimer = undefined;
      setCurateNotice(undefined);
    }, 4_000);
  }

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

  async function runRowAction(fn: () => Promise<unknown>) {
    setActionError(undefined);
    try {
      await fn();
      refreshHostViews();
    } catch (err) {
      setActionError(err);
    }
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

  const filteredItems = createMemo(() => {
    const rows = list.data() ?? [];
    const currentFilter = filter();
    if (currentFilter === 'essential') return rows.filter((row) => (row.tier ?? 'essential') === 'essential');
    if (currentFilter === 'searchable') return rows.filter((row) => row.tier === 'searchable');
    return rows;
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
    setActionError(undefined);
    try {
      await invoke('memory.setPinned', {
        botId: props.bot.id,
        id: memory.id,
        expectedVersion: memory.version,
        pinned: !memory.pinned,
      });
      refreshHostViews();
    } catch (err) {
      setActionError(err);
    }
  }

  async function runCurateNow() {
    if (curating() || !lifecycleSupported()) return;
    setCurating(true);
    setActionError(undefined);
    try {
      const res = await invoke<{
        queued?: boolean;
        alreadyQueued?: boolean;
        expiryOnly?: boolean;
        batch?: { counts?: { expired?: number } };
      }>('memory.curateNow', { botId: props.bot.id });
      refreshHostViews();
      if (res?.queued) {
        showNotice(t('desktop.bots.memoryCurateQueued'));
      } else if (res?.alreadyQueued) {
        showNotice(t('desktop.bots.memoryCurateAlreadyQueued'));
      } else if (res?.expiryOnly && (res.batch?.counts?.expired ?? 0) > 0) {
        showNotice(t('desktop.bots.memoryCurateExpiredSwept', { count: res.batch?.counts?.expired ?? 0 }));
      } else {
        showNotice(t('desktop.bots.memoryCurateNothingToDo'));
      }
    } catch (err) {
      setActionError(err);
    } finally {
      setCurating(false);
    }
  }

  function retiredReasonLabel(reason?: Memory['retiredReason']): string {
    if (reason === 'expired') return t('desktop.bots.memoryRetiredReasonExpired');
    if (reason === 'merged') return t('desktop.bots.memoryRetiredReasonMerged');
    if (reason === 'contradicted') return t('desktop.bots.memoryRetiredReasonContradicted');
    return t('desktop.bots.memoryRetiredReasonObsolete');
  }

  const today = localTodayIso();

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
              <div class="memory-budget-track">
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
          ).map(([value, label]) => (
            <button
              type="button"
              role="tab"
              aria-selected={filter() === value ? 'true' : 'false'}
              class={`memory-filter-chip${filter() === value ? ' is-active' : ''}`}
              onClick={() => setFilter(value)}
            >
              {label}
            </button>
          ))}
        </div>

        <Show when={lifecycleSupported() && budget.data()?.latestUndoableBatch} keyed>
          {(batch) => <MemoryCurationBanner botId={props.bot.id} batch={batch} />}
        </Show>

        <Show when={curating()}>
          <div class="composer-status-bar memory-curating-bar" role="status" aria-live="polite">
            <StreamingIndicator compact label={t('desktop.bots.memoryCurating')} />
          </div>
        </Show>

        <Show when={curateNotice()}>
          {(msg) => (
            <p class="muted memory-notice-line" role="status" aria-live="polite">
              {msg()}
            </p>
          )}
        </Show>
        <Loading active={list.loading()} />
        <ErrorNotice error={list.error() ?? actionError()} onRetry={list.refresh} />
        <Show
          when={filteredItems().length}
          fallback={
            <Show when={!list.loading()}>
              <Empty icon="layers" compact label={t('desktop.base.noMemory')} />
            </Show>
          }
        >
          <ul class="live-rows memory-list">
            <For each={filteredItems()}>
              {(memory) => {
                const tier = (): MemoryTier => (memory.tier === 'searchable' ? 'searchable' : 'essential');
                const isRetired = () => memory.status === 'retired';
                const isExpired = () => Boolean(memory.until && today > memory.until);
                const collapsible = () => isCollapsibleMemoryText(memory.text);
                const expanded = () => expandedIds().has(memory.id);
                const visibleRefs = () => filterVisibleMemorySourceRefs(memory.sourceRefs);
                const menuOpenForRow = () => rowMenu()?.memory.id === memory.id;
                return (
                  <li class={['live-row', 'memory-item', { 'is-menu-open': menuOpenForRow() }]}>
                    <div class="memory-row-head">
                      <div class="memory-row-body">
                        <p class={['memory-row-text', { 'is-clamped': collapsible() && !expanded() }]}>{memory.text}</p>
                        <Show when={collapsible()}>
                          <button
                            type="button"
                            class="memory-expand-btn"
                            aria-expanded={expanded() ? 'true' : 'false'}
                            onClick={() => toggleExpanded(memory.id)}
                          >
                            {expanded() ? t('desktop.bots.memoryCollapse') : t('desktop.bots.memoryExpand')}
                          </button>
                        </Show>
                      </div>
                      <div class="memory-row-controls">
                        <Show when={!isRetired() && lifecycleSupported()}>
                          <button
                            type="button"
                            class={`memory-pin-toggle${memory.pinned ? ' is-pinned' : ''}`}
                            title={memory.pinned ? t('desktop.bots.memoryUnpin') : t('desktop.bots.memoryPin')}
                            aria-label={memory.pinned ? t('desktop.bots.memoryUnpin') : t('desktop.bots.memoryPin')}
                            onClick={() => void togglePin(memory)}
                          >
                            <Icon name="pin" filled={Boolean(memory.pinned)} size="sm" />
                          </button>
                        </Show>
                        <button
                          type="button"
                          class="memory-row-more-btn"
                          aria-haspopup="menu"
                          aria-expanded={menuOpenForRow() ? 'true' : 'false'}
                          aria-label={t('common.action.moreActions')}
                          title={t('common.action.moreActions')}
                          onClick={(event) => {
                            const target = event.currentTarget;
                            setRowMenu((prev) =>
                              prev?.memory.id === memory.id ? undefined : { memory, anchorEl: target },
                            );
                          }}
                        >
                          <Icon name="more" size="sm" />
                        </button>
                      </div>
                    </div>
                    <div class="memory-row-meta">
                      <Show
                        when={!isRetired()}
                        fallback={<span class="memory-meta-pill">{retiredReasonLabel(memory.retiredReason)}</span>}
                      >
                        <span class={`memory-tier-pill is-${tier()}`}>
                          {tier() === 'essential' ? t('desktop.bots.alwaysOn2') : t('desktop.bots.onDemand2')}
                        </span>
                      </Show>
                      <Show when={memory.pinned && !isExpired()}>
                        <span class="memory-meta-pill">{t('desktop.bots.memoryPinned')}</span>
                      </Show>
                      <Show when={isExpired() && memory.pinned}>
                        <span class="memory-meta-pill is-expired">{t('desktop.bots.memoryExpiredPinned')}</span>
                      </Show>
                      <Show when={!isRetired() && memory.until && (!isExpired() || !memory.pinned)}>
                        <span class={`memory-meta-pill${isExpired() ? ' is-expired' : ''}`}>
                          {isExpired()
                            ? t('desktop.bots.memoryExpiredTag')
                            : t('desktop.bots.memoryUntilTag', { date: memory.until ?? '' })}
                        </span>
                      </Show>
                      <span class="muted memory-meta-time">
                        <Show when={!isRetired() && !memory.enabled}>{t('desktop.base.paused')} · </Show>
                        {timestamp(memory.retiredAt ?? memory.updatedAt, language())}
                      </span>
                    </div>
                    <Show when={memory.retiredNote}>
                      <small class="muted">{memory.retiredNote}</small>
                    </Show>
                    <Show when={visibleRefs().length > 0}>
                      <small class="muted live-wrap">{visibleRefs().join(', ')}</small>
                    </Show>
                  </li>
                );
              }}
            </For>
          </ul>
        </Show>

        <AnchoredMenuPortal
          open={Boolean(rowMenu())}
          anchorEl={rowMenu()?.anchorEl}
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
                          void runRowAction(() =>
                            invoke('memory.restoreRetired', {
                              botId: props.bot.id,
                              id: target.id,
                              expectedVersion: target.version,
                            }),
                          );
                        }}
                      >
                        <Icon name="history" size="sm" />
                        <span>{t('desktop.bots.memoryRestore')}</span>
                      </button>
                      <button
                        type="button"
                        class="nav-link danger"
                        onClick={() => {
                          const target = mem();
                          setRowMenu(undefined);
                          setDeleteTarget(target);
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
                  <button
                    type="button"
                    class="nav-link"
                    onClick={() => {
                      const target = mem();
                      setRowMenu(undefined);
                      void runRowAction(() =>
                        invoke('memory.setTier', {
                          botId: props.bot.id,
                          id: target.id,
                          expectedVersion: target.version,
                          tier: nextTier(),
                        }),
                      );
                    }}
                  >
                    <Icon name="layers" size="sm" />
                    <span>
                      {tier() === 'essential' ? t('desktop.bots.moveToOnDemand') : t('desktop.bots.pinAlwaysOn')}
                    </span>
                  </button>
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
                      setRowMenu(undefined);
                      void runRowAction(() =>
                        invoke('memory.setEnabled', {
                          botId: props.bot.id,
                          id: target.id,
                          expectedVersion: target.version,
                          enabled: !target.enabled,
                        }),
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
                      setDeleteTarget(target);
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
      <section class="detail-section">
        <h3>{t('desktop.base.memoryCandidates')}</h3>
        <Loading active={suggestions.loading()} />
        <ErrorNotice error={suggestions.error()} onRetry={suggestions.refresh} />
        <Show when={suggestions.data()?.length} fallback={<p class="muted">{t('desktop.base.noSuggestions')}</p>}>
          <ul class="live-rows">
            <For each={suggestions.data()}>
              {(item) => {
                const visibleRefs = () => filterVisibleMemorySourceRefs(item.sourceRefs);
                return (
                  <li class="live-row">
                    <p>{item.text}</p>
                    <Status value={item.status} />
                    <Show when={visibleRefs().length > 0}>
                      <small class="muted live-wrap">{visibleRefs().join(', ')}</small>
                    </Show>
                    <Show when={item.status === 'pending'}>
                      <div class="live-actions row-secondary">
                        <Action onClick={() => setCandidate(item)}>{t('desktop.bots.reviewSuggestion')}</Action>
                        <CommandButton
                          action="memory.rejectCandidate"
                          label={t('desktop.base.deny')}
                          input={() => ({ botId: props.bot.id, candidateId: item.id, expectedVersion: item.version })}
                        />
                      </div>
                    </Show>
                  </li>
                );
              }}
            </For>
          </ul>
        </Show>
      </section>
      <Show when={deleteTarget()} keyed>
        {(target) => (
          <Modal title={t('common.action.delete')} onClose={() => setDeleteTarget(undefined)}>
            <div class="live-stack">
              <p>{t('desktop.bots.deleteThisMemory')}</p>
              <div class="dialog-footer-actions">
                <Action onClick={() => setDeleteTarget(undefined)}>{t('desktop.base.cancel')}</Action>
                <CommandButton
                  primary
                  action="memory.delete"
                  label={t('common.action.delete')}
                  input={() => ({ botId: props.bot.id, id: target.id, expectedVersion: target.version })}
                  onSuccess={() => setDeleteTarget(undefined)}
                />
              </div>
            </div>
          </Modal>
        )}
      </Show>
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
  const [enabled, setEnabled] = createSignal(props.settings.enabled ?? false);
  const [time, setTime] = createSignal(
    `${String(props.settings.hour ?? 18).padStart(2, '0')}:${String(props.settings.minute ?? 0).padStart(2, '0')}`,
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
        return invoke('memory.saveReviewSettings', {
          botId: props.botId,
          expectedVersion: props.settings.version,
          enabled: enabled(),
          hour,
          minute,
          timezone: timezone().trim(),
          sessionIds: selected(),
        });
      }}
      disabled={enabled() && (!selected().length || !time() || !timezone().trim())}
      onSuccess={props.onClose}
    >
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
      <CheckField label={t('desktop.bots.enableExperienceReview')} checked={enabled()} onChange={setEnabled} />
      <div class="field-grid">
        <Field label={t('desktop.base.time')} type="time" required value={time()} onInput={setTime} />
        <Field label={t('desktop.base.timezone')} required value={timezone()} onInput={setTimezone} />
      </div>
      <fieldset class="live-fieldset">
        <legend>{t('desktop.base.conversations')}</legend>
        <For each={props.sessions}>
          {(session) => (
            <CheckField
              label={session.title}
              checked={selected().includes(session.id)}
              onChange={(checked) =>
                setSelected((items) => (checked ? [...items, session.id] : items.filter((id) => id !== session.id)))
              }
            />
          )}
        </For>
      </fieldset>
    </LiveForm>
  );
}
