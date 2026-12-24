import { randomUUID } from 'node:crypto';
import { createLogger } from '../diagnostics/logger';

const log = createLogger('browser:ephemeral-session-pool');

const DEFAULT_PAGE_CLOSE_WAIT_MS = 5_000;
const DEFAULT_WIPE_WAIT_MS = 15_000;
const DEFAULT_MAX_IDLE = 4;

export interface EphemeralDownloadItemLike {
  once(event: 'done', listener: () => void): unknown;
}

export interface EphemeralWebContentsLike {
  isDestroyed(): boolean;
  session?: unknown;
  once(event: 'destroyed', listener: () => void): unknown;
  off?(event: 'destroyed', listener: () => void): unknown;
  removeListener?(event: 'destroyed', listener: () => void): unknown;
}

export interface EphemeralSessionLike {
  on?(
    event: 'will-download',
    listener: (event: { defaultPrevented?: boolean }, item: EphemeralDownloadItemLike) => void,
  ): unknown;
  removeListener?(event: 'will-download', listener: (...args: unknown[]) => void): unknown;
  removeAllListeners?(event?: string): unknown;
  cookies?: {
    get?(filter: Record<string, unknown>): Promise<unknown[]>;
    removeAllListeners?(event?: string): unknown;
  };
  closeAllConnections?(): Promise<void>;
  clearData?(): Promise<void>;
  clearStorageData?(): Promise<void>;
  clearCache?(): Promise<void>;
  clearCodeCaches?(options: Record<string, unknown>): Promise<void>;
  clearSharedDictionaryCache?(): Promise<void>;
  clearAuthCache?(): Promise<void>;
  clearHostResolverCache?(): Promise<void>;
  setSSLConfig?(config: Record<string, unknown>): void;
}

export interface EphemeralSessionFactory {
  fromPartition(partition: string, options?: { cache: boolean }): EphemeralSessionLike;
  getAllWebContents?: () => readonly EphemeralWebContentsLike[];
}

export interface EphemeralSessionLease<TSession extends EphemeralSessionLike = EphemeralSessionLike> {
  readonly partition: string;
  readonly session: TSession;
}

export interface EphemeralSessionPoolOptions {
  readonly prefix: string;
  readonly maxIdle?: number;
  readonly pageCloseWaitMs?: number;
  readonly wipeWaitMs?: number;
}

function waitWithTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  if (timeoutMs <= 0) return promise;
  return new Promise<T>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(fallback);
    }, timeoutMs);
    timer.unref?.();
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(fallback);
      },
    );
  });
}

function removeDestroyedListener(contents: EphemeralWebContentsLike, listener: () => void): void {
  if (typeof contents.off === 'function') {
    contents.off('destroyed', listener);
  } else {
    contents.removeListener?.('destroyed', listener);
  }
}

function waitForPagesDestroyed(pages: readonly EphemeralWebContentsLike[], timeoutMs: number): Promise<void> {
  const pending = pages.filter((contents) => !contents.isDestroyed());
  if (pending.length === 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let settled = false;
    let remaining = pending.length;
    const listeners: Array<{ contents: EphemeralWebContentsLike; listener: () => void }> = [];
    let timer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      for (const item of listeners) {
        removeDestroyedListener(item.contents, item.listener);
      }
      listeners.length = 0;
    };

    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };

    if (timeoutMs > 0) {
      timer = setTimeout(finish, timeoutMs);
      timer.unref?.();
    }

    for (const contents of pending) {
      const onDestroyed = () => {
        remaining -= 1;
        if (remaining <= 0) finish();
      };
      listeners.push({ contents, listener: onDestroyed });
      contents.once('destroyed', onDestroyed);
      if (contents.isDestroyed()) {
        removeDestroyedListener(contents, onDestroyed);
        remaining -= 1;
        if (remaining <= 0) {
          finish();
          return;
        }
      }
    }
  });
}

