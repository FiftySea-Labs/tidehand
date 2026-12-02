import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js';
import {
  LIBRARY_CATEGORIES,
  type LibraryCategory,
  type LibraryItem,
  type LibraryListResponse,
  type LibraryOrigin,
  type LibrarySortMode,
} from '../../../shared/library';
import { createHostQuery, invoke } from '../../app/host';
import { go } from '../../app/navigation';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Action, Empty } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { ErrorNotice, Loading } from '../../ui/live';
import { SelectMenu, type SelectMenuOption } from '../../ui/SelectMenu';
import type { Bot } from '../bots/live-types';
import {
  categoryIcon,
  formatLibraryBytes,
  formatLibraryTime,
  formatShortRunId,
  groupItemsByDay,
  originBadgeLabel,
  prepareProvenanceJump,
} from './library-helpers';
import { LibraryPreviewInspector } from './LibraryPreviewInspector';
import { LibrarySendToBotModal } from './LibrarySendToBotModal';
import './library.css';

function extLabel(name: string): string {
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return 'FILE';
  return name.slice(dot + 1, dot + 6).toUpperCase();
}

function safeDecodeItemId(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * Workspace Library view aggregating BOT/Group Chat attachments, deliverables, Flow outputs,
 * run artifacts, and allowlisted documents from BOT isolated default workspaces.
 */
export function DesktopLibrary(props: { itemId?: string; bots: readonly Bot[] }) {
  const { t, language } = usePreferences();
  const remote = useRemoteContext();

  const [query, setQuery] = createSignal('');
  const [debouncedQuery, setDebouncedQuery] = createSignal('');
  const [category, setCategory] = createSignal<LibraryCategory | 'all'>('all');
  const [origin, setOrigin] = createSignal<LibraryOrigin | 'all'>('all');
  const [sourceFilter, setSourceFilter] = createSignal<string>('all'); // 'all' | 'kind:bot' | 'kind:flow' | 'kind:group' | 'bot:<id>' | ...
  const [sort, setSort] = createSignal<LibrarySortMode>('newest');
  const [viewMode, setViewMode] = createSignal<'list' | 'grid'>('list');
  const [selectedId, setSelectedId] = createSignal<string | undefined>(safeDecodeItemId(props.itemId));
  const [extraItems, setExtraItems] = createSignal<LibraryItem[]>([]);
  const [extraCursor, setExtraCursor] = createSignal<string | undefined>(undefined);
  const [loadingMore, setLoadingMore] = createSignal(false);
  const [sendTargetItem, setSendTargetItem] = createSignal<LibraryItem | undefined>(undefined);

  createEffect(
    () => props.itemId,
    (incoming) => {
      setSelectedId(safeDecodeItemId(incoming));
    },
  );

  createEffect(
    () => query(),
    (raw) => {
      const timer = setTimeout(() => setDebouncedQuery(raw.trim()), 180);
      onCleanup(() => clearTimeout(timer));
    },
  );

  const parsedSource = createMemo(() => {
    const raw = sourceFilter();
    if (raw === 'all') return {};
    if (raw.startsWith('kind:')) {
      return { sourceKind: raw.slice(5) as 'bot' | 'group' | 'flow' };
    }
    const idx = raw.indexOf(':');
    if (idx > 0) {
      return {
        sourceKind: raw.slice(0, idx) as 'bot' | 'group' | 'flow',
        sourceId: raw.slice(idx + 1),
      };
    }
    return {};
  });

  const queryParams = createMemo(() => ({
    ...(debouncedQuery() ? { query: debouncedQuery() } : {}),
    ...(category() !== 'all' ? { category: category() } : {}),
    ...(origin() !== 'all' ? { origin: origin() } : {}),
    ...parsedSource(),
    sort: sort(),
    limit: 50,
  }));

  createEffect(
    () => JSON.stringify(queryParams()),
    () => {
      setExtraItems([]);
      setExtraCursor(undefined);
    },
  );

  const listQuery = createHostQuery<LibraryListResponse>('library.list', queryParams, true, {
    scopes: ['attachments', 'artifacts', 'messages', 'group_messages', 'runs', 'workspace_files'],
    debounceMs: 300,
  });

  const allItems = createMemo<LibraryItem[]>(() => {
    const firstPage = listQuery.data()?.items ?? [];
    const extras = extraItems();
    if (!extras.length) return firstPage;
    const seen = new Set(firstPage.map((i) => i.id));
    return [...firstPage, ...extras.filter((i) => !seen.has(i.id))];
  });

  const nextCursor = () => (extraItems().length > 0 ? extraCursor() : listQuery.data()?.nextCursor);

  const selectedFromList = createMemo(() => {
    const id = selectedId();
    if (!id) return undefined;
    return allItems().find((item) => item.id === id);
  });

  // Fallback single-item fetch for deep links pointing to items outside the currently loaded page/filter.
  const deepLinkItemQuery = createHostQuery<LibraryItem>(
    'library.get',
    () => {
      const id = selectedId();
      if (!id || selectedFromList()) return undefined;
      return { itemId: id };
    },
    true,
    { scopes: ['attachments', 'artifacts', 'workspace_files'], debounceMs: 200 },
  );

  const selectedItem = createMemo(() => selectedFromList() ?? deepLinkItemQuery.data());

  const facets = () => listQuery.data()?.facets;

  const hasActiveFilters = () =>
    Boolean(debouncedQuery()) || category() !== 'all' || origin() !== 'all' || sourceFilter() !== 'all';

  const groupedByDay = createMemo(() => groupItemsByDay(allItems(), t));

  const sortOptions = createMemo<SelectMenuOption[]>(() => [
    { value: 'newest', label: t('desktop.library.sortNewest') },
    { value: 'largest', label: t('desktop.library.sortLargest') },
    { value: 'name', label: t('desktop.library.sortName') },
  ]);

  const originOptions = createMemo<SelectMenuOption[]>(() => [
    { value: 'all', label: t('desktop.library.allOrigins') },
    { value: 'deliverable', label: t('desktop.library.origin.deliverable') },
    { value: 'upload', label: t('desktop.library.origin.upload') },
    { value: 'workspace_doc', label: t('desktop.library.origin.workspace_doc') },
    { value: 'artifact', label: t('desktop.library.origin.artifact') },
    { value: 'annotation', label: t('desktop.library.origin.annotation') },
  ]);

  const sourceOptions = createMemo<SelectMenuOption[]>(() => {
    const base: SelectMenuOption[] = [
      { value: 'all', label: t('desktop.library.allSources') },
      { value: 'kind:bot', label: t('desktop.library.sourceKind.bot') },
      { value: 'kind:flow', label: t('desktop.library.sourceKind.flow') },
      { value: 'kind:group', label: t('desktop.library.sourceKind.group') },
    ];
    for (const src of facets()?.sources ?? []) {
      base.push({
        value: `${src.kind}:${src.id}`,
        label: `${src.name} (${src.count})`,
      });
    }
    return base;
  });

  function clearFilters() {
    setQuery('');
    setDebouncedQuery('');
    setCategory('all');
    setOrigin('all');
    setSourceFilter('all');
  }

  function selectItem(item: LibraryItem) {
    setSelectedId(item.id);
    go(`library/${encodeURIComponent(item.id)}`);
  }

  function closeInspector() {
    setSelectedId(undefined);
    go('library');
  }

  async function loadMore() {
    const cursor = nextCursor();
    if (!cursor || loadingMore()) return;
    setLoadingMore(true);
    try {
      const page = await invoke<LibraryListResponse>('library.list', {
        ...queryParams(),
        cursor,
      });
      setExtraItems((prev) => [...prev, ...(page.items ?? [])]);
      setExtraCursor(page.nextCursor);
    } catch {
      // Errors surface via host query retry if needed.
    } finally {
      setLoadingMore(false);
    }
  }

  function quickRevealOrExport(event: MouseEvent, item: LibraryItem) {
    event.stopPropagation();
    const mode = remote.isRemote() ? 'export' : 'reveal';
    void invoke('library.revealOrOpen', {
      itemId: item.id,
      mode,
      ...(item.provenance.runId ? { runId: item.provenance.runId } : {}),
    }).catch(() => {});
  }

  function quickJumpSource(event: MouseEvent, item: LibraryItem) {
    event.stopPropagation();
    go(prepareProvenanceJump(item));
  }

  const canSendToBot = () => props.bots.some((b) => !b.archived);

  function renderRow(item: LibraryItem) {
    const isSelected = () => selectedId() === item.id;
    const isDeliverable = item.origin === 'deliverable' || item.origin === 'generated';
    return (
      <div
        role="button"
        tabindex={0}
        class={['library-row', { 'is-selected': isSelected() }]}
        data-testid={`library-row-${item.id}`}
        onClick={() => selectItem(item)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            selectItem(item);
          }
        }}
      >
        <span class={`library-row-thumb cat-${item.category}`}>
          <Icon name={categoryIcon(item.category)} />
        </span>

        <div class="library-row-meta">
          <div class="library-row-title-line">
            <span class="library-row-name">{item.name}</span>
            <span class={['library-origin-badge', { 'is-deliverable': isDeliverable }]}>
              {originBadgeLabel(item, t)}
            </span>
            <Show when={item.status === 'missing'}>
              <span class="library-origin-badge is-missing">{t('desktop.library.missingFile')}</span>
            </Show>
          </div>
          <div class="library-row-sub">
            <span>{item.provenance.sourceName}</span>
            <Show when={item.provenance.sessionTitle}>{(title) => <span>· {title()}</span>}</Show>
            <Show when={item.provenance.sourceKind === 'flow' && item.provenance.runId}>
              <span>· {t('desktop.library.runLabel', { id: formatShortRunId(item.provenance.runId!) })}</span>
            </Show>
            <Show when={item.entryKind === 'workspace_doc' && item.provenance.workspaceRelPath}>
              <span>· {item.provenance.workspaceRelPath}</span>
            </Show>
          </div>
        </div>

        <div class="library-row-right">
          <span class="library-row-stats">
            {formatLibraryBytes(item.bytes)} · {formatLibraryTime(item.createdAt, language())}
          </span>
          <div class="library-row-actions">
            <Show when={canSendToBot() && item.status === 'available'}>
              <button
                type="button"
                class="library-mini-btn"
                onClick={(e) => {
                  e.stopPropagation();
                  setSendTargetItem(item);
                }}
              >
                {t('desktop.library.sendToBot')}
              </button>
            </Show>
            <button
              type="button"
              class="library-mini-btn icon-only"
              title={t('desktop.library.openSource')}
              aria-label={t('desktop.library.openSource')}
              onClick={(e) => quickJumpSource(e, item)}
            >
              <Icon name="arrowUpRight" />
            </button>
            <Show when={item.status === 'available' && (!remote.isRemote() || item.entryKind !== 'workspace_doc')}>
              <button
                type="button"
                class="library-mini-btn icon-only"
                title={remote.isRemote() ? t('desktop.library.saveToThisMac') : t('desktop.library.revealInFinder')}
                aria-label={
                  remote.isRemote() ? t('desktop.library.saveToThisMac') : t('desktop.library.revealInFinder')
                }
                onClick={(e) => quickRevealOrExport(e, item)}
              >
                <Icon name={remote.isRemote() ? 'fileDownload' : 'folder'} />
              </button>
            </Show>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div class={['library-shell', { 'has-inspector': Boolean(selectedItem()) }]}>
      <section class="library-main">
        <header class="library-header">
          <div class="library-header-title">
            <h1>{t('desktop.library.title')}</h1>
            <Show when={facets()}>
              {(f) => <span class="library-count">{t('desktop.library.countItems', { count: f().total })}</span>}
            </Show>
          </div>

          <div class="library-header-controls">
            <div class="search-field library-search">
              <Icon name="search" />
              <input
                type="search"
                value={query()}
                placeholder={t('desktop.library.searchPlaceholder')}
                aria-label={t('desktop.library.searchAria')}
                onInput={(e) => setQuery(e.currentTarget.value)}
              />
            </div>

            <div class="library-view-toggle" role="group" aria-label={t('desktop.library.title')}>
              <button
                type="button"
                class={['library-view-btn', { 'is-active': viewMode() === 'list' }]}
                title={t('desktop.library.viewList')}
                aria-label={t('desktop.library.viewList')}
                aria-pressed={viewMode() === 'list' ? 'true' : 'false'}
                onClick={() => setViewMode('list')}
              >
                <Icon name="list" />
              </button>
              <button
                type="button"
                class={['library-view-btn', { 'is-active': viewMode() === 'grid' }]}
                title={t('desktop.library.viewGrid')}
                aria-label={t('desktop.library.viewGrid')}
                aria-pressed={viewMode() === 'grid' ? 'true' : 'false'}
                onClick={() => setViewMode('grid')}
              >
                <Icon name="grid" />
              </button>
            </div>

            <SelectMenu
              variant="compact"
              value={sort()}
              options={sortOptions()}
              onChange={(val) => setSort(val as LibrarySortMode)}
            />
          </div>
        </header>

        <div class="library-filters">
          <div class="library-category-chips" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={category() === 'all' ? 'true' : 'false'}
              class={['library-chip', { 'is-active': category() === 'all' }]}
              onClick={() => setCategory('all')}
            >
              <span>{t('desktop.library.allCategories')}</span>
              <Show when={(facets()?.total ?? 0) > 0}>
                <span class="library-chip-count">{facets()!.total}</span>
              </Show>
            </button>

            <For each={LIBRARY_CATEGORIES}>
              {(cat) => {
                const count = () => facets()?.byCategory[cat] ?? 0;
                return (
                  <Show when={count() > 0 || category() === cat}>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={category() === cat ? 'true' : 'false'}
                      class={['library-chip', { 'is-active': category() === cat }]}
                      onClick={() => setCategory(cat)}
                    >
                      <span>{t(`desktop.library.category.${cat}`)}</span>
                      <span class="library-chip-count">{count()}</span>
                    </button>
                  </Show>
                );
              }}
            </For>
          </div>

          <div class="library-filter-selects">
            <SelectMenu
              variant="compact"
              value={origin()}
              options={originOptions()}
              onChange={(val) => setOrigin(val as LibraryOrigin | 'all')}
            />
            <SelectMenu variant="compact" value={sourceFilter()} options={sourceOptions()} onChange={setSourceFilter} />
          </div>
        </div>

        <div class="library-scroll">
          <Loading active={listQuery.loading() && allItems().length === 0} />
          <ErrorNotice error={listQuery.error()} onRetry={listQuery.refresh} />

          <Show
            when={allItems().length > 0}
            fallback={
              <Show when={!listQuery.loading()}>
                <Empty
                  icon="library"
                  label={hasActiveFilters() ? t('desktop.library.emptyFiltered') : t('desktop.library.empty')}
                >
                  <Show when={hasActiveFilters()}>
                    <Action onClick={clearFilters}>{t('desktop.library.clearFilters')}</Action>
                  </Show>
                </Empty>
              </Show>
            }
          >
            <Show
              when={viewMode() === 'list'}
              fallback={
                <div class="library-grid">
                  <For each={allItems()}>
                    {(item) => (
                      <button
                        type="button"
                        class={['library-grid-card', { 'is-selected': selectedId() === item.id }]}
                        onClick={() => selectItem(item)}
                      >
                        <div class="library-grid-cover">
                          <span class="library-grid-ext">{extLabel(item.name)}</span>
                          <Icon name={categoryIcon(item.category)} />
                        </div>
                        <div class="library-grid-body">
                          <span class="library-grid-name">{item.name}</span>
                          <div class="library-grid-sub">
                            <span>{item.provenance.sourceName}</span>
                            <span>{formatLibraryBytes(item.bytes)}</span>
                          </div>
                        </div>
                      </button>
                    )}
                  </For>
                </div>
              }
            >
              <Show
                when={sort() === 'newest'}
                fallback={
                  <div class="library-list">
                    <For each={allItems()}>{(item) => renderRow(item)}</For>
                  </div>
                }
              >
                <For each={groupedByDay()}>
                  {(group) => (
                    <section class="library-day-section">
                      <div class="library-day-heading">{group.label}</div>
                      <div class="library-list">
                        <For each={group.items}>{(item) => renderRow(item)}</For>
                      </div>
                    </section>
                  )}
                </For>
              </Show>
            </Show>

            <Show when={nextCursor()}>
              <div class="library-load-more">
                <Action disabled={loadingMore()} onClick={() => void loadMore()}>
                  {t('desktop.library.loadMore')}
                </Action>
              </div>
            </Show>
          </Show>
        </div>
      </section>

      <Show when={selectedItem()} keyed>
        {(item) => (
          <LibraryPreviewInspector
            item={item}
            canSendToBot={canSendToBot()}
            onSendToBot={(target) => setSendTargetItem(target)}
            onClose={closeInspector}
          />
        )}
      </Show>

      <Show when={sendTargetItem()} keyed>
        {(item) => <LibrarySendToBotModal item={item} bots={props.bots} onClose={() => setSendTargetItem(undefined)} />}
      </Show>
    </div>
  );
}
