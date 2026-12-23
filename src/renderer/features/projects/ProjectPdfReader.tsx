import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { createEffect, createMemo, createSignal, For, onCleanup, Show, untrack } from 'solid-js';
import type { ProjectPdfHighlightRect } from '../../../shared/projects';
import { invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { SelectMenu } from '../../ui/SelectMenu';
import { toast } from '../../ui/toast';
import {
  extractNormalizedSelectionRects,
  ProjectPdfAnnotationsPanel,
  ProjectPdfColorSwatches,
  useProjectPdfAnnotations,
} from './ProjectPdfAnnotationsPanel';
import {
  OutlineList,
  PdfPageCanvas,
  type PdfjsDocProxy,
  type PdfjsRuntimeModule,
  type ProjectPdfOutlineItem,
} from './ProjectPdfPageCanvas';

export type { ProjectPdfOutlineItem };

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
  onAnnotationsMutated?: () => void;
}

type ZoomOption = 'fit' | 0.5 | 0.75 | 1 | 1.25 | 1.5 | 2;

const ZOOM_OPTIONS: readonly ZoomOption[] = ['fit', 0.5, 0.75, 1, 1.25, 1.5, 2];
const NUMERIC_ZOOM_STEPS: readonly Exclude<ZoomOption, 'fit'>[] = [0.5, 0.75, 1, 1.25, 1.5, 2];
const RENDER_WINDOW_RADIUS = 2;

const CJK_CHAR_CLASS = '\\u3000-\\u303f\\u3040-\\u30ff\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff\\uff00-\\uffef';
const CJK_INTER_SPACE_RE = new RegExp(`([${CJK_CHAR_CLASS}])[ \\t]+([${CJK_CHAR_CLASS}])`, 'g');

/**
 * Normalizes raw browser PDF text-layer selection:
 * collapses newlines/tabs into single spaces and removes stray line-wrap spaces
 * strictly between adjacent CJK characters without disturbing Latin/numeric spacing.
 */
export function normalizePdfSelectionText(raw: string): string {
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  return collapsed.replace(CJK_INTER_SPACE_RE, '$1$2').replace(CJK_INTER_SPACE_RE, '$1$2');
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
  rects: ProjectPdfHighlightRect[];
  left: number;
  top: number;
  placement: 'above' | 'below';
}

/**
 * Interactive PDF.js deep reader for Desktop Projects:
 * - Zero-CDN local worker, CMaps, and Standard Fonts;
 * - Streams via `previewProtocol.registerProjectFile` (local HTTP Range / remote E2EE chunked download);
 * - Lazy ±2 page Canvas + pixel-accurate PDF.js 6.x TextLayer rendering;
 * - Page jump input, Fit-width & +/- zoom controls, outline drawer, in-PDF find (`⌘F`) with span highlights,
 *   Vision Table Extraction, and L3 text-selection floating micro-bar (`Copy` / `Clip to notes` / `Ask Lead BOT`).
 */
