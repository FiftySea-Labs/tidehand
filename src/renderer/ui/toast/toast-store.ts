import { createEffect, createSignal } from 'solid-js';
import type { IconName } from '../icons';

export type ToastTone = 'neutral' | 'info' | 'success' | 'warning' | 'error';
export type ToastPauseReason = 'hover' | 'focus' | 'hidden';

export interface ToastAction {
  label: string;
  onClick: () => void;
  /** Emphasizes the action with TideHand's accent tint (e.g. Undo). */
  accent?: boolean;
  icon?: IconName;
  /** Optional compact keyboard shortcut hint (e.g. `⌘Z` / `Ctrl+Z`). */
  shortcut?: string;
  /** Keep the toast open after clicking the action. Defaults to false. */
  keepOpen?: boolean;
}

export interface ToastOptions {
  /** Stable identifier to replace an existing toast in-place. */
  id?: string;
  tone?: ToastTone;
  icon?: IconName;
  /** Auto-dismiss duration in ms. Set `0` to persist until dismissed. */
  duration?: number;
  /** Show an explicit close button (`×`). Defaults to `true` for error toasts. */
  dismissible?: boolean;
  action?: ToastAction;
  secondaryAction?: ToastAction;
  testId?: string;
  onDismiss?: () => void;
}

export interface ToastRecord {
  id: string;
  message: string;
  tone: ToastTone;
  icon?: IconName;
  duration: number;
  dismissible: boolean;
  action?: ToastAction;
  secondaryAction?: ToastAction;
  testId?: string;
  onDismiss?: () => void;
  exiting: boolean;
  createdAt: number;
}

export interface ToastAnchorRect {
  clearancePx: number;
  centerX?: number;
}

const MAX_VISIBLE = 3;
const EXIT_DURATION_MS = 140;
const MIN_RESUME_REMAINING_MS = 1000;
const DEFAULT_BOTTOM_OFFSET_PX = 24;
const CLEARANCE_GAP_PX = 12;
const MAX_TOAST_WIDTH_PX = 460;
const VIEWPORT_EDGE_INSET_PX = 16;

const DEFAULT_TONE_DURATION: Record<ToastTone, number> = {
  neutral: 2400,
  info: 2800,
  success: 2600,
  warning: 3600,
  error: 4500,
};

let activeList: ToastRecord[] = [];
let anchorState: Record<string, ToastAnchorRect> = {};

const [activeToasts, setActiveToastsSignal] = createSignal<ToastRecord[]>(activeList);
const [anchorMap, setAnchorMapSignal] = createSignal<Record<string, ToastAnchorRect>>(anchorState);
const [topLayerSeq, setTopLayerSeq] = createSignal(0);

function commitActiveToasts(next: ToastRecord[]): void {
  activeList = next;
  setActiveToastsSignal(next);
}

function commitAnchorMap(next: Record<string, ToastAnchorRect>): void {
  anchorState = next;
  setAnchorMapSignal(next);
}

const queue: ToastRecord[] = [];
const autoTimers = new Map<string, ReturnType<typeof setTimeout>>();
const exitTimers = new Map<string, ReturnType<typeof setTimeout>>();
const expireAtMs = new Map<string, number>();
const pausedRemainingMs = new Map<string, number>();
const pauseReasons = new Map<string, Set<ToastPauseReason>>();
const anchorRemeasurers = new Map<string, () => void>();

let seq = 0;
let anchorSeq = 0;

function isReducedMotion(): boolean {
  if (typeof document === 'undefined') return false;
  if (document.documentElement.dataset.motion === 'reduce') return true;
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }
  return false;
}

function nextId(): string {
  seq += 1;
  return `th-toast-${seq}`;
}

function clearAutoTimer(id: string): void {
  const handle = autoTimers.get(id);
  if (handle !== undefined) clearTimeout(handle);
  autoTimers.delete(id);
  expireAtMs.delete(id);
}

function clearExitTimer(id: string): void {
  const handle = exitTimers.get(id);
  if (handle !== undefined) clearTimeout(handle);
  exitTimers.delete(id);
}

function startAutoTimer(id: string, duration: number): void {
  clearAutoTimer(id);
  if (duration <= 0) return;
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
    let reasons = pauseReasons.get(id);
    if (!reasons) {
      reasons = new Set();
      pauseReasons.set(id, reasons);
    }
    reasons.add('hidden');
    pausedRemainingMs.set(id, duration);
    return;
  }
  const reasons = pauseReasons.get(id);
  if (reasons && reasons.size > 0) {
    pausedRemainingMs.set(id, duration);
    return;
  }
  expireAtMs.set(id, Date.now() + duration);
  const handle = setTimeout(() => {
    beginExit(id);
  }, duration);
  autoTimers.set(id, handle);
}

