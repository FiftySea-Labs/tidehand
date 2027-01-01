import { createMemo, createSignal, For, Match, Show, Switch } from 'solid-js';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import type { ProjectActiveSelection, ProjectFileEntry, ProjectFolderViewMode } from './live-types';

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

export function ProjectFolderView(props: {
  entries: readonly ProjectFileEntry[];
  mode: ProjectFolderViewMode;
  onSelectEntry: (sel: ProjectActiveSelection) => void;
}) {
  const { t } = usePreferences();
  const [filter, setFilter] = createSignal('');
  const [sortCol, setSortCol] = createSignal<string>('name');
  const [sortAsc, setSortAsc] = createSignal(true);

  const frontmatterColumns = createMemo(() => {
    const keys = new Set<string>();
    for (const entry of props.entries) {
      if (!entry.frontmatter) continue;
      for (const k of Object.keys(entry.frontmatter)) {
        if (k !== 'title') keys.add(k);
      }
    }
    return [...keys].slice(0, 8);
  });

  const filteredEntries = createMemo(() => {
    const q = filter().trim().toLowerCase();
    let list = [...props.entries];
    if (q) {
      list = list.filter((entry) => {
        if (entry.name.toLowerCase().includes(q) || entry.title?.toLowerCase().includes(q)) return true;
        if (entry.frontmatter) {
          return Object.entries(entry.frontmatter).some(([k, v]) => {
            const valStr = Array.isArray(v) ? v.join(' ') : String(v);
            return `${k}:${valStr}`.toLowerCase().includes(q) || valStr.toLowerCase().includes(q);
          });
        }
        return false;
      });
    }
    const col = sortCol();
    const asc = sortAsc();
    list.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
      if (col === 'name') {
        const cmp = (a.title ?? a.name).localeCompare(b.title ?? b.name, undefined, { numeric: true });
        return asc ? cmp : -cmp;
      }
      if (col === 'size') return asc ? a.size - b.size : b.size - a.size;
      const av = a.frontmatter?.[col];
      const bv = b.frontmatter?.[col];
      const as = av === undefined ? '' : Array.isArray(av) ? av.join(', ') : String(av);
      const bs = bv === undefined ? '' : Array.isArray(bv) ? bv.join(', ') : String(bv);
      return asc
        ? as.localeCompare(bs, undefined, { numeric: true })
        : bs.localeCompare(as, undefined, { numeric: true });
    });
    return list;
  });

  function toggleColSort(col: string) {
    if (sortCol() === col) setSortAsc((v) => !v);
    else {
      setSortCol(col);
      setSortAsc(true);
    }
  }

  return (
    <div class="project-folder-list-stage">
      <div class="project-folder-filter-bar">
        <input
          type="search"
          class="project-csv-filter-input"
          value={filter()}
          placeholder={t('desktop.projects.folderFilterPlaceholder')}
          onInput={(e) => setFilter(e.currentTarget.value)}
        />
        <span class="project-conv-meta">{filteredEntries().length}</span>
      </div>

      <Switch>
        <Match when={props.mode === 'gallery'}>
          <div class="project-folder-gallery">
            <For each={filteredEntries()}>
              {(entry) => (
                <button
                  type="button"
                  class="project-gallery-card"
                  onClick={() => props.onSelectEntry({ kind: entry.kind, relPath: entry.relPath })}
                >
                  <div class="project-gallery-thumb">
                    <Icon
                      name={entry.kind === 'dir' ? 'folder' : entry.ext === '.pdf' ? 'filePdf' : 'image'}
                      size="lg"
                    />
                  </div>
                  <span class="project-tree-name">{entry.name}</span>
                  <span class="project-conv-meta">
                    {entry.kind === 'dir' ? `${entry.childCount ?? 0}` : formatBytes(entry.size)}
                  </span>
                </button>
              )}
            </For>
          </div>
        </Match>
        <Match when={props.mode === 'table'}>
          <div class="project-csv-wrap">
            <table class="project-csv-table">
              <thead>
                <tr>
                  <th style={{ cursor: 'pointer' }} onClick={() => toggleColSort('name')}>
                    {t('desktop.projects.colName')} {sortCol() === 'name' ? (sortAsc() ? '↑' : '↓') : ''}
                  </th>
                  <For each={frontmatterColumns()}>
                    {(col) => (
                      <th style={{ cursor: 'pointer' }} onClick={() => toggleColSort(col)}>
                        {col} {sortCol() === col ? (sortAsc() ? '↑' : '↓') : ''}
                      </th>
                    )}
                  </For>
                  <th style={{ cursor: 'pointer' }} onClick={() => toggleColSort('size')}>
                    {t('desktop.projects.colSize')} {sortCol() === 'size' ? (sortAsc() ? '↑' : '↓') : ''}
                  </th>
                </tr>
              </thead>
              <tbody>
                <For each={filteredEntries()}>
                  {(entry) => (
                    <tr
                      style={{ cursor: 'pointer' }}
                      onClick={() => props.onSelectEntry({ kind: entry.kind, relPath: entry.relPath })}
                    >
                      <td>{entry.title ?? entry.name}</td>
                      <For each={frontmatterColumns()}>
                        {(col) => {
                          const val = entry.frontmatter?.[col];
                          return <td>{Array.isArray(val) ? val.join(', ') : String(val ?? '—')}</td>;
                        }}
                      </For>
                      <td>{entry.kind === 'dir' ? '—' : formatBytes(entry.size)}</td>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </div>
        </Match>
        <Match when={true}>
          <Show
            when={filteredEntries().length > 0}
            fallback={<p class="sidebar-empty">{t('desktop.projects.emptyFolder')}</p>}
          >
            <For each={filteredEntries()}>
              {(entry) => (
                <div
                  class="project-tree-row"
                  onClick={() => props.onSelectEntry({ kind: entry.kind, relPath: entry.relPath })}
                >
                  <Icon name={entry.kind === 'dir' ? 'folder' : entry.ext === '.pdf' ? 'filePdf' : 'file'} size="sm" />
                  <span class="project-tree-name">{entry.name}</span>
                  <Show when={entry.hasCompanionNotes}>
                    <span class="project-tree-tag">{t('desktop.projects.hasNotesBadge')}</span>
                  </Show>
                  <Show when={typeof entry.wordCount === 'number' && entry.wordCount > 0}>
                    <span class="project-word-num">
                      {t('desktop.projects.wordCountCompact', { words: entry.wordCount!.toLocaleString() })}
                    </span>
                  </Show>
                  <span class="project-conv-time">
                    {entry.kind === 'dir' ? `${entry.childCount ?? 0}` : formatBytes(entry.size)}
                  </span>
                </div>
              )}
            </For>
          </Show>
        </Match>
      </Switch>
    </div>
  );
}
