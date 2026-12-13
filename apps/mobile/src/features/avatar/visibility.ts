export interface AvatarRowVisibilityHandle {
  visible: () => boolean;
  subscribe: (notify: () => void) => () => void;
}

export interface AvatarViewToken {
  key: string;
  isViewable: boolean | null;
}

/**
 * Tracks viewport visibility for virtualized mobile lists without stalling freshly
 * mounted rows before FlatList fires its first viewability pass.
 *
 * Rows default to visible until explicitly marked off-screen (`isViewable: false`)
 * so active runs (`thinking` / `working`) and newly promoted attention rows animate
 * immediately on short or unscrolled lists, while scrolled-off rows still pause.
 */
export function createAvatarViewport() {
  const known = new Map<string, boolean>();
  const observers = new Map<string, Set<() => void>>();
  const handles = new Map<string, AvatarRowVisibilityHandle>();

  function setRowVisible(key: string, nextVisible: boolean) {
    const prev = known.get(key);
    if (prev === nextVisible) return;
    known.set(key, nextVisible);
    const listeners = observers.get(key);
    if (!listeners) return;
    for (const notify of listeners) notify();
  }

  function onViewableItemsChanged(info: {
    changed: readonly AvatarViewToken[];
    viewableItems?: readonly AvatarViewToken[];
  }) {
    for (const token of info.changed) {
      setRowVisible(token.key, Boolean(token.isViewable));
    }
    if (info.viewableItems) {
      for (const token of info.viewableItems) {
        if (token.isViewable) setRowVisible(token.key, true);
      }
    }
  }

  function row(key: string): AvatarRowVisibilityHandle {
    let handle = handles.get(key);
    if (!handle) {
      handle = {
        visible: () => known.get(key) ?? true,
        subscribe(notify: () => void) {
          let listeners = observers.get(key);
          if (!listeners) {
            listeners = new Set<() => void>();
            observers.set(key, listeners);
          }
          listeners.add(notify);
          return () => {
            listeners.delete(notify);
            if (listeners.size === 0) {
              observers.delete(key);
              handles.delete(key);
            }
          };
        },
      };
      handles.set(key, handle);
    }
    return handle;
  }

  return { onViewableItemsChanged, row };
}
