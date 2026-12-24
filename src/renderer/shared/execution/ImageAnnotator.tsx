import { createEffect, createMemo, createSignal, For, onCleanup, Show, untrack } from 'solid-js';
import {
  ANNOTATION_BADGE_FG,
  ANNOTATION_COLORS,
  ANNOTATION_COLOR_HEX,
  ANNOTATION_HALO_STROKE,
  clamp01,
  computeAdaptiveStrokeWidth,
  computeAutoCropRegion,
  nextBadgeNumber,
  round4,
  snapLineEndpoint,
  type AnnotationColor,
  type AnnotationPoint,
  type AnnotationWeight,
  type ImageAnnotationItem,
  type ImageCropRegion,
} from '../../../shared/image-annotation';
import {
  getAnnotationItemBounds,
  hitTestAnnotationItem,
  resizeAnnotationItem,
  resizeCropRegion,
  translateAnnotationItem,
  translateCropRegion,
  type AnnotationResizeHandle,
  type CropResizeHandle,
} from '../../../shared/image-annotation-geometry';
import { usePreferences } from '../../i18n/preferences';
import { Action } from '../../ui/components';
import { Icon } from '../../ui/icons';
import {
  annotatedFileName,
  buildFreehandOutlinePath,
  burnAnnotationsToPng,
  burnedPngToBlob,
  computeArrowHead,
} from './annotation-burn-in';
import { copyPngBlobToClipboard, downloadPngBlob } from './conversationShareExport';

export type AnnotationTool = 'select' | 'freehand' | 'rect' | 'ellipse' | 'line' | 'arrow' | 'badge' | 'text';

type ActiveDrag =
  | { kind: 'draw'; item: ImageAnnotationItem }
  | { kind: 'move_item'; itemId: string; startPt: AnnotationPoint; origItem: ImageAnnotationItem }
  | { kind: 'resize_item'; itemId: string; handle: AnnotationResizeHandle; origItem: ImageAnnotationItem }
  | { kind: 'move_crop'; startPt: AnnotationPoint; origCrop: ImageCropRegion }
  | { kind: 'resize_crop'; handle: CropResizeHandle; origCrop: ImageCropRegion };

const CROP_HANDLES: readonly CropResizeHandle[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];
const CROP_EDGES = ['n', 'e', 's', 'w'] as const;
const DEFAULT_EMPTY_CROP: ImageCropRegion = { x0: 0.2, y0: 0.2, x1: 0.8, y1: 0.8 };

function isEditableFocus(): boolean {
  const el = document.activeElement as HTMLElement | null;
  if (!el) return false;
  return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable;
}

/**
 * Interactive non-destructive SVG image annotator rendered precisely over the preview image.
 * Supports select/move/resize/restyle/delete, freehand, rectangle, ellipse, Shift-snapped line,
 * arrow, auto-increment numbered badges, inline text labels, 6 curated colors, 3 stroke weights,
 * Undo/Redo, temporary hide (hold H or eye button), Copy/Save with marks, and "Send annotated region only" crop.
 */