function admitQueued(): void {
  if (activeList.length >= MAX_VISIBLE || queue.length === 0) return;
  const admitted: ToastRecord[] = [];
  while (activeList.length + admitted.length < MAX_VISIBLE && queue.length > 0) {
    const next = queue.shift()!;
    admitted.push(next);
  }
  if (admitted.length === 0) return;
  commitActiveToasts([...activeList, ...admitted]);
  for (const item of admitted) {
    startAutoTimer(item.id, item.duration);
  }
}

function finalizeRemove(id: string): void {
  clearAutoTimer(id);
  clearExitTimer(id);
  pausedRemainingMs.delete(id);
  pauseReasons.delete(id);
  const idx = activeList.findIndex((item) => item.id === id);
  if (idx === -1) return;
  const removed = activeList[idx];
  commitActiveToasts([...activeList.slice(0, idx), ...activeList.slice(idx + 1)]);
  removed.onDismiss?.();
  admitQueued();
}

function beginExit(id: string): void {
  const idx = activeList.findIndex((item) => item.id === id);
  if (idx === -1) {
    const qIdx = queue.findIndex((item) => item.id === id);
    if (qIdx !== -1) {
      const [removed] = queue.splice(qIdx, 1);
      removed.onDismiss?.();
    }
    return;
  }
  const target = activeList[idx];
  if (target.exiting) return;
  clearAutoTimer(id);
  pausedRemainingMs.delete(id);
  pauseReasons.delete(id);

  if (isReducedMotion()) {
    finalizeRemove(id);
    return;
  }

  commitActiveToasts([...activeList.slice(0, idx), { ...target, exiting: true }, ...activeList.slice(idx + 1)]);

  const handle = setTimeout(() => {
    finalizeRemove(id);
  }, EXIT_DURATION_MS);
  exitTimers.set(id, handle);
}

function resolveDuration(tone: ToastTone, options?: ToastOptions): number {
  if (options?.duration !== undefined) return options.duration;
  const base = DEFAULT_TONE_DURATION[tone];
  if (options?.action || options?.secondaryAction) {
    return Math.max(base, 5000);
  }
  return base;
}

function remeasureAllToastAnchors(): void {
  for (const measure of anchorRemeasurers.values()) {
    measure();
  }
}

function showInternal(message: string, options?: ToastOptions): string {
  const trimmed = message.trim();
  if (!trimmed) return '';
  remeasureAllToastAnchors();
  const tone: ToastTone = options?.tone ?? 'neutral';
  const duration = resolveDuration(tone, options);
  const dismissible = options?.dismissible ?? tone === 'error';

  // 1. Explicit ID: replace in-place cleanly.
  if (options?.id) {
    const activeIdx = activeList.findIndex((item) => item.id === options.id);
    if (activeIdx !== -1) {
      clearExitTimer(options.id);
      const updated: ToastRecord = {
        ...activeList[activeIdx],
        message: trimmed,
        tone,
        icon: options.icon,
        duration,
        dismissible,
        action: options.action,
        secondaryAction: options.secondaryAction,
        testId: options.testId,
        onDismiss: options.onDismiss,
        exiting: false,
      };
      commitActiveToasts([...activeList.slice(0, activeIdx), updated, ...activeList.slice(activeIdx + 1)]);
      setTopLayerSeq((n) => n + 1);
      pausedRemainingMs.delete(options.id);
      startAutoTimer(options.id, duration);
      return options.id;
    }
    const qIdx = queue.findIndex((item) => item.id === options.id);
    if (qIdx !== -1) {
      queue[qIdx] = {
        ...queue[qIdx],
        message: trimmed,
        tone,
        icon: options.icon,
        duration,
        dismissible,
        action: options.action,
        secondaryAction: options.secondaryAction,
        testId: options.testId,
        onDismiss: options.onDismiss,
      };
      return options.id;
    }
  }

  // 2. Deduplicate identical passive toasts: refresh timer ONLY if currently active;
  // queued matches keep waiting so their timer never expires before they are shown.
  const isPassive = !options?.id && !options?.action && !options?.secondaryAction && !options?.onDismiss;
  if (isPassive) {
    const match = (item: ToastRecord) =>
      !item.exiting &&
      item.tone === tone &&
      item.message === trimmed &&
      !item.action &&
      !item.secondaryAction &&
      !item.onDismiss;
    const activeDuplicate = activeList.find(match);
    if (activeDuplicate) {
      setTopLayerSeq((n) => n + 1);
      const reasons = pauseReasons.get(activeDuplicate.id);
      if (reasons && reasons.size > 0) {
        pausedRemainingMs.set(activeDuplicate.id, activeDuplicate.duration);
      } else {
        startAutoTimer(activeDuplicate.id, activeDuplicate.duration);
      }
      return activeDuplicate.id;
    }
    const queuedDuplicate = queue.find(match);
    if (queuedDuplicate) {
      return queuedDuplicate.id;
    }
  }

  const id = options?.id ?? nextId();
  const record: ToastRecord = {
    id,
    message: trimmed,
    tone,
    icon: options?.icon,
    duration,
    dismissible,
    action: options?.action,
    secondaryAction: options?.secondaryAction,
    testId: options?.testId,
    onDismiss: options?.onDismiss,
    exiting: false,
    createdAt: Date.now(),
  };

  if (activeList.length < MAX_VISIBLE) {
    commitActiveToasts([...activeList, record]);
    setTopLayerSeq((n) => n + 1);
    startAutoTimer(id, duration);
  } else {
    queue.push(record);
  }
  return id;
}

