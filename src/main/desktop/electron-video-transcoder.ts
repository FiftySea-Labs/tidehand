import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { BrowserWindow, ipcMain } from 'electron';
import {
  registerVideoTranscoder,
  type VideoPosterInput,
  type VideoPosterResult,
  type VideoTranscodeInput,
  type VideoTranscodeResult,
  type VideoTranscoderAdapter,
} from '../platform/video-transcoder';

const VIDEO_WORKER_READY_CHANNEL = 'tidehand:video-worker:ready';
const VIDEO_WORKER_JOB_CHANNEL = 'tidehand:video-worker:job';
const VIDEO_WORKER_RESULT_CHANNEL = 'tidehand:video-worker:result';
const WORKER_IDLE_TTL_MS = 60_000;
const WORKER_BOOT_TIMEOUT_MS = 10_000;

interface PendingJob {
  resolve: (value: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

function resolveWorkerPaths(): { htmlPath: string; preloadPath: string } | null {
  const baseDir = typeof __dirname === 'string' && __dirname ? __dirname : join(process.cwd(), 'out', 'main');
  const candidates = [baseDir, join(dirname(baseDir), 'main'), join(process.cwd(), 'out', 'main')];
  for (const dir of candidates) {
    const htmlPath = join(dir, 'video-worker.html');
    const preloadPath = join(dir, 'video-worker-preload.cjs');
    if (existsSync(htmlPath) && existsSync(preloadPath)) {
      return { htmlPath, preloadPath };
    }
  }
  return null;
}

/**
 * Registers the Electron Desktop video transcoder backed by a lazily spawned,
 * sandboxed hidden BrowserWindow running WebCodecs + `mediabunny`.
 *
 * - Consumes 0 MB RAM at idle (window auto-destroys after 60 s of inactivity).
 * - Disables background throttling so Apple VideoToolbox / AudioToolbox run at full speed.
 * - Recovers cleanly if the worker renderer process ever crashes.
 */
export function registerElectronVideoTranscoder(): VideoTranscoderAdapter {
  let workerWindow: BrowserWindow | null = null;
  let bootPromise: Promise<BrowserWindow> | null = null;
  let bootGeneration = 0;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let listenersBound = false;
  const pending = new Map<string, PendingJob>();

  function clearIdleTimer(): void {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function scheduleIdleShutdown(): void {
    clearIdleTimer();
    if (pending.size > 0 || !workerWindow) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (pending.size === 0) destroyWorker('IDLE_SHUTDOWN');
    }, WORKER_IDLE_TTL_MS);
    idleTimer.unref?.();
  }

  function rejectAllPending(reason: string): void {
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
      pending.delete(id);
    }
  }

  function destroyWorker(reason: string): void {
    clearIdleTimer();
    // Bump generation so any in-flight bootPromise destroys its window upon resolve/ready.
    bootGeneration++;
    bootPromise = null;
    const win = workerWindow;
    workerWindow = null;
    rejectAllPending(reason);
    if (win && !win.isDestroyed()) {
      try {
        win.destroy();
      } catch {
        // Best-effort cleanup.
      }
    }
  }

  function bindResultListener(): void {
    if (listenersBound) return;
    listenersBound = true;
    ipcMain.on(VIDEO_WORKER_RESULT_CHANNEL, (event, raw: unknown) => {
      if (!workerWindow || workerWindow.isDestroyed() || event.sender !== workerWindow.webContents) {
        return;
      }
      const payload = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
      const jobId = typeof payload.jobId === 'string' ? payload.jobId : '';
      const entry = pending.get(jobId);
      if (!entry) return;
      pending.delete(jobId);
      clearTimeout(entry.timer);
      entry.resolve(payload);
      scheduleIdleShutdown();
    });
  }

