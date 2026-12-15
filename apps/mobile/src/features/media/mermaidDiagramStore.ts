import { sha256 } from '@noble/hashes/sha2';
import { repairMermaidSource } from '@tidehand/composer-kit';
import {
  MERMAID_IDLE_UNMOUNT_MS,
  MERMAID_JOB_TIMEOUT_MS,
  MERMAID_MAX_SOURCE_BYTES,
  sanitizeMermaidBgColor,
  type MermaidHostInboundMessage,
  type MermaidRenderJobPayload,
  type MermaidThemeMode,
} from './mermaidWebViewHtml';

export const MERMAID_LRU_CACHE_LIMIT = 32;
export const MERMAID_MAX_CRASH_RETRIES_PER_JOB = 1;
export const MERMAID_MAX_BOOT_CRASH_RETRIES = 1;
export const MERMAID_BOOT_TIMEOUT_MS = 8_000;

export interface MermaidCachedRender {
  dataUrl: string;
  width: number;
  height: number;
  usedRepair: boolean;
}

export type MermaidDiagramEntryState =
  | { status: 'idle' }
  | { status: 'pending' }
  | { status: 'ready'; result: MermaidCachedRender }
  | { status: 'failed'; error: string };

export interface MermaidHostSnapshot {
  hostMounted: boolean;
  hostMountNonce: number;
  hostReady: boolean;
  activeJob: MermaidRenderJobPayload | null;
  pendingCount: number;
}

interface QueuedJob {
  cacheKey: string;
  payload: MermaidRenderJobPayload;
  crashRetries: number;
  resolvers: Array<(entry: MermaidDiagramEntryState) => void>;
}

export interface MermaidStoreClock {
  setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(id: ReturnType<typeof setTimeout>): void;
}

const DEFAULT_CLOCK: MermaidStoreClock = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id),
};

const utf8Encoder = new TextEncoder();

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

export function hashMermaidSource(source: string): string {
  return bytesToHex(sha256(utf8Encoder.encode(source.trim())));
}

export function buildMermaidCacheKey(source: string, themeMode: MermaidThemeMode, backgroundColor?: string): string {
  const safeBg = sanitizeMermaidBgColor(backgroundColor, themeMode);
  return `${themeMode}:${safeBg}:${hashMermaidSource(source)}`;
}

