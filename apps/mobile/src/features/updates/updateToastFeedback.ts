import { mobileToast } from '../../components/toast/toastStore';
import { translateMobile, type MobileLanguage } from '../../i18n';
import type { MobileApplyUpdateResult, MobileUpdateSnapshot } from './mobileUpdateService';

export interface MobileUpdateFeedbackDescriptor {
  tone: 'warning' | 'error';
  message: string;
}

export interface MobileUpdatesInlineMessage {
  text: string;
  tone: 'muted' | 'success' | 'warning' | 'danger';
  testID: string;
}

export function formatMobileUpdateBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatMobileUpdateSpeed(bytesPerSecond: number): string {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return '';
  if (bytesPerSecond < 1024) return `${Math.round(bytesPerSecond)} B/s`;
  if (bytesPerSecond < 1024 * 1024) return `${Math.max(1, Math.round(bytesPerSecond / 1024))} KB/s`;
  return `${(bytesPerSecond / (1024 * 1024)).toFixed(1)} MB/s`;
}

/**
 * Formats stage-aware action copy while an in-app Android APK install is active or paused.
 */
export function formatApkInstallStageLabel(
  language: MobileLanguage,
  snapshot: Pick<MobileUpdateSnapshot, 'apkInstallStage' | 'apkDownloadProgress'>,
): string | null {
  if (snapshot.apkInstallStage === 'idle') {
    return null;
  }
  if (snapshot.apkInstallStage === 'requesting_permission') {
    return translateMobile(language, 'updateRequestingPermission');
  }
  if (snapshot.apkInstallStage === 'verifying') {
    return translateMobile(language, 'updateVerifyingApk');
  }
  if (snapshot.apkInstallStage === 'ready_to_install') {
    return translateMobile(language, 'updateApkInstallNow');
  }
  if (snapshot.apkInstallStage === 'paused') {
    return translateMobile(language, 'updateApkResumeAction');
  }
  if (snapshot.apkDownloadProgress !== null) {
    return translateMobile(language, 'updateDownloadingApk', {
      progress: snapshot.apkDownloadProgress,
    });
  }
  return translateMobile(language, 'updateDownloadingApkIndeterminate');
}

/**
 * Maps an update-apply failure code to user-facing guidance without collapsing
 * permission, storage, installer, browser-launch, or OTA reload failures into checksum copy.
 */
export function resolveApplyErrorFeedback(
  language: MobileLanguage,
  code: string | null | undefined,
): MobileUpdateFeedbackDescriptor | null {
  if (!code || code === 'INSTALL_IN_PROGRESS' || code === 'APK_DOWNLOAD_PAUSED') return null;
  switch (code) {
    case 'INSTALL_PERMISSION_DENIED':
      return {
        tone: 'warning',
        message: translateMobile(language, 'updateApkPermissionRequired'),
      };
    case 'APK_DISK_FULL':
      return {
        tone: 'warning',
        message: translateMobile(language, 'updateApkDiskFull'),
      };
    case 'APK_DOWNLOAD_INTERRUPTED':
      return {
        tone: 'warning',
        message: translateMobile(language, 'updateApkPaused'),
      };
    case 'APK_CHECKSUM_MISMATCH':
    case 'APK_VERIFY_FAILED':
      return {
        tone: 'error',
        message: translateMobile(language, 'updateApkVerifyFailed'),
      };
    case 'OPEN_URL_FAILED':
      return {
        tone: 'error',
        message: translateMobile(language, 'updateOpenUrlFailed'),
      };
    case 'OTA_RELOAD_FAILED':
      return {
        tone: 'error',
        message: translateMobile(language, 'updateOtaReloadFailed'),
      };
    default:
      return {
        tone: 'error',
        message: translateMobile(language, 'updateApkInstallFailed'),
      };
  }
}

/**
 * Computes a single quiet inline status or guidance line rendered below the Software updates card.
 */