export function pauseToastTimer(id: string, reason: ToastPauseReason = 'hover'): void {
  const item = activeList.find((entry) => entry.id === id && !entry.exiting);
  if (!item) return;
  let reasons = pauseReasons.get(id);
  if (!reasons) {
    reasons = new Set();
    pauseReasons.set(id, reasons);
  }
  reasons.add(reason);

  const handle = autoTimers.get(id);
  if (handle === undefined) return;
  clearTimeout(handle);
  autoTimers.delete(id);
  const expireAt = expireAtMs.get(id);
  expireAtMs.delete(id);
  if (expireAt === undefined) return;
  pausedRemainingMs.set(id, Math.max(expireAt - Date.now(), MIN_RESUME_REMAINING_MS));
}

export function resumeToastTimer(id: string, reason: ToastPauseReason = 'hover'): void {
  const reasons = pauseReasons.get(id);
  if (reasons) {
    reasons.delete(reason);
    if (reasons.size > 0) return;
    pauseReasons.delete(id);
  }
  const remaining = pausedRemainingMs.get(id);
  if (remaining === undefined) return;
  pausedRemainingMs.delete(id);
  startAutoTimer(id, remaining);
}

export function pauseAllToastTimers(reason: ToastPauseReason = 'hidden'): void {
  for (const item of activeList) {
    if (!item.exiting) pauseToastTimer(item.id, reason);
  }
}

export function resumeAllToastTimers(reason: ToastPauseReason = 'hidden'): void {
  for (const item of activeList) {
    if (!item.exiting) resumeToastTimer(item.id, reason);
  }
}

export function setToastAnchor(key: string, rect: ToastAnchorRect): void {
  const existing = anchorState[key];
  if (
    existing &&
    Math.abs(existing.clearancePx - rect.clearancePx) < 1 &&
    ((existing.centerX === undefined && rect.centerX === undefined) ||
      (existing.centerX !== undefined && rect.centerX !== undefined && Math.abs(existing.centerX - rect.centerX) < 1))
  ) {
    return;
  }
  commitAnchorMap({ ...anchorState, [key]: rect });
}

export function clearToastAnchor(key: string): void {
  if (!(key in anchorState)) return;
  const next = { ...anchorState };
  delete next[key];
  commitAnchorMap(next);
}

/**
 * Observes a bottom-anchored floating dock (e.g. composer or inbox batch bar)
 * so toasts float cleanly 12px above it and align with its horizontal center.
 */
export function observeToastBottomAnchor(key: string, element: HTMLElement): () => void {
  const measure = () => {
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0 || typeof window === 'undefined') {
      clearToastAnchor(key);
      return;
    }
    const bottomClearance = Math.max(0, window.innerHeight - rect.top);
    setToastAnchor(key, {
      clearancePx: bottomClearance,
      centerX: rect.left + rect.width / 2,
    });
  };

  anchorRemeasurers.set(key, measure);
  measure();
  let observer: ResizeObserver | undefined;
  if (typeof ResizeObserver !== 'undefined') {
    observer = new ResizeObserver(measure);
    observer.observe(element);
  }
  window.addEventListener('resize', measure, { passive: true });

  return () => {
    anchorRemeasurers.delete(key);
    observer?.disconnect();
    window.removeEventListener('resize', measure);
    clearToastAnchor(key);
  };
}