async function wipeSession(target: EphemeralSessionLike, timeoutMs: number): Promise<boolean> {
  const runSteps = async (): Promise<boolean> => {
    const steps: Array<() => Promise<void>> = [
      async () => {
        await target.closeAllConnections?.();
      },
      async () => {
        await target.clearData?.();
      },
      async () => {
        await target.clearStorageData?.();
      },
      async () => {
        await target.clearCache?.();
      },
      async () => {
        await target.clearCodeCaches?.({});
      },
      async () => {
        await target.clearSharedDictionaryCache?.();
      },
      async () => {
        await target.clearAuthCache?.();
      },
      async () => {
        await target.clearHostResolverCache?.();
      },
      async () => {
        if (typeof target.setSSLConfig === 'function') {
          target.setSSLConfig({ minVersion: 'tls1.3' });
          target.setSSLConfig({});
        }
      },
      async () => {
        await target.closeAllConnections?.();
      },
      async () => {
        if (typeof target.cookies?.get === 'function') {
          const remaining = await target.cookies.get({});
          if (Array.isArray(remaining) && remaining.length > 0) {
            throw new Error('Cookies remained after ephemeral session wipe');
          }
        }
      },
    ];
    for (const step of steps) {
      try {
        await step();
      } catch {
        return false;
      }
    }
    return true;
  };
  return waitWithTimeout(runSteps(), timeoutMs, false);
}

/**
 * Reusable pool of ephemeral Electron `Session` partitions.
 *
 * Electron never frees allocated `Session` / `BrowserContext` objects for unique
 * partition names (~1 MB each). Pooling, thoroughly wiping, and reusing ephemeral
 * partitions prevents steady resident memory growth across HTML previews, PDF page
 * renders, and ephemeral guest browser profiles while letting active downloads
 * finish cleanly before a session is wiped and returned to the pool.
 */
export class EphemeralSessionPool<TSession extends EphemeralSessionLike = EphemeralSessionLike> {
  private readonly prefix: string;
  private readonly maxIdle: number;
  private readonly pageCloseWaitMs: number;
  private readonly wipeWaitMs: number;
  private readonly inUse = new Map<
    TSession,
    {
      partition: string;
      downloads: Set<EphemeralDownloadItemLike>;
      onWillDownload: (event: { defaultPrevented?: boolean }, item: EphemeralDownloadItemLike) => void;
      releaseInFlight?: Promise<boolean>;
      watchedPage?: { page: EphemeralWebContentsLike; listener: () => void };
      watchedDownload?: EphemeralDownloadItemLike;
    }
  >();
  private readonly idle: Array<EphemeralSessionLease<TSession>> = [];

  constructor(options: EphemeralSessionPoolOptions) {
    this.prefix = options.prefix;
    this.maxIdle = Math.max(1, options.maxIdle ?? DEFAULT_MAX_IDLE);
    this.pageCloseWaitMs = options.pageCloseWaitMs ?? DEFAULT_PAGE_CLOSE_WAIT_MS;
    this.wipeWaitMs = options.wipeWaitMs ?? DEFAULT_WIPE_WAIT_MS;
  }

  acquire(factory: EphemeralSessionFactory): EphemeralSessionLease<TSession> {
    const reused = this.idle.pop();
    const lease: EphemeralSessionLease<TSession> = reused ?? {
      partition: `${this.prefix}-${randomUUID()}`,
      session: undefined as unknown as TSession,
    };
    const ses = (reused ? reused.session : factory.fromPartition(lease.partition, { cache: false })) as TSession;
    const downloads = new Set<EphemeralDownloadItemLike>();
    const onWillDownload = (event: { defaultPrevented?: boolean }, item: EphemeralDownloadItemLike) => {
      if (!item || typeof item.once !== 'function') return;
      downloads.add(item);
      item.once('done', () => {
        downloads.delete(item);
      });
      queueMicrotask(() => {
        if (event?.defaultPrevented) {
          downloads.delete(item);
        }
      });
    };
    ses.on?.('will-download', onWillDownload);
    this.inUse.set(ses, { partition: lease.partition, downloads, onWillDownload });
    return { partition: lease.partition, session: ses };
  }

