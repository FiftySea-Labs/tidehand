import type { KeyValueStoreLike } from './otaReloadGuard';

export type MobileUpdateSourceMode = 'official' | 'custom' | 'disabled';

export interface MobileUpdatePreferences {
  sourceMode: MobileUpdateSourceMode;
  customPolicyBaseUrl?: string;
  autoOtaEnabled: boolean;
  dismissedUpdateId?: string;
}

const PREFS_STORAGE_KEY = 'tidehand.mobile.updatePrefs.v1';

export const DEFAULT_MOBILE_UPDATE_PREFS: MobileUpdatePreferences = {
  sourceMode: 'official',
  autoOtaEnabled: true,
};

export function validateMobileHttpsBaseUrl(
  raw: string,
  allowLoopbackHttp = false,
): { ok: true; url: string } | { ok: false; code: 'INVALID_URL' | 'HTTPS_REQUIRED' } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, code: 'INVALID_URL' };
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
      return { ok: false, code: 'INVALID_URL' };
    }
    const loopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
    if (parsed.protocol !== 'https:' && !(allowLoopbackHttp && parsed.protocol === 'http:' && loopback)) {
      return { ok: false, code: 'HTTPS_REQUIRED' };
    }
    return { ok: true, url: parsed.href.replace(/\/+$/, '') };
  } catch {
    return { ok: false, code: 'INVALID_URL' };
  }
}

export async function loadMobileUpdatePreferences(storage: KeyValueStoreLike): Promise<MobileUpdatePreferences> {
  try {
    const raw = await storage.getItem(PREFS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_MOBILE_UPDATE_PREFS };
    const parsed = JSON.parse(raw) as Partial<MobileUpdatePreferences>;
    return {
      // Mobile updates always use the official source; normalize any legacy stored mode.
      sourceMode: 'official',
      autoOtaEnabled:
        typeof parsed.autoOtaEnabled === 'boolean' ? parsed.autoOtaEnabled : DEFAULT_MOBILE_UPDATE_PREFS.autoOtaEnabled,
      ...(typeof parsed.dismissedUpdateId === 'string' && parsed.dismissedUpdateId
        ? { dismissedUpdateId: parsed.dismissedUpdateId }
        : {}),
    };
  } catch {
    return { ...DEFAULT_MOBILE_UPDATE_PREFS };
  }
}

export async function saveMobileUpdatePreferences(
  storage: KeyValueStoreLike,
  prefs: MobileUpdatePreferences,
): Promise<void> {
  await storage.setItem(PREFS_STORAGE_KEY, JSON.stringify(prefs));
}
