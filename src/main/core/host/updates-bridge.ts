import type {
  RemoteHostRestartingEventPayload,
  RemoteHostUpdateOutcome,
  RemoteHostUpdatePendingRestart,
  RemoteHostUpdateState,
} from '@tidehand/remote-protocol';
import { HostError, type Data, type Handlers, type Store } from '../../../shared/host';
import { compareSemver, type UpdateChannel } from '../../../shared/update-policy';
import { createHostUpdateService, type HostUpdateService } from '../../desktop/host-update-drain';
import type { SucceededUpgradeInfo } from '../../desktop/update-install-guard';
import type { UpdateSystemIdleState } from '../../desktop/update-readiness';
import { createUpdateService, type UpdateBackend, type UpdateService } from '../../desktop/updater';
import { createLogger } from '../../diagnostics/logger';

export interface HostUpdateHooksConfig {
  beforeInstall?: (targetVersion: string, notes?: string) => Promise<void>;
  onInstallFailed?: () => void;
  isMacApplicationsFolderOk?: () => boolean;
  isMacCodeSigned?: () => boolean;
  moveToApplications?: () => boolean | Promise<boolean>;
  prewarmBaseline?: (signal: AbortSignal, channel: UpdateChannel) => Promise<unknown>;
  getActiveTerminalCount?: () => number;
  getSystemIdle?: () => { state: UpdateSystemIdleState; idleSeconds: number };
  previousFailedVersion?: string | null;
  succeededUpgrade?: SucceededUpgradeInfo;
  autoInstallSuppressed?: boolean;
  officialMirrorUrl?: string;
  policyBaseUrl?: string;
}

export interface HostUpdatesBridgeDeps {
  store: Store;
  currentVersion: string;
  isPackaged: boolean;
  getLanguage?: () => string;
  getActiveRunCount: () => number;
  getActiveFileTransferCount: () => number;
  getActiveRuntimeDownloadCount: () => number;
  isBrowserTakeoverActive: () => boolean;
  isRemoteInteractiveActive: () => boolean;
  openExternalUrl?: (url: string) => Promise<void>;
  updateBackend?: UpdateBackend;
  updateHooks?: HostUpdateHooksConfig;
  pauseScheduler: () => void;
  resumeScheduler: () => void;
  emitHostUpdateState: (state: RemoteHostUpdateState) => void;
  emitHostRestarting: (payload: RemoteHostRestartingEventPayload) => void;
  onChange: () => void;
}

export interface HostUpdatesBridge {
  updates: UpdateService;
  hostUpdates: HostUpdateService;
  handlers: Handlers;
  isSchedulerPausedForUpdate: () => boolean;
  getDownloadedVersion: () => string | undefined;
  dispose: () => void;
}

/**
 * Instantiates desktop `UpdateService` together with the Owner-only remote
 * `HostUpdateService` drain coordinator while keeping `src/main/core/host.ts` focused.
 */