  async release(
    target: TSession,
    options?: {
      closingPages?: readonly EphemeralWebContentsLike[];
      getAllWebContents?: () => readonly EphemeralWebContentsLike[];
    },
  ): Promise<boolean> {
    const entry = this.inUse.get(target);
    if (!entry) return false;
    if (entry.releaseInFlight) return entry.releaseInFlight;

    const runRelease = (async (): Promise<boolean> => {
      const closingPages = options?.closingPages ?? [];
      if (closingPages.length > 0) {
        await waitForPagesDestroyed(closingPages, this.pageCloseWaitMs);
      }

      if (this.inUse.get(target) !== entry) return false;

      const listOpenPages = () =>
        (options?.getAllWebContents?.() ?? []).filter((wc) => !wc.isDestroyed() && wc.session === target);

      const openPages = listOpenPages();
      if (openPages.length > 0) {
        await target.clearStorageData?.().catch(() => {});
        if (this.inUse.get(target) !== entry) return false;
        const remainingOpen = listOpenPages();
        if (remainingOpen.length > 0) {
          const watched = remainingOpen[0]!;
          if (!entry.watchedPage || entry.watchedPage.page.isDestroyed()) {
            if (entry.watchedPage) {
              removeDestroyedListener(entry.watchedPage.page, entry.watchedPage.listener);
              entry.watchedPage = undefined;
            }
            const onPageDestroyed = () => {
              if (entry.watchedPage?.listener === onPageDestroyed) {
                entry.watchedPage = undefined;
              }
              void this.release(target, { getAllWebContents: options?.getAllWebContents });
            };
            entry.watchedPage = { page: watched, listener: onPageDestroyed };
            watched.once('destroyed', onPageDestroyed);
            if (watched.isDestroyed()) {
              removeDestroyedListener(watched, onPageDestroyed);
              entry.watchedPage = undefined;
              queueMicrotask(() => {
                void this.release(target, { getAllWebContents: options?.getAllWebContents });
              });
            }
          }
          return false;
        }
      }

      const [activeDownload] = entry.downloads;
      if (activeDownload) {
        if (entry.watchedDownload !== activeDownload) {
          entry.watchedDownload = activeDownload;
          activeDownload.once('done', () => {
            if (entry.watchedDownload === activeDownload) {
              entry.watchedDownload = undefined;
            }
            void this.release(target, { getAllWebContents: options?.getAllWebContents });
          });
        }
        await target.clearStorageData?.().catch(() => {});
        return false;
      }

      if (entry.watchedPage) {
        removeDestroyedListener(entry.watchedPage.page, entry.watchedPage.listener);
        entry.watchedPage = undefined;
      }
      if (!this.inUse.delete(target)) return false;
      if (typeof target.removeListener === 'function') {
        target.removeListener('will-download', entry.onWillDownload as (...args: unknown[]) => void);
      } else {
        target.removeAllListeners?.('will-download');
      }
      target.cookies?.removeAllListeners?.('changed');

      const wiped = await wipeSession(target, this.wipeWaitMs);
      const stillOpen = listOpenPages();
      if (wiped && stillOpen.length === 0) {
        if (this.idle.length < this.maxIdle) {
          this.idle.push({ partition: entry.partition, session: target });
        }
        return true;
      }
      log.warn('Skipped reusing ephemeral browser session after incomplete wipe', { partition: entry.partition });
      return false;
    })().finally(() => {
      if (entry.releaseInFlight === runRelease) {
        entry.releaseInFlight = undefined;
      }
    });

    entry.releaseInFlight = runRelease;
    return runRelease;
  }

  stats(): { inUse: number; idle: number } {
    return { inUse: this.inUse.size, idle: this.idle.length };
  }
}
