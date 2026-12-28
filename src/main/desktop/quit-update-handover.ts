import { app, powerMonitor } from 'electron';
import {
  resolveDesktopUpdateMirrorUrl,
  resolveUpdatePolicyBaseUrl,
  type UpdateChannel,
} from '../../shared/update-policy';
import type { HostUpdateHooksConfig } from '../core/host/updates-bridge';
import { runBoundedShutdown } from './exit-watchdog';
import {
  prewarmUpdateCacheBaseline,
  reconcileUpdateCacheBaseline,
  resolveElectronUpdaterCacheDir,
} from './update-cache-prewarm';
import {
  clearUpdateInstallMarkers,
  isMacAppBundleProperlySigned,
  writeUpdateHandover,
  writeUpdateInstallRecord,
  type PreviousInstallOutcome,
} from './update-install-guard';
import type { UpdateSystemIdleState } from './update-readiness';

/**
 * Coordinates desktop update mirror resolution, baseline cache reconciliation/pre-warm,
 * macOS Applications relocation, bounded pre-install shutdown, and reentrancy-safe
 * silent `installOnQuit` handover during `before-quit`.
 */

export interface QuitUpdateHandoverTarget {
  canInstallOnQuit: () => boolean;
  installOnQuit: () => Promise<{ started: boolean }>;
}

export interface QuitUpdateHandoverOptions {
  updater: QuitUpdateHandoverTarget | undefined;
  preventQuit: () => void;
  onFallbackNormalQuit: () => void;
  onLogWarn?: (message: string, meta?: Record<string, unknown>) => void;
}

/**
 * Creates a single-shot, reentrancy-safe `before-quit` handover controller:
 * - While an async `installOnQuit()` shutdown/handover is in flight, repeated `before-quit`
 *   events (e.g. a second `Cmd+Q`) are absorbed via `preventQuit()` instead of racing a second shutdown.
 * - Once attempted, fallback `app.quit()` never re-enters `installOnQuit()`.
 */
export function createQuitUpdateHandoverGuard() {
  let inFlight = false;
  let attempted = false;

  return {
    isInFlight: () => inFlight,
    intercept(options: QuitUpdateHandoverOptions): boolean {
      if (inFlight) {
        options.preventQuit();
        return true;
      }
      if (attempted) {
        return false;
      }
      const { updater } = options;
      if (!updater || !updater.canInstallOnQuit()) {
        return false;
      }
      inFlight = true;
      attempted = true;
      options.preventQuit();
      void updater
        .installOnQuit()
        .then((result) => {
          if (!result.started) {
            inFlight = false;
            options.onFallbackNormalQuit();
          }
        })
        .catch((error) => {
          inFlight = false;
          options.onLogWarn?.('Silent install-on-quit handover failed; proceeding with normal quit', {
            error: error instanceof Error ? error.message : String(error),
          });
          options.onFallbackNormalQuit();
        });
      return true;
    },
  };
}

export function buildDesktopUpdateHooks(options: {
  appVersion: string;
  userDataDir: string;
  shutdownTimeoutMs: number;
  previousUpdateOutcome: PreviousInstallOutcome;
  getActiveTerminalCount: () => number;
  isDownloadInFlight: () => boolean;
  teardownBeforeInstall: () => Promise<void>;
  markQuittingForUpdate: () => void;
  resetQuittingForUpdate?: () => void;
  onLog?: (level: 'info' | 'warn' | 'fatal', message: string, data?: Record<string, unknown>) => void;
}): HostUpdateHooksConfig {
  const officialMirrorUrl = resolveDesktopUpdateMirrorUrl(process.env.TIDEHAND_UPDATE_MIRROR_URL);
  const policyBaseUrl = resolveUpdatePolicyBaseUrl(process.env.TIDEHAND_UPDATE_POLICY_BASE_URL, officialMirrorUrl);
  const cacheDir = resolveElectronUpdaterCacheDir();

  if (app.isPackaged) {
    const reconciled = reconcileUpdateCacheBaseline({
      cacheDir,
      currentVersion: options.appVersion,
    });
    if (reconciled.evicted) {
      options.onLog?.('info', 'Evicted stale desktop update cache baseline after version change', {
        previousVersion: reconciled.previousVersion,
        currentVersion: options.appVersion,
      });
    }
  }

  return {
    isMacApplicationsFolderOk: () => process.platform !== 'darwin' || !app.isPackaged || app.isInApplicationsFolder(),
    isMacCodeSigned: () => process.platform !== 'darwin' || !app.isPackaged || isMacAppBundleProperlySigned(),
    moveToApplications: () => {
      if (process.platform !== 'darwin' || !app.isPackaged) return false;
      if (app.isInApplicationsFolder()) return true;
      return app.moveToApplicationsFolder();
    },
    prewarmBaseline:
      app.isPackaged && officialMirrorUrl
        ? (signal: AbortSignal, channel: UpdateChannel) =>
            prewarmUpdateCacheBaseline({
              cacheDir,
              currentVersion: options.appVersion,
              channel,
              mirrorUrl: officialMirrorUrl,
              signal,
              isDownloadInFlight: options.isDownloadInFlight,
              onLog: (lvl, msg, data) => options.onLog?.(lvl, msg, data),
            })
        : undefined,
    getActiveTerminalCount: options.getActiveTerminalCount,
    getSystemIdle: () => {
      try {
        const state = powerMonitor.getSystemIdleState(600) as UpdateSystemIdleState;
        const idleSeconds = powerMonitor.getSystemIdleTime();
        return { state, idleSeconds };
      } catch {
        return { state: 'unknown', idleSeconds: 0 };
      }
    },
    beforeInstall: async (targetVersion, notes) => {
      // Perform bounded shutdown BEFORE calling quitAndInstall so before-quit never cancels ShipIt.
      await runBoundedShutdown(options.teardownBeforeInstall, options.shutdownTimeoutMs, () =>
        options.onLog?.('fatal', 'Host shutdown exceeded timeout before update install', {
          timeoutMs: options.shutdownTimeoutMs,
        }),
      );
      writeUpdateHandover(options.userDataDir, options.appVersion, targetVersion);
      writeUpdateInstallRecord(options.userDataDir, options.appVersion, targetVersion, Date.now(), notes);
      options.markQuittingForUpdate();
    },
    onInstallFailed: () => {
      clearUpdateInstallMarkers(options.userDataDir);
      options.resetQuittingForUpdate?.();
    },
    previousFailedVersion: options.previousUpdateOutcome.failedVersion,
    succeededUpgrade: options.previousUpdateOutcome.succeededUpgrade,
    autoInstallSuppressed: options.previousUpdateOutcome.autoInstallSuppressed,
    officialMirrorUrl,
    policyBaseUrl,
  };
}