export function createHostUpdatesBridge(deps: HostUpdatesBridgeDeps): HostUpdatesBridge {
  const updatesLog = createLogger('updates');
  const onLog = (level: 'info' | 'warn' | 'error', message: string, data?: Record<string, unknown>) => {
    if (level === 'error') updatesLog.error(message, data);
    else if (level === 'warn') updatesLog.warn(message, data);
    else updatesLog.info(message, data);
  };

  let hostUpdatesRef: HostUpdateService | undefined;

  const updates = createUpdateService({
    store: deps.store,
    currentVersion: deps.currentVersion,
    isPackaged: deps.isPackaged,
    getLanguage: deps.getLanguage,
    getActiveRunCount: deps.getActiveRunCount,
    getActiveFileTransferCount: deps.getActiveFileTransferCount,
    getActiveRuntimeDownloadCount: deps.getActiveRuntimeDownloadCount,
    getActiveTerminalCount: deps.updateHooks?.getActiveTerminalCount,
    isBrowserTakeoverActive: deps.isBrowserTakeoverActive,
    isRemoteInteractiveActive: deps.isRemoteInteractiveActive,
    isMacApplicationsFolderOk: deps.updateHooks?.isMacApplicationsFolderOk,
    getSystemIdle: deps.updateHooks?.getSystemIdle,
    beforeInstall: deps.updateHooks?.beforeInstall,
    onInstallFailed: deps.updateHooks?.onInstallFailed,
    moveToApplications: deps.updateHooks?.moveToApplications,
    prewarmBaseline: deps.updateHooks?.prewarmBaseline,
    getPendingRestart: (): RemoteHostUpdatePendingRestart | undefined => hostUpdatesRef?.getPendingRestart(),
    scheduleInstallWhenIdle: async (expectedVersion: string) => {
      if (!hostUpdatesRef) throw new HostError('ACTION_UNSUPPORTED');
      return await hostUpdatesRef.handlers['hostUpdates.install']!({
        expectedVersion,
        mode: 'when_idle',
      });
    },
    cancelScheduledInstall: () => {
      if (!hostUpdatesRef) throw new HostError('ACTION_UNSUPPORTED');
      return hostUpdatesRef.handlers['hostUpdates.cancelPendingRestart']!({});
    },
    previousFailedVersion: deps.updateHooks?.previousFailedVersion,
    succeededUpgrade: deps.updateHooks?.succeededUpgrade,
    autoInstallSuppressed: deps.updateHooks?.autoInstallSuppressed,
    officialMirrorUrl: deps.updateHooks?.officialMirrorUrl,
    policyBaseUrl: deps.updateHooks?.policyBaseUrl,
    openExternalUrl: async (url) => {
      const parsed = new URL(url);
      if (parsed.protocol !== 'https:') throw new HostError('LINK_NOT_ALLOWED');
      if (!deps.openExternalUrl) throw new HostError('ACTION_UNSUPPORTED');
      await deps.openExternalUrl(parsed.href);
    },
    backend: deps.updateBackend,
    onChange: deps.onChange,
    onLog,
  });

  const initialOutcome: RemoteHostUpdateOutcome | undefined = deps.updateHooks?.succeededUpgrade
    ? {
        kind: 'succeeded',
        fromVersion: deps.updateHooks.succeededUpgrade.fromVersion,
        targetVersion: deps.updateHooks.succeededUpgrade.targetVersion,
        at: deps.updateHooks.succeededUpgrade.completedAt,
      }
    : deps.updateHooks?.previousFailedVersion
      ? {
          kind: 'failed',
          fromVersion: deps.currentVersion,
          targetVersion: deps.updateHooks.previousFailedVersion,
          errorCode: 'UPDATE_INSTALL_FAILED',
          at: Date.now(),
        }
      : undefined;

  const hostUpdates = createHostUpdateService({
    updater: updates,
    isPackaged: deps.isPackaged,
    isMacCodeSigned: deps.updateHooks?.isMacCodeSigned,
    isMacApplicationsFolderOk: deps.updateHooks?.isMacApplicationsFolderOk,
    pauseScheduler: deps.pauseScheduler,
    resumeScheduler: deps.resumeScheduler,
    onStateBroadcast: (state) => {
      deps.emitHostUpdateState(state);
      deps.onChange();
    },
    onRestartingBroadcast: deps.emitHostRestarting,
    initialOutcome,
    onLog,
  });
  hostUpdatesRef = hostUpdates;

  return {
    updates,
    hostUpdates,
    handlers: {
      ...updates.handlers,
      ...hostUpdates.handlers,
    },
    isSchedulerPausedForUpdate: () => hostUpdates.isSchedulerPausedForUpdate(),
    getDownloadedVersion: () => {
      const state = updates.getState();
      if (state.status !== 'downloaded' || !state.nativeSupported) return undefined;
      const version = state.downloadedRelease?.version ?? state.availableRelease?.version;
      if (version && state.skippedVersion && compareSemver(version, state.skippedVersion) <= 0) {
        return undefined;
      }
      return version;
    },
    dispose() {
      hostUpdates.dispose();
      updates.dispose();
    },
  };
}

export function isBrowserHumanTakeoverActive(browserSettingsHandler?: (input: Data) => unknown): boolean {
  try {
    const snap = browserSettingsHandler?.({}) as { humanTakeover?: unknown } | undefined;
    return snap?.humanTakeover === true;
  } catch {
    return true;
  }
}

export function countActiveRuntimeDownloads(sources: {
  models?: () => number;
  dictation: () => boolean;
  speech: () => boolean;
}): number {
  return (sources.models?.() ?? 0) + (sources.dictation() ? 1 : 0) + (sources.speech() ? 1 : 0);
}