export function ImageAnnotator(props: {
  dataUrl: string;
  alt: string;
  initialItems?: ImageAnnotationItem[];
  initialCropRegion?: ImageCropRegion;
  commitLabel: string;
  committing?: boolean;
  onCommit: (items: ImageAnnotationItem[], cropRegion?: ImageCropRegion) => void;
  onCancel: () => void;
}) {
  const { t } = usePreferences();
  const [tool, setTool] = createSignal<AnnotationTool>('freehand');
  const [color, setColor] = createSignal<AnnotationColor>('red');
  const [weight, setWeight] = createSignal<AnnotationWeight>('medium');
  const initialItemsSeed = untrack(() => props.initialItems);
  const initialCropSeed = untrack(() => props.initialCropRegion);
  const [items, setItems] = createSignal<ImageAnnotationItem[]>(initialItemsSeed ? [...initialItemsSeed] : []);
  const [selectedId, setSelectedId] = createSignal<string | undefined>();
  const [undoStack, setUndoStack] = createSignal<ImageAnnotationItem[][]>([]);
  const [redoStack, setRedoStack] = createSignal<ImageAnnotationItem[][]>([]);
  const [activeDrag, setActiveDrag] = createSignal<ActiveDrag>();
  const [pendingText, setPendingText] = createSignal<{ x: number; y: number; value: string }>();
  const [naturalSize, setNaturalSize] = createSignal<{ w: number; h: number }>({ w: 1200, h: 800 });
  const [marksHiddenToggle, setMarksHiddenToggle] = createSignal(false);
  const [holdingHideKey, setHoldingHideKey] = createSignal(false);
  const [cropEnabled, setCropEnabled] = createSignal(Boolean(initialCropSeed));
  const [cropRegion, setCropRegion] = createSignal<ImageCropRegion>(
    initialCropSeed ?? computeAutoCropRegion(initialItemsSeed ?? []) ?? DEFAULT_EMPTY_CROP,
  );
  const [exportBusy, setExportBusy] = createSignal<'copy' | 'save' | undefined>();
  const [copiedFeedback, setCopiedFeedback] = createSignal(false);

  let imgRef: HTMLImageElement | undefined;
  let textInputRef: HTMLInputElement | undefined;
  let activePointerId: number | undefined;
  let copyTimer: ReturnType<typeof setTimeout> | undefined;

  const marksHidden = () => marksHiddenToggle() || holdingHideKey();
  const selectedItem = createMemo(() => {
    const id = selectedId();
    return id ? items().find((item) => item.id === id) : undefined;
  });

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
    if (selectedId() && !last.some((i) => i.id === selectedId())) setSelectedId(undefined);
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
    setSelectedId(undefined);
    setPendingText(undefined);
  }

  function deleteSelected() {
    const id = selectedId();
    if (!id) return;
    const next = items().filter((item) => item.id !== id);
    if (next.length !== items().length) {
      pushSnapshot(next);
      setSelectedId(undefined);
    }
  }

  function applyColor(nextColor: AnnotationColor) {
    setColor(nextColor);
    const id = selectedId();
    if (!id) return;
    const current = items().find((item) => item.id === id);
    if (!current || current.color === nextColor) return;
    pushSnapshot(items().map((item) => (item.id === id ? { ...item, color: nextColor } : item)));
  }

  function applyWeight(nextWeight: AnnotationWeight) {
    setWeight(nextWeight);
    const id = selectedId();
    if (!id) return;
    const current = items().find((item) => item.id === id);
    if (!current || (current.weight ?? 'medium') === nextWeight) return;
    pushSnapshot(items().map((item) => (item.id === id ? { ...item, weight: nextWeight } : item)));
  }

  function toggleCropOnly() {
    if (cropEnabled()) {
      setCropEnabled(false);
      return;
    }
    const { w, h } = naturalSize();
    const auto = computeAutoCropRegion(items(), { naturalWidth: w, naturalHeight: h });
    setCropRegion(auto ?? DEFAULT_EMPTY_CROP);
    setCropEnabled(true);
  }

  function refitCropToMarks() {
    const { w, h } = naturalSize();
    const auto = computeAutoCropRegion(items(), { naturalWidth: w, naturalHeight: h });
    if (auto) setCropRegion(auto);
  }

  async function handleCopyImage() {
    if (exportBusy()) return;
    setExportBusy('copy');
    try {
      const burned = await burnAnnotationsToPng(props.dataUrl, items(), {
        ...(cropEnabled() ? { cropRegion: cropRegion() } : {}),
      });
      await copyPngBlobToClipboard(burnedPngToBlob(burned.base64));
      setCopiedFeedback(true);
      if (copyTimer) clearTimeout(copyTimer);
      copyTimer = setTimeout(() => setCopiedFeedback(false), 1800);
    } catch {
      // Ignore clipboard permission failures gracefully.
    } finally {
      setExportBusy(undefined);
    }
  }

  async function handleSaveImage() {
    if (exportBusy()) return;
    setExportBusy('save');
    try {
      const burned = await burnAnnotationsToPng(props.dataUrl, items(), {
        ...(cropEnabled() ? { cropRegion: cropRegion() } : {}),
      });
      downloadPngBlob(burnedPngToBlob(burned.base64), annotatedFileName(props.alt));
    } catch {
      // Ignore save failures gracefully.
    } finally {
      setExportBusy(undefined);
    }
  }

  const onKeyDown = (event: KeyboardEvent) => {
    if (pendingText() || isEditableFocus()) return;
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'z') {
      event.preventDefault();
      if (event.shiftKey) redo();
      else undo();
      return;
    }
    if ((event.key === 'Delete' || event.key === 'Backspace') && selectedId()) {
      event.preventDefault();
      deleteSelected();
      return;
    }
    if (!event.metaKey && !event.ctrlKey && !event.altKey && event.key.toLowerCase() === 'h' && !event.repeat) {
      setHoldingHideKey(true);
    }
  };

  const onKeyUp = (event: KeyboardEvent) => {
    if (event.key.toLowerCase() === 'h') {
      setHoldingHideKey(false);
    }
  };

  const onWindowBlur = () => setHoldingHideKey(false);

  document.addEventListener('keydown', onKeyDown);
  document.addEventListener('keyup', onKeyUp);
  window.addEventListener('blur', onWindowBlur);
  onCleanup(() => {
    document.removeEventListener('keydown', onKeyDown);
    document.removeEventListener('keyup', onKeyUp);
    window.removeEventListener('blur', onWindowBlur);
    if (copyTimer) clearTimeout(copyTimer);
  });

  createEffect(
    () => pendingText(),
    (pt) => {
      if (pt) queueMicrotask(() => textInputRef?.focus());
    },
  );

  // Sync color & weight controls when selecting an existing mark.
  createEffect(
    () => selectedItem(),
    (item) => {
      if (!item) return;
      setColor(item.color);
      setWeight(item.weight ?? 'medium');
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
    const id = `ann-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    pushSnapshot([
      ...items(),
      {
        id,
        kind: 'text',
        color: color(),
        weight: weight(),
        x: pt.x,
        y: pt.y,
        text: clean,
      },
    ]);
    setSelectedId(id);
  }

  function beginDrag(event: PointerEvent, drag: ActiveDrag) {
    event.preventDefault();
    event.stopPropagation();
    activePointerId = event.pointerId;
    (event.currentTarget as Element).setPointerCapture(event.pointerId);
    setActiveDrag(drag);
  }

  function handleCanvasPointerDown(event: PointerEvent) {
    if (event.button !== 0 || !imgRef) return;
    if (pendingText()) {
      commitPendingText();
      return;
    }
    const pt = normalizedPoint(event);
    const activeTool = tool();

    if (activeTool === 'select') {
      const hit = hitTestAnnotationItem(items(), pt);
      if (hit) {
        setSelectedId(hit.id);
        beginDrag(event, { kind: 'move_item', itemId: hit.id, startPt: pt, origItem: hit });
      } else {
        setSelectedId(undefined);
      }
      return;
    }

    if (activeTool === 'text') {
      event.preventDefault();
      setSelectedId(undefined);
      setPendingText({ x: pt.x, y: pt.y, value: '' });
      return;
    }

    if (activeTool === 'badge') {
      event.preventDefault();
      const id = `ann-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const number = nextBadgeNumber(items());
      pushSnapshot([...items(), { id, kind: 'badge', color: color(), weight: weight(), x: pt.x, y: pt.y, number }]);
      setSelectedId(id);
      return;
    }

    setSelectedId(undefined);
    const id = `ann-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const base = { id, color: color(), weight: weight() };
    const nextItem: ImageAnnotationItem =
      activeTool === 'freehand'
        ? { ...base, kind: 'freehand', points: [pt] }
        : { ...base, kind: activeTool, x0: pt.x, y0: pt.y, x1: pt.x, y1: pt.y };
    beginDrag(event, { kind: 'draw', item: nextItem });
  }

  function handlePointerMove(event: PointerEvent) {
    if (activePointerId !== event.pointerId) return;
    const drag = activeDrag();
    if (!drag) return;
    const pt = normalizedPoint(event);
    const { w, h } = naturalSize();

    if (drag.kind === 'draw') {
      const cur = drag.item;
      if (cur.kind === 'freehand') {
        const prev = cur.points[cur.points.length - 1];
        if (prev && Math.hypot(pt.x - prev.x, pt.y - prev.y) < 0.002) return;
        setActiveDrag({ kind: 'draw', item: { ...cur, points: [...cur.points, pt] } });
      } else if (cur.kind === 'line' && event.shiftKey) {
        const snapped = snapLineEndpoint(cur.x0, cur.y0, pt.x, pt.y, w, h);
        setActiveDrag({ kind: 'draw', item: { ...cur, x1: snapped.x, y1: snapped.y } });
      } else if (cur.kind === 'rect' || cur.kind === 'ellipse' || cur.kind === 'line' || cur.kind === 'arrow') {
        setActiveDrag({ kind: 'draw', item: { ...cur, x1: pt.x, y1: pt.y } });
      }
      return;
    }

    if (drag.kind === 'move_item') {
      const dx = pt.x - drag.startPt.x;
      const dy = pt.y - drag.startPt.y;
      const moved = translateAnnotationItem(drag.origItem, dx, dy);
      setItems((prev) => prev.map((item) => (item.id === drag.itemId ? moved : item)));
      return;
    }

    if (drag.kind === 'resize_item') {
      const resized = resizeAnnotationItem(drag.origItem, drag.handle, pt, {
        shiftKey: event.shiftKey,
        naturalWidth: w,
        naturalHeight: h,
      });
      setItems((prev) => prev.map((item) => (item.id === drag.itemId ? resized : item)));
      return;
    }

    if (drag.kind === 'move_crop') {
      setCropRegion(translateCropRegion(drag.origCrop, pt.x - drag.startPt.x, pt.y - drag.startPt.y));
      return;
    }

    if (drag.kind === 'resize_crop') {
      setCropRegion(resizeCropRegion(drag.origCrop, drag.handle, pt));
    }
  }

  function finishDrag(event: PointerEvent) {
    if (activePointerId !== event.pointerId) return;
    activePointerId = undefined;
    const drag = activeDrag();
    setActiveDrag(undefined);
    if (!drag) return;

    if (drag.kind === 'draw') {
      const cur = drag.item;
      if (cur.kind === 'freehand' && cur.points.length < 2) return;
      if (
        (cur.kind === 'rect' || cur.kind === 'ellipse' || cur.kind === 'line' || cur.kind === 'arrow') &&
        Math.hypot(cur.x1 - cur.x0, cur.y1 - cur.y0) < 0.008
      ) {
        return;
      }
      pushSnapshot([...items(), cur]);
      return;
    }

    if (drag.kind === 'move_item' || drag.kind === 'resize_item') {
      // Push pre-drag snapshot to undo stack so move/resize is cleanly undoable.
      const before = items().map((item) => (item.id === drag.itemId ? drag.origItem : item));
      const changed = JSON.stringify(before) !== JSON.stringify(items());
      if (changed) {
        setUndoStack((prev) => [...prev.slice(-39), before]);
        setRedoStack([]);
      }
    }
  }

  const allRenderItems = createMemo(() => {
    const drag = activeDrag();
    return drag?.kind === 'draw' ? [...items(), drag.item] : items();
  });

  function renderStrokeShape(item: ImageAnnotationItem, pass: 'halo' | 'primary') {
    const { w, h } = naturalSize();
    const m = computeAdaptiveStrokeWidth(w, h, item.weight);
    const strokeW = pass === 'halo' ? m.outlineWidth : m.primaryWidth;
    const strokeColor = pass === 'halo' ? ANNOTATION_HALO_STROKE : ANNOTATION_COLOR_HEX[item.color];

    if (item.kind === 'freehand') {
      const d = buildFreehandOutlinePath(item.points, w, h, strokeW);
      return d ? <path d={d} fill={strokeColor} /> : null;
    }
    if (item.kind === 'rect') {
      return (
        <rect
          x={Math.min(item.x0, item.x1) * w}
          y={Math.min(item.y0, item.y1) * h}
          width={Math.abs(item.x1 - item.x0) * w}
          height={Math.abs(item.y1 - item.y0) * h}
          fill="none"
          stroke={strokeColor}
          stroke-width={strokeW}
          stroke-linejoin="round"
        />
      );
    }
    if (item.kind === 'ellipse') {
      return (
        <ellipse
          cx={((item.x0 + item.x1) / 2) * w}
          cy={((item.y0 + item.y1) / 2) * h}
          rx={Math.max(1, (Math.abs(item.x1 - item.x0) / 2) * w)}
          ry={Math.max(1, (Math.abs(item.y1 - item.y0) / 2) * h)}
          fill="none"
          stroke={strokeColor}
          stroke-width={strokeW}
        />
      );
    }
    if (item.kind === 'line') {
      return (
        <line
          x1={item.x0 * w}
          y1={item.y0 * h}
          x2={item.x1 * w}
          y2={item.y1 * h}
          stroke={strokeColor}
          stroke-width={strokeW}
          stroke-linecap="round"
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
    if (item.kind === 'badge') {
      const cx = item.x * w;
      const cy = item.y * h;
      const r = m.badgeRadius;
      if (pass === 'halo') {
        return <circle cx={cx} cy={cy} r={r + Math.max(2, m.primaryWidth * 0.4)} fill={ANNOTATION_HALO_STROKE} />;
      }
      return (
        <g>
          <circle cx={cx} cy={cy} r={r} fill={ANNOTATION_COLOR_HEX[item.color]} />
          <text
            x={cx}
            y={cy}
            fill={ANNOTATION_BADGE_FG}
            font-size={String(Math.round(r * 1.18))}
            font-weight="700"
            text-anchor="middle"
            dominant-baseline="central"
          >
            {item.number}
          </text>
        </g>
      );
    }
    return null;
  }

  const selectionHandles = createMemo<Array<{ handle: AnnotationResizeHandle; x: number; y: number }>>(() => {
    const item = selectedItem();
    if (!item || marksHidden()) return [];
    if (item.kind === 'line' || item.kind === 'arrow') {
      return [
        { handle: 'start', x: item.x0, y: item.y0 },
        { handle: 'end', x: item.x1, y: item.y1 },
      ];
    }
    if (item.kind === 'rect' || item.kind === 'ellipse' || item.kind === 'freehand') {
      const b = getAnnotationItemBounds(item);
      return [
        { handle: 'nw', x: b.x0, y: b.y0 },
        { handle: 'ne', x: b.x1, y: b.y0 },
        { handle: 'sw', x: b.x0, y: b.y1 },
        { handle: 'se', x: b.x1, y: b.y1 },
      ];
    }
    return [];
  });

  const toolButtons: Array<{ id: AnnotationTool; label: () => string }> = [
    { id: 'select', label: () => t('desktop.execution.selectMark') },
    { id: 'freehand', label: () => t('desktop.execution.pen') },
    { id: 'rect', label: () => t('desktop.execution.box') },
    { id: 'ellipse', label: () => t('desktop.execution.ellipse') },
    { id: 'line', label: () => t('desktop.execution.line') },
    { id: 'arrow', label: () => t('desktop.execution.arrow') },
    { id: 'badge', label: () => t('desktop.execution.badge') },
    { id: 'text', label: () => t('desktop.execution.text') },
  ];

  const weightButtons: Array<{ id: AnnotationWeight; label: () => string }> = [
    { id: 'thin', label: () => t('desktop.execution.weightThin') },
    { id: 'medium', label: () => t('desktop.execution.weightMedium') },
    { id: 'bold', label: () => t('desktop.execution.weightBold') },
  ];

  return (
    <div class="annotator-root">
      <div class="annotator-stage">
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
            class={['annotator-svg', { 'is-select-tool': tool() === 'select' }]}
            viewBox={`0 0 ${naturalSize().w} ${naturalSize().h}`}
            preserveAspectRatio="none"
            onPointerDown={handleCanvasPointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={finishDrag}
            onPointerCancel={finishDrag}
          >
            <Show when={!marksHidden()}>
              <g class="annotator-pass-halo">
                <For each={allRenderItems()}>{(item) => <>{renderStrokeShape(item, 'halo')}</>}</For>
              </g>
              <g class="annotator-pass-primary">
                <For each={allRenderItems()}>{(item) => <>{renderStrokeShape(item, 'primary')}</>}</For>
              </g>
              <Show when={selectedItem()}>
                {(sel) => {
                  const b = () => getAnnotationItemBounds(sel());
                  const w = () => naturalSize().w;
                  const h = () => naturalSize().h;
                  return (
                    <g class="annotator-selection-overlay">
                      <rect
                        x={b().x0 * w()}
                        y={b().y0 * h()}
                        width={Math.max(4, (b().x1 - b().x0) * w())}
                        height={Math.max(4, (b().y1 - b().y0) * h())}
                        class="annotator-selection-box"
                      />
                    </g>
                  );
                }}
              </Show>
            </Show>
          </svg>

          <Show when={!marksHidden()}>
            <For each={items().filter((i): i is Extract<ImageAnnotationItem, { kind: 'text' }> => i.kind === 'text')}>
              {(item) => (
                <span
                  class={[
                    'annotator-text-badge',
                    `is-color-${item.color}`,
                    { 'is-selected': selectedId() === item.id },
                  ]}
                  style={{ left: `${item.x * 100}%`, top: `${item.y * 100}%` }}
                >
                  {item.text}
                </span>
              )}
            </For>

            <For each={selectionHandles()}>
              {(h) => (
                <button
                  type="button"
                  class="annotator-resize-handle"
                  data-resize-handle={h.handle}
                  aria-label={h.handle}
                  style={{ left: `${h.x * 100}%`, top: `${h.y * 100}%` }}
                  onPointerDown={(e) => {
                    const sel = selectedItem();
                    if (!sel) return;
                    beginDrag(e, { kind: 'resize_item', itemId: sel.id, handle: h.handle, origItem: sel });
                  }}
                  onPointerMove={handlePointerMove}
                  onPointerUp={finishDrag}
                  onPointerCancel={finishDrag}
                />
              )}
            </For>
          </Show>

          <Show when={cropEnabled()}>
            <div class="annotator-crop-layer" data-crop-active="true">
              <div
                class="annotator-crop-scrim"
                style={{ top: 0, left: 0, right: 0, height: `${cropRegion().y0 * 100}%` }}
              />
              <div
                class="annotator-crop-scrim"
                style={{ top: `${cropRegion().y1 * 100}%`, left: 0, right: 0, bottom: 0 }}
              />
              <div
                class="annotator-crop-scrim"
                style={{
                  top: `${cropRegion().y0 * 100}%`,
                  left: 0,
                  width: `${cropRegion().x0 * 100}%`,
                  height: `${(cropRegion().y1 - cropRegion().y0) * 100}%`,
                }}
              />
              <div
                class="annotator-crop-scrim"
                style={{
                  top: `${cropRegion().y0 * 100}%`,
                  left: `${cropRegion().x1 * 100}%`,
                  right: 0,
                  height: `${(cropRegion().y1 - cropRegion().y0) * 100}%`,
                }}
              />
              <div
                class="annotator-crop-box"
                style={{
                  left: `${cropRegion().x0 * 100}%`,
                  top: `${cropRegion().y0 * 100}%`,
                  width: `${(cropRegion().x1 - cropRegion().x0) * 100}%`,
                  height: `${(cropRegion().y1 - cropRegion().y0) * 100}%`,
                }}
              >
                <For each={CROP_EDGES}>
                  {(edge) => (
                    <div
                      class={['annotator-crop-edge', `is-edge-${edge}`]}
                      data-crop-edge={edge}
                      onPointerDown={(e) => {
                        if (e.button !== 0) return;
                        beginDrag(e, { kind: 'move_crop', startPt: normalizedPoint(e), origCrop: cropRegion() });
                      }}
                      onPointerMove={handlePointerMove}
                      onPointerUp={finishDrag}
                      onPointerCancel={finishDrag}
                    />
                  )}
                </For>
                <For each={CROP_HANDLES}>
                  {(handle) => (
                    <button
                      type="button"
                      class={['annotator-crop-handle', `is-handle-${handle}`]}
                      data-crop-handle={handle}
                      aria-label={handle}
                      onPointerDown={(e) => {
                        if (e.button !== 0) return;
                        beginDrag(e, { kind: 'resize_crop', handle, origCrop: cropRegion() });
                      }}
                      onPointerMove={handlePointerMove}
                      onPointerUp={finishDrag}
                      onPointerCancel={finishDrag}
                    />
                  )}
                </For>
              </div>
            </div>
          </Show>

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
                  placeholder={t('desktop.execution.addShortNote')}
                  value={pt().value}
                  onInput={(e) => setPendingText({ ...pt(), value: e.currentTarget.value })}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      e.preventDefault();
                      e.stopPropagation();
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

      <div class="annotator-toolbar" role="toolbar" aria-label={t('desktop.execution.annotationTools')}>
        <div class="annotator-toolbar-row">
          <div class="annotator-tool-group" role="group" aria-label={t('desktop.execution.drawingTool')}>
            <For each={toolButtons}>
              {(btn) => (
                <button
                  type="button"
                  class={['annotator-tool-btn', { 'is-active': tool() === btn.id }]}
                  aria-pressed={tool() === btn.id ? 'true' : 'false'}
                  data-annotator-tool={btn.id}
                  onClick={() => setTool(btn.id)}
                >
                  {btn.label()}
                </button>
              )}
            </For>
          </div>

          <span class="annotator-sep" aria-hidden="true" />

          <div class="annotator-color-group" role="radiogroup" aria-label={t('desktop.execution.inkColor')}>
            <For each={ANNOTATION_COLORS}>
              {(swatch) => (
                <button
                  type="button"
                  role="radio"
                  aria-checked={color() === swatch ? 'true' : 'false'}
                  aria-label={swatch}
                  data-annotator-color={swatch}
                  class={['annotator-color-dot', `is-swatch-${swatch}`, { 'is-active': color() === swatch }]}
                  onClick={() => applyColor(swatch)}
                />
              )}
            </For>
          </div>
        </div>

        <div class="annotator-toolbar-row">
          <div class="annotator-weight-group" role="radiogroup" aria-label={t('desktop.execution.strokeWeight')}>
            <For each={weightButtons}>
              {(wBtn) => (
                <button
                  type="button"
                  role="radio"
                  aria-checked={weight() === wBtn.id ? 'true' : 'false'}
                  data-annotator-weight={wBtn.id}
                  class={['annotator-tool-btn', { 'is-active': weight() === wBtn.id }]}
                  onClick={() => applyWeight(wBtn.id)}
                >
                  {wBtn.label()}
                </button>
              )}
            </For>
          </div>

          <span class="annotator-sep" aria-hidden="true" />

          <div class="annotator-history-group">
            <Show when={selectedId()}>
              <button
                type="button"
                class="annotator-tool-btn"
                title={t('common.action.delete')}
                aria-label={t('common.action.delete')}
                onClick={deleteSelected}
              >
                <Icon name="trash" size="sm" />
              </button>
            </Show>
            <button
              type="button"
              class={['annotator-tool-btn', { 'is-active': marksHidden() }]}
              aria-pressed={marksHidden() ? 'true' : 'false'}
              title={t('desktop.execution.toggleHideMarksHint')}
              aria-label={t('desktop.execution.toggleHideMarks')}
              data-annotator-toggle-hide="true"
              onClick={() => setMarksHiddenToggle((v) => !v)}
            >
              <Icon name={marksHidden() ? 'eyeOff' : 'eye'} size="sm" />
            </button>
            <button type="button" class="annotator-tool-btn" disabled={!undoStack().length} onClick={undo}>
              {t('desktop.flows.undo')}
            </button>
            <button type="button" class="annotator-tool-btn" disabled={!redoStack().length} onClick={redo}>
              {t('desktop.flows.redo')}
            </button>
            <button type="button" class="annotator-tool-btn" disabled={!items().length} onClick={clearAll}>
              {t('common.action.clear')}
            </button>
          </div>
        </div>

        <div class="annotator-toolbar-row annotator-toolbar-footer">
          <div class="annotator-crop-actions">
            <button
              type="button"
              class={['annotator-tool-btn', { 'is-active': cropEnabled() }]}
              aria-pressed={cropEnabled() ? 'true' : 'false'}
              data-annotator-crop-toggle="true"
              onClick={toggleCropOnly}
            >
              {t('desktop.execution.sendAnnotatedRegionOnly')}
            </button>
            <Show when={cropEnabled() && items().length > 0}>
              <button type="button" class="annotator-tool-btn" onClick={refitCropToMarks}>
                {t('desktop.execution.fitMarks')}
              </button>
            </Show>
            <button
              type="button"
              class="annotator-tool-btn"
              disabled={exportBusy() !== undefined}
              title={t('common.action.copy')}
              onClick={() => void handleCopyImage()}
            >
              <Icon name={copiedFeedback() ? 'check' : 'copy'} size="sm" />
            </button>
            <button
              type="button"
              class="annotator-tool-btn"
              disabled={exportBusy() !== undefined}
              title={t('desktop.execution.saveAnnotatedImage')}
              onClick={() => void handleSaveImage()}
            >
              <Icon name="download" size="sm" />
            </button>
          </div>

          <div class="annotator-commit-group">
            <Action onClick={props.onCancel}>{t('common.action.cancel')}</Action>
            <Action
              primary
              disabled={props.committing}
              onClick={() => props.onCommit(items(), cropEnabled() ? cropRegion() : undefined)}
            >
              {props.commitLabel}
            </Action>
          </div>
        </div>
      </div>
    </div>
  );
}