  async function ensureWorkerWindow(): Promise<BrowserWindow> {
    clearIdleTimer();
    if (workerWindow && !workerWindow.isDestroyed()) {
      return workerWindow;
    }
    if (bootPromise) return bootPromise;

    const paths = resolveWorkerPaths();
    if (!paths) {
      throw new Error('VIDEO_WORKER_ASSETS_MISSING');
    }

    bindResultListener();
    const myGeneration = ++bootGeneration;
    bootPromise = new Promise<BrowserWindow>((resolve, reject) => {
      const win = new BrowserWindow({
        show: false,
        width: 320,
        height: 240,
        paintWhenInitiallyHidden: true,
        webPreferences: {
          backgroundThrottling: false,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          preload: paths.preloadPath,
        },
      });
      win.webContents.setBackgroundThrottling(false);
      // Lock down worker navigation and popups to match project sandbox baseline.
      win.webContents.on('will-navigate', (event) => event.preventDefault());
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

      let settled = false;
      const finishError = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(bootTimer);
        ipcMain.removeListener(VIDEO_WORKER_READY_CHANNEL, onReady);
        if (!win.isDestroyed()) {
          try {
            win.destroy();
          } catch {
            // Best-effort destroy.
          }
        }
        if (workerWindow === win) workerWindow = null;
        if (bootGeneration === myGeneration) bootPromise = null;
        reject(err);
      };

      const onReady = (event: Electron.IpcMainEvent) => {
        if (event.sender !== win.webContents || settled) return;
        settled = true;
        clearTimeout(bootTimer);
        ipcMain.removeListener(VIDEO_WORKER_READY_CHANNEL, onReady);
        if (bootGeneration !== myGeneration) {
          if (!win.isDestroyed()) {
            try {
              win.destroy();
            } catch {
              // Best-effort destroy.
            }
          }
          reject(new Error('VIDEO_WORKER_CANCELLED_DURING_BOOT'));
          return;
        }
        workerWindow = win;
        bootPromise = null;
        resolve(win);
      };

      const bootTimer = setTimeout(() => {
        finishError(new Error('VIDEO_WORKER_BOOT_TIMEOUT'));
      }, WORKER_BOOT_TIMEOUT_MS);
      bootTimer.unref?.();

      ipcMain.on(VIDEO_WORKER_READY_CHANNEL, onReady);

      win.webContents.on('render-process-gone', () => {
        if (!settled) {
          finishError(new Error('VIDEO_WORKER_CRASHED_ON_BOOT'));
          return;
        }
        if (workerWindow === win) {
          destroyWorker('VIDEO_WORKER_CRASHED');
        }
      });

      win.on('closed', () => {
        if (!settled) {
          finishError(new Error('VIDEO_WORKER_CLOSED_ON_BOOT'));
          return;
        }
        if (workerWindow === win) {
          workerWindow = null;
          rejectAllPending('VIDEO_WORKER_CLOSED');
        }
      });

      void win.loadFile(paths.htmlPath).catch((err) => {
        finishError(err instanceof Error ? err : new Error(String(err)));
      });
    });

    return bootPromise;
  }

  async function runJob(
    payload: Record<string, unknown>,
    timeoutMs: number,
    options?: { destroyOnTimeout?: boolean },
  ): Promise<Record<string, unknown>> {
    const win = await ensureWorkerWindow();
    const jobId = randomUUID();
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(jobId);
        // Only tear down the shared worker if no other active job is running or caller requested hard reset.
        if (options?.destroyOnTimeout || pending.size === 0) {
          destroyWorker('VIDEO_WORKER_JOB_TIMEOUT');
        }
        reject(new Error('VIDEO_WORKER_JOB_TIMEOUT'));
      }, timeoutMs);
      timer.unref?.();
      pending.set(jobId, { resolve, reject, timer });
      try {
        win.webContents.send(VIDEO_WORKER_JOB_CHANNEL, { ...payload, jobId });
      } catch (err) {
        pending.delete(jobId);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  const adapter: VideoTranscoderAdapter = {
    async extractPoster(input: VideoPosterInput): Promise<VideoPosterResult | null> {
      try {
        const res = await runJob(
          {
            kind: 'poster',
            bytes: new Uint8Array(input.bytes.buffer, input.bytes.byteOffset, input.bytes.byteLength),
            maxEdge: input.maxEdge,
            quality: input.quality ?? 0.82,
          },
          8_000,
          { destroyOnTimeout: false },
        );
        if (!res.ok || !(res.bytes instanceof Uint8Array) || res.bytes.byteLength === 0) return null;
        return {
          bytes: Buffer.from(res.bytes.buffer, res.bytes.byteOffset, res.bytes.byteLength),
          mimeType: 'image/jpeg',
          width: typeof res.width === 'number' && res.width > 0 ? res.width : input.maxEdge,
          height: typeof res.height === 'number' && res.height > 0 ? res.height : input.maxEdge,
          ...(typeof res.durationMs === 'number' && res.durationMs > 0 ? { durationMs: res.durationMs } : {}),
        };
      } catch {
        return null;
      }
    },

    async transcodePlayableMp4(input: VideoTranscodeInput): Promise<VideoTranscodeResult | null> {
      try {
        const res = await runJob(
          {
            kind: 'transcode',
            bytes: new Uint8Array(input.bytes.buffer, input.bytes.byteOffset, input.bytes.byteLength),
            maxLongEdge: input.maxLongEdge,
            maxShortEdge: input.maxShortEdge,
            videoBitrate: input.videoBitrate,
            audioBitrate: input.audioBitrate ?? 96_000,
          },
          input.timeoutMs ?? 45_000,
          { destroyOnTimeout: true },
        );
        if (!res.ok || !(res.bytes instanceof Uint8Array) || res.bytes.byteLength === 0) return null;
        return {
          bytes: Buffer.from(res.bytes.buffer, res.bytes.byteOffset, res.bytes.byteLength),
          mimeType: 'video/mp4',
          ...(typeof res.width === 'number' && res.width > 0 ? { width: res.width } : {}),
          ...(typeof res.height === 'number' && res.height > 0 ? { height: res.height } : {}),
          ...(typeof res.durationMs === 'number' && res.durationMs > 0 ? { durationMs: res.durationMs } : {}),
        };
      } catch {
        return null;
      }
    },

    dispose() {
      destroyWorker('VIDEO_TRANSCODER_DISPOSED');
    },
  };

  registerVideoTranscoder(adapter);
  return adapter;
}
