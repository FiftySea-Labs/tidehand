export interface WebViewLifetimeGuard {
  isCurrent: () => boolean;
  finish: () => boolean;
}

/**
 * Pure per-mount lifetime guard preventing stale `onRenderProcessGone`,
 * `onContentProcessDidTerminate`, `onError`, or `onLoadEnd` events from a dying
 * or superseded WebView instance from clobbering a freshly mounted replacement.
 */
export function createWebViewLifetimeGuard(): {
  guard: WebViewLifetimeGuard;
  activate: () => void;
  deactivate: () => void;
} {
  let active = false;
  let finished = false;
  return {
    guard: {
      isCurrent: () => active && !finished,
      finish: () => {
        if (!active || finished) return false;
        finished = true;
        active = false;
        return true;
      },
    },
    activate: () => {
      if (!finished) active = true;
    },
    deactivate: () => {
      active = false;
    },
  };
}

export const DEFAULT_ANDROID_WEBVIEW_SLOTS = 3;

export type WebViewSlotPriority = 'inline' | 'modal';

interface SlotEntry {
  id: string;
  priority: WebViewSlotPriority;
}

interface RegisteredEntry {
  id: string;
  priority: WebViewSlotPriority;
  order: number;
}

export interface WebViewSlotPool {
  register(id: string, options?: { priority?: WebViewSlotPriority }): () => void;
  acquire(id: string, options?: { priority?: WebViewSlotPriority }): boolean;
  promote(id: string, options?: { priority?: WebViewSlotPriority }): boolean;
  release(id: string): void;
  hasSlot(id: string): boolean;
  getActiveCount(): number;
  isBackgrounded(): boolean;
  setBackgrounded(backgrounded: boolean): void;
  subscribe(listener: () => void): () => void;
}

/**
 * Bounded WebView concurrency pool for Android.
 * Caps simultaneously mounted Chromium renderer surfaces (default 3) to prevent
 * low-memory OOM evictions, releases all slots when the app enters background,
 * centrally schedules foreground re-allocation with strict `modal` > `inline`
 * priority, and allows explicit tap-to-render promotion by evicting the oldest
 * inline slot.
 */
