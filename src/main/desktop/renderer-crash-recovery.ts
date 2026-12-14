import { translateForMain } from '@tidehand/i18n/main';
import { type BrowserWindow, dialog, type MessageBoxOptions, type MessageBoxReturnValue } from 'electron';

/**
 * Sliding-window renderer crash recovery policy and BrowserWindow attachment
 * helper for Electron desktop windows.
 *
 * Automatically reloads a window when Chromium's renderer process terminates
 * unexpectedly so isolated native crashes never leave the user stuck on a
 * permanent white screen, while guarding against infinite crash loops.
 */

export const RENDERER_CRASH_WINDOW_MS = 60_000;
export const RENDERER_MAX_AUTO_RELOADS = 2;
export const RENDERER_RELOAD_DELAY_MS = 150;

export interface RendererCrashRecoveryDecision {
  action: 'ignore' | 'auto_reload' | 'prompt';
  recentCount: number;
  maxAutoReloads: number;
}

export interface RendererCrashRecoveryTracker {
  record: (input: {
    reason: string;
    quitting: boolean;
    destroyed: boolean;
    now?: number;
  }) => RendererCrashRecoveryDecision;
  reset: () => void;
}

export function extractRouteFromRendererUrl(rawUrl: string): string | undefined {
  try {
    const parsed = new URL(rawUrl);
    const hash = parsed.hash.replace(/^#\/?/u, '').trim();
    return hash || undefined;
  } catch {
    return undefined;
  }
}

export function createRendererCrashRecoveryTracker(options?: {
  windowMs?: number;
  maxAutoReloads?: number;
}): RendererCrashRecoveryTracker {
  const windowMs = options?.windowMs ?? RENDERER_CRASH_WINDOW_MS;
  const maxAutoReloads = options?.maxAutoReloads ?? RENDERER_MAX_AUTO_RELOADS;
  let timestamps: number[] = [];

  return {
    record(input) {
      if (input.reason === 'clean-exit' || input.quitting || input.destroyed) {
        return { action: 'ignore', recentCount: timestamps.length, maxAutoReloads };
      }
      const now = input.now ?? Date.now();
      timestamps = timestamps.filter((ts) => now - ts < windowMs);
      timestamps.push(now);
      const recentCount = timestamps.length;
      if (recentCount <= maxAutoReloads) {
        return { action: 'auto_reload', recentCount, maxAutoReloads };
      }
      return { action: 'prompt', recentCount, maxAutoReloads };
    },
    reset() {
      timestamps = [];
    },
  };
}

export type CrashRecoveryWindowLike = Pick<BrowserWindow, 'isDestroyed' | 'isVisible' | 'close' | 'on'> & {
  webContents: Pick<BrowserWindow['webContents'], 'on'>;
};

export function attachRendererCrashRecovery(options: {
  window: CrashRecoveryWindowLike;
  initialRoute?: string;
  sanitizeRoute: (raw: unknown) => string | undefined;
  loadRoute: (route?: string) => void;
  isQuitting: () => boolean;
  getLanguage: () => 'en' | 'zh-CN';
  onFatal: (details: { reason: string; exitCode: number; errRef: string }) => void;
  onAutoReload: (info: { reason: string; attempt: number; maxAttempts: number }) => void;
  windowMs?: number;
  maxAutoReloads?: number;
  reloadDelayMs?: number;
  showMessageBox?: (
    parent: CrashRecoveryWindowLike | undefined,
    boxOptions: MessageBoxOptions,
  ) => Promise<MessageBoxReturnValue>;
}): void {
  const { window } = options;
  let lastRoute = options.sanitizeRoute(options.initialRoute);
  const tracker = createRendererCrashRecoveryTracker({
    windowMs: options.windowMs,
    maxAutoReloads: options.maxAutoReloads,
  });
  const reloadDelayMs = options.reloadDelayMs ?? RENDERER_RELOAD_DELAY_MS;
  const showMessageBox =
    options.showMessageBox ??
    ((parent, boxOptions) =>
      parent ? dialog.showMessageBox(parent as BrowserWindow, boxOptions) : dialog.showMessageBox(boxOptions));

  let reloadTimer: ReturnType<typeof setTimeout> | undefined;
  let promptOpen = false;

  const clearReloadTimer = () => {
    if (reloadTimer) {
      clearTimeout(reloadTimer);
      reloadTimer = undefined;
    }
  };

  window.webContents.on('did-navigate-in-page', (_event, url) => {
    const rawRoute = extractRouteFromRendererUrl(url);
    if (rawRoute === undefined) {
      lastRoute = undefined;
      return;
    }
    const routePathOnly = rawRoute.split('?')[0];
    const nextRoute = options.sanitizeRoute(routePathOnly);
    if (nextRoute !== undefined) lastRoute = nextRoute;
  });

  window.webContents.on('did-start-loading', clearReloadTimer);

  window.webContents.on('render-process-gone', (_event, details) => {
    const errRef = `renderer/${details.reason.toUpperCase().replace(/[^A-Z0-9_.-]+/g, '_')}`;
    options.onFatal({ reason: details.reason, exitCode: details.exitCode, errRef });

    const decision = tracker.record({
      reason: details.reason,
      quitting: options.isQuitting(),
      destroyed: window.isDestroyed(),
    });
    if (decision.action === 'auto_reload') {
      options.onAutoReload({
        reason: details.reason,
        attempt: decision.recentCount,
        maxAttempts: decision.maxAutoReloads,
      });
      clearReloadTimer();
      reloadTimer = setTimeout(() => {
        reloadTimer = undefined;
        if (options.isQuitting() || window.isDestroyed()) return;
        options.loadRoute(lastRoute);
      }, reloadDelayMs);
      return;
    }

    if (decision.action === 'prompt') {
      clearReloadTimer();
      if (promptOpen) return;
      promptOpen = true;
      const t = translateForMain(options.getLanguage());
      const boxOptions: MessageBoxOptions = {
        type: 'error',
        title: t('main.dialog.rendererCrashTitle'),
        message: t('main.dialog.rendererCrashTitle'),
        detail: t('main.dialog.rendererCrashDetail'),
        buttons: [t('main.dialog.reloadWindow'), t('main.dialog.closeWindow')],
        defaultId: 0,
        cancelId: 1,
      };
      void showMessageBox(window.isVisible() ? window : undefined, boxOptions)
        .then(({ response }) => {
          promptOpen = false;
          if (options.isQuitting() || window.isDestroyed()) return;
          if (response === 0) {
            tracker.reset();
            options.loadRoute(lastRoute);
          } else {
            window.close();
          }
        })
        .catch(() => {
          promptOpen = false;
        });
    }
  });

  window.on('closed', clearReloadTimer);
}