export function ProjectPdfReader(props: ProjectPdfReaderProps) {
  const { t, language } = usePreferences();
  const [loading, setLoading] = createSignal(true);
  const [error, setError] = createSignal<string>();
  const [pdfDoc, setPdfDoc] = createSignal<PdfjsDocProxy>();
  const [totalPages, setTotalPages] = createSignal(0);
  const [currentPage, setCurrentPage] = createSignal(1);
  const [pageInput, setPageInput] = createSignal('1');
  const [zoom, setZoom] = createSignal<ZoomOption>('fit');
  const [containerWidth, setContainerWidth] = createSignal(720);
  const [basePageSize, setBasePageSize] = createSignal<{ width: number; height: number }>({
    width: 612,
    height: 792,
  });
  const [outlineOpen, setOutlineOpen] = createSignal(false);
  const [drawerTab, setDrawerTab] = createSignal<'outline' | 'annotations'>('outline');
  const [outline, setOutline] = createSignal<ProjectPdfOutlineItem[]>([]);
  const pdfAnn = useProjectPdfAnnotations({
    projectId: () => props.projectId,
    relPath: () => props.relPath,
    onMutated: () => props.onAnnotationsMutated?.(),
  });
  const [lowTextPages, setLowTextPages] = createSignal<number[]>([]);
  const [isScannedSuspected, setIsScannedSuspected] = createSignal(false);
  const [ocrProgress, setOcrProgress] = createSignal<{ done: number; total: number }>();
  const [findOpen, setFindOpen] = createSignal(false);
  const [findQuery, setFindQuery] = createSignal('');
  const [findMatches, setFindMatches] = createSignal<number[]>([]);
  const [findMatchIdx, setFindMatchIdx] = createSignal(0);
  const [pulsingPage, setPulsingPage] = createSignal<number>();
  const [selectionPopover, setSelectionPopover] = createSignal<SelectionPopoverState>();

  const [rootEl, setRootEl] = createSignal<HTMLDivElement>();
  const [scrollEl, setScrollEl] = createSignal<HTMLDivElement>();
  const [findInputEl, setFindInputEl] = createSignal<HTMLInputElement>();
  const pageEls = new Map<number, HTMLDivElement>();
  const pageTextCache = new Map<number, string>();
  let pulseTimer: ReturnType<typeof setTimeout> | undefined;
  let lastHandledJumpSeq = 0;
  let ocrCancelRequested = false;

  onCleanup(() => {
    ocrCancelRequested = true;
    if (pulseTimer) clearTimeout(pulseTimer);
  });

  const effectiveScale = createMemo(() => {
    const z = zoom();
    if (typeof z === 'number') return z;
    // scrollEl.clientWidth already excludes vertical scrollbar; subtract horizontal padding (28px) + page borders (4px).
    const available = Math.max(160, containerWidth() - 32);
    const fit = available / Math.max(1, basePageSize().width);
    return Math.max(0.2, Math.min(2.2, Number(fit.toFixed(3))));
  });

  const pageNumbers = createMemo(() => Array.from({ length: totalPages() }, (_, idx) => idx + 1));

  function stepZoom(delta: -1 | 1) {
    const cur = effectiveScale();
    if (delta > 0) {
      const next = NUMERIC_ZOOM_STEPS.find((s) => s > cur + 0.03);
      setZoom(next ?? NUMERIC_ZOOM_STEPS[NUMERIC_ZOOM_STEPS.length - 1]!);
    } else {
      const prev = [...NUMERIC_ZOOM_STEPS].reverse().find((s) => s < cur - 0.03);
      setZoom(prev ?? NUMERIC_ZOOM_STEPS[0]!);
    }
  }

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
    () => scrollEl(),
    (el) => {
      if (!el || typeof ResizeObserver === 'undefined') return;
      const update = () => {
        const w = el.clientWidth;
        if (w > 120) setContainerWidth(w);
      };
      update();
      const raf = requestAnimationFrame(update);
      const ro = new ResizeObserver(update);
      ro.observe(el);
      return () => {
        cancelAnimationFrame(raf);
        ro.disconnect();
      };
    },
  );

  // Dismiss floating selection micro-bar whenever browser selection collapses or leaves this reader.
  createEffect(
    () => rootEl(),
    (el) => {
      if (!el || typeof document === 'undefined') return;
      const onSelectionChange = () => {
        const sel = window.getSelection();
        if (!sel || sel.isCollapsed) {
          setSelectionPopover(undefined);
          return;
        }
        const anchorNode = sel.anchorNode;
        const anchorEl = anchorNode instanceof HTMLElement ? anchorNode : anchorNode?.parentElement;
        if (!anchorEl || !el.contains(anchorEl)) {
          setSelectionPopover(undefined);
        }
      };
      document.addEventListener('selectionchange', onSelectionChange);
      return () => document.removeEventListener('selectionchange', onSelectionChange);
    },
  );

  // Track current visible page on scroll.
  function handleScroll() {
    const scroller = scrollEl();
    if (!scroller || totalPages() <= 1) return;
    setSelectionPopover(undefined);
    const containerRect = scroller.getBoundingClientRect();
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
      setLowTextPages([]);
      setIsScannedSuspected(false);
      setOcrProgress(undefined);
      ocrCancelRequested = true;
      setFindMatches([]);
      setSelectionPopover(undefined);
      pageEls.clear();
      pageTextCache.clear();
      lastHandledJumpSeq = 0;

      // Always fetch sidecar TOC/pageCount metadata asynchronously (works in jsdom tests too).
      void invoke<{
        pageCount?: number;
        outline?: ProjectPdfOutlineItem[];
        lowTextPages?: number[];
        isScannedSuspected?: boolean;
      }>('projects.files.pdfInfo', {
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
          if (Array.isArray(info.lowTextPages)) {
            setLowTextPages(info.lowTextPages);
          }
          setIsScannedSuspected(info.isScannedSuspected === true);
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

  // Auto-focus find input whenever the find bar opens.
  createEffect(
    () => ({ open: findOpen(), input: findInputEl() }),
    ({ open, input }) => {
      if (open && input) {
        queueMicrotask(() => {
          input.focus();
          input.select();
        });
      }
    },
  );

  // In-PDF search (`⌘F` / `Ctrl+F`) across pages.
  createEffect(
    () => ({ query: normalizePdfSelectionText(findQuery()).toLowerCase(), doc: pdfDoc() }),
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
              text = normalizePdfSelectionText(content.items.map((it) => it.str ?? '').join(' ')).toLowerCase();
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
    } else if ((e.metaKey || e.ctrlKey) && (e.key === '=' || e.key === '+')) {
      e.preventDefault();
      stepZoom(1);
    } else if ((e.metaKey || e.ctrlKey) && e.key === '-') {
      e.preventDefault();
      stepZoom(-1);
    } else if ((e.metaKey || e.ctrlKey) && e.key === '0') {
      e.preventDefault();
      setZoom('fit');
    } else if (e.key === 'Escape' && findOpen()) {
      setFindOpen(false);
      setFindQuery('');
    }
  }

  function handleSelectionChange() {
    const root = rootEl();
    if (!root || typeof window === 'undefined') return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) {
      setSelectionPopover(undefined);
      return;
    }
    const quote = normalizePdfSelectionText(sel.toString());
    if (!quote || quote.length < 2) {
      setSelectionPopover(undefined);
      return;
    }
    const anchorNode = sel.anchorNode;
    const anchorEl = anchorNode instanceof HTMLElement ? anchorNode : anchorNode?.parentElement;
    const pageEl = anchorEl?.closest<HTMLElement>('.project-pdf-page[data-page]');
    if (!pageEl || !root.contains(pageEl)) {
      setSelectionPopover(undefined);
      return;
    }
    const pageNum = Number.parseInt(pageEl.dataset.page ?? '1', 10) || currentPage();
    const range = sel.getRangeAt(0);
    const rect = range.getBoundingClientRect();
    const rootRect = root.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return;

    const scrollTopOffset = Math.max(42, (scrollEl()?.getBoundingClientRect().top ?? rootRect.top + 42) - rootRect.top);
    const halfMargin = Math.min(188, Math.max(84, Math.floor(rootRect.width / 2) - 8));
    const rawCenter = rect.left - rootRect.left + rect.width / 2;
    const left = Math.max(halfMargin, Math.min(rootRect.width - halfMargin, rawCenter));
    const rects = extractNormalizedSelectionRects(range, pageEl);
    const spaceAbove = rect.top - rootRect.top - scrollTopOffset;
    if (spaceAbove < 46) {
      const top = Math.max(scrollTopOffset + 6, Math.min(rootRect.height - 48, rect.bottom - rootRect.top + 8));
      setSelectionPopover({ quote: quote.slice(0, 1200), page: pageNum, rects, left, top, placement: 'below' });
    } else {
      const top = Math.max(scrollTopOffset + 44, rect.top - rootRect.top - 8);
      setSelectionPopover({ quote: quote.slice(0, 1200), page: pageNum, rects, left, top, placement: 'above' });
    }
  }

  function clearBrowserSelection() {
    setSelectionPopover(undefined);
    try {
      window.getSelection()?.removeAllRanges();
    } catch {
      // Ignore selection clear errors.
    }
  }

  async function handleCopySelection(quote: string) {
    try {
      await navigator.clipboard.writeText(quote);
      toast.success(t('common.action.copied'));
    } catch {
      // Clipboard write unavailable in headless or restricted contexts.
    }
  }

  async function runScannedPdfOcr() {
    if (ocrProgress()) return;
    const targets =
      lowTextPages().length > 0
        ? [...lowTextPages()]
        : Array.from({ length: Math.max(0, totalPages()) }, (_, idx) => idx + 1);
    if (targets.length === 0) return;

    ocrCancelRequested = false;
    setOcrProgress({ done: 0, total: targets.length });
    let totalDone = 0;
    let totalFailed = 0;
    const CHUNK = 4;

    try {
      for (let i = 0; i < targets.length; i += CHUNK) {
        if (ocrCancelRequested) break;
        const batch = targets.slice(i, i + CHUNK);
        const res = await invoke<{
          processedPages: number[];
          failedPages: Array<{ page: number; error: string }>;
          lowTextPages: number[];
          isScannedSuspected: boolean;
        }>('projects.files.ocrPdfPages', {
          projectId: props.projectId,
          relPath: props.relPath,
          pages: batch,
          syncCompanionNotes: true,
          language: language(),
        });
        totalDone += res.processedPages?.length ?? 0;
        totalFailed += res.failedPages?.length ?? 0;
        if (Array.isArray(res.lowTextPages)) setLowTextPages(res.lowTextPages);
        setIsScannedSuspected(res.isScannedSuspected === true);
        setOcrProgress({ done: Math.min(targets.length, i + batch.length), total: targets.length });
      }
      if (ocrCancelRequested) {
        toast.info(t('desktop.projects.pdfOcrCancelledToast'));
      } else if (totalFailed > 0) {
        toast.warning(t('desktop.projects.pdfOcrPartialToast', { done: totalDone, failed: totalFailed }));
      } else {
        toast.success(t('desktop.projects.pdfOcrDoneToast', { count: totalDone }));
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setOcrProgress(undefined);
    }
  }

  return (
    <div ref={setRootEl} class="project-pdf-reader" tabindex={-1} onKeyDown={handleKeyDown}>
      <div class="project-pdf-toolbar">
        <div class="project-pdf-toolbar-group">
          <button
            type="button"
            class={['project-ghost-btn project-pdf-toolbar-btn', { 'is-active': outlineOpen() }]}
            title={t('desktop.projects.pdfOutline')}
            onClick={() => setOutlineOpen((v) => !v)}
          >
            <Icon name="list" size="xs" />
            <span class="project-pdf-btn-label">{t('desktop.projects.pdfOutline')}</span>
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
          <div class="project-pdf-zoom-group">
            <button
              type="button"
              class="icon-button project-pdf-zoom-step"
              title={t('desktop.projects.pdfZoomOut')}
              aria-label={t('desktop.projects.pdfZoomOut')}
              disabled={effectiveScale() <= NUMERIC_ZOOM_STEPS[0]!}
              onClick={() => stepZoom(-1)}
            >
              −
            </button>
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
              class="icon-button project-pdf-zoom-step"
              title={t('desktop.projects.pdfZoomIn')}
              aria-label={t('desktop.projects.pdfZoomIn')}
              disabled={effectiveScale() >= NUMERIC_ZOOM_STEPS[NUMERIC_ZOOM_STEPS.length - 1]!}
              onClick={() => stepZoom(1)}
            >
              +
            </button>
          </div>

          <button
            type="button"
            class={['icon-button', { 'is-active': findOpen() }]}
            title={t('desktop.projects.pdfFindPlaceholder')}
            onClick={() => setFindOpen((v) => !v)}
          >
            <Icon name="search" size="xs" />
          </button>

          <Show when={props.onExtractTable}>
            <button
              type="button"
              class="project-ghost-btn project-pdf-toolbar-btn"
              title={t('desktop.projects.pdfExtractTable')}
              onClick={() => props.onExtractTable?.(currentPage())}
            >
              <Icon name="sparkles" size="xs" />
              <span class="project-pdf-btn-label">{t('desktop.projects.pdfExtractTable')}</span>
            </button>
          </Show>
        </div>
      </div>

      <Show when={props.canWrite && (isScannedSuspected() || Boolean(ocrProgress()))}>
        <div class="project-pdf-ocr-strip" role="status">
          <Icon name="sparkles" size="xs" />
          <span class="project-pdf-ocr-text">
            {ocrProgress()
              ? t('desktop.projects.pdfOcrProgress', {
                  done: ocrProgress()!.done,
                  total: ocrProgress()!.total,
                })
              : t('desktop.projects.pdfScannedNotice', {
                  count: lowTextPages().length || totalPages(),
                })}
          </span>
          <Show
            when={ocrProgress()}
            fallback={
              <button
                type="button"
                class="project-ghost-btn project-pdf-ocr-action"
                onClick={() => void runScannedPdfOcr()}
              >
                {t('desktop.projects.pdfRunOcr')}
              </button>
            }
          >
            <button
              type="button"
              class="project-ghost-btn project-pdf-ocr-action"
              onClick={() => {
                ocrCancelRequested = true;
              }}
            >
              {t('common.action.cancel')}
            </button>
          </Show>
        </div>
      </Show>

      <Show when={findOpen()}>
        <div class="project-pdf-find-bar">
          <Icon name="search" size="xs" />
          <input
            ref={setFindInputEl}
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
            <div class="project-pdf-drawer-tabs">
              <button
                type="button"
                class={['project-pdf-drawer-tab', { 'is-active': drawerTab() === 'outline' }]}
                onClick={() => setDrawerTab('outline')}
              >
                {t('desktop.projects.pdfOutline')}
              </button>
              <button
                type="button"
                class={['project-pdf-drawer-tab', { 'is-active': drawerTab() === 'annotations' }]}
                onClick={() => setDrawerTab('annotations')}
              >
                {t('desktop.projects.pdfAnnotationsTab')}
                <Show when={pdfAnn.annotations().length > 0}>
                  <span class="project-pdf-drawer-count">{pdfAnn.annotations().length}</span>
                </Show>
              </button>
            </div>
            <Show
              when={drawerTab() === 'outline'}
              fallback={
                <ProjectPdfAnnotationsPanel
                  annotations={pdfAnn.annotations()}
                  activeId={pdfAnn.activeId()}
                  canWrite={props.canWrite}
                  onJump={(ann) => {
                    pdfAnn.setActiveId(ann.id);
                    jumpToPage(ann.page, true);
                  }}
                  onUpdate={pdfAnn.updateHighlight}
                  onDelete={pdfAnn.deleteHighlight}
                />
              }
            >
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
            </Show>
          </aside>
        </Show>

        <div
          ref={setScrollEl}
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
                      baseWidth={basePageSize().width}
                      baseHeight={basePageSize().height}
                      pulsing={pulsingPage() === pageNum}
                      findQuery={findOpen() ? findQuery() : ''}
                      normalizeText={normalizePdfSelectionText}
                      loadPdfjs={loadPdfjsBrowserRuntime}
                      annotations={pdfAnn.byPage().get(pageNum)}
                      activeAnnotationId={pdfAnn.activeId()}
                      onSelectAnnotation={(ann) => {
                        pdfAnn.setActiveId(ann.id);
                        setDrawerTab('annotations');
                        setOutlineOpen(true);
                      }}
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
            class={['project-pdf-selection-bar', { 'is-below': pop().placement === 'below' }]}
            role="toolbar"
            style={{ left: `${pop().left}px`, top: `${pop().top}px` }}
            onMouseDown={(e) => e.preventDefault()}
          >
            <Show when={props.canWrite && pop().rects.length > 0}>
              <ProjectPdfColorSwatches
                onPick={(color) => {
                  const cur = pop();
                  clearBrowserSelection();
                  void pdfAnn.createHighlight({ page: cur.page, color, rects: cur.rects, quote: cur.quote });
                }}
              />
            </Show>
            <button
              type="button"
              class="project-pdf-selection-btn"
              onClick={() => {
                const cur = pop();
                clearBrowserSelection();
                void handleCopySelection(cur.quote);
              }}
            >
              <Icon name="copy" size="xs" />
              <span>{t('common.action.copy')}</span>
            </button>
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
          </div>
        )}
      </Show>
    </div>
  );
}
