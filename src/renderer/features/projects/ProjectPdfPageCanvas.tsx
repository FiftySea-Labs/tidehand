import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js';
import type { ProjectPdfAnnotation } from '../../../shared/projects';
import { ProjectPdfHighlightLayer } from './ProjectPdfAnnotationsPanel';

export interface ProjectPdfOutlineItem {
  title: string;
  page: number;
  children?: ProjectPdfOutlineItem[];
}

export interface PdfjsViewport {
  width: number;
  height: number;
  scale: number;
}

export interface PdfjsPageProxy {
  getViewport(params: { scale: number }): PdfjsViewport;
  render(params: { canvasContext: CanvasRenderingContext2D; viewport: PdfjsViewport }): {
    promise: Promise<void>;
    cancel?(): void;
  };
  getTextContent(): Promise<{ items: Array<{ str?: string }> }>;
  cleanup?(): void;
}

export interface PdfjsDocProxy {
  numPages: number;
  getPage(pageNum: number): Promise<PdfjsPageProxy>;
  getOutline(): Promise<Array<{ title?: string; dest?: string | unknown[] | null; items?: unknown[] }> | null>;
  getDestination(id: string): Promise<unknown[] | null>;
  getPageIndex(ref: unknown): Promise<number>;
  cleanup?(): Promise<void> | void;
}

