import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { createEffect, createMemo, createSignal, For, onCleanup, Show, untrack } from 'solid-js';
import { invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { SelectMenu } from '../../ui/SelectMenu';

export interface ProjectPdfOutlineItem {
  title: string;
  page: number;
  children?: ProjectPdfOutlineItem[];
}

export interface ProjectPdfReaderProps {
  projectId: string;
  relPath: string;
  fileName: string;
  canWrite: boolean;
  targetPage?: number;
  targetPageSeq?: number;
  onPageChange?: (page: number, totalPages: number) => void;
  onAskLeadBot?: (params: { page: number; quote: string }) => void;
  onClipToNotes?: (params: { page: number; quote: string }) => void;
  onExtractTable?: (page: number) => void;
}

type ZoomOption = 'fit' | 0.75 | 1 | 1.25 | 1.5 | 2;

const ZOOM_OPTIONS: readonly ZoomOption[] = ['fit', 0.75, 1, 1.25, 1.5, 2];
const RENDER_WINDOW_RADIUS = 2;

interface PdfjsViewport {
  width: number;
  height: number;
  scale: number;
}

interface PdfjsPageProxy {
  getViewport(params: { scale: number }): PdfjsViewport;
  render(params: { canvasContext: CanvasRenderingContext2D; viewport: PdfjsViewport }): {
    promise: Promise<void>;
    cancel?(): void;
  };
  getTextContent(): Promise<{ items: Array<{ str?: string }> }>;
  cleanup?(): void;
}

interface PdfjsDocProxy {
  numPages: number;
  getPage(pageNum: number): Promise<PdfjsPageProxy>;
  getOutline(): Promise<Array<{ title?: string; dest?: string | unknown[] | null; items?: unknown[] }> | null>;
  getDestination(id: string): Promise<unknown[] | null>;
  getPageIndex(ref: unknown): Promise<number>;
  cleanup?(): Promise<void> | void;
}

interface PdfjsRuntimeModule {
  GlobalWorkerOptions?: { workerSrc?: string };
  getDocument(params: Record<string, unknown>): {
    promise: Promise<PdfjsDocProxy>;
    destroy?(): Promise<void> | void;
  };
  TextLayer?: new (params: {
    textContentSource: unknown;
    container: HTMLElement;
    viewport: PdfjsViewport;
  }) => {
    render(): Promise<void>;
    cancel?(): void;
  };
}

function isJsdomEnvironment(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return true;
  return /jsdom/i.test(navigator.userAgent);
}

let pdfjsPromise: Promise<PdfjsRuntimeModule> | null = null;

async function loadPdfjsBrowserRuntime(): Promise<PdfjsRuntimeModule> {
  if (!pdfjsPromise) {
    pdfjsPromise = import('pdfjs-dist').then((mod) => {
      const runtime = mod as unknown as PdfjsRuntimeModule;
      if (runtime.GlobalWorkerOptions && pdfWorkerUrl) {
        runtime.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
      }
      return runtime;
    });
  }
  return pdfjsPromise;
}

function resolveLocalPdfjsDirUrl(subDir: 'cmaps' | 'standard_fonts'): string | undefined {
  if (typeof window === 'undefined' || !window.location?.href) return undefined;
  try {
    return new URL(`./pdfjs/${subDir}/`, window.location.href).href;
  } catch {
    return undefined;
  }
}

interface SelectionPopoverState {
  quote: string;
  page: number;
  left: number;
  top: number;
}

function PdfPageCanvas(props: {
  pageNumber: number;
  doc: PdfjsDocProxy;
  scale: number;
  active: boolean;
  defaultWidth: number;
  defaultHeight: number;
  pulsing: boolean;
  onMountEl: (page: number, el: HTMLDivElement | undefined) => void;
}) {
  let canvasEl: HTMLCanvasElement | undefined;
  let textLayerEl: HTMLDivElement | undefined;
  const [dims, setDims] = createSignal<{ width: number; height: number }>({
    width: untrack(() => props.defaultWidth),
    height: untrack(() => props.defaultHeight),
  });

  createEffect(
    () => ({
      doc: props.doc,
      pageNum: props.pageNumber,
      scale: props.scale,
      active: props.active,
    }),
    ({ doc, pageNum, scale, active }) => {
      if (!active) return;
      let cancelled = false;
      let renderTask: { promise: Promise<void>; cancel?(): void } | undefined;
      let textLayerInstance: { render(): Promise<void>; cancel?(): void } | undefined;

      void (async () => {
        try {
          const pdfjs = await loadPdfjsBrowserRuntime();
          const page = await doc.getPage(pageNum);
          if (cancelled) return;
          const viewport = page.getViewport({ scale });
          const cssW = Math.max(120, Math.round(viewport.width));
          const cssH = Math.max(160, Math.round(viewport.height));
          setDims({ width: cssW, height: cssH });

          const canvas = canvasEl;
          if (!canvas) return;
          const dpr = Math.min(window.devicePixelRatio || 1, 2);
          canvas.width = Math.max(1, Math.round(cssW * dpr));
          canvas.height = Math.max(1, Math.round(cssH * dpr));
          canvas.style.width = `${cssW}px`;
          canvas.style.height = `${cssH}px`;

          const ctx = canvas.getContext('2d');
          if (!ctx) return;
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          ctx.clearRect(0, 0, cssW, cssH);

          renderTask = page.render({ canvasContext: ctx, viewport });
          await renderTask.promise;
          if (cancelled) return;

          if (textLayerEl && pdfjs.TextLayer) {
            textLayerEl.innerHTML = '';
            textLayerEl.style.setProperty('--scale-factor', String(viewport.scale));
            const textContent = await page.getTextContent();
            if (cancelled) return;
            textLayerInstance = new pdfjs.TextLayer({
              textContentSource: textContent,
              container: textLayerEl,
              viewport,
            });
            await textLayerInstance.render();
          }
        } catch {
          // Ignore cancelled renders on rapid scroll/zoom.
        }
      })();

      return () => {
        cancelled = true;
        try {
          renderTask?.cancel?.();
        } catch {
          // Ignore cancel error.
        }
        try {
          textLayerInstance?.cancel?.();
        } catch {
          // Ignore cancel error.
        }
      };
    },
  );

  return (
    <div
      ref={(el) => props.onMountEl(props.pageNumber, el)}
      class={['project-pdf-page', { 'is-pulsing': props.pulsing }]}
      data-page={props.pageNumber}
      style={{ width: `${dims().width}px`, height: `${dims().height}px` }}
    >
      <Show when={props.active} fallback={<div class="project-pdf-page-placeholder">{`p.${props.pageNumber}`}</div>}>
        <canvas ref={canvasEl} class="project-pdf-canvas" />
        <div ref={textLayerEl} class="project-pdf-text-layer" />
      </Show>
      <span class={['project-pdf-page-badge', { 'is-pulsing': props.pulsing }]}>{props.pageNumber}</span>
    </div>
  );
}

function OutlineList(props: {
  items: readonly ProjectPdfOutlineItem[];
  depth?: number;
  onJump: (page: number) => void;
}) {
  const depth = () => props.depth ?? 0;
  return (
    <ul class="project-pdf-outline-list" style={{ 'padding-left': depth() > 0 ? '12px' : '0' }}>
      <For each={props.items}>
        {(item) => (
          <li>
            <button type="button" class="project-pdf-outline-item" onClick={() => props.onJump(item.page)}>
              <span class="project-pdf-outline-title">{item.title}</span>
              <span class="project-pdf-outline-page">{item.page}</span>
            </button>
            <Show when={item.children && item.children.length > 0}>
              <OutlineList items={item.children!} depth={depth() + 1} onJump={props.onJump} />
            </Show>
          </li>
        )}
      </For>
    </ul>
  );
}

/**
 * Interactive PDF.js deep reader for Desktop Projects:
 * - Zero-CDN local worker, CMaps, and Standard Fonts;
 * - Streams via `previewProtocol.registerProjectFile` (local HTTP Range / remote E2EE chunked download);
 * - Lazy ±2 page Canvas + selectable TextLayer rendering;
 * - Page jump input, zoom presets, outline drawer, in-PDF find (`⌘F`), Vision Table Extraction,
 *   and L3 text-selection floating micro-bar (`Ask Lead BOT` / `Clip to notes`).
 */
export function ProjectPdfReader(props: ProjectPdfReaderProps) {
  const { t } = usePreferences();
  const [loading, setLoading] = createSignal(true);
  const [error, setError] = createSignal<string>();
  const [pdfDoc, setPdfDoc] = createSignal<PdfjsDocProxy>();
  const [totalPages, setTotalPages] = createSignal(0);
  const [currentPage, setCurrentPage] = createSignal(1);
  const [pageInput, setPageInput] = createSignal('1');
  const [zoom, setZoom] = createSignal<ZoomOption>('fit');
  const [containerWidth, setContainerWidth] = createSignal(640);
  const [basePageSize, setBasePageSize] = createSignal<{ width: number; height: number }>({
    width: 612,
    height: 792,
  });
  const [outlineOpen, setOutlineOpen] = createSignal(false);
  const [outline, setOutline] = createSignal<ProjectPdfOutlineItem[]>([]);
  const [findOpen, setFindOpen] = createSignal(false);
  const [findQuery, setFindQuery] = createSignal('');
  const [findMatches, setFindMatches] = createSignal<number[]>([]);
  const [findMatchIdx, setFindMatchIdx] = createSignal(0);
  const [pulsingPage, setPulsingPage] = createSignal<number>();
  const [selectionPopover, setSelectionPopover] = createSignal<SelectionPopoverState>();

  let rootEl: HTMLDivElement | undefined;
  let scrollEl: HTMLDivElement | undefined;
  const pageEls = new Map<number, HTMLDivElement>();
  const pageTextCache = new Map<number, string>();
  let pulseTimer: ReturnType<typeof setTimeout> | undefined;
  let lastHandledJumpSeq = 0;

  onCleanup(() => {
    if (pulseTimer) clearTimeout(pulseTimer);
  });

  const effectiveScale = createMemo(() => {
    const z = zoom();
    if (typeof z === 'number') return z;
    const available = Math.max(260, containerWidth() - 40);
    const fit = available / Math.max(1, basePageSize().width);
    return Math.max(0.5, Math.min(2.2, Number(fit.toFixed(3))));
  });

  const defaultDims = createMemo(() => ({
    width: Math.round(basePageSize().width * effectiveScale()),
    height: Math.round(basePageSize().height * effectiveScale()),
  }));

  const pageNumbers = createMemo(() => Array.from({ length: totalPages() }, (_, idx) => idx + 1));

  function updateCurrentPage(page: number) {
    const clamped = Math.max(1, Math.min(Math.max(1, totalPages()), Math.floor(page)));
    setCurrentPage(clamped);
    setPageInput(String(clamped));
    props.onPageChange?.(clamped, totalPages());
  }

  function jumpToPage(page: number, withPulse = false) {
    const max = Math.max(1, totalPages());
    const clamped = Math.max(1, Math.min(max, Math.floor(page)));
    updateCurrentPage(clamped);
    const el = pageEls.get(clamped);
    if (el && typeof el.scrollIntoView === 'function') {
      const reducedMotion =
        typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      el.scrollIntoView({ behavior: reducedMotion ? 'auto' : 'smooth', block: 'start' });
    }
    if (withPulse) {
      if (pulseTimer) clearTimeout(pulseTimer);
      setPulsingPage(clamped);
      pulseTimer = setTimeout(() => {
        pulseTimer = undefined;
        setPulsingPage(undefined);
      }, 260);
    }
  }

  // Track viewport width for "Fit width" zoom.
  createEffect(
    () => scrollEl,
    (el) => {
      if (!el || typeof ResizeObserver === 'undefined') return;
      const update = () => {
        const w = el.clientWidth;
        if (w > 120) setContainerWidth(w);
      };
      update();
      const ro = new ResizeObserver(update);
      ro.observe(el);
      return () => ro.disconnect();
    },
  );

  // Track current visible page on scroll.
  function handleScroll() {
    if (!scrollEl || totalPages() <= 1) return;
    setSelectionPopover(undefined);
    const containerRect = scrollEl.getBoundingClientRect();
    const targetY = containerRect.top + containerRect.height * 0.25;
    let bestPage = currentPage();
    let bestDist = Number.POSITIVE_INFINITY;
    for (const [pageNum, el] of pageEls) {
      const rect = el.getBoundingClientRect();
      const dist = Math.abs(rect.top - targetY);
      if (dist < bestDist) {
        bestDist = dist;
        bestPage = pageNum;
      }
    }
    if (bestPage !== currentPage()) {
      updateCurrentPage(bestPage);
    }
  }

  // Load PDF binary over `previewProtocol.registerProjectFile` and metadata via `projects.files.pdfInfo`.
  createEffect(
    () => ({ projectId: props.projectId, relPath: props.relPath }),
    ({ projectId, relPath }) => {
      let disposed = false;
      let activeTask: { promise: Promise<PdfjsDocProxy>; destroy?(): Promise<void> | void } | undefined;
      let activeDoc: PdfjsDocProxy | undefined;

      setLoading(true);
      setError(undefined);
      setPdfDoc(undefined);
      setTotalPages(0);
      setCurrentPage(1);
      setPageInput('1');
      setOutline([]);
      setFindMatches([]);
      setSelectionPopover(undefined);
      pageEls.clear();
      pageTextCache.clear();
      lastHandledJumpSeq = 0;

      // Always fetch sidecar TOC/pageCount metadata asynchronously (works in jsdom tests too).
      void invoke<{ pageCount?: number; outline?: ProjectPdfOutlineItem[] }>('projects.files.pdfInfo', {
        projectId,
        relPath,
      })
        .then((info) => {
          if (disposed || !info) return;
          if (Array.isArray(info.outline) && info.outline.length > 0) {
            setOutline(info.outline);
          }
          if (typeof info.pageCount === 'number' && info.pageCount > 0 && totalPages() === 0) {
            setTotalPages(info.pageCount);
          }
        })
        .catch(() => {
          // Non-fatal: PDF.js itself also reads page count and outline.
        });

      if (isJsdomEnvironment()) {
        setLoading(false);
        return () => {
          disposed = true;
        };
      }

      void (async () => {
        try {
          const reg = await invoke<{ url: string }>('previewProtocol.registerProjectFile', {
            projectId,
            relPath,
          });
          if (disposed) return;
          const pdfjs = await loadPdfjsBrowserRuntime();
          if (disposed) return;

          const cMapUrl = resolveLocalPdfjsDirUrl('cmaps');
          const standardFontDataUrl = resolveLocalPdfjsDirUrl('standard_fonts');
          activeTask = pdfjs.getDocument({
            url: reg.url,
            rangeChunkSize: 256 * 1024,
            isEvalSupported: false,
            useSystemFonts: true,
            ...(cMapUrl ? { cMapUrl, cMapPacked: true } : {}),
            ...(standardFontDataUrl ? { standardFontDataUrl } : {}),
          });
          activeDoc = await activeTask.promise;
          if (disposed) {
            await activeDoc.cleanup?.();
            await activeTask.destroy?.();
            return;
          }

          const firstPage = await activeDoc.getPage(1);
          if (disposed) return;
          const vp = firstPage.getViewport({ scale: 1 });
          setBasePageSize({ width: vp.width, height: vp.height });
          setTotalPages(activeDoc.numPages);
          setPdfDoc(activeDoc);
          setLoading(false);

          const initialSeq = untrack(() => props.targetPageSeq ?? 0);
          const initialTarget = untrack(() => props.targetPage);
          if (initialSeq > 0 && initialSeq !== lastHandledJumpSeq && initialTarget && initialTarget >= 1) {
            // Leave pending programmatic jump to the `targetPageSeq` effect so `onPageChange(1)`
            // does not overwrite `props.targetPage` before the jump executes.
          } else if (initialSeq === 0 && initialTarget && initialTarget > 1) {
            queueMicrotask(() => jumpToPage(initialTarget, true));
          } else {
            props.onPageChange?.(1, activeDoc.numPages);
          }
        } catch (err) {
          if (disposed) return;
          setError(err instanceof Error ? err.message : t('desktop.projects.pdfLoadError'));
          setLoading(false);
        }
      })();

      return () => {
        disposed = true;
        void activeDoc?.cleanup?.();
        void activeTask?.destroy?.();
      };
    },
  );

  // React ONLY to explicit programmatic jumps (`targetPageSeq`), never scroll-driven `targetPage` feedback.
  createEffect(
    () => ({
      seq: props.targetPageSeq ?? 0,
      ready: isJsdomEnvironment() ? totalPages() > 0 : Boolean(pdfDoc()) && totalPages() > 0,
    }),
    ({ seq, ready }) => {
      if (!ready || seq <= 0 || seq === lastHandledJumpSeq) return;
      const target = untrack(() => props.targetPage);
      if (!target || target < 1) return;
      lastHandledJumpSeq = seq;
      jumpToPage(target, true);
    },
  );

  // In-PDF search (`⌘F` / `Ctrl+F`) across pages.
  createEffect(
    () => ({ query: findQuery().trim().toLowerCase(), doc: pdfDoc() }),
    ({ query, doc }) => {
      if (!query || !doc) {
        setFindMatches([]);
        setFindMatchIdx(0);
        return;
      }
      let cancelled = false;
      void (async () => {
        const matchedPages: number[] = [];
        const maxScan = Math.min(doc.numPages, 300);
        for (let p = 1; p <= maxScan; p += 1) {
          if (cancelled) return;
          let text = pageTextCache.get(p);
          if (text === undefined) {
            try {
              const page = await doc.getPage(p);
              const content = await page.getTextContent();
              text = content.items
                .map((it) => it.str ?? '')
                .join(' ')
                .toLowerCase();
              pageTextCache.set(p, text);
            } catch {
              text = '';
            }
          }
          if (text.includes(query)) matchedPages.push(p);
        }
        if (cancelled) return;
        setFindMatches(matchedPages);
        setFindMatchIdx(0);
        if (matchedPages.length > 0) {
          jumpToPage(matchedPages[0]!, true);
        }
      })();
      return () => {
        cancelled = true;
      };
    },
  );

  function stepFindMatch(delta: number) {
    const matches = findMatches();
    if (matches.length === 0) return;
    const next = (findMatchIdx() + delta + matches.length) % matches.length;
    setFindMatchIdx(next);
    jumpToPage(matches[next]!, true);
  }

  function handleKeyDown(e: KeyboardEvent) {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      e.stopPropagation();
      setFindOpen(true);
    } else if (e.key === 'Escape' && findOpen()) {
      setFindOpen(false);
      setFindQuery('');
    }
  }

  function handleSelectionChange() {
    if (!rootEl || typeof window === 'undefined') return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) {
      setSelectionPopover(undefined);
      return;
    }
    const quote = sel.toString().replace(/\s+/g, ' ').trim();
    if (!quote || quote.length < 2) {
      setSelectionPopover(undefined);
      return;
    }
    const anchorNode = sel.anchorNode;
    const anchorEl = anchorNode instanceof HTMLElement ? anchorNode : anchorNode?.parentElement;
    const pageEl = anchorEl?.closest<HTMLElement>('.project-pdf-page[data-page]');
    if (!pageEl || !rootEl.contains(pageEl)) {
      setSelectionPopover(undefined);
      return;
    }
    const pageNum = Number.parseInt(pageEl.dataset.page ?? '1', 10) || currentPage();
    const range = sel.getRangeAt(0);
    const rect = range.getBoundingClientRect();
    const rootRect = rootEl.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return;

    const left = Math.max(84, Math.min(rootRect.width - 84, rect.left - rootRect.left + rect.width / 2));
    const top = Math.max(46, rect.top - rootRect.top - 10);
    setSelectionPopover({ quote: quote.slice(0, 1200), page: pageNum, left, top });
  }

  function clearBrowserSelection() {
    setSelectionPopover(undefined);
    try {
      window.getSelection()?.removeAllRanges();
    } catch {
      // Ignore selection clear errors.
    }
  }

  return (
    <div ref={rootEl} class="project-pdf-reader" tabindex={-1} onKeyDown={handleKeyDown}>
      <div class="project-pdf-toolbar">
        <div class="project-pdf-toolbar-group">
          <button
            type="button"
            class={['project-ghost-btn', { 'is-active': outlineOpen() }]}
            title={t('desktop.projects.pdfOutline')}
            onClick={() => setOutlineOpen((v) => !v)}
          >
            <Icon name="list" size="xs" />
            <span>{t('desktop.projects.pdfOutline')}</span>
          </button>

          <div class="project-pdf-page-controls">
            <button
              type="button"
              class="icon-button"
              disabled={currentPage() <= 1}
              title={t('desktop.projects.pdfPrevPage')}
              onClick={() => jumpToPage(currentPage() - 1)}
            >
              <Icon name="up" size="xs" />
            </button>
            <form
              class="project-pdf-page-form"
              onSubmit={(e) => {
                e.preventDefault();
                const parsed = Number.parseInt(pageInput(), 10);
                if (Number.isInteger(parsed) && parsed >= 1) {
                  jumpToPage(parsed, true);
                } else {
                  setPageInput(String(currentPage()));
                }
              }}
            >
              <input
                type="text"
                inputmode="numeric"
                class="project-pdf-page-input"
                aria-label={t('desktop.projects.pdfPageJump')}
                value={pageInput()}
                onInput={(e) => setPageInput(e.currentTarget.value)}
                onBlur={() => setPageInput(String(currentPage()))}
              />
              <span class="project-pdf-page-total">/ {totalPages() || '—'}</span>
            </form>
            <button
              type="button"
              class="icon-button"
              disabled={totalPages() > 0 && currentPage() >= totalPages()}
              title={t('desktop.projects.pdfNextPage')}
              onClick={() => jumpToPage(currentPage() + 1)}
            >
              <Icon name="down" size="xs" />
            </button>
          </div>
        </div>

        <div class="project-pdf-toolbar-group">
          <SelectMenu
            variant="compact"
            ariaLabel="Zoom"
            value={String(zoom())}
            options={ZOOM_OPTIONS.map((opt) => ({
              value: String(opt),
              label: opt === 'fit' ? t('desktop.projects.pdfFitWidth') : `${Math.round(opt * 100)}%`,
            }))}
            onChange={(raw) => setZoom(raw === 'fit' ? 'fit' : (Number(raw) as ZoomOption))}
          />

          <button
            type="button"
            class={['icon-button', { 'is-active': findOpen() }]}
            title={t('desktop.projects.pdfFindPlaceholder')}
            onClick={() => setFindOpen((v) => !v)}
          >
            <Icon name="search" size="xs" />
          </button>

          <Show when={props.onExtractTable}>
            <button type="button" class="project-ghost-btn" onClick={() => props.onExtractTable?.(currentPage())}>
              <Icon name="sparkles" size="xs" />
              <span>{t('desktop.projects.pdfExtractTable')}</span>
            </button>
          </Show>
        </div>
      </div>

      <Show when={findOpen()}>
        <div class="project-pdf-find-bar">
          <Icon name="search" size="xs" />
          <input
            type="text"
            class="project-pdf-find-input"
            placeholder={t('desktop.projects.pdfFindPlaceholder')}
            value={findQuery()}
            onInput={(e) => setFindQuery(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                stepFindMatch(e.shiftKey ? -1 : 1);
              }
            }}
          />
          <Show when={findQuery().trim().length > 0}>
            <span class="project-pdf-find-count">
              {findMatches().length > 0
                ? `${findMatchIdx() + 1} / ${findMatches().length}`
                : t('desktop.projects.pdfFindNoMatches')}
            </span>
          </Show>
          <Show when={findMatches().length > 1}>
            <button type="button" class="icon-button" onClick={() => stepFindMatch(-1)}>
              <Icon name="up" size="xs" />
            </button>
            <button type="button" class="icon-button" onClick={() => stepFindMatch(1)}>
              <Icon name="down" size="xs" />
            </button>
          </Show>
          <button
            type="button"
            class="icon-button"
            onClick={() => {
              setFindOpen(false);
              setFindQuery('');
            }}
          >
            <Icon name="close" size="xs" />
          </button>
        </div>
      </Show>

      <div class="project-pdf-body">
        <Show when={outlineOpen()}>
          <aside class="project-pdf-outline-drawer">
            <Show
              when={outline().length > 0}
              fallback={<p class="sidebar-empty">{t('desktop.projects.pdfNoOutline')}</p>}
            >
              <OutlineList
                items={outline()}
                onJump={(pg) => {
                  jumpToPage(pg, true);
                }}
              />
            </Show>
          </aside>
        </Show>

        <div
          ref={scrollEl}
          class="project-pdf-scroll"
          onScroll={handleScroll}
          onMouseUp={handleSelectionChange}
          onKeyUp={handleSelectionChange}
        >
          <Show when={loading()}>
            <div class="project-pdf-state">{t('desktop.projects.pdfLoading')}</div>
          </Show>

          <Show when={!loading() && error()}>
            {(err) => (
              <div class="project-pdf-state is-error">
                <Icon name="alertCircle" size="md" />
                <span>{err()}</span>
              </div>
            )}
          </Show>

          <Show when={!loading() && !error() && pdfDoc()}>
            {(doc) => (
              <div class="project-pdf-pages">
                <For each={pageNumbers()}>
                  {(pageNum) => (
                    <PdfPageCanvas
                      pageNumber={pageNum}
                      doc={doc()}
                      scale={effectiveScale()}
                      active={Math.abs(pageNum - currentPage()) <= RENDER_WINDOW_RADIUS}
                      defaultWidth={defaultDims().width}
                      defaultHeight={defaultDims().height}
                      pulsing={pulsingPage() === pageNum}
                      onMountEl={(pg, el) => {
                        if (el) pageEls.set(pg, el);
                        else pageEls.delete(pg);
                      }}
                    />
                  )}
                </For>
              </div>
            )}
          </Show>

          <Show when={!loading() && !error() && !pdfDoc() && isJsdomEnvironment()}>
            <div class="project-pdf-state">
              <Icon name="filePdf" size="md" />
              <span>{props.fileName}</span>
            </div>
          </Show>
        </div>
      </div>

      <Show when={selectionPopover()}>
        {(pop) => (
          <div
            class="project-pdf-selection-bar"
            role="toolbar"
            style={{ left: `${pop().left}px`, top: `${pop().top}px` }}
          >
            <Show when={props.onAskLeadBot}>
              <button
                type="button"
                class="project-pdf-selection-btn"
                onClick={() => {
                  const cur = pop();
                  clearBrowserSelection();
                  props.onAskLeadBot?.({ page: cur.page, quote: cur.quote });
                }}
              >
                <Icon name="chat" size="xs" />
                <span>{t('desktop.projects.pdfAskLeadBot')}</span>
              </button>
            </Show>
            <Show when={props.canWrite && props.onClipToNotes}>
              <button
                type="button"
                class="project-pdf-selection-btn"
                onClick={() => {
                  const cur = pop();
                  clearBrowserSelection();
                  props.onClipToNotes?.({ page: cur.page, quote: cur.quote });
                }}
              >
                <Icon name="edit" size="xs" />
                <span>{t('desktop.projects.pdfClipToNotes')}</span>
              </button>
            </Show>
          </div>
        )}
      </Show>
    </div>
  );
}
