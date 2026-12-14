export const DEFAULT_ANDROID_WEBVIEW_SLOTS = 3;

export type WebViewSlotPriority = 'inline' | 'modal';

interface SlotEntry {
  id: string;
  priority: WebViewSlotPriority;
}

export interface WebViewSlotPool {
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
 * and allows explicit tap-to-render promotion by evicting the oldest inline slot.
 */
export function createWebViewSlotPool(options?: { maxActiveSlots?: number; isEnforced?: boolean }): WebViewSlotPool {
  const maxActiveSlots = Math.max(1, options?.maxActiveSlots ?? DEFAULT_ANDROID_WEBVIEW_SLOTS);
  const isEnforced = options?.isEnforced ?? true;
  const active: SlotEntry[] = [];
  const listeners = new Set<() => void>();
  let backgrounded = false;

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

  return {
    acquire(id: string, opts?: { priority?: WebViewSlotPriority }): boolean {
      if (!isEnforced) return true;
      if (backgrounded) return false;
      const priority = opts?.priority ?? 'inline';
      if (findIndex(id) >= 0) return true;
      if (active.length < maxActiveSlots) {
        active.push({ id, priority });
        notify();
        return true;
      }
      if (priority === 'modal' && evictOldest(true)) {
        active.push({ id, priority });
        notify();
        return true;
      }
      return false;
    },

    promote(id: string, opts?: { priority?: WebViewSlotPriority }): boolean {
      if (!isEnforced) return true;
      if (backgrounded) return false;
      const priority = opts?.priority ?? 'inline';
      if (findIndex(id) >= 0) return true;
      while (active.length >= maxActiveSlots) {
        if (!evictOldest(true)) break;
      }
      active.push({ id, priority });
      notify();
      return true;
    },

    release(id: string): void {
      const idx = findIndex(id);
      if (idx < 0) return;
      active.splice(idx, 1);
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
      if (next && active.length > 0) {
        active.length = 0;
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
