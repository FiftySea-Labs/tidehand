import { createMemo, createSignal, For, Show } from 'solid-js';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';

const CSV_PAGE_SIZE = 200;

export function ProjectCsvEditor(props: {
  headers: string[];
  rows: string[][];
  truncated?: boolean;
  canWrite: boolean;
  onUpdateHeaders: (next: string[]) => void;
  onUpdateRows: (next: string[][]) => void;
  onSwitchToRawSource?: () => void;
}) {
  const { t } = usePreferences();
  const [filterText, setFilterText] = createSignal('');
  const [sortCol, setSortCol] = createSignal<number>();
  const [sortAsc, setSortAsc] = createSignal(true);
  const [page, setPage] = createSignal(0);

  const indexedRows = createMemo(() => {
    const q = filterText().trim().toLowerCase();
    let list = props.rows.map((row, idx) => ({ row, idx }));
    if (q) {
      list = list.filter(({ row }) => row.some((cell) => cell.toLowerCase().includes(q)));
    }
    const sc = sortCol();
    if (sc !== undefined) {
      const asc = sortAsc();
      list = [...list].sort((a, b) => {
        const av = a.row[sc] ?? '';
        const bv = b.row[sc] ?? '';
        const an = Number(av);
        const bn = Number(bv);
        if (av !== '' && bv !== '' && !Number.isNaN(an) && !Number.isNaN(bn)) {
          return asc ? an - bn : bn - an;
        }
        return asc ? av.localeCompare(bv) : bv.localeCompare(av);
      });
    }
    return list;
  });

  const totalPages = createMemo(() => Math.max(1, Math.ceil(indexedRows().length / CSV_PAGE_SIZE)));
  const visibleRows = createMemo(() => {
    const start = page() * CSV_PAGE_SIZE;
    return indexedRows().slice(start, start + CSV_PAGE_SIZE);
  });

  function toggleSort(colIdx: number) {
    if (sortCol() === colIdx) {
      if (sortAsc()) setSortAsc(false);
      else setSortCol(undefined);
    } else {
      setSortCol(colIdx);
      setSortAsc(true);
    }
  }

  function addColumn() {
    const nextName = `Column ${props.headers.length + 1}`;
    props.onUpdateHeaders([...props.headers, nextName]);
    props.onUpdateRows(props.rows.map((r) => [...r, '']));
  }

  function removeColumn(colIdx: number) {
    if (props.headers.length <= 1) return;
    props.onUpdateHeaders(props.headers.filter((_, i) => i !== colIdx));
    props.onUpdateRows(props.rows.map((r) => r.filter((_, i) => i !== colIdx)));
    if (sortCol() === colIdx) setSortCol(undefined);
  }

  function removeRow(originalIdx: number) {
    props.onUpdateRows(props.rows.filter((_, i) => i !== originalIdx));
  }

  return (
    <div class="project-csv-editor-root">
      <Show when={props.truncated}>
        <div
          class="project-rollover-rail"
          style={{
            'margin-bottom': '10px',
            display: 'flex',
            'justify-content': 'space-between',
            'align-items': 'center',
            gap: '8px',
          }}
        >
          <span>{t('desktop.projects.csvTruncatedNotice')}</span>
          <Show when={props.onSwitchToRawSource}>
            <button type="button" class="project-ghost-btn" onClick={() => props.onSwitchToRawSource?.()}>
              {t('desktop.projects.editAsRawSource')}
            </button>
          </Show>
        </div>
      </Show>

      <div class="project-csv-controls">
        <input
          type="search"
          class="project-csv-filter-input"
          value={filterText()}
          placeholder={t('desktop.projects.csvFilterPlaceholder')}
          onInput={(e) => {
            setFilterText(e.currentTarget.value);
            setPage(0);
          }}
        />
        <span class="project-conv-meta">
          {indexedRows().length} {t('desktop.projects.csvRowsCount')}
        </span>
        <Show when={props.canWrite && !props.truncated}>
          <button type="button" class="project-ghost-btn" onClick={addColumn}>
            <Icon name="plus" size="xs" />
            <span>{t('desktop.projects.addColumn')}</span>
          </button>
        </Show>
        <Show when={props.onSwitchToRawSource}>
          <button type="button" class="project-ghost-btn" onClick={() => props.onSwitchToRawSource?.()}>
            {t('desktop.projects.modeSource')}
          </button>
        </Show>
      </div>

      <div class="project-csv-wrap">
        <table class="project-csv-table">
          <thead>
            <tr>
              <For each={props.headers}>
                {(h, cIdx) => (
                  <th>
                    <div class="project-csv-th-inner">
                      <Show when={props.canWrite && !props.truncated} fallback={<span>{h}</span>}>
                        <input
                          class="project-csv-header-input"
                          value={h}
                          onInput={(e) => {
                            const val = e.currentTarget.value;
                            props.onUpdateHeaders(props.headers.map((col, i) => (i === cIdx() ? val : col)));
                          }}
                        />
                      </Show>
                      <button
                        type="button"
                        class="project-csv-col-btn"
                        title={t('desktop.projects.sortColumn')}
                        onClick={() => toggleSort(cIdx())}
                      >
                        {sortCol() === cIdx() ? (sortAsc() ? '↑' : '↓') : '↕'}
                      </button>
                      <Show when={props.canWrite && !props.truncated && props.headers.length > 1}>
                        <button
                          type="button"
                          class="project-csv-col-btn"
                          title={t('desktop.projects.removeColumn')}
                          onClick={() => removeColumn(cIdx())}
                        >
                          ×
                        </button>
                      </Show>
                    </div>
                  </th>
                )}
              </For>
              <Show when={props.canWrite && !props.truncated}>
                <th style={{ width: '36px' }} />
              </Show>
            </tr>
          </thead>
          <tbody>
            <For each={visibleRows()}>
              {(item) => (
                <tr>
                  <For each={props.headers}>
                    {(_, cIdx) => (
                      <td>
                        <input
                          class="project-csv-cell-input"
                          size={12}
                          value={item.row[cIdx()] ?? ''}
                          readonly={!props.canWrite || Boolean(props.truncated)}
                          onInput={(e) => {
                            const val = e.currentTarget.value;
                            props.onUpdateRows(
                              props.rows.map((r, i) => {
                                if (i !== item.idx) return r;
                                const copy = [...r];
                                while (copy.length <= cIdx()) copy.push('');
                                copy[cIdx()] = val;
                                return copy;
                              }),
                            );
                          }}
                        />
                      </td>
                    )}
                  </For>
                  <Show when={props.canWrite && !props.truncated}>
                    <td>
                      <button
                        type="button"
                        class="project-csv-col-btn"
                        title={t('desktop.projects.removeRow')}
                        onClick={() => removeRow(item.idx)}
                      >
                        ×
                      </button>
                    </td>
                  </Show>
                </tr>
              )}
            </For>
          </tbody>
        </table>
      </div>

      <Show when={totalPages() > 1}>
        <div class="project-csv-pager">
          <button
            type="button"
            class="project-ghost-btn"
            disabled={page() === 0}
            onClick={() => setPage((p) => Math.max(0, p - 1))}
          >
            ←
          </button>
          <span class="project-conv-meta">
            {page() + 1} / {totalPages()}
          </span>
          <button
            type="button"
            class="project-ghost-btn"
            disabled={page() + 1 >= totalPages()}
            onClick={() => setPage((p) => Math.min(totalPages() - 1, p + 1))}
          >
            →
          </button>
        </div>
      </Show>
    </div>
  );
}