export function createWebViewSlotPool(options?: { maxActiveSlots?: number; isEnforced?: boolean }): WebViewSlotPool {
  const maxActiveSlots = Math.max(1, options?.maxActiveSlots ?? DEFAULT_ANDROID_WEBVIEW_SLOTS);
  const isEnforced = options?.isEnforced ?? true;
  const active: SlotEntry[] = [];
  const registered = new Map<string, RegisteredEntry>();
  const listeners = new Set<() => void>();
  let backgrounded = false;
  let registrationOrder = 0;

  const notify = () => {
    for (const listener of [...listeners]) {
      listener();
    }
  };

  const findIndex = (id: string) => active.findIndex((entry) => entry.id === id);

  const evictOldest = (preferInline: boolean): boolean => {
    if (active.length === 0) return false;
    if (preferInline) {
      const inlineIdx = active.findIndex((entry) => entry.priority === 'inline');
      if (inlineIdx >= 0) {
        active.splice(inlineIdx, 1);
        return true;
      }
    }
    active.shift();
    return true;
  };

  const sortRegisteredByPriority = (entries: RegisteredEntry[]): RegisteredEntry[] =>
    entries.sort((a, b) => {
      if (a.priority !== b.priority) {
        return a.priority === 'modal' ? -1 : 1;
      }
      // Prefer the most recently mounted modal when >maxActiveSlots modals coexist; preserve mount order for inline cards.
      if (a.priority === 'modal') {
        return b.order - a.order;
      }
      return a.order - b.order;
    });

  const allocateSlotWithoutNotify = (id: string, priority: WebViewSlotPriority): boolean => {
    if (!isEnforced) return true;
    if (backgrounded) return false;
    const existingIdx = findIndex(id);
    if (existingIdx >= 0) {
      active[existingIdx] = { id, priority };
      return true;
    }
    if (active.length < maxActiveSlots) {
      active.push({ id, priority });
      return true;
    }
    if (priority === 'modal' && evictOldest(true)) {
      active.push({ id, priority });
      return true;
    }
    return false;
  };

  const backfillWaitingRegisteredWithoutNotify = (): void => {
    if (!isEnforced || backgrounded || active.length >= maxActiveSlots) return;
    const waiting = sortRegisteredByPriority([...registered.values()].filter((entry) => findIndex(entry.id) < 0));
    for (const entry of waiting) {
      if (active.length >= maxActiveSlots) break;
      active.push({ id: entry.id, priority: entry.priority });
    }
  };

  const scheduleForegroundSlotsWithoutNotify = (): void => {
    if (!isEnforced || backgrounded) return;
    active.length = 0;
    const candidates = sortRegisteredByPriority([...registered.values()]);
    for (const entry of candidates) {
      if (active.length >= maxActiveSlots) break;
      active.push({ id: entry.id, priority: entry.priority });
    }
  };

  return {
    register(id: string, opts?: { priority?: WebViewSlotPriority }): () => void {
      const priority = opts?.priority ?? 'inline';
      const entry: RegisteredEntry = { id, priority, order: ++registrationOrder };
      registered.set(id, entry);
      if (isEnforced && !backgrounded) {
        allocateSlotWithoutNotify(id, priority);
        notify();
      }
      let disposed = false;
      return () => {
        if (disposed) return;
        disposed = true;
        if (registered.get(id) === entry) {
          registered.delete(id);
        }
        const idx = findIndex(id);
        if (idx >= 0) {
          active.splice(idx, 1);
          backfillWaitingRegisteredWithoutNotify();
          notify();
        }
      };
    },

    acquire(id: string, opts?: { priority?: WebViewSlotPriority }): boolean {
      if (!isEnforced) return true;
      if (backgrounded) return false;
      const priority = opts?.priority ?? 'inline';
      const hadBefore = findIndex(id) >= 0;
      const granted = allocateSlotWithoutNotify(id, priority);
      if (granted && !hadBefore) {
        notify();
      }
      return granted;
    },

    promote(id: string, opts?: { priority?: WebViewSlotPriority }): boolean {
      if (!isEnforced) return true;
      if (backgrounded) return false;
      const priority = opts?.priority ?? 'inline';
      const existingReg = registered.get(id);
      if (existingReg) {
        existingReg.priority = priority;
        existingReg.order = ++registrationOrder;
      }
      if (findIndex(id) >= 0) return true;
      while (active.length >= maxActiveSlots) {
        if (!evictOldest(true)) break;
      }
      active.push({ id, priority });
      notify();
      return true;
    },

    release(id: string): void {
      registered.delete(id);
      const idx = findIndex(id);
      if (idx < 0) return;
      active.splice(idx, 1);
      backfillWaitingRegisteredWithoutNotify();
      notify();
    },

    hasSlot(id: string): boolean {
      if (!isEnforced) return true;
      if (backgrounded) return false;
      return findIndex(id) >= 0;
    },

    getActiveCount(): number {
      return active.length;
    },

    isBackgrounded(): boolean {
      return backgrounded;
    },

    setBackgrounded(next: boolean): void {
      if (backgrounded === next) return;
      backgrounded = next;
      if (next) {
        active.length = 0;
      } else {
        scheduleForegroundSlotsWithoutNotify();
      }
      notify();
    },

    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export interface WebViewRecoveryOutcome {
  action: 'remount' | 'fallback';
  status: 'active' | 'recovering' | 'crashed';
  remountKey: number;
}

export interface WebViewRecoveryMachine {
  getState(): { status: 'active' | 'recovering' | 'crashed'; remountKey: number; crashCount: number };
  onProcessTerminated(): WebViewRecoveryOutcome;
  retry(): { status: 'active'; remountKey: number };
  reset(): void;
}

/**
 * Recovery state machine for Android `onRenderProcessGone` and iOS
 * `onContentProcessDidTerminate`. Automatically remounts up to `maxAutoRemounts`
 * times, then settles on a calm retryable placeholder so the host app never
 * crashes or enters an infinite remount loop.
 */
export function createWebViewRecoveryMachine(options?: { maxAutoRemounts?: number }): WebViewRecoveryMachine {
  const maxAutoRemounts = Math.max(0, options?.maxAutoRemounts ?? 1);
  let status: 'active' | 'recovering' | 'crashed' = 'active';
  let remountKey = 0;
  let crashCount = 0;

  return {
    getState() {
      return { status, remountKey, crashCount };
    },

    onProcessTerminated(): WebViewRecoveryOutcome {
      crashCount += 1;
      if (crashCount <= maxAutoRemounts) {
        remountKey += 1;
        status = 'recovering';
        return { action: 'remount', status, remountKey };
      }
      status = 'crashed';
      return { action: 'fallback', status, remountKey };
    },

    retry(): { status: 'active'; remountKey: number } {
      crashCount = 0;
      remountKey += 1;
      status = 'active';
      return { status, remountKey };
    },

    reset(): void {
      crashCount = 0;
      status = 'active';
    },
  };
}

/**
 * Injected before page scripts execute in zero-persistence sandboxed WebViews
 * (`domStorageEnabled={false}`). Only installs an isolated in-memory Storage shim
 * when touching `window.localStorage` or `window.sessionStorage` throws (e.g.
 * `SecurityError`), keeping zero disk persistence while allowing interactive HTML
 * previews to run without uncaught storage exceptions.
 */
export const WEBVIEW_MEMORY_STORAGE_SHIM_JS = `(function(){
  function makeMemoryStorage(){
    var store = Object.create(null);
    return {
      get length(){ return Object.keys(store).length; },
      key: function(i){ var ks = Object.keys(store); return i >= 0 && i < ks.length ? ks[i] : null; },
      getItem: function(k){ var key = String(k); return Object.prototype.hasOwnProperty.call(store, key) ? store[key] : null; },
      setItem: function(k, v){ store[String(k)] = String(v); },
      removeItem: function(k){ delete store[String(k)]; },
      clear: function(){ store = Object.create(null); }
    };
  }
  function ensureStorage(name){
    try {
      var s = window[name];
      if (s && typeof s.setItem === 'function') {
        s.setItem('__th_storage_probe__', '1');
        s.removeItem('__th_storage_probe__');
        return;
      }
    } catch (_err) {
      // Fall through and install an isolated in-memory Storage shim.
    }
    try {
      Object.defineProperty(window, name, {
        configurable: true,
        enumerable: true,
        value: makeMemoryStorage()
      });
    } catch (_defineErr) {
      // Ignore locked host globals.
    }
  }
  ensureStorage('localStorage');
  ensureStorage('sessionStorage');
})();true;`;

let sharedAndroidPool: WebViewSlotPool | null = null;

export function getSharedAndroidWebViewPool(isAndroid: boolean): WebViewSlotPool {
  if (!sharedAndroidPool) {
    sharedAndroidPool = createWebViewSlotPool({
      maxActiveSlots: DEFAULT_ANDROID_WEBVIEW_SLOTS,
      isEnforced: isAndroid,
    });
  }
  return sharedAndroidPool;
}