/**
 * Returns a reactive ref callback that registers an element under a unique
 * per-instance key so simultaneous split panes never clobber each other's anchor.
 */
export function useToastBottomAnchor(prefix: string, active: () => boolean = () => true): (el: HTMLElement) => void {
  const instanceKey = `${prefix}-${++anchorSeq}`;
  const [element, setElement] = createSignal<HTMLElement>();
  createEffect(
    () => (active() ? element() : undefined),
    (el) => {
      if (!el) return;
      return observeToastBottomAnchor(instanceKey, el);
    },
  );
  return setElement;
}

export function resolveToastViewportPosition(): { bottomPx: number; leftCss: string } {
  const entries = Object.values(anchorMap());
  if (entries.length === 0) {
    return { bottomPx: DEFAULT_BOTTOM_OFFSET_PX, leftCss: '50%' };
  }
  let topAnchor: ToastAnchorRect | undefined;
  for (const entry of entries) {
    if (!topAnchor || entry.clearancePx > topAnchor.clearancePx) {
      topAnchor = entry;
    }
  }
  const bottomPx =
    topAnchor && topAnchor.clearancePx > 0
      ? Math.round(topAnchor.clearancePx + CLEARANCE_GAP_PX)
      : DEFAULT_BOTTOM_OFFSET_PX;

  let leftCss = '50%';
  if (topAnchor?.centerX !== undefined && Number.isFinite(topAnchor.centerX) && topAnchor.centerX > 0) {
    const vw = typeof window !== 'undefined' ? window.innerWidth : 0;
    if (vw > 0) {
      const halfSafeWidth = Math.min(MAX_TOAST_WIDTH_PX / 2, Math.max(0, (vw - VIEWPORT_EDGE_INSET_PX * 2) / 2));
      const minCenter = halfSafeWidth + VIEWPORT_EDGE_INSET_PX;
      const maxCenter = Math.max(minCenter, vw - halfSafeWidth - VIEWPORT_EDGE_INSET_PX);
      const clamped = Math.min(maxCenter, Math.max(minCenter, topAnchor.centerX));
      leftCss = `${Math.round(clamped)}px`;
    } else {
      leftCss = `${Math.round(topAnchor.centerX)}px`;
    }
  }
  return { bottomPx, leftCss };
}

export function useActiveToasts(): () => ToastRecord[] {
  return activeToasts;
}

export function useToastTopLayerSeq(): () => number {
  return topLayerSeq;
}

export const toast = {
  show: showInternal,
  neutral(message: string, options?: Omit<ToastOptions, 'tone'>): string {
    return showInternal(message, { ...options, tone: 'neutral' });
  },
  info(message: string, options?: Omit<ToastOptions, 'tone'>): string {
    return showInternal(message, { ...options, tone: 'info' });
  },
  success(message: string, options?: Omit<ToastOptions, 'tone'>): string {
    return showInternal(message, { ...options, tone: 'success' });
  },
  warning(message: string, options?: Omit<ToastOptions, 'tone'>): string {
    return showInternal(message, { ...options, tone: 'warning' });
  },
  error(message: string, options?: Omit<ToastOptions, 'tone'>): string {
    return showInternal(message, { ...options, tone: 'error' });
  },
  dismiss: beginExit,
  dismissAll(): void {
    const pending = queue.splice(0, queue.length);
    for (const item of pending) item.onDismiss?.();
    for (const item of [...activeList]) beginExit(item.id);
  },
  pause: pauseToastTimer,
  resume: resumeToastTimer,
  /** Synchronous hard reset intended for test cleanup. */
  reset(): void {
    for (const handle of autoTimers.values()) clearTimeout(handle);
    for (const handle of exitTimers.values()) clearTimeout(handle);
    autoTimers.clear();
    exitTimers.clear();
    expireAtMs.clear();
    pausedRemainingMs.clear();
    pauseReasons.clear();
    anchorRemeasurers.clear();
    queue.splice(0, queue.length);
    commitActiveToasts([]);
    commitAnchorMap({});
  },
};