export function measureUtf8Bytes(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

export interface MermaidDiagramStore {
  getCacheEntry(cacheKey: string): MermaidCachedRender | undefined;
  getEntryState(source: string, themeMode: MermaidThemeMode, backgroundColor?: string): MermaidDiagramEntryState;
  requestRender(
    source: string,
    themeMode: MermaidThemeMode,
    backgroundColor?: string,
  ): Promise<MermaidDiagramEntryState>;
  getHostSnapshot(): MermaidHostSnapshot;
  subscribeHost(listener: () => void): () => void;
  subscribeEntry(cacheKey: string, listener: () => void): () => void;
  handleHostMessage(message: MermaidHostInboundMessage): void;
  handleHostCrash(): void;
  handleHostDetached(): void;
  handleHostSlotAvailability(available: boolean): void;
  handleRuntimeLoadError(error?: string): void;
  resetForTest(): void;
  getCacheSizeForTest(): number;
}

/**
 * Creates a self-contained single-instance offscreen Mermaid rendering queue & 32-entry
 * LRU cache store.
 *
 * Lifecycle invariants:
 * - Offscreen WebView mounts ONLY when the queue is non-empty (`hostMounted: true`).
 * - Jobs run strictly one at a time (serial FIFO) with deduplication for identical cache keys.
 * - Enforces 32 KiB source byte cap and 6000ms per-job timeout.
 * - On WebView crash (`handleHostCrash`), increments `hostMountNonce` to remount and retries
 *   the active job ONCE before failing gracefully and advancing to the next job.
 * - Automatically unmounts the offscreen WebView after 60s of idle time to reclaim memory.
 */
export function createMermaidDiagramStore(options?: {
  cacheLimit?: number;
  jobTimeoutMs?: number;
  bootTimeoutMs?: number;
  idleUnmountMs?: number;
  clock?: MermaidStoreClock;
}): MermaidDiagramStore {
  const cacheLimit = Math.max(1, options?.cacheLimit ?? MERMAID_LRU_CACHE_LIMIT);
  const jobTimeoutMs = Math.max(50, options?.jobTimeoutMs ?? MERMAID_JOB_TIMEOUT_MS);
  const bootTimeoutMs = Math.max(50, options?.bootTimeoutMs ?? MERMAID_BOOT_TIMEOUT_MS);
  const idleUnmountMs = Math.max(50, options?.idleUnmountMs ?? MERMAID_IDLE_UNMOUNT_MS);
  const clock = options?.clock ?? DEFAULT_CLOCK;

  const lruCache = new Map<string, MermaidCachedRender>();
  const failedCache = new Map<string, string>();
  const queue: QueuedJob[] = [];
  const inflightByKey = new Map<string, QueuedJob>();
  const hostListeners = new Set<() => void>();
  const entryListeners = new Map<string, Set<() => void>>();

  let hostMounted = false;
  let hostMountNonce = 0;
  let hostReady = false;
  let hostSlotAvailable = true;
  let activeJob: QueuedJob | null = null;
  let bootCrashRetries = 0;
  let jobSeq = 0;
  let jobTimer: ReturnType<typeof setTimeout> | null = null;
  let bootTimer: ReturnType<typeof setTimeout> | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let cachedHostSnapshot: MermaidHostSnapshot = {
    hostMounted: false,
    hostMountNonce: 0,
    hostReady: false,
    activeJob: null,
    pendingCount: 0,
  };

  function emitHost(): void {
    cachedHostSnapshot = {
      hostMounted,
      hostMountNonce,
      hostReady,
      activeJob: activeJob ? activeJob.payload : null,
      pendingCount: queue.length + (activeJob ? 1 : 0),
    };
    for (const listener of [...hostListeners]) {
      listener();
    }
  }

  function emitEntry(cacheKey: string): void {
    const listeners = entryListeners.get(cacheKey);
    if (!listeners) return;
    for (const listener of [...listeners]) {
      listener();
    }
  }

  function clearJobTimer(): void {
    if (jobTimer !== null) {
      clock.clearTimeout(jobTimer);
      jobTimer = null;
    }
  }

  function clearBootTimer(): void {
    if (bootTimer !== null) {
      clock.clearTimeout(bootTimer);
      bootTimer = null;
    }
  }

  function clearIdleTimer(): void {
    if (idleTimer !== null) {
      clock.clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function failAllPendingWithRuntimeError(error: string, options?: { cacheFailure?: boolean }): void {
    const cacheFailure = options?.cacheFailure ?? true;
    clearJobTimer();
    clearBootTimer();
    clearIdleTimer();
    bootCrashRetries = 0;
    hostMounted = false;
    hostReady = false;
    hostMountNonce += 1;

    const toFail: QueuedJob[] = [];
    if (activeJob) {
      toFail.push(activeJob);
      activeJob = null;
    }
    while (queue.length > 0) {
      toFail.push(queue.shift()!);
    }
    for (const job of toFail) {
      inflightByKey.delete(job.cacheKey);
      if (cacheFailure) {
        failedCache.set(job.cacheKey, error);
      }
      emitEntry(job.cacheKey);
      for (const resolve of job.resolvers) {
        resolve({ status: 'failed', error });
      }
    }
    emitHost();
  }

  function startBootTimer(): void {
    clearBootTimer();
    if (!hostMounted || hostReady || !hostSlotAvailable) return;
    bootTimer = clock.setTimeout(() => {
      bootTimer = null;
      if (!hostMounted || hostReady || !hostSlotAvailable) return;
      // Treat boot timeouts as transient so retrying after foregrounding or slot recovery succeeds.
      failAllPendingWithRuntimeError('MERMAID_HOST_BOOT_TIMEOUT', { cacheFailure: false });
    }, bootTimeoutMs);
  }

  function scheduleIdleUnmountIfEmpty(): void {
    clearIdleTimer();
    if (!hostMounted || activeJob !== null || queue.length > 0) return;
    idleTimer = clock.setTimeout(() => {
      idleTimer = null;
      if (activeJob === null && queue.length === 0 && hostMounted) {
        clearBootTimer();
        bootCrashRetries = 0;
        hostMounted = false;
        hostReady = false;
        emitHost();
      }
    }, idleUnmountMs);
  }

  function putLru(cacheKey: string, value: MermaidCachedRender): void {
    if (lruCache.has(cacheKey)) {
      lruCache.delete(cacheKey);
    } else if (lruCache.size >= cacheLimit) {
      const oldest = lruCache.keys().next();
      if (!oldest.done) {
        lruCache.delete(oldest.value);
      }
    }
    lruCache.set(cacheKey, value);
    failedCache.delete(cacheKey);
  }

  function settleActiveJob(outcome: MermaidDiagramEntryState): void {
    const current = activeJob;
    if (!current) return;
    clearJobTimer();
    activeJob = null;
    inflightByKey.delete(current.cacheKey);

    if (outcome.status === 'ready') {
      putLru(current.cacheKey, outcome.result);
    } else if (outcome.status === 'failed') {
      failedCache.set(current.cacheKey, outcome.error);
      if (failedCache.size > cacheLimit * 2) {
        const oldest = failedCache.keys().next();
        if (!oldest.done) failedCache.delete(oldest.value);
      }
    }

    emitEntry(current.cacheKey);
    for (const resolve of current.resolvers) {
      resolve(outcome);
    }

    pumpNextJob();
  }

  function startJobTimer(jobId: string): void {
    clearJobTimer();
    jobTimer = clock.setTimeout(() => {
      jobTimer = null;
      if (!activeJob || activeJob.payload.jobId !== jobId) return;
      // Remount the offscreen host after a timeout in case mermaid.render hung the page.
      hostReady = false;
      hostMountNonce += 1;
      settleActiveJob({ status: 'failed', error: 'MERMAID_RENDER_TIMEOUT' });
      if (hostMounted && !hostReady) {
        if (queue.length > 0) {
          startBootTimer();
        } else {
          clearIdleTimer();
          clearBootTimer();
          bootCrashRetries = 0;
          hostMounted = false;
          emitHost();
        }
      }
    }, jobTimeoutMs);
  }

  function pumpNextJob(): void {
    if (activeJob !== null) return;
    if (queue.length === 0) {
      emitHost();
      scheduleIdleUnmountIfEmpty();
      return;
    }

    clearIdleTimer();
    if (!hostMounted) {
      hostMounted = true;
      hostReady = false;
      bootCrashRetries = 0;
      startBootTimer();
      emitHost();
      return;
    }
    if (!hostReady) {
      emitHost();
      return;
    }

    const next = queue.shift()!;
    activeJob = next;
    startJobTimer(next.payload.jobId);
    emitHost();
  }

  return {
    getCacheEntry(cacheKey: string): MermaidCachedRender | undefined {
      const hit = lruCache.get(cacheKey);
      if (hit) {
        lruCache.delete(cacheKey);
        lruCache.set(cacheKey, hit);
      }
      return hit;
    },

    getEntryState(source: string, themeMode: MermaidThemeMode, backgroundColor?: string): MermaidDiagramEntryState {
      const trimmed = source.trim();
      if (!trimmed) return { status: 'failed', error: 'EMPTY_SOURCE' };
      if (measureUtf8Bytes(trimmed) > MERMAID_MAX_SOURCE_BYTES) {
        return { status: 'failed', error: 'SOURCE_TOO_LARGE' };
      }
      const cacheKey = buildMermaidCacheKey(trimmed, themeMode, backgroundColor);
      const hit = lruCache.get(cacheKey);
      if (hit) return { status: 'ready', result: hit };
      if (inflightByKey.has(cacheKey)) return { status: 'pending' };
      const failedErr = failedCache.get(cacheKey);
      if (failedErr) return { status: 'failed', error: failedErr };
      return { status: 'idle' };
    },

    requestRender(
      source: string,
      themeMode: MermaidThemeMode,
      backgroundColor?: string,
    ): Promise<MermaidDiagramEntryState> {
      const trimmed = source.trim();
      if (!trimmed) {
        return Promise.resolve({ status: 'failed', error: 'EMPTY_SOURCE' });
      }
      if (measureUtf8Bytes(trimmed) > MERMAID_MAX_SOURCE_BYTES) {
        return Promise.resolve({ status: 'failed', error: 'SOURCE_TOO_LARGE' });
      }

      const safeBg = sanitizeMermaidBgColor(backgroundColor, themeMode);
      const cacheKey = buildMermaidCacheKey(trimmed, themeMode, safeBg);
      const hit = lruCache.get(cacheKey);
      if (hit) {
        lruCache.delete(cacheKey);
        lruCache.set(cacheKey, hit);
        return Promise.resolve({ status: 'ready', result: hit });
      }

      const existing = inflightByKey.get(cacheKey);
      if (existing) {
        return new Promise<MermaidDiagramEntryState>((resolve) => {
          existing.resolvers.push(resolve);
        });
      }

      failedCache.delete(cacheKey);
      const repaired = repairMermaidSource(trimmed);
      jobSeq += 1;
      const payload: MermaidRenderJobPayload = {
        jobId: `mmd-${jobSeq}`,
        source: trimmed,
        repairedSource: repaired.changed ? repaired.repaired : '',
        themeMode,
        backgroundColor: safeBg,
      };

      return new Promise<MermaidDiagramEntryState>((resolve) => {
        const queued: QueuedJob = {
          cacheKey,
          payload,
          crashRetries: 0,
          resolvers: [resolve],
        };
        inflightByKey.set(cacheKey, queued);
        queue.push(queued);
        emitEntry(cacheKey);
        pumpNextJob();
      });
    },

    getHostSnapshot(): MermaidHostSnapshot {
      return cachedHostSnapshot;
    },

    subscribeHost(listener: () => void): () => void {
      hostListeners.add(listener);
      return () => {
        hostListeners.delete(listener);
      };
    },

    subscribeEntry(cacheKey: string, listener: () => void): () => void {
      let set = entryListeners.get(cacheKey);
      if (!set) {
        set = new Set();
        entryListeners.set(cacheKey, set);
      }
      set.add(listener);
      return () => {
        set?.delete(listener);
        if (set && set.size === 0) {
          entryListeners.delete(cacheKey);
        }
      };
    },

    handleHostMessage(message: MermaidHostInboundMessage): void {
      if (message.type === 'mermaid-ready') {
        if (!hostMounted) return;
        clearBootTimer();
        bootCrashRetries = 0;
        hostSlotAvailable = true;
        hostReady = true;
        if (activeJob !== null) {
          // Active job is awaiting retry after a host remount; re-emit to dispatch it.
          startJobTimer(activeJob.payload.jobId);
          emitHost();
        } else {
          pumpNextJob();
        }
        return;
      }

      if (message.type === 'mermaid-boot-error') {
        failAllPendingWithRuntimeError(message.error);
        return;
      }

      if (message.type === 'mermaid-result') {
        if (!activeJob || activeJob.payload.jobId !== message.jobId) return;
        if (message.ok) {
          settleActiveJob({
            status: 'ready',
            result: {
              dataUrl: message.dataUrl,
              width: message.width,
              height: message.height,
              usedRepair: message.usedRepair,
            },
          });
        } else {
          settleActiveJob({ status: 'failed', error: message.error });
        }
      }
    },

    handleHostCrash(): void {
      clearJobTimer();
      clearBootTimer();
      hostReady = false;

      if (activeJob !== null) {
        if (activeJob.crashRetries < MERMAID_MAX_CRASH_RETRIES_PER_JOB) {
          activeJob.crashRetries += 1;
          jobSeq += 1;
          activeJob.payload = { ...activeJob.payload, jobId: `mmd-${jobSeq}` };
          hostMountNonce += 1;
          startBootTimer();
          emitHost();
          return;
        }
        settleActiveJob({ status: 'failed', error: 'WEBVIEW_RENDER_PROCESS_GONE' });
        if (queue.length > 0) {
          hostMountNonce += 1;
          startBootTimer();
          emitHost();
        } else {
          // Always tear down a crashed host when the queue drains so the next request mounts fresh.
          clearIdleTimer();
          bootCrashRetries = 0;
          hostMounted = false;
          hostReady = false;
          hostMountNonce += 1;
          emitHost();
        }
        return;
      }

      if (queue.length > 0) {
        if (bootCrashRetries < MERMAID_MAX_BOOT_CRASH_RETRIES) {
          bootCrashRetries += 1;
          hostMountNonce += 1;
          startBootTimer();
          emitHost();
        } else {
          failAllPendingWithRuntimeError('WEBVIEW_BOOT_CRASH_LOOP');
        }
      } else if (hostMounted) {
        clearIdleTimer();
        bootCrashRetries = 0;
        hostMounted = false;
        hostReady = false;
        hostMountNonce += 1;
        emitHost();
      }
    },

    handleHostDetached(): void {
      clearJobTimer();
      clearBootTimer();
      hostReady = false;

      if (activeJob !== null) {
        // Re-enqueue the interrupted job at the front so it executes cleanly once the slot returns.
        jobSeq += 1;
        activeJob.payload = { ...activeJob.payload, jobId: `mmd-${jobSeq}` };
        queue.unshift(activeJob);
        activeJob = null;
      }

      if (queue.length === 0) {
        clearIdleTimer();
        bootCrashRetries = 0;
        hostMounted = false;
      }
      emitHost();
    },

    handleHostSlotAvailability(available: boolean): void {
      if (hostSlotAvailable === available) return;
      hostSlotAvailable = available;
      if (!available) {
        // Pause boot/job timers while Android slots are full or backgrounded.
        clearJobTimer();
        clearBootTimer();
        if (hostReady || activeJob !== null) {
          hostReady = false;
          if (activeJob !== null) {
            jobSeq += 1;
            activeJob.payload = { ...activeJob.payload, jobId: `mmd-${jobSeq}` };
            queue.unshift(activeJob);
            activeJob = null;
          }
          emitHost();
        }
        return;
      }
      if (hostMounted && !hostReady && (queue.length > 0 || activeJob !== null)) {
        startBootTimer();
      }
    },

    handleRuntimeLoadError(error = 'MERMAID_RUNTIME_UNAVAILABLE'): void {
      failAllPendingWithRuntimeError(error);
    },

    resetForTest(): void {
      clearJobTimer();
      clearBootTimer();
      clearIdleTimer();
      lruCache.clear();
      failedCache.clear();
      queue.length = 0;
      inflightByKey.clear();
      hostMounted = false;
      hostMountNonce = 0;
      hostReady = false;
      hostSlotAvailable = true;
      activeJob = null;
      bootCrashRetries = 0;
      jobSeq = 0;
      emitHost();
    },

    getCacheSizeForTest(): number {
      return lruCache.size;
    },
  };
}

export const sharedMermaidDiagramStore = createMermaidDiagramStore();
