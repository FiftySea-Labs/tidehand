import type { ReiconName } from '../Reicon';

export type MobileToastTone = 'neutral' | 'info' | 'success' | 'warning' | 'error';

export interface MobileToastAction {
  label: string;
  onPress: () => void;
  /** Emphasizes the action with TideHand's accent tint (e.g. Undo). */
  accent?: boolean;
  icon?: ReiconName;
  keepOpen?: boolean;
}

export interface MobileToastOptions {
  id?: string;
  tone?: MobileToastTone;
  icon?: ReiconName;
  duration?: number;
  dismissible?: boolean;
  action?: MobileToastAction;
  secondaryAction?: MobileToastAction;
  onDismiss?: () => void;
}

export interface MobileToastRecord {
  id: string;
  message: string;
  tone: MobileToastTone;
  icon?: ReiconName;
  duration: number;
  dismissible: boolean;
  action?: MobileToastAction;
  secondaryAction?: MobileToastAction;
  onDismiss?: () => void;
  exiting: boolean;
  createdAt: number;
}

export interface MobileKeyboardAnchor {
  /** Bottom offset when the software keyboard is closed (insets + dock height). */
  closedBottom: number;
  /** Measured height of the keyboard-attached composer dock. */
  height: number;
}

export interface MobileToastSnapshot {
  items: readonly MobileToastRecord[];
  /** Highest fixed bottom bar clearance (e.g. FloatingGlassTabBar, Inbox batch bar). */
  bottomClearance: number;
  /** Active keyboard-attached composer clearance when closed. */
  composerClosedBottom: number;
  /** Active keyboard-attached composer height when lifted above the software keyboard. */
  composerHeight: number;
}

const MAX_VISIBLE = 3;
const EXIT_DURATION_MS = 140;
const MIN_RESUME_REMAINING_MS = 1000;

const DEFAULT_TONE_DURATION: Record<MobileToastTone, number> = {
  neutral: 2400,
  info: 2800,
  success: 2600,
  warning: 3600,
  error: 4500,
};

let activeItems: MobileToastRecord[] = [];
let reduceMotionEnabled = false;
let appBackgrounded = false;
const queue: MobileToastRecord[] = [];
const autoTimers = new Map<string, ReturnType<typeof setTimeout>>();
const exitTimers = new Map<string, ReturnType<typeof setTimeout>>();
const expireAtMs = new Map<string, number>();
const pausedRemainingMs = new Map<string, number>();
const clearances = new Map<string, number>();
const keyboardAnchors = new Map<string, MobileKeyboardAnchor>();
const listeners = new Set<() => void>();
let snapshot: MobileToastSnapshot = {
  items: activeItems,
  bottomClearance: 0,
  composerClosedBottom: 0,
  composerHeight: 0,
};
let seq = 0;

function computeClearances(): { bottomClearance: number; composerClosedBottom: number; composerHeight: number } {
  let bottomClearance = 0;
  for (const val of clearances.values()) {
    if (val > bottomClearance) bottomClearance = val;
  }
  let composerClosedBottom = 0;
  let composerHeight = 0;
  for (const anchor of keyboardAnchors.values()) {
    if (anchor.closedBottom > composerClosedBottom) composerClosedBottom = anchor.closedBottom;
    if (anchor.height > composerHeight) composerHeight = anchor.height;
  }
  return { bottomClearance, composerClosedBottom, composerHeight };
}

function emit(): void {
  snapshot = {
    items: activeItems,
    ...computeClearances(),
  };
  for (const listener of listeners) {
    listener();
  }
}

function nextId(): string {
  seq += 1;
  return `th-mtoast-${seq}`;
}

function clearItemAutoTimer(id: string): void {
  const handle = autoTimers.get(id);
  if (handle !== undefined) clearTimeout(handle);
  autoTimers.delete(id);
  expireAtMs.delete(id);
}

function clearItemExitTimer(id: string): void {
  const handle = exitTimers.get(id);
  if (handle !== undefined) clearTimeout(handle);
  exitTimers.delete(id);
}

function startItemTimer(id: string, duration: number): void {
  clearItemAutoTimer(id);
  if (duration <= 0) return;
  if (appBackgrounded) {
    pausedRemainingMs.set(id, duration);
    return;
  }
  expireAtMs.set(id, Date.now() + duration);
  const handle = setTimeout(() => {
    beginExitInternal(id);
  }, duration);
  autoTimers.set(id, handle);
}

