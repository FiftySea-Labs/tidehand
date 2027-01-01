import { createMemo, createSignal, For, Show } from 'solid-js';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { toast } from '../../ui/toast';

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
  let editRev = 0;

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
    editRev += 1;
    const nextName = t('desktop.projects.csvNewColumnDefault', { index: props.headers.length + 1 });
    props.onUpdateHeaders([...props.headers, nextName]);
    props.onUpdateRows(props.rows.map((r) => [...r, '']));
  }

  function removeColumn(colIdx: number) {
    if (props.headers.length <= 1) return;
    const prevHeaders = [...props.headers];
    const prevRows = props.rows.map((r) => [...r]);
    const removedName = prevHeaders[colIdx] ?? `#${colIdx + 1}`;
    const revAtDelete = ++editRev;
    props.onUpdateHeaders(props.headers.filter((_, i) => i !== colIdx));
    props.onUpdateRows(props.rows.map((r) => r.filter((_, i) => i !== colIdx)));
    if (sortCol() === colIdx) setSortCol(undefined);
    toast.info(t('desktop.projects.csvColRemovedToast', { name: removedName }), {
      id: 'project-csv-undo',
      duration: 5000,
      action: {
        label: t('common.action.undo'),
        accent: true,
        onClick: () => {
          if (editRev !== revAtDelete) return;
          editRev += 1;
          props.onUpdateHeaders(prevHeaders);
          props.onUpdateRows(prevRows);
        },
      },
    });
  }

  function removeRow(originalIdx: number) {
    const prevRows = props.rows.map((r) => [...r]);
    const revAtDelete = ++editRev;
    props.onUpdateRows(props.rows.filter((_, i) => i !== originalIdx));
    toast.info(t('desktop.projects.csvRowRemovedToast'), {
      id: 'project-csv-undo',
      duration: 5000,
      action: {
        label: t('common.action.undo'),
        accent: true,
        onClick: () => {
          if (editRev !== revAtDelete) return;
          editRev += 1;
          props.onUpdateRows(prevRows);
        },
      },
    });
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
                            editRev += 1;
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
                          class="project-csv-col-btn project-csv-col-del"
                          title={t('desktop.projects.removeColumn')}
                          aria-label={t('desktop.projects.removeColumn')}
                          onClick={() => removeColumn(cIdx())}
                        >
                          <Icon name="close" size="xs" />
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
                            editRev += 1;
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
                        class="project-csv-col-btn project-csv-col-del"
                        title={t('desktop.projects.removeRow')}
                        aria-label={t('desktop.projects.removeRow')}
                        onClick={() => removeRow(item.idx)}
                      >
                        <Icon name="close" size="xs" />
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
            class="icon-button"
            disabled={page() === 0}
            aria-label={t('desktop.projects.navBack')}
            onClick={() => setPage((p) => Math.max(0, p - 1))}
          >
            <Icon name="prev" size="xs" />
          </button>
          <span class="project-conv-meta">
            {page() + 1} / {totalPages()}
          </span>
          <button
            type="button"
            class="icon-button"
            disabled={page() + 1 >= totalPages()}
            aria-label={t('desktop.projects.navForward')}
            onClick={() => setPage((p) => Math.min(totalPages() - 1, p + 1))}
          >
            <Icon name="next" size="xs" />
          </button>
        </div>
      </Show>
    </div>
  );
}
