import { NavigationContext } from '@react-navigation/native';
import { createContext, useCallback, useContext, useMemo, useSyncExternalStore } from 'react';
import { AppState, type ListRenderItem, type ViewToken } from 'react-native';

// Keep FlatList's overscan for smooth scrolling. Only avatars in the viewport need frames.
function createViewport() {
  const visible = new Set<string>();
  const observers = new Map<string, Set<() => void>>();
  return {
    onViewableItemsChanged({ changed }: { changed: ViewToken[] }) {
      for (const { key, isViewable } of changed) {
        if (isViewable) visible.add(key);
        else visible.delete(key);
        for (const notify of observers.get(key) ?? []) notify();
      }
    },
    row(key: string) {
      return {
        visible: () => visible.has(key),
        subscribe(notify: () => void) {
          const listeners = observers.get(key) ?? new Set<() => void>();
          listeners.add(notify);
          observers.set(key, listeners);
          return () => {
            listeners.delete(notify);
            if (!listeners.size) observers.delete(key);
          };
        },
      };
    },
  };
}

const RowContext = createContext<ReturnType<ReturnType<typeof createViewport>['row']> | null>(null);

export function useAvatarList<T extends { key: string }>(render: ListRenderItem<T>) {
  const viewport = useMemo(createViewport, []);
  const renderItem = useCallback<ListRenderItem<T>>(
    (info) => <RowContext.Provider value={viewport.row(info.item.key)}>{render(info)}</RowContext.Provider>,
    [render, viewport],
  );
  return { renderItem, onViewableItemsChanged: viewport.onViewableItemsChanged };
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