export interface PdfjsRuntimeModule {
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

export function PdfPageCanvas(props: {
  pageNumber: number;
  doc: PdfjsDocProxy;
  scale: number;
  active: boolean;
  baseWidth: number;
  baseHeight: number;
  pulsing: boolean;
  findQuery: string;
  normalizeText: (raw: string) => string;
  loadPdfjs: () => Promise<PdfjsRuntimeModule>;
  annotations?: readonly ProjectPdfAnnotation[];
  activeAnnotationId?: string;
  onSelectAnnotation?: (ann: ProjectPdfAnnotation) => void;
  onMountEl: (page: number, el: HTMLDivElement | undefined) => void;
}) {
  let pageEl: HTMLDivElement | undefined;
  let canvasEl: HTMLCanvasElement | undefined;
  let textLayerEl: HTMLDivElement | undefined;
  const [intrinsicSize, setIntrinsicSize] = createSignal<{ width: number; height: number }>();
  const [textLayerVersion, setTextLayerVersion] = createSignal(0);

  const dims = createMemo(() => {
    const base = intrinsicSize() ?? { width: props.baseWidth, height: props.baseHeight };
    return {
      width: Math.max(120, Math.floor(base.width * props.scale)),
      height: Math.max(160, Math.floor(base.height * props.scale)),
    };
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
          const pdfjs = await props.loadPdfjs();
          const page = await doc.getPage(pageNum);
          if (cancelled) return;

          const baseVp = page.getViewport({ scale: 1 });
          setIntrinsicSize({ width: baseVp.width, height: baseVp.height });

          const viewport = page.getViewport({ scale });
          const cssW = Math.max(120, Math.floor(viewport.width));
          const cssH = Math.max(160, Math.floor(viewport.height));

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
            const scaleStr = String(viewport.scale);
            textLayerEl.style.setProperty('--scale-factor', scaleStr);
            textLayerEl.style.setProperty('--total-scale-factor', scaleStr);
            textLayerEl.style.setProperty('--scale-round-x', '1px');
            textLayerEl.style.setProperty('--scale-round-y', '1px');
            const textContent = await page.getTextContent();
            if (cancelled) return;
            textLayerInstance = new pdfjs.TextLayer({
              textContentSource: textContent,
              container: textLayerEl,
              viewport,
            });
            await textLayerInstance.render();
            if (cancelled) return;

            const endOfContent = document.createElement('div');
            endOfContent.className = 'endOfContent';
            textLayerEl.append(endOfContent);
            setTextLayerVersion((v) => v + 1);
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

  // Highlight matching text spans during in-PDF find (supporting multi-span CJK/phrase hits).
  createEffect(
    () => ({
      q: props.normalizeText(props.findQuery).toLowerCase(),
      version: textLayerVersion(),
      active: props.active,
    }),
    ({ q, active }) => {
      if (!active || !textLayerEl) return;
      const spans = Array.from(textLayerEl.querySelectorAll<HTMLSpanElement>('span'));
      for (const span of spans) span.classList.remove('is-find-match');
      if (!q || spans.length === 0) return;

      let matchedDirect = false;
      for (const span of spans) {
        const text = props.normalizeText(span.textContent ?? '').toLowerCase();
        if (text.includes(q)) {
          span.classList.add('is-find-match');
          matchedDirect = true;
        }
      }
      if (matchedDirect) return;

      const segments: Array<{ span: HTMLSpanElement; start: number; end: number }> = [];
      let combined = '';
      for (const span of spans) {
        const raw = (span.textContent ?? '').trim();
        if (!raw) continue;
        const start = combined.length;
        combined += raw.toLowerCase();
        segments.push({ span, start, end: combined.length });
      }
      const needleCompact = q.replace(/\s+/g, '');
      if (!needleCompact) return;
      let idx = combined.indexOf(needleCompact);
      while (idx >= 0) {
        const end = idx + needleCompact.length;
        for (const seg of segments) {
          if (seg.end > idx && seg.start < end) seg.span.classList.add('is-find-match');
        }
        idx = combined.indexOf(needleCompact, idx + needleCompact.length);
      }
    },
  );

  let stopSelectingListeners: (() => void) | undefined;
  onCleanup(() => stopSelectingListeners?.());

  function handleTextLayerMouseDown() {
    if (!textLayerEl) return;
    stopSelectingListeners?.();
    const layer = textLayerEl;
    layer.classList.add('selecting');
    const clear = () => {
      layer.classList.remove('selecting');
      window.removeEventListener('mouseup', clear);
      window.removeEventListener('blur', clear);
      window.removeEventListener('dragend', clear);
      stopSelectingListeners = undefined;
    };
    stopSelectingListeners = clear;
    window.addEventListener('mouseup', clear);
    window.addEventListener('blur', clear);
    window.addEventListener('dragend', clear);
  }

  function handlePageClick(e: MouseEvent) {
    const anns = props.annotations;
    if (!anns || anns.length === 0 || !props.onSelectAnnotation || !pageEl) return;
    const sel = window.getSelection?.();
    if (sel && sel.isCollapsed === false) return;
    const box = pageEl.getBoundingClientRect();
    if (box.width <= 1 || box.height <= 1) return;
    const nx = (e.clientX - box.left) / box.width;
    const ny = (e.clientY - box.top) / box.height;
    for (let i = anns.length - 1; i >= 0; i--) {
      const ann = anns[i]!;
      for (const r of ann.rects) {
        if (nx >= r.x && nx <= r.x + r.w && ny >= r.y && ny <= r.y + r.h) {
          props.onSelectAnnotation(ann);
          return;
        }
      }
    }
  }

  return (
    <div
      ref={(el) => {
        pageEl = el;
        props.onMountEl(props.pageNumber, el);
      }}
      class={['project-pdf-page', { 'is-pulsing': props.pulsing }]}
      data-page={props.pageNumber}
      style={{ width: `${dims().width}px`, height: `${dims().height}px` }}
      onClick={handlePageClick}
    >
      <Show when={props.active} fallback={<div class="project-pdf-page-placeholder">{`p.${props.pageNumber}`}</div>}>
        <canvas ref={canvasEl} class="project-pdf-canvas" />
        <Show when={(props.annotations?.length ?? 0) > 0}>
          <ProjectPdfHighlightLayer annotations={props.annotations ?? []} activeId={props.activeAnnotationId} />
        </Show>
        <div ref={textLayerEl} class="project-pdf-text-layer" onMouseDown={handleTextLayerMouseDown} />
      </Show>
      <span class={['project-pdf-page-badge', { 'is-pulsing': props.pulsing }]}>{props.pageNumber}</span>
    </div>
  );
}

export function OutlineList(props: {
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