export function resolveUpdatesInlineMessage(
  language: MobileLanguage,
  snapshot: Pick<
    MobileUpdateSnapshot,
    'checking' | 'installingApk' | 'lastCheckOutcome' | 'lastApplyErrorCode' | 'pendingUpdate'
  > &
    Partial<
      Pick<
        MobileUpdateSnapshot,
        | 'apkInstallStage'
        | 'apkDownloadedBytes'
        | 'apkTotalBytes'
        | 'apkResumedFromBytes'
        | 'apkActiveSource'
        | 'apkFailedOver'
        | 'apkPauseReason'
      >
    >,
): MobileUpdatesInlineMessage | null {
  if (snapshot.checking) return null;

  if (snapshot.installingApk && snapshot.apkInstallStage === 'downloading') {
    const resumedBytes = snapshot.apkResumedFromBytes ?? 0;
    if (snapshot.apkFailedOver || snapshot.apkActiveSource === 'fallback') {
      return {
        text: translateMobile(language, 'updateApkFailoverHint'),
        tone: 'muted',
        testID: 'settings.updates.apkFailoverHint',
      };
    }
    if (resumedBytes > 0) {
      return {
        text: translateMobile(language, 'updateApkResumedHint', {
          bytes: formatMobileUpdateBytes(resumedBytes),
        }),
        tone: 'success',
        testID: 'settings.updates.apkResumedHint',
      };
    }
    return null;
  }

  if (snapshot.apkInstallStage === 'paused') {
    if (snapshot.apkPauseReason === 'disk_full') {
      return {
        text: translateMobile(language, 'updateApkDiskFull'),
        tone: 'warning',
        testID: 'settings.updates.apkDiskFull',
      };
    }
    const downloadedLabel = formatMobileUpdateBytes(snapshot.apkDownloadedBytes ?? 0);
    if (snapshot.apkPauseReason === 'cellular') {
      return {
        text: translateMobile(language, 'updateApkPausedNoticeCellular', { downloaded: downloadedLabel }),
        tone: 'warning',
        testID: 'settings.updates.apkPausedCellular',
      };
    }
    if (snapshot.apkPauseReason === 'network') {
      return {
        text: translateMobile(language, 'updateApkPausedNoticeNetwork', { downloaded: downloadedLabel }),
        tone: 'warning',
        testID: 'settings.updates.apkPausedNetwork',
      };
    }
    const totalLabel = snapshot.apkTotalBytes ? formatMobileUpdateBytes(snapshot.apkTotalBytes) : downloadedLabel;
    return {
      text: translateMobile(language, 'updateApkPausedNoticeUser', {
        downloaded: downloadedLabel,
        total: totalLabel,
      }),
      tone: 'muted',
      testID: 'settings.updates.apkPausedUser',
    };
  }

  const applyFeedback = resolveApplyErrorFeedback(language, snapshot.lastApplyErrorCode);
  if (applyFeedback) {
    return {
      text: applyFeedback.message,
      tone: applyFeedback.tone === 'warning' ? 'warning' : 'danger',
      testID: 'settings.updates.applyError',
    };
  }

  if (snapshot.pendingUpdate) return null;

  if (snapshot.lastCheckOutcome === 'failed') {
    return {
      text: translateMobile(language, 'updateCheckFailed'),
      tone: 'danger',
      testID: 'settings.updates.checkFailed',
    };
  }

  if (snapshot.lastCheckOutcome === 'up_to_date') {
    return {
      text: translateMobile(language, 'updateUpToDate'),
      tone: 'success',
      testID: 'settings.updates.upToDate',
    };
  }

  return null;
}

/**
 * Displays unified mobile toast feedback for explicit manual update checks.
 */
export function showManualUpdateCheckToast(language: MobileLanguage, snapshot: MobileUpdateSnapshot): void {
  if (snapshot.checking || snapshot.lastCheckOutcome === 'idle') return;
  if (snapshot.lastCheckOutcome === 'failed') {
    mobileToast.error(translateMobile(language, 'updateCheckFailed'), { id: 'mobile-update-check' });
    return;
  }
  if (snapshot.pendingUpdate) {
    const message =
      snapshot.pendingUpdate.kind === 'ota_ready'
        ? translateMobile(language, 'updateOtaReadyPill')
        : translateMobile(language, 'updateStoreAvailablePill', { version: snapshot.pendingUpdate.version });
    mobileToast.info(message, { id: 'mobile-update-check' });
    return;
  }
  if (snapshot.lastCheckOutcome === 'up_to_date') {
    mobileToast.success(translateMobile(language, 'updateUpToDate'), { id: 'mobile-update-check' });
  }
}

/**
 * Displays unified mobile toast feedback when applying a pending or forced update needs user guidance.
 */
export function showApplyUpdateFeedbackToast(language: MobileLanguage, result: MobileApplyUpdateResult): void {
  if (!result.applied) {
    if (result.blockedByGuard || result.paused) return;
    const feedback = resolveApplyErrorFeedback(language, result.code);
    if (!feedback) return;
    if (feedback.tone === 'warning') {
      mobileToast.warning(feedback.message, { id: 'mobile-update-apply' });
      return;
    }
    mobileToast.error(feedback.message, { id: 'mobile-update-apply' });
    return;
  }
  if (result.fallbackCode) {
    mobileToast.info(translateMobile(language, 'updateFallbackBrowser'), { id: 'mobile-update-apply' });
  }
}
