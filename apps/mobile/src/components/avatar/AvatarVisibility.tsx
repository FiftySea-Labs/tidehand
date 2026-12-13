import { NavigationContext } from '@react-navigation/native';
import { createContext, useCallback, useContext, useMemo, useSyncExternalStore } from 'react';
import { AppState, type ListRenderItem, type ViewabilityConfig } from 'react-native';
import { createAvatarViewport, type AvatarRowVisibilityHandle } from '../../features/avatar/visibility';

const RowContext = createContext<AvatarRowVisibilityHandle | null>(null);

// Keep reference identity stable across renders; FlatList forbids changing viewabilityConfig dynamically.
const AVATAR_LIST_VIEWABILITY_CONFIG: ViewabilityConfig = {
  itemVisiblePercentThreshold: 1,
  minimumViewTime: 0,
};

export function useAvatarList<T extends { key: string }>(render: ListRenderItem<T>) {
  const viewport = useMemo(createAvatarViewport, []);
  const renderItem = useCallback<ListRenderItem<T>>(
    (info) => <RowContext.Provider value={viewport.row(info.item.key)}>{render(info)}</RowContext.Provider>,
    [render, viewport],
  );
  return {
    renderItem,
    onViewableItemsChanged: viewport.onViewableItemsChanged,
    viewabilityConfig: AVATAR_LIST_VIEWABILITY_CONFIG,
  };
}

export function useAvatarVisible(enabled: boolean) {
  const row = useContext(RowContext);
  const navigation = useContext(NavigationContext);
  const subscribe = useCallback(
    (notify: () => void) => {
      if (!enabled) return () => {};
      const unsubscribe = row?.subscribe(notify);
      const focus = navigation?.addListener('focus', notify);
      const blur = navigation?.addListener('blur', notify);
      const active = AppState.addEventListener('change', notify);
      return () => {
        unsubscribe?.();
        focus?.();
        blur?.();
        active.remove();
      };
    },
    [enabled, row, navigation],
  );
  return useSyncExternalStore(subscribe, () =>
    Boolean(
      enabled && (row?.visible() ?? true) && (navigation?.isFocused() ?? true) && AppState.currentState === 'active',
    ),
  );
}