function admitQueued(): void {
  if (activeItems.length >= MAX_VISIBLE || queue.length === 0) return;
  const added: MobileToastRecord[] = [];
  while (activeItems.length + added.length < MAX_VISIBLE && queue.length > 0) {
    added.push(queue.shift()!);
  }
  if (added.length === 0) return;
  activeItems = [...activeItems, ...added];
  for (const item of added) {
    startItemTimer(item.id, item.duration);
  }
}

function finalizeRemoveInternal(id: string): void {
  clearItemAutoTimer(id);
  clearItemExitTimer(id);
  pausedRemainingMs.delete(id);
  const idx = activeItems.findIndex((item) => item.id === id);
  if (idx === -1) return;
  const removed = activeItems[idx];
  activeItems = [...activeItems.slice(0, idx), ...activeItems.slice(idx + 1)];
  admitQueued();
  emit();
  removed.onDismiss?.();
}

function beginExitInternal(id: string, immediate = false): void {
  const idx = activeItems.findIndex((item) => item.id === id);
  if (idx === -1) {
    const qIdx = queue.findIndex((item) => item.id === id);
    if (qIdx !== -1) {
      const [removed] = queue.splice(qIdx, 1);
      removed.onDismiss?.();
    }
    return;
  }
  const current = activeItems[idx];
  if (current.exiting && !immediate) return;
  clearItemAutoTimer(id);
  pausedRemainingMs.delete(id);

  if (immediate || reduceMotionEnabled) {
    finalizeRemoveInternal(id);
    return;
  }

  activeItems = [...activeItems.slice(0, idx), { ...current, exiting: true }, ...activeItems.slice(idx + 1)];
  emit();

  clearItemExitTimer(id);
  const handle = setTimeout(() => {
    finalizeRemoveInternal(id);
  }, EXIT_DURATION_MS);
  exitTimers.set(id, handle);
}

function resolveDuration(tone: MobileToastTone, options?: MobileToastOptions): number {
  if (options?.duration !== undefined) return options.duration;
  const base = DEFAULT_TONE_DURATION[tone];
  if (options?.action || options?.secondaryAction) {
    return Math.max(base, 5000);
  }
  return base;
}

function showInternal(message: string, options?: MobileToastOptions): string {
  const trimmed = message.trim();
  if (!trimmed) return '';
  const tone: MobileToastTone = options?.tone ?? 'neutral';
  const duration = resolveDuration(tone, options);
  const dismissible = options?.dismissible ?? tone === 'error';

  // Replace in-place when stable id is supplied.
  if (options?.id) {
    const activeIdx = activeItems.findIndex((item) => item.id === options.id);
    if (activeIdx !== -1) {
      clearItemExitTimer(options.id);
      const updated: MobileToastRecord = {
        ...activeItems[activeIdx],
        message: trimmed,
        tone,
        icon: options.icon,
        duration,
        dismissible,
        action: options.action,
        secondaryAction: options.secondaryAction,
        onDismiss: options.onDismiss,
        exiting: false,
      };
      activeItems = [...activeItems.slice(0, activeIdx), updated, ...activeItems.slice(activeIdx + 1)];
      pausedRemainingMs.delete(options.id);
      startItemTimer(options.id, duration);
      emit();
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
        onDismiss: options.onDismiss,
      };
      return options.id;
    }
  }

  // Deduplicate identical passive toasts: refresh timer ONLY for active toasts;
  // queued toasts keep waiting without prematurely starting a timer.
  const isPassive = !options?.id && !options?.action && !options?.secondaryAction && !options?.onDismiss;
  if (isPassive) {
    const match = (item: MobileToastRecord) =>
      !item.exiting &&
      item.tone === tone &&
      item.message === trimmed &&
      !item.action &&
      !item.secondaryAction &&
      !item.onDismiss;
    const activeDuplicate = activeItems.find(match);
    if (activeDuplicate) {
      if (appBackgrounded) {
        pausedRemainingMs.set(activeDuplicate.id, activeDuplicate.duration);
      } else {
        startItemTimer(activeDuplicate.id, activeDuplicate.duration);
      }
      return activeDuplicate.id;
    }
    const queuedDuplicate = queue.find(match);
    if (queuedDuplicate) {
      return queuedDuplicate.id;
    }
  }

  const id = options?.id ?? nextId();
  const record: MobileToastRecord = {
    id,
    message: trimmed,
    tone,
    icon: options?.icon,
    duration,
    dismissible,
    action: options?.action,
    secondaryAction: options?.secondaryAction,
    onDismiss: options?.onDismiss,
    exiting: false,
    createdAt: Date.now(),
  };

  if (activeItems.length < MAX_VISIBLE) {
    activeItems = [...activeItems, record];
    startItemTimer(id, duration);
    emit();
  } else {
    queue.push(record);
  }
  return id;
}

