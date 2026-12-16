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

/**
 * Formats stage-aware action copy while an in-app Android APK install is active.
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
  if (snapshot.apkDownloadProgress !== null) {
    return translateMobile(language, 'updateDownloadingApk', {
      progress: snapshot.apkDownloadProgress,
    });
  }
  return translateMobile(language, 'updateDownloadingApkIndeterminate');
}

/**
 * Maps an update-apply failure code to user-facing guidance without collapsing
 * permission, installer, browser-launch, or OTA reload failures into checksum copy.
 */
export function resolveApplyErrorFeedback(
  language: MobileLanguage,
  code: string | null | undefined,
): MobileUpdateFeedbackDescriptor | null {
  if (!code || code === 'INSTALL_IN_PROGRESS') return null;
  switch (code) {
    case 'INSTALL_PERMISSION_DENIED':
      return {
        tone: 'warning',
        message: translateMobile(language, 'updateApkPermissionRequired'),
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
  >,
): MobileUpdatesInlineMessage | null {
  if (snapshot.checking || snapshot.installingApk) return null;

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
    if (result.blockedByGuard) return;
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
