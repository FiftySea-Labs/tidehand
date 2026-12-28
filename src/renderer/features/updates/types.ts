import type { UpdateChannel, UpdateSourceMode } from '../../../shared/update-policy';

export interface UpdatePendingRestartData {
  mode: 'now' | 'when_idle';
  targetVersion: string;
  phase: 'downloading' | 'draining' | 'restarting';
  requestedByDeviceName?: string;
  requestedAt: number;
  restartingStartedAt?: number;
  waitingReasons: string[];
}

export interface UpdateSucceededUpgradeData {
  fromVersion: string;
  targetVersion: string;
  completedAt: number;
  notes?: string;
}

export interface UpdateStateData {
  currentVersion: string;
  status:
    | 'idle'
    | 'checking'
    | 'up_to_date'
    | 'available'
    | 'downloading'
    | 'downloaded'
    | 'superseding'
    | 'installing'
    | 'error'
    | 'unsupported';
  nativeSupported: boolean;
  preferences: {
    sourceMode: UpdateSourceMode;
    customFeedUrl?: string;
    autoCheck: boolean;
    autoDownload: boolean;
    autoInstallOnIdle: boolean;
    installOnQuit: boolean;
    channel: UpdateChannel;
  };
  availableRelease?: { version: string; releaseUrl?: string; publishedAt?: string; notes?: string; totalSize?: number };
  downloadedRelease?: {
    version: string;
    releaseUrl?: string;
    publishedAt?: string;
    notes?: string;
    totalSize?: number;
  };
  downloadProgress?: {
    percent: number;
    transferredBytes: number;
    totalBytes: number;
    bytesPerSecond: number;
    incremental?: boolean;
  };
  lastCheckedAt?: number;
  errorMessage?: string;
  errorCode?: string;
  activeRunCount: number;
  activeFileTransferCount: number;
  activeRuntimeDownloadCount: number;
  activeTerminalCount?: number;
  browserTakeoverActive?: boolean;
  blockerReasons: string[];
  previousFailedVersion?: string | null;
  autoInstallSuppressed?: boolean;
  requiredUpdate?: { required: boolean; minimumVersion?: string; latestVersion?: string; installUrl?: string };
  skippedVersion?: string;
  succeededUpgrade?: UpdateSucceededUpgradeData;
  pendingRestart?: UpdatePendingRestartData;
}