export function setMobileToastReduceMotion(enabled: boolean): void {
  reduceMotionEnabled = enabled;
}

export function pauseAllMobileToastTimers(): void {
  appBackgrounded = true;
  for (const item of activeItems) {
    if (item.exiting) continue;
    const handle = autoTimers.get(item.id);
    if (handle === undefined) continue;
    clearTimeout(handle);
    autoTimers.delete(item.id);
    const expireAt = expireAtMs.get(item.id);
    expireAtMs.delete(item.id);
    if (expireAt !== undefined) {
      pausedRemainingMs.set(item.id, Math.max(expireAt - Date.now(), MIN_RESUME_REMAINING_MS));
    }
  }
}

export function resumeAllMobileToastTimers(): void {
  appBackgrounded = false;
  for (const item of activeItems) {
    if (item.exiting) continue;
    const remaining = pausedRemainingMs.get(item.id);
    if (remaining === undefined) continue;
    pausedRemainingMs.delete(item.id);
    startItemTimer(item.id, remaining);
  }
}

export function setMobileToastClearance(key: string, px: number): void {
  const normalized = Math.max(0, Math.round(px));
  const prev = clearances.get(key) ?? 0;
  if (normalized === 0) {
    if (!clearances.has(key)) return;
    clearances.delete(key);
    emit();
    return;
  }
  if (prev === normalized) return;
  clearances.set(key, normalized);
  emit();
}

export function clearMobileToastClearance(key: string): void {
  if (!clearances.has(key)) return;
  clearances.delete(key);
  emit();
}

export function setMobileToastKeyboardAnchor(key: string, anchor: MobileKeyboardAnchor): void {
  const closedBottom = Math.max(0, Math.round(anchor.closedBottom));
  const height = Math.max(0, Math.round(anchor.height));
  if (closedBottom === 0 && height === 0) {
    if (!keyboardAnchors.has(key)) return;
    keyboardAnchors.delete(key);
    emit();
    return;
  }
  const prev = keyboardAnchors.get(key);
  if (prev && prev.closedBottom === closedBottom && prev.height === height) return;
  keyboardAnchors.set(key, { closedBottom, height });
  emit();
}

export function clearMobileToastKeyboardAnchor(key: string): void {
  if (!keyboardAnchors.has(key)) return;
  keyboardAnchors.delete(key);
  emit();
}

export function subscribeMobileToast(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getMobileToastSnapshot(): MobileToastSnapshot {
  return snapshot;
}

export const mobileToast = {
  show: showInternal,
  neutral(message: string, options?: Omit<MobileToastOptions, 'tone'>): string {
    return showInternal(message, { ...options, tone: 'neutral' });
  },
  info(message: string, options?: Omit<MobileToastOptions, 'tone'>): string {
    return showInternal(message, { ...options, tone: 'info' });
  },
  success(message: string, options?: Omit<MobileToastOptions, 'tone'>): string {
    return showInternal(message, { ...options, tone: 'success' });
  },
  warning(message: string, options?: Omit<MobileToastOptions, 'tone'>): string {
    return showInternal(message, { ...options, tone: 'warning' });
  },
  error(message: string, options?: Omit<MobileToastOptions, 'tone'>): string {
    return showInternal(message, { ...options, tone: 'error' });
  },
  dismiss(id: string, options?: { immediate?: boolean }): void {
    beginExitInternal(id, Boolean(options?.immediate));
  },
  dismissAll(): void {
    const queued = queue.splice(0, queue.length);
    for (const item of queued) item.onDismiss?.();
    const ids = activeItems.map((item) => item.id);
    for (const id of ids) beginExitInternal(id);
  },
  reset(): void {
    for (const handle of autoTimers.values()) clearTimeout(handle);
    for (const handle of exitTimers.values()) clearTimeout(handle);
    autoTimers.clear();
    exitTimers.clear();
    expireAtMs.clear();
    pausedRemainingMs.clear();
    queue.splice(0, queue.length);
    activeItems = [];
    clearances.clear();
    keyboardAnchors.clear();
    reduceMotionEnabled = false;
    appBackgrounded = false;
    emit();
  },
};
