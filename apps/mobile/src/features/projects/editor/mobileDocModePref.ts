import type { MobileKeyValueStorage } from '../../../transport/mmkvStorage';
import type { MobileDocViewMode } from '../navigation/MobileProjectBreadcrumbHeader';

const DEFAULT_MD_MODE_PREF_KEY = 'tidehand.mobile.projectDefaultMdMode.v1';

let resolvedBacking: Pick<MobileKeyValueStorage, 'getItemSync' | 'setItem'> | null | undefined;
function getBacking(): Pick<MobileKeyValueStorage, 'getItemSync' | 'setItem'> | null {
  if (resolvedBacking !== undefined) return resolvedBacking;
  try {
    // Lazy-require so Node unit tests never import native Expo FileSystem/SecureStore modules.
    const mod = require('../../../transport/persistentStorage') as {
      getSharedMobilePrefsStorage?: () => MobileKeyValueStorage;
    };
    resolvedBacking = mod.getSharedMobilePrefsStorage?.() ?? null;
  } catch {
    // Fall back to in-memory mirror when native runtime storage is unavailable.
    resolvedBacking = null;
  }
  return resolvedBacking;
}

let hydrated = false;
let cachedMode: MobileDocViewMode = 'live';

function isValidMode(v: unknown): v is MobileDocViewMode {
  return v === 'live' || v === 'read' || v === 'split' || v === 'source';
}

function ensureHydrated() {
  if (hydrated) return;
  hydrated = true;
  try {
    const raw = getBacking()?.getItemSync(DEFAULT_MD_MODE_PREF_KEY);
    if (isValidMode(raw)) cachedMode = raw;
    else cachedMode = 'live';
  } catch {
    cachedMode = 'live';
  }
}

/**
 * Reads the user's preferred default open mode for editable Markdown documents on Pad (`>= 700pt`).
 * Aligns with Desktop `readDefaultMarkdownDocMode()` by defaulting to `'live'` (Live Preview).
 */
export function readMobileDefaultMarkdownDocMode(): MobileDocViewMode {
  ensureHydrated();
  return cachedMode;
}

export function writeMobileDefaultMarkdownDocMode(mode: MobileDocViewMode): void {
  ensureHydrated();
  if (!isValidMode(mode) || cachedMode === mode) return;
  cachedMode = mode;
  try {
    const backing = getBacking();
    if (backing) {
      void Promise.resolve(backing.setItem(DEFAULT_MD_MODE_PREF_KEY, mode)).catch(() => {
        // Best-effort MMKV write.
      });
    }
  } catch {
    // Best-effort storage write.
  }
}

export function resolveInitialMobileMarkdownDocMode(params: {
  isPadWorkbench: boolean;
  isMarkdown: boolean;
  editable: boolean;
  canSplitEditor: boolean;
  preferredMode?: MobileDocViewMode;
}): MobileDocViewMode {
  if (!params.isPadWorkbench || !params.isMarkdown || !params.editable) {
    return 'read';
  }
  const pref = params.preferredMode ?? readMobileDefaultMarkdownDocMode();
  if (pref === 'split' && !params.canSplitEditor) {
    return 'live';
  }
  return pref;
}
