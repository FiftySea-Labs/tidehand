/**
 * Mobile App Icon native bridge wrapper (`TideHandAppIcon`) and React hook.
 *
 * Gracefully degrades when running in Expo Go, Web, or test environments where the
 * native `TideHandAppIcon` Expo module is unavailable. On iOS/Android dev or release
 * builds, filters the displayed choices to icon sets compiled into the installed binary
 * so OTA JS updates never offer an uncompiled icon.
 */

import { useCallback, useEffect, useState } from 'react';
import { Platform } from 'react-native';
import {
  filterCompiledIcons,
  fromNativeAppIconName,
  MOBILE_APP_ICON_CATALOG,
  MOBILE_APP_ICON_IDS,
  isMobileAppIconId,
  normalizeMobileAppIconId,
  toNativeAppIconName,
  type MobileAppIconDescriptor,
  type MobileAppIconId,
} from './appIconCatalog';

export {
  filterCompiledIcons,
  fromNativeAppIconName,
  isMobileAppIconId,
  MOBILE_APP_ICON_CATALOG,
  MOBILE_APP_ICON_IDS,
  normalizeMobileAppIconId,
  toNativeAppIconName,
  type MobileAppIconDescriptor,
  type MobileAppIconId,
};

interface NativeAppIconModuleShape {
  getState(): Promise<{ supported: boolean; current: string | null; available: string[] }>;
  setIcon(name: string | null): Promise<void>;
}

let cachedModule: NativeAppIconModuleShape | null | undefined;

function getNativeModule(): NativeAppIconModuleShape | null {
  if (cachedModule !== undefined) return cachedModule;
  if (Platform.OS !== 'ios' && Platform.OS !== 'android') {
    cachedModule = null;
    return null;
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { requireOptionalNativeModule } = require('expo-modules-core') as {
      requireOptionalNativeModule?: (name: string) => NativeAppIconModuleShape | null;
    };
    cachedModule = requireOptionalNativeModule?.('TideHandAppIcon') ?? null;
  } catch {
    cachedModule = null;
  }
  return cachedModule;
}

export interface MobileAppIconState {
  supported: boolean;
  current: MobileAppIconId;
  icons: MobileAppIconDescriptor[];
  pendingRestartHint: boolean;
  error: string | null;
}

export function useMobileAppIcon() {
  const [state, setState] = useState<MobileAppIconState>({
    supported: false,
    current: 'default',
    icons: [...MOBILE_APP_ICON_CATALOG],
    pendingRestartHint: false,
    error: null,
  });

  useEffect(() => {
    let active = true;
    const native = getNativeModule();
    if (!native) return;
    void native
      .getState()
      .then((raw) => {
        if (!active) return;
        const icons = filterCompiledIcons(raw.available ?? [], Platform.OS);
        const current = fromNativeAppIconName(raw.current, Platform.OS);
        setState({
          supported: Boolean(raw.supported) && icons.length > 1,
          current,
          icons,
          pendingRestartHint: false,
          error: null,
        });
      })
      .catch(() => {
        if (!active) return;
        setState((prev) => ({ ...prev, supported: false }));
      });
    return () => {
      active = false;
    };
  }, []);

  const selectIcon = useCallback(
    async (nextId: MobileAppIconId): Promise<boolean> => {
      const native = getNativeModule();
      if (!native) return false;
      const previous = state.current;
      if (nextId === previous) return true;
      setState((prev) => ({ ...prev, current: nextId, error: null }));
      try {
        await native.setIcon(toNativeAppIconName(nextId, Platform.OS));
        setState((prev) => ({
          ...prev,
          current: nextId,
          pendingRestartHint: Platform.OS === 'android',
          error: null,
        }));
        return true;
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Failed to change app icon';
        setState((prev) => ({ ...prev, current: previous, error: message }));
        return false;
      }
    },
    [state.current],
  );

  return { state, selectIcon };
}
