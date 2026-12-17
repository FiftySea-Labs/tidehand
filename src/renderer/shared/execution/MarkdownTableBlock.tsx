import { createEffect, createMemo, createSignal, For, onCleanup, Show, untrack } from 'solid-js';
import { usePreferences } from '../../i18n/preferences';
import { IconButton, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { computeDesktopTableLayout, serializeTableToCsv, type TableAlign } from './markdown-table-layout';

export type { DesktopTableColumnSpec, DesktopTableLayoutPlan, TableAlign } from './markdown-table-layout';
export { computeDesktopTableLayout, serializeTableToCsv } from './markdown-table-layout';

// Shared singleton ResizeObserver across all mounted Markdown tables.
let sharedTableResizeObserver: ResizeObserver | undefined;
let sharedTableResizeCtor: typeof ResizeObserver | undefined;
const tableResizeCallbacks = new WeakMap<Element, () => void>();
let tableObservedCount = 0;

function observeTableScrollElement(el: Element, callback: () => void): () => void {
  if (typeof ResizeObserver === 'undefined') return () => {};
  if (!sharedTableResizeObserver || sharedTableResizeCtor !== ResizeObserver) {
    sharedTableResizeObserver?.disconnect();
    sharedTableResizeCtor = ResizeObserver;
    tableObservedCount = 0;
    sharedTableResizeObserver = new ResizeObserver((entries) => {
      for (let i = 0; i < entries.length; i += 1) {
        tableResizeCallbacks.get(entries[i]!.target)?.();
      }
    });
  }
  const activeObserver = sharedTableResizeObserver;
  tableResizeCallbacks.set(el, callback);
  tableObservedCount += 1;
  activeObserver.observe(el);
  return () => {
    tableResizeCallbacks.delete(el);
    activeObserver.unobserve?.(el);
    tableObservedCount = Math.max(0, tableObservedCount - 1);
    if (tableObservedCount === 0 && sharedTableResizeObserver === activeObserver) {
      activeObserver.disconnect();
      sharedTableResizeObserver = undefined;
    }
  };
}

/**
 * L2 editorial GFM table container with protected column sizing, horizontal scroll edge fades,
 * one-click CSV/Markdown copy, and a fullscreen sticky-header inspection modal.
 */
export function MarkdownTableBlock(props: {
  raw: string;
  headers: readonly string[];
  rows: readonly (readonly string[])[];
  align: readonly TableAlign[];
  renderCellHtml: (text: string) => string;
  onProseClick: (event: MouseEvent) => void;
  onProseKeyDown: (event: KeyboardEvent) => void;
  entering?: boolean;
  isStreamingTail?: boolean;
}) {
  const { t } = usePreferences();
  const reducedMotion = typeof document !== 'undefined' && document.documentElement.dataset.motion === 'reduce';
  const [entering, setEntering] = createSignal(untrack(() => Boolean(props.entering) && !reducedMotion));
  const initialRowCount = untrack(() => (props.entering || props.isStreamingTail ? 0 : props.rows.length));
  const [copiedKind, setCopiedKind] = createSignal<'csv' | 'md' | null>(null);
  const [expanded, setExpanded] = createSignal(false);
  const [fadeLeft, setFadeLeft] = createSignal(false);
  const [fadeRight, setFadeRight] = createSignal(false);
  let scrollEl: HTMLDivElement | undefined;
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  let scrollFadeRaf: number | undefined;

  const layout = createMemo(() => computeDesktopTableLayout(props.headers, props.rows));

  function updateScrollFades() {
    const el = scrollEl;
    if (!el) return;
    const maxScroll = el.scrollWidth - el.clientWidth;
    if (maxScroll <= 2) {
      setFadeLeft(false);
      setFadeRight(false);
      return;
    }
    setFadeLeft(el.scrollLeft > 4);
    setFadeRight(el.scrollLeft < maxScroll - 4);
  }

  function scheduleScrollFadeUpdate() {
    if (scrollFadeRaf !== undefined) return;
    if (typeof requestAnimationFrame === 'function') {
      scrollFadeRaf = requestAnimationFrame(() => {
        scrollFadeRaf = undefined;
        updateScrollFades();
      });
    } else {
      updateScrollFades();
    }
  }

  createEffect(
    () => ({ minW: layout().minTableWidth, rowCount: props.rows.length }),
    () => {
      const el = scrollEl;
      if (!el) return;
      const raf = requestAnimationFrame(updateScrollFades);
      const stopResize = observeTableScrollElement(el, scheduleScrollFadeUpdate);
      return () => {
        cancelAnimationFrame(raf);
        stopResize();
      };
    },
  );

  onCleanup(() => {
    if (copyTimer) clearTimeout(copyTimer);
    if (scrollFadeRaf !== undefined && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(scrollFadeRaf);
      scrollFadeRaf = undefined;
    }
  });

  async function handleCopy(kind: 'csv' | 'md') {
    const payload = kind === 'csv' ? serializeTableToCsv(props.headers, props.rows) : props.raw.trim();
    try {
      await navigator.clipboard.writeText(payload);
      setCopiedKind(kind);
      if (copyTimer) clearTimeout(copyTimer);
      copyTimer = setTimeout(() => setCopiedKind(null), 1500);
    } catch {
      // Clipboard write may fail if window loses focus.
    }
  }

  const renderSemanticTable = (stickyHeader: boolean) => (
    <table
      class={['md-table', { 'is-sticky-head': stickyHeader }]}
      style={{ 'min-width': `${layout().minTableWidth}px` }}
      onClick={props.onProseClick}
      onKeyDown={props.onProseKeyDown}
    >
      <colgroup>
        <For each={layout().columns}>
          {(col) => <col style={{ 'min-width': `${col.minWidth}px`, width: `${col.minWidth}px` }} />}
        </For>
      </colgroup>
      <thead>
        <tr>
          <For each={props.headers}>
            {(header, idx) => (
              <th
                class={{ 'is-nowrap-head': layout().columns[idx()]?.nowrapHeader }}
                style={props.align[idx()] ? { 'text-align': props.align[idx()]! } : undefined}
                innerHTML={props.renderCellHtml(header)}
              />
            )}
          </For>
        </tr>
      </thead>
      <tbody>
        <For each={props.rows}>
          {(row, rIdx) => (
            <tr
              class={{
                'is-stream-row-entering': Boolean(props.isStreamingTail && !reducedMotion && rIdx() >= initialRowCount),
              }}
            >
              <For each={props.headers}>
                {(_, cIdx) => (
                  <td
                    style={props.align[cIdx()] ? { 'text-align': props.align[cIdx()]! } : undefined}
                    innerHTML={props.renderCellHtml(row[cIdx()] ?? '')}
                  />
                )}
              </For>
            </tr>
          )}
        </For>
      </tbody>
    </table>
  );

  return (
    <div
      class={['md-table-card', { 'is-stream-entering': entering() }]}
      onAnimationEnd={(e) => {
        if (e.target === e.currentTarget && e.animationName === 'thStreamBlockIn') setEntering(false);
      }}
    >
      <div class="md-table-head">
        <span class="md-table-meta">
          {t('desktop.execution.tableSummary', {
            rows: props.rows.length,
            cols: props.headers.length,
          })}
          <Show when={props.isStreamingTail}>
            <span class="th-stream-tail-dot is-header-dot" aria-hidden="true" />
          </Show>
        </span>
        <div class="md-table-actions">
          <button type="button" class="md-code-copy" onClick={() => void handleCopy('csv')}>
            <Icon name={copiedKind() === 'csv' ? 'check' : 'copy'} />
            <span>{copiedKind() === 'csv' ? t('common.action.copied') : t('desktop.execution.copyCsv')}</span>
          </button>
          <button type="button" class="md-code-copy" onClick={() => void handleCopy('md')}>
            <Icon name={copiedKind() === 'md' ? 'check' : 'copy'} />
            <span>{copiedKind() === 'md' ? t('common.action.copied') : t('desktop.execution.copyMarkdown')}</span>
          </button>
          <IconButton icon="expand" label={t('desktop.execution.expandTable')} onClick={() => setExpanded(true)} />
        </div>
      </div>

      <div
        class={[
          'md-table-scroll-shell',
          {
            'has-fade-left': fadeLeft(),
            'has-fade-right': fadeRight(),
          },
        ]}
      >
        <div ref={scrollEl} class="md-table-wrap" onScroll={scheduleScrollFadeUpdate}>
          {renderSemanticTable(false)}
        </div>
      </div>

      <Show when={expanded()}>
        <Modal
          title={t('desktop.execution.tableModalTitle', {
            rows: props.rows.length,
            cols: props.headers.length,
          })}
          class="modal-table-fullscreen"
          onClose={() => setExpanded(false)}
        >
          <div class="md-table-modal-bar">
            <button type="button" class="md-code-copy" onClick={() => void handleCopy('csv')}>
              <Icon name={copiedKind() === 'csv' ? 'check' : 'copy'} />
              <span>{copiedKind() === 'csv' ? t('common.action.copied') : t('desktop.execution.copyCsv')}</span>
            </button>
            <button type="button" class="md-code-copy" onClick={() => void handleCopy('md')}>
              <Icon name={copiedKind() === 'md' ? 'check' : 'copy'} />
              <span>{copiedKind() === 'md' ? t('common.action.copied') : t('desktop.execution.copyMarkdown')}</span>
            </button>
          </div>
          <div class="md-table-modal-scroll">{renderSemanticTable(true)}</div>
        </Modal>
      </Show>
    </div>
  );
}
