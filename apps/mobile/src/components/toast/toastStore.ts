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
  createdAt: number;
}

export interface MobileToastSnapshot {
  items: readonly MobileToastRecord[];
  bottomClearance: number;
}

const MAX_VISIBLE = 3;

const DEFAULT_TONE_DURATION: Record<MobileToastTone, number> = {
  neutral: 2400,
  info: 2800,
  success: 2600,
  warning: 3600,
  error: 4500,
};

let activeItems: MobileToastRecord[] = [];
const queue: MobileToastRecord[] = [];
const timers = new Map<string, ReturnType<typeof setTimeout>>();
const clearances = new Map<string, number>();
const listeners = new Set<() => void>();
let snapshot: MobileToastSnapshot = { items: activeItems, bottomClearance: 0 };
let seq = 0;

function computeMaxClearance(): number {
  let max = 0;
  for (const val of clearances.values()) {
    if (val > max) max = val;
  }
  return max;
}

function emit(): void {
  snapshot = {
    items: activeItems,
    bottomClearance: computeMaxClearance(),
  };
  for (const listener of listeners) {
    listener();
  }
}

function nextId(): string {
  seq += 1;
  return `th-mtoast-${seq}`;
}

function clearItemTimer(id: string): void {
  const handle = timers.get(id);
  if (handle !== undefined) clearTimeout(handle);
  timers.delete(id);
}

function startItemTimer(id: string, duration: number): void {
  clearItemTimer(id);
  if (duration <= 0) return;
  const handle = setTimeout(() => {
    dismissInternal(id);
  }, duration);
  timers.set(id, handle);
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

function dismissInternal(id: string): void {
  clearItemTimer(id);
  const idx = activeItems.findIndex((item) => item.id === id);
  if (idx !== -1) {
    const removed = activeItems[idx];
    activeItems = [...activeItems.slice(0, idx), ...activeItems.slice(idx + 1)];
    admitQueued();
    emit();
    removed.onDismiss?.();
    return;
  }
  const qIdx = queue.findIndex((item) => item.id === id);
  if (qIdx !== -1) {
    const [removed] = queue.splice(qIdx, 1);
    removed.onDismiss?.();
  }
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
      };
      activeItems = [...activeItems.slice(0, activeIdx), updated, ...activeItems.slice(activeIdx + 1)];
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

  // Deduplicate identical passive toasts.
  const isPassive = !options?.id && !options?.action && !options?.secondaryAction && !options?.onDismiss;
  if (isPassive) {
    const match = (item: MobileToastRecord) =>
      item.tone === tone && item.message === trimmed && !item.action && !item.secondaryAction && !item.onDismiss;
    const duplicate = activeItems.find(match) ?? queue.find(match);
    if (duplicate) {
      startItemTimer(duplicate.id, duplicate.duration);
      return duplicate.id;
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
  dismiss: dismissInternal,
  dismissAll(): void {
    const queued = queue.splice(0, queue.length);
    for (const item of queued) item.onDismiss?.();
    const ids = activeItems.map((item) => item.id);
    for (const id of ids) dismissInternal(id);
  },
  reset(): void {
    for (const handle of timers.values()) clearTimeout(handle);
    timers.clear();
    queue.splice(0, queue.length);
    activeItems = [];
    clearances.clear();
    emit();
  },
};
