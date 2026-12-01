import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js';
import {
  ANNOTATION_COLORS,
  ANNOTATION_COLOR_HEX,
  ANNOTATION_HALO_STROKE,
  clamp01,
  computeAdaptiveStrokeWidth,
  round4,
  type AnnotationColor,
  type AnnotationPoint,
  type ImageAnnotationItem,
} from '../../../shared/image-annotation';
import { usePreferences } from '../../i18n/preferences';
import { Action } from '../../ui/components';
import { buildFreehandOutlinePath, computeArrowHead } from './annotation-burn-in';

export type AnnotationTool = 'freehand' | 'rect' | 'arrow' | 'text';

/**
 * Interactive non-destructive SVG image annotator rendered precisely over the lightbox image.
 * Supports freehand (perfect-freehand), rectangle, arrow, and inline text labels with
 * 3 high-contrast ink swatches, Undo/Redo (Cmd+Z / Cmd+Shift+Z), and Clear.
 */
export function ImageAnnotator(props: {
  dataUrl: string;
  alt: string;
  initialItems?: ImageAnnotationItem[];
  commitLabel: string;
  committing?: boolean;
  onCommit: (items: ImageAnnotationItem[]) => void;
  onCancel: () => void;
}) {
  const { i18nT } = usePreferences();
  const [tool, setTool] = createSignal<AnnotationTool>('freehand');
  const [color, setColor] = createSignal<AnnotationColor>('red');
  const [items, setItems] = createSignal<ImageAnnotationItem[]>(props.initialItems ? [...props.initialItems] : []);
  const [redoStack, setRedoStack] = createSignal<ImageAnnotationItem[][]>([]);
  const [undoStack, setUndoStack] = createSignal<ImageAnnotationItem[][]>([]);
  const [draftItem, setDraftItem] = createSignal<ImageAnnotationItem>();
  const [pendingText, setPendingText] = createSignal<{ x: number; y: number; value: string }>();
  const [naturalSize, setNaturalSize] = createSignal<{ w: number; h: number }>({ w: 1200, h: 800 });
  let stageRef: HTMLDivElement | undefined;
  let imgRef: HTMLImageElement | undefined;
  let textInputRef: HTMLInputElement | undefined;
  let activePointerId: number | undefined;

  const metrics = createMemo(() => computeAdaptiveStrokeWidth(naturalSize().w, naturalSize().h));

  function pushSnapshot(next: ImageAnnotationItem[]) {
    setUndoStack((prev) => [...prev.slice(-39), items()]);
    setRedoStack([]);
    setItems(next);
  }

  function undo() {
    const prev = undoStack();
    if (!prev.length) return;
    const last = prev[prev.length - 1]!;
    setRedoStack((r) => [...r, items()]);
    setUndoStack(prev.slice(0, -1));
    setItems(last);
  }

  function redo() {
    const nextStack = redoStack();
    if (!nextStack.length) return;
    const next = nextStack[nextStack.length - 1]!;
    setUndoStack((u) => [...u, items()]);
    setRedoStack(nextStack.slice(0, -1));
    setItems(next);
  }

  function clearAll() {
    if (!items().length) return;
    pushSnapshot([]);
    setPendingText(undefined);
  }

  // Keyboard shortcuts: Cmd/Ctrl+Z undo, Cmd/Ctrl+Shift+Z redo.
  const onKeyDown = (event: KeyboardEvent) => {
    if (pendingText()) return;
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'z') {
      event.preventDefault();
      if (event.shiftKey) redo();
      else undo();
    }
  };
  document.addEventListener('keydown', onKeyDown);
  onCleanup(() => document.removeEventListener('keydown', onKeyDown));

  createEffect(
    () => pendingText(),
    (pt) => {
      if (pt) queueMicrotask(() => textInputRef?.focus());
    },
  );

  function normalizedPoint(event: PointerEvent): AnnotationPoint {
    const rect = imgRef?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return { x: 0, y: 0 };
    return {
      x: round4(clamp01((event.clientX - rect.left) / rect.width)),
      y: round4(clamp01((event.clientY - rect.top) / rect.height)),
    };
  }

  function commitPendingText() {
    const pt = pendingText();
    setPendingText(undefined);
    if (!pt) return;
    const clean = pt.value
      .replace(/[\r\n\t]+/g, ' ')
      .trim()
      .slice(0, 80);
    if (!clean) return;
    pushSnapshot([
      ...items(),
      {
        id: `ann-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        kind: 'text',
        color: color(),
        x: pt.x,
        y: pt.y,
        text: clean,
      },
    ]);
  }

  function handlePointerDown(event: PointerEvent) {
    if (event.button !== 0 || !imgRef) return;
    if (pendingText()) {
      commitPendingText();
      return;
    }
    const pt = normalizedPoint(event);
    if (tool() === 'text') {
      event.preventDefault();
      setPendingText({ x: pt.x, y: pt.y, value: '' });
      return;
    }
    event.preventDefault();
    activePointerId = event.pointerId;
    (event.currentTarget as Element).setPointerCapture(event.pointerId);
    const id = `ann-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    if (tool() === 'freehand') {
      setDraftItem({ id, kind: 'freehand', color: color(), points: [pt] });
    } else if (tool() === 'rect') {
      setDraftItem({ id, kind: 'rect', color: color(), x0: pt.x, y0: pt.y, x1: pt.x, y1: pt.y });
    } else {
      setDraftItem({ id, kind: 'arrow', color: color(), x0: pt.x, y0: pt.y, x1: pt.x, y1: pt.y });
    }
  }

  function handlePointerMove(event: PointerEvent) {
    if (activePointerId !== event.pointerId) return;
    const current = draftItem();
    if (!current) return;
    const pt = normalizedPoint(event);
    if (current.kind === 'freehand') {
      const prev = current.points[current.points.length - 1];
      if (prev && Math.hypot(pt.x - prev.x, pt.y - prev.y) < 0.002) return;
      setDraftItem({ ...current, points: [...current.points, pt] });
    } else if (current.kind === 'rect' || current.kind === 'arrow') {
      setDraftItem({ ...current, x1: pt.x, y1: pt.y });
    }
  }

  function finishStroke(event: PointerEvent) {
    if (activePointerId !== event.pointerId) return;
    activePointerId = undefined;
    const current = draftItem();
    setDraftItem(undefined);
    if (!current) return;
    if (current.kind === 'freehand' && current.points.length < 2) return;
    if (
      (current.kind === 'rect' || current.kind === 'arrow') &&
      Math.hypot(current.x1 - current.x0, current.y1 - current.y0) < 0.008
    ) {
      return;
    }
    pushSnapshot([...items(), current]);
  }

  const allRenderItems = createMemo(() => {
    const draft = draftItem();
    return draft ? [...items(), draft] : items();
  });

  function renderStrokeShape(item: ImageAnnotationItem, pass: 'halo' | 'primary') {
    const { w, h } = naturalSize();
    const m = metrics();
    const strokeW = pass === 'halo' ? m.outlineWidth : m.primaryWidth;
    const strokeColor = pass === 'halo' ? ANNOTATION_HALO_STROKE : ANNOTATION_COLOR_HEX[item.color];

    if (item.kind === 'freehand') {
      const d = buildFreehandOutlinePath(item.points, w, h, strokeW);
      return d ? <path d={d} fill={strokeColor} /> : null;
    }
    if (item.kind === 'rect') {
      const x = Math.min(item.x0, item.x1) * w;
      const y = Math.min(item.y0, item.y1) * h;
      const rw = Math.abs(item.x1 - item.x0) * w;
      const rh = Math.abs(item.y1 - item.y0) * h;
      return (
        <rect
          x={x}
          y={y}
          width={rw}
          height={rh}
          fill="none"
          stroke={strokeColor}
          stroke-width={strokeW}
          stroke-linejoin="round"
        />
      );
    }
    if (item.kind === 'arrow') {
      const x0 = item.x0 * w;
      const y0 = item.y0 * h;
      const x1 = item.x1 * w;
      const y1 = item.y1 * h;
      const head = computeArrowHead(x0, y0, x1, y1, m.arrowHeadLength);
      const d = `M ${x0} ${y0} L ${x1} ${y1} M ${head.leftX} ${head.leftY} L ${x1} ${y1} L ${head.rightX} ${head.rightY}`;
      return (
        <path
          d={d}
          fill="none"
          stroke={strokeColor}
          stroke-width={strokeW}
          stroke-linecap="round"
          stroke-linejoin="round"
        />
      );
    }
    return null;
  }

  const toolButtons: Array<{ id: AnnotationTool; label: () => string }> = [
    { id: 'freehand', label: () => i18nT('desktop.execution.pen') },
    { id: 'rect', label: () => i18nT('desktop.execution.box') },
    { id: 'arrow', label: () => i18nT('desktop.execution.arrow') },
    { id: 'text', label: () => i18nT('desktop.execution.text') },
  ];

  return (
    <div class="annotator-root">
      <div ref={stageRef} class="annotator-stage">
        <div class="annotator-canvas-wrap">
          <img
            ref={imgRef}
            src={props.dataUrl}
            alt={props.alt}
            class="attachment-lightbox-img annotator-img"
            draggable={false}
            onLoad={(e) => {
              const el = e.currentTarget;
              if (el.naturalWidth > 0 && el.naturalHeight > 0) {
                setNaturalSize({ w: el.naturalWidth, h: el.naturalHeight });
              }
            }}
          />
          <svg
            class="annotator-svg"
            viewBox={`0 0 ${naturalSize().w} ${naturalSize().h}`}
            preserveAspectRatio="none"
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={finishStroke}
            onPointerCancel={finishStroke}
          >
            <g class="annotator-pass-halo">
              <For each={allRenderItems()}>{(item) => renderStrokeShape(item, 'halo')}</For>
            </g>
            <g class="annotator-pass-primary">
              <For each={allRenderItems()}>{(item) => renderStrokeShape(item, 'primary')}</For>
            </g>
          </svg>
          <For each={items().filter((i): i is Extract<ImageAnnotationItem, { kind: 'text' }> => i.kind === 'text')}>
            {(item) => (
              <span
                class={['annotator-text-badge', `is-color-${item.color}`]}
                style={{ left: `${item.x * 100}%`, top: `${item.y * 100}%` }}
              >
                {item.text}
              </span>
            )}
          </For>
          <Show when={pendingText()}>
            {(pt) => (
              <form
                class="annotator-text-popover"
                style={{
                  left: `${Math.min(82, Math.max(8, pt().x * 100))}%`,
                  top: `${Math.min(88, Math.max(8, pt().y * 100))}%`,
                }}
                onSubmit={(e) => {
                  e.preventDefault();
                  commitPendingText();
                }}
              >
                <input
                  ref={textInputRef}
                  type="text"
                  maxlength={80}
                  placeholder={i18nT('desktop.execution.addShortNote')}
                  value={pt().value}
                  onInput={(e) => setPendingText({ ...pt(), value: e.currentTarget.value })}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      e.preventDefault();
                      setPendingText(undefined);
                    }
                  }}
                  onBlur={() => commitPendingText()}
                />
              </form>
            )}
          </Show>
        </div>
      </div>

      <div class="annotator-toolbar" role="toolbar" aria-label={i18nT('desktop.execution.annotationTools')}>
        <div class="annotator-tool-group" role="group" aria-label={i18nT('desktop.execution.drawingTool')}>
          <For each={toolButtons}>
            {(btn) => (
              <button
                type="button"
                class={['annotator-tool-btn', { 'is-active': tool() === btn.id }]}
                aria-pressed={tool() === btn.id ? 'true' : 'false'}
                onClick={() => setTool(btn.id)}
              >
                {btn.label()}
              </button>
            )}
          </For>
        </div>

        <span class="annotator-sep" aria-hidden="true" />

        <div class="annotator-color-group" role="radiogroup" aria-label={i18nT('desktop.execution.inkColor')}>
          <For each={ANNOTATION_COLORS}>
            {(swatch) => (
              <button
                type="button"
                role="radio"
                aria-checked={color() === swatch ? 'true' : 'false'}
                aria-label={swatch}
                class={['annotator-color-dot', `is-swatch-${swatch}`, { 'is-active': color() === swatch }]}
                onClick={() => setColor(swatch)}
              />
            )}
          </For>
        </div>

        <span class="annotator-sep" aria-hidden="true" />

        <div class="annotator-history-group">
          <button type="button" class="annotator-tool-btn" disabled={!undoStack().length} onClick={undo}>
            {i18nT('desktop.flows.undo')}
          </button>
          <button type="button" class="annotator-tool-btn" disabled={!redoStack().length} onClick={redo}>
            {i18nT('desktop.flows.redo')}
          </button>
          <button type="button" class="annotator-tool-btn" disabled={!items().length} onClick={clearAll}>
            {i18nT('common.action.clear')}
          </button>
        </div>

        <div class="annotator-commit-group">
          <Action onClick={props.onCancel}>{i18nT('common.action.cancel')}</Action>
          <Action primary disabled={props.committing} onClick={() => props.onCommit(items())}>
            {props.commitLabel}
          </Action>
        </div>
      </div>
    </div>
  );
}
