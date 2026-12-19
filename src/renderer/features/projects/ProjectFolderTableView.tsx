import { createMemo, createSignal, For, Show } from 'solid-js';
import type { FrontmatterValue, ProjectFileEntry } from '../../../shared/projects';
import { invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { toast } from '../../ui/toast';
import type { ProjectActiveSelection } from './live-types';

type SortDir = 'asc' | 'desc';

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function isMarkdownEntry(entry: ProjectFileEntry): boolean {
  return entry.kind === 'file' && (entry.ext === '.md' || entry.ext === '.markdown');
}

function isTagColumn(col: string, entries: readonly ProjectFileEntry[]): boolean {
  const lower = col.toLowerCase();
  if (lower === 'tags' || lower === 'tickers' || lower === 'labels') return true;
  return entries.some((e) => Array.isArray(e.frontmatter?.[col]));
}

function isBooleanColumn(col: string, entries: readonly ProjectFileEntry[]): boolean {
  let sawBool = false;
  for (const e of entries) {
    const val = e.frontmatter?.[col];
    if (val === undefined) continue;
    if (typeof val !== 'boolean') return false;
    sawBool = true;
  }
  return sawBool;
}

function parseCellScalarInput(raw: string, previousValue: unknown): FrontmatterValue {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (typeof previousValue === 'number' || /^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    const n = Number(trimmed);
    if (Number.isFinite(n)) return n;
  }
  return trimmed;
}

export function ProjectFolderTableView(props: {
  projectId: string;
  entries: readonly ProjectFileEntry[];
  canWrite: boolean;
  canManage?: boolean;
  onSelectEntry: (sel: ProjectActiveSelection) => void;
  onMutated: () => void;
}) {
  const { t } = usePreferences();
  const [sortKey, setSortKey] = createSignal<string>('__name');
  const [sortDir, setSortDir] = createSignal<SortDir>('asc');
  const [tagFilter, setTagFilter] = createSignal<string>('all');
  const [extraColumns, setExtraColumns] = createSignal<string[]>([]);
  const [addingCol, setAddingCol] = createSignal(false);
  const [newColDraft, setNewColDraft] = createSignal('');
  const [editingCell, setEditingCell] = createSignal<{ relPath: string; col: string }>();
  const [cellDraft, setCellDraft] = createSignal('');
  const [savingKey, setSavingKey] = createSignal<string>();
  const [optimisticFm, setOptimisticFm] = createSignal<
    Record<string, Record<string, string | string[] | number | boolean>>
  >({});
  const [optimisticSha, setOptimisticSha] = createSignal<Record<string, string>>({});

  function mergedFrontmatter(entry: ProjectFileEntry): Record<string, string | string[] | number | boolean> {
    const override = optimisticFm()[entry.relPath];
    if (override) return override;
    return entry.frontmatter ?? {};
  }

  const columns = createMemo(() => {
    const keys = new Set<string>();
    for (const entry of props.entries) {
      const fm = mergedFrontmatter(entry);
      for (const k of Object.keys(fm)) {
        if (k !== 'title') keys.add(k);
      }
    }
    for (const col of extraColumns()) keys.add(col);
    return [...keys].slice(0, 8);
  });

  const availableTags = createMemo(() => {
    const set = new Set<string>();
    for (const entry of props.entries) {
      const fm = mergedFrontmatter(entry);
      const tags = fm.tags;
      if (Array.isArray(tags)) {
        for (const tag of tags) {
          if (tag.trim()) set.add(tag.trim());
        }
      }
    }
    return [...set].sort((a, b) => a.localeCompare(b));
  });

  const sortedEntries = createMemo(() => {
    const activeTag = tagFilter();
    const list = props.entries.filter((entry) => {
      if (activeTag === 'all') return true;
      const tags = mergedFrontmatter(entry).tags;
      return Array.isArray(tags) && tags.includes(activeTag);
    });
    const key = sortKey();
    const dir = sortDir() === 'asc' ? 1 : -1;
    return [...list].sort((a, b) => {
      if (key === '__name') {
        return (a.title ?? a.name).localeCompare(b.title ?? b.name, undefined, { numeric: true }) * dir;
      }
      if (key === '__size') {
        return (a.size - b.size) * dir;
      }
      const va = mergedFrontmatter(a)[key];
      const vb = mergedFrontmatter(b)[key];
      if (typeof va === 'number' && typeof vb === 'number') return (va - vb) * dir;
      if (typeof va === 'boolean' && typeof vb === 'boolean') return (Number(va) - Number(vb)) * dir;
      const sa = Array.isArray(va) ? va.join(', ') : String(va ?? '');
      const sb = Array.isArray(vb) ? vb.join(', ') : String(vb ?? '');
      return sa.localeCompare(sb, undefined, { numeric: true }) * dir;
    });
  });

  function toggleSort(key: string) {
    if (sortKey() === key) {
      setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortKey(key);
      setSortDir('asc');
    }
  }

  function canEditRow(entry: ProjectFileEntry): boolean {
    return (
      props.canWrite && isMarkdownEntry(entry) && entry.editable && (props.canManage !== false || !entry.aiReadOnly)
    );
  }

  async function savePatch(entry: ProjectFileEntry, col: string, nextValue: FrontmatterValue) {
    const keyId = `${entry.relPath}:${col}`;
    const prevFm = mergedFrontmatter(entry);
    const nextFm = { ...prevFm };
    if (nextValue === null || nextValue === undefined) {
      delete nextFm[col];
    } else {
      nextFm[col] = nextValue;
    }

    setSavingKey(keyId);
    setOptimisticFm((prev) => ({ ...prev, [entry.relPath]: nextFm }));
    try {
      const res = await invoke<{
        sha256: string;
        frontmatter?: Record<string, string | string[] | number | boolean>;
      }>('projects.files.patchFrontmatter', {
        projectId: props.projectId,
        relPath: entry.relPath,
        patch: { [col]: nextValue },
        expectedSha256: optimisticSha()[entry.relPath] ?? entry.sha256,
      });
      if (res?.sha256) {
        setOptimisticSha((prev) => ({ ...prev, [entry.relPath]: res.sha256 }));
      }
      if (res?.frontmatter) {
        setOptimisticFm((prev) => ({ ...prev, [entry.relPath]: res.frontmatter! }));
      }
      props.onMutated();
    } catch (err) {
      setOptimisticFm((prev) => ({ ...prev, [entry.relPath]: prevFm }));
      const code = (err as { code?: string })?.code;
      toast.error(code === 'FILE_CONFLICT' ? t('desktop.projects.fileConflict') : String(err));
      props.onMutated();
    } finally {
      setSavingKey(undefined);
    }
  }

  function submitNewColumn(e: Event) {
    e.preventDefault();
    const cleaned = newColDraft()
      .trim()
      .replace(/[^a-zA-Z0-9_.-]/g, '');
    if (!cleaned || cleaned === 'title') {
      setAddingCol(false);
      setNewColDraft('');
      return;
    }
    setExtraColumns((prev) => (prev.includes(cleaned) ? prev : [...prev, cleaned]));
    setAddingCol(false);
    setNewColDraft('');
  }

  return (
    <div class="project-table-view">
      <div class="project-table-toolbar">
        <Show when={availableTags().length > 0}>
          <div class="project-filter-pills">
            <button
              type="button"
              class={['project-filter-pill', { 'is-active': tagFilter() === 'all' }]}
              onClick={() => setTagFilter('all')}
            >
              {t('desktop.projects.allTags')}
            </button>
            <For each={availableTags()}>
              {(tag) => (
                <button
                  type="button"
                  class={['project-filter-pill', { 'is-active': tagFilter() === tag }]}
                  onClick={() => setTagFilter((cur) => (cur === tag ? 'all' : tag))}
                >
                  #{tag}
                </button>
              )}
            </For>
          </div>
        </Show>

        <Show when={props.canWrite}>
          <Show
            when={addingCol()}
            fallback={
              <button type="button" class="project-ghost-btn" onClick={() => setAddingCol(true)}>
                <Icon name="plus" size="xs" />
                <span>{t('desktop.projects.addPropertyColumn')}</span>
              </button>
            }
          >
            <form class="project-table-add-col-form" onSubmit={submitNewColumn}>
              <input
                type="text"
                class="project-table-col-input"
                placeholder={t('desktop.projects.propertyNamePlaceholder')}
                value={newColDraft()}
                onInput={(e) => setNewColDraft(e.currentTarget.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    setAddingCol(false);
                    setNewColDraft('');
                  }
                }}
              />
              <button type="submit" class="project-neutral-cta">
                {t('desktop.projects.saveFile')}
              </button>
            </form>
          </Show>
        </Show>
      </div>

      <div class="project-csv-wrap">
        <table class="project-csv-table project-frontmatter-table">
          <thead>
            <tr>
              <th>
                <button type="button" class="project-table-sort-btn" onClick={() => toggleSort('__name')}>
                  <span>{t('desktop.projects.colName')}</span>
                  <Show when={sortKey() === '__name'}>
                    <Icon name={sortDir() === 'asc' ? 'up' : 'down'} size="xs" />
                  </Show>
                </button>
              </th>
              <For each={columns()}>
                {(col) => (
                  <th>
                    <button type="button" class="project-table-sort-btn" onClick={() => toggleSort(col)}>
                      <span>{col}</span>
                      <Show when={sortKey() === col}>
                        <Icon name={sortDir() === 'asc' ? 'up' : 'down'} size="xs" />
                      </Show>
                    </button>
                  </th>
                )}
              </For>
              <th>
                <button type="button" class="project-table-sort-btn" onClick={() => toggleSort('__size')}>
                  <span>{t('desktop.projects.colSize')}</span>
                  <Show when={sortKey() === '__size'}>
                    <Icon name={sortDir() === 'asc' ? 'up' : 'down'} size="xs" />
                  </Show>
                </button>
              </th>
            </tr>
          </thead>
          <tbody>
            <For each={sortedEntries()}>
              {(entry) => {
                const editable = () => canEditRow(entry);
                return (
                  <tr>
                    <td>
                      <button
                        type="button"
                        class="project-table-name-link"
                        onClick={() => props.onSelectEntry({ kind: entry.kind, relPath: entry.relPath })}
                      >
                        <Icon name={entry.kind === 'dir' ? 'folder' : 'file'} size="xs" />
                        <span>{entry.title ?? entry.name}</span>
                      </button>
                    </td>
                    <For each={columns()}>
                      {(col) => {
                        const cellVal = () => mergedFrontmatter(entry)[col];
                        const isEditing = () => editingCell()?.relPath === entry.relPath && editingCell()?.col === col;
                        const isSaving = () => savingKey() === `${entry.relPath}:${col}`;
                        const tagMode = () => isTagColumn(col, props.entries);
                        const boolMode = () =>
                          typeof cellVal() === 'boolean' ||
                          (cellVal() === undefined && isBooleanColumn(col, props.entries));

                        return (
                          <td class={['project-table-cell', { 'is-saving': isSaving(), 'is-editable': editable() }]}>
                            <Show
                              when={boolMode()}
                              fallback={
                                <Show
                                  when={tagMode()}
                                  fallback={
                                    <Show
                                      when={isEditing()}
                                      fallback={
                                        <button
                                          type="button"
                                          class="project-table-cell-btn"
                                          disabled={!editable()}
                                          onClick={() => {
                                            if (!editable()) return;
                                            const cur = cellVal();
                                            setCellDraft(
                                              Array.isArray(cur)
                                                ? cur.join(', ')
                                                : cur === undefined
                                                  ? ''
                                                  : String(cur),
                                            );
                                            setEditingCell({ relPath: entry.relPath, col });
                                          }}
                                        >
                                          {cellVal() === undefined ? '—' : String(cellVal())}
                                        </button>
                                      }
                                    >
                                      <input
                                        type="text"
                                        class="project-csv-cell-input"
                                        value={cellDraft()}
                                        onInput={(e) => setCellDraft(e.currentTarget.value)}
                                        onBlur={() => {
                                          const raw = cellDraft();
                                          setEditingCell(undefined);
                                          const parsed = parseCellScalarInput(raw, cellVal());
                                          if (parsed !== (cellVal() ?? null)) {
                                            void savePatch(entry, col, parsed);
                                          }
                                        }}
                                        onKeyDown={(e) => {
                                          if (e.key === 'Enter') {
                                            e.currentTarget.blur();
                                          } else if (e.key === 'Escape') {
                                            setEditingCell(undefined);
                                          }
                                        }}
                                      />
                                    </Show>
                                  }
                                >
                                  <div class="project-table-tags">
                                    <For
                                      each={
                                        Array.isArray(cellVal())
                                          ? (cellVal() as string[])
                                          : typeof cellVal() === 'string' && (cellVal() as string).trim()
                                            ? [(cellVal() as string).trim()]
                                            : []
                                      }
                                    >
                                      {(chip) => (
                                        <span class="project-table-tag-chip">
                                          <span>{chip}</span>
                                          <Show when={editable()}>
                                            <button
                                              type="button"
                                              class="project-table-tag-rm"
                                              onClick={() => {
                                                const cur = Array.isArray(cellVal()) ? (cellVal() as string[]) : [];
                                                void savePatch(
                                                  entry,
                                                  col,
                                                  cur.filter((item) => item !== chip),
                                                );
                                              }}
                                            >
                                              ×
                                            </button>
                                          </Show>
                                        </span>
                                      )}
                                    </For>
                                    <Show when={editable()}>
                                      <Show
                                        when={isEditing()}
                                        fallback={
                                          <button
                                            type="button"
                                            class="project-table-tag-add"
                                            onClick={() => {
                                              setCellDraft('');
                                              setEditingCell({ relPath: entry.relPath, col });
                                            }}
                                          >
                                            +
                                          </button>
                                        }
                                      >
                                        <input
                                          type="text"
                                          class="project-table-tag-input"
                                          placeholder={t('desktop.projects.addTagPlaceholder')}
                                          value={cellDraft()}
                                          onInput={(e) => setCellDraft(e.currentTarget.value)}
                                          onBlur={() => {
                                            const added = cellDraft()
                                              .split(/[,，]/)
                                              .map((s) => s.trim())
                                              .filter(Boolean);
                                            setEditingCell(undefined);
                                            if (added.length > 0) {
                                              const cur = Array.isArray(cellVal()) ? (cellVal() as string[]) : [];
                                              const merged = [...new Set([...cur, ...added])];
                                              void savePatch(entry, col, merged);
                                            }
                                          }}
                                          onKeyDown={(e) => {
                                            if (e.key === 'Enter') e.currentTarget.blur();
                                            else if (e.key === 'Escape') setEditingCell(undefined);
                                          }}
                                        />
                                      </Show>
                                    </Show>
                                  </div>
                                </Show>
                              }
                            >
                              <input
                                type="checkbox"
                                checked={cellVal() === true}
                                disabled={!editable()}
                                onChange={(e) => void savePatch(entry, col, e.currentTarget.checked)}
                              />
                            </Show>
                          </td>
                        );
                      }}
                    </For>
                    <td class="project-table-size">{entry.kind === 'dir' ? '—' : formatBytes(entry.size)}</td>
                  </tr>
                );
              }}
            </For>
          </tbody>
        </table>
      </div>
    </div>
  );
}
