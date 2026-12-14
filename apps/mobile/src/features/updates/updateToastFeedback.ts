import { mobileToast } from '../../components/toast/toastStore';
import { translateMobile, type MobileLanguage } from '../../i18n';
import type { MobileApplyUpdateResult, MobileUpdateSnapshot } from './mobileUpdateService';

/**
 * Displays unified mobile toast feedback for explicit manual update checks.
 */
export function showManualUpdateCheckToast(language: MobileLanguage, snapshot: MobileUpdateSnapshot): void {
  if (snapshot.pendingUpdate) {
    const message =
      snapshot.pendingUpdate.kind === 'ota_ready'
        ? translateMobile(language, 'updateOtaReadyPill')
        : translateMobile(language, 'updateStoreAvailablePill', { version: snapshot.pendingUpdate.version });
    mobileToast.info(message, { id: 'mobile-update-check' });
    return;
  }
  if (snapshot.lastCheckOutcome === 'failed') {
    mobileToast.error(translateMobile(language, 'updateCheckFailed'), { id: 'mobile-update-check' });
    return;
  }
  mobileToast.success(translateMobile(language, 'updateUpToDate'), { id: 'mobile-update-check' });
}

/**
 * Displays unified mobile toast feedback when applying a pending update needs user guidance.
 */
export function showApplyUpdateFeedbackToast(language: MobileLanguage, result: MobileApplyUpdateResult): void {
  if (!result.applied) {
    if (result.code === 'INSTALL_PERMISSION_DENIED') {
      mobileToast.warning(translateMobile(language, 'updateApkPermissionRequired'), { id: 'mobile-update-apply' });
      return;
    }
    if (result.code === 'APK_CHECKSUM_MISMATCH' || result.code === 'APK_VERIFY_FAILED') {
      mobileToast.error(translateMobile(language, 'updateApkVerifyFailed'), { id: 'mobile-update-apply' });
    }
    return;
  }
  if (result.fallbackCode) {
    mobileToast.info(translateMobile(language, 'updateFallbackBrowser'), { id: 'mobile-update-apply' });
  }
}
