import { createMemo, createSignal, For, Show } from 'solid-js';
import { invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup } from '../../ui/components';
import { Icon } from '../../ui/icons';
import type { A2uiUserAction, MessageCardActionMeta } from './a2ui';
import { MarkdownContent } from './MarkdownContent';

type ViewMode = 'table' | 'json' | 'raw';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function extractTabularRows(data: unknown): Record<string, unknown>[] {
  if (Array.isArray(data) && data.length > 0 && data.every(isPlainObject)) {
    return data;
  }
  if (isPlainObject(data)) {
    for (const value of Object.values(data)) {
      if (Array.isArray(value) && value.length > 0 && value.every(isPlainObject)) {
        return value;
      }
    }
  }
  return [];
}

function cellText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value);
}

function toCsv(columns: string[], rows: Record<string, unknown>[]): string {
  const escapeCell = (raw: string) => (/[",\n\r]/.test(raw) ? `"${raw.replaceAll('"', '""')}"` : raw);
  const header = columns.map(escapeCell).join(',');
  const body = rows.map((row) => columns.map((col) => escapeCell(cellText(row[col]))).join(','));
  return [header, ...body].join('\n');
}

function JsonTreeNode(props: { label?: string; value: unknown; depth: number }) {
  const isComplex = () => Array.isArray(props.value) || isPlainObject(props.value);
  const [open, setOpen] = createSignal(props.depth < 2);

  if (!isComplex()) {
    const val = props.value;
    const tone =
      typeof val === 'string'
        ? 'json-str'
        : typeof val === 'number' || typeof val === 'boolean'
          ? 'json-num'
          : 'json-null';
    return (
      <div class="json-leaf">
        <Show when={props.label !== undefined}>
          <span class="json-key">{props.label}: </span>
        </Show>
        <span class={tone}>{typeof val === 'string' ? JSON.stringify(val) : String(val)}</span>
      </div>
    );
  }

  const entries = (): Array<[string, unknown]> =>
    Array.isArray(props.value)
      ? props.value.map((item, idx) => [String(idx), item])
      : Object.entries(props.value as Record<string, unknown>);
  const summary = () =>
    Array.isArray(props.value)
      ? `[${props.value.length}]`
      : `{${Object.keys(props.value as Record<string, unknown>).length}}`;

  return (
    <div class="json-branch">
      <button
        type="button"
        class="json-toggle"
        aria-expanded={open() ? 'true' : 'false'}
        onClick={() => setOpen((v) => !v)}
      >
        <Icon name={open() ? 'down' : 'next'} />
        <Show when={props.label !== undefined}>
          <span class="json-key">{props.label}: </span>
        </Show>
        <span class="muted">{summary()}</span>
      </button>
      <Show when={open()}>
        <div class="json-children">
          <For each={entries()}>
            {(entry) => <JsonTreeNode label={entry[0]} value={entry[1]} depth={props.depth + 1} />}
          </For>
        </div>
      </Show>
    </div>
  );
}

/**
 * Lightweight, zero-dependency structured result viewer supporting sortable/searchable
 * tabular inspection, collapsible JSON tree browsing, raw Markdown fallback, and CSV/JSON export.
 */
export function StructuredResultView(props: {
  data: unknown;
  rawText?: string;
  preferredView?: ViewMode;
  filePrefix?: string;
  scopeKey?: string;
  disabled?: boolean;
  onA2uiAction?: (
    action: A2uiUserAction,
    summary: string,
    blockId: string,
    cardAction?: MessageCardActionMeta,
    displayText?: string,
  ) => void | Promise<void>;
  onNotice?: (msg: string) => void;
}) {
  const { t } = usePreferences();
  const rows = createMemo(() => extractTabularRows(props.data));
  const hasTable = () => rows().length > 0;
  const columns = createMemo(() => {
    const keys: string[] = [];
    const seen = new Set<string>();
    for (const row of rows().slice(0, 50)) {
      for (const key of Object.keys(row)) {
        if (!seen.has(key)) {
          seen.add(key);
          keys.push(key);
        }
      }
    }
    return keys;
  });

  const initialMode = (): ViewMode => {
    if (props.preferredView === 'table' && hasTable()) return 'table';
    if (props.preferredView === 'json') return 'json';
    return hasTable() ? 'table' : 'json';
  };
  const [mode, setMode] = createSignal<ViewMode>(initialMode());
  const [query, setQuery] = createSignal('');
  const [sortCol, setSortCol] = createSignal<string>();
  const [sortAsc, setSortAsc] = createSignal(true);
  const [scrollTop, setScrollTop] = createSignal(0);
  let scrollRef: HTMLDivElement | undefined;

  const VIRTUAL_THRESHOLD = 60;
  const ROW_HEIGHT = 38;
  const VIEWPORT_HEIGHT = 440;
  const OVERSCAN = 8;

  const displayedRows = createMemo(() => {
    const q = query().trim().toLowerCase();
    const cols = columns();
    let list = rows();
    if (q) {
      list = list.filter((row) => cols.some((col) => cellText(row[col]).toLowerCase().includes(q)));
    }
    const col = sortCol();
    if (col) {
      const dir = sortAsc() ? 1 : -1;
      list = [...list].sort((a, b) => {
        const av = a[col];
        const bv = b[col];
        if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * dir;
        return cellText(av).localeCompare(cellText(bv), undefined, { numeric: true }) * dir;
      });
    }
    return list;
  });

  const isVirtualized = createMemo(() => displayedRows().length > VIRTUAL_THRESHOLD);
  const virtualWindow = createMemo(() => {
    const total = displayedRows().length;
    if (total <= VIRTUAL_THRESHOLD) {
      return { start: 0, end: total, topPad: 0, bottomPad: 0 };
    }
    const start = Math.max(0, Math.floor(scrollTop() / ROW_HEIGHT) - OVERSCAN);
    const visibleCount = Math.ceil(VIEWPORT_HEIGHT / ROW_HEIGHT) + OVERSCAN * 2;
    const end = Math.min(total, start + visibleCount);
    return {
      start,
      end,
      topPad: start * ROW_HEIGHT,
      bottomPad: Math.max(0, (total - end) * ROW_HEIGHT),
    };
  });
  const visibleRows = createMemo(() => {
    const { start, end } = virtualWindow();
    return displayedRows().slice(start, end);
  });

  function resetScroll() {
    setScrollTop(0);
    if (scrollRef) scrollRef.scrollTop = 0;
  }

  function toggleSort(col: string) {
    if (sortCol() === col) setSortAsc((v) => !v);
    else {
      setSortCol(col);
      setSortAsc(true);
    }
    resetScroll();
  }

  async function saveOrCopy(ext: 'json' | 'csv', content: string) {
    const slug =
      (props.filePrefix ?? 'flow-result').replace(/[^a-zA-Z0-9\u4e00-\u9fff-_]+/g, '-').slice(0, 40) || 'flow-result';
    const fileName = `${slug}.${ext}`;
    const saved = await invoke<{ saved: boolean }>('files.saveText', { defaultName: fileName, content }).catch(() => ({
      saved: false,
    }));
    if (saved.saved) {
      props.onNotice?.(t('desktop.bots.exported', { fileName }));
    } else {
      await navigator.clipboard?.writeText(content).catch(() => {});
      props.onNotice?.(t('desktop.execution.copiedToClipboard', { p0: ext.toUpperCase() }));
    }
  }

  const tabs = () => [
    ...(hasTable() ? [{ value: 'table' as const, label: t('desktop.execution.table', { count: rows().length }) }] : []),
    { value: 'json' as const, label: 'JSON' },
    ...(props.rawText?.trim() ? [{ value: 'raw' as const, label: t('desktop.execution.raw') }] : []),
  ];

  return (
    <div class="structured-result">
      <div class="structured-result-bar">
        <ChoiceGroup<ViewMode>
          label={t('desktop.execution.resultViewMode')}
          value={mode()}
          items={tabs()}
          onChange={setMode}
        />
        <div class="structured-result-tools">
          <Show when={mode() === 'table' && hasTable()}>
            <input
              type="search"
              class="structured-search"
              placeholder={t('desktop.execution.filterRows')}
              value={query()}
              onInput={(e) => {
                setQuery(e.currentTarget.value);
                resetScroll();
              }}
            />
            <Show when={isVirtualized()}>
              <span class="muted structured-row-range">
                {virtualWindow().start + 1}–{Math.min(displayedRows().length, virtualWindow().end)} /{' '}
                {displayedRows().length.toLocaleString()}
              </span>
            </Show>
            <Action icon="upload" onClick={() => void saveOrCopy('csv', toCsv(columns(), displayedRows()))}>
              CSV
            </Action>
          </Show>
          <Action icon="copy" onClick={() => void saveOrCopy('json', JSON.stringify(props.data, null, 2))}>
            JSON
          </Action>
        </div>
      </div>

      <Show when={mode() === 'table' && hasTable()}>
        <div
          ref={scrollRef}
          class={['md-table-wrap', 'structured-table-scroll', { 'is-virtual': isVirtualized() }]}
          data-virtualized={isVirtualized() ? 'true' : 'false'}
          data-total-rows={displayedRows().length}
          onScroll={(e) => {
            if (isVirtualized()) setScrollTop(e.currentTarget.scrollTop);
          }}
        >
          <table class="md-table structured-table">
            <thead>
              <tr>
                <For each={columns()}>
                  {(col) => (
                    <th>
                      <button type="button" class="structured-sort-btn" onClick={() => toggleSort(col)}>
                        <span>{col}</span>
                        <Show when={sortCol() === col}>
                          <Icon name={sortAsc() ? 'up' : 'down'} />
                        </Show>
                      </button>
                    </th>
                  )}
                </For>
              </tr>
            </thead>
            <tbody>
              <Show when={virtualWindow().topPad > 0}>
                <tr class="structured-spacer" aria-hidden="true">
                  <td
                    colspan={Math.max(1, columns().length)}
                    style={{ height: `${virtualWindow().topPad}px`, padding: '0', border: '0' }}
                  />
                </tr>
              </Show>
              <For each={visibleRows()}>
                {(row) => (
                  <tr class={isVirtualized() ? 'structured-virtual-row' : undefined}>
                    <For each={columns()}>{(col) => <td>{cellText(row[col])}</td>}</For>
                  </tr>
                )}
              </For>
              <Show when={virtualWindow().bottomPad > 0}>
                <tr class="structured-spacer" aria-hidden="true">
                  <td
                    colspan={Math.max(1, columns().length)}
                    style={{ height: `${virtualWindow().bottomPad}px`, padding: '0', border: '0' }}
                  />
                </tr>
              </Show>
            </tbody>
          </table>
        </div>
      </Show>

      <Show when={mode() === 'json'}>
        <div class="json-tree" role="tree" aria-label="JSON">
          <JsonTreeNode value={props.data} depth={0} />
        </div>
      </Show>

      <Show when={mode() === 'raw' && props.rawText}>
        <MarkdownContent
          text={props.rawText!}
          scopeKey={props.scopeKey}
          disabled={props.disabled}
          onA2uiAction={props.onA2uiAction}
        />
      </Show>
    </div>
  );
}
