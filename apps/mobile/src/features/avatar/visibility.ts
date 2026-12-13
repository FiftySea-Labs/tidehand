export interface AvatarRowVisibilityHandle {
  visible: () => boolean;
  subscribe: (notify: () => void) => () => void;
}

export interface AvatarViewToken {
  key: string;
  isViewable: boolean | null;
}

const DEFAULT_MAX_CACHED_KEYS = 128;

/**
 * Tracks viewport visibility for virtualized mobile lists without stalling freshly
 * mounted rows before FlatList fires its first viewability pass.
 *
 * Rows default to visible until explicitly marked off-screen (`isViewable: false`)
 * so active runs (`thinking` / `working`) and newly promoted attention rows animate
 * immediately on short or unscrolled lists, while scrolled-off rows still pause.
 * Unsubscribed off-screen/handle entries are pruned when rows unmount or exceed the
 * cache budget so host switches or emptied lists never retain unbounded or stale state.
 */
export function createAvatarViewport(options?: { maxCachedKeys?: number }) {
  const maxCachedKeys = options?.maxCachedKeys ?? DEFAULT_MAX_CACHED_KEYS;
  const hidden = new Set<string>();
  const observers = new Map<string, Set<() => void>>();
  const handles = new Map<string, AvatarRowVisibilityHandle>();

  function notifyKey(key: string) {
    const listeners = observers.get(key);
    if (!listeners) return;
    for (const notify of listeners) notify();
  }

  function pruneUnsubscribed() {
    if (handles.size > maxCachedKeys) {
      for (const key of handles.keys()) {
        if (handles.size <= maxCachedKeys) break;
        if (!observers.has(key)) {
          handles.delete(key);
          hidden.delete(key);
        }
      }
    }
    if (hidden.size > maxCachedKeys) {
      for (const key of hidden) {
        if (hidden.size <= maxCachedKeys) break;
        if (!observers.has(key)) hidden.delete(key);
      }
    }
  }

  function setRowVisible(key: string, nextVisible: boolean) {
    if (nextVisible) {
      if (!hidden.delete(key)) return;
      notifyKey(key);
      return;
    }
    if (hidden.has(key)) return;
    hidden.add(key);
    notifyKey(key);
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
    pruneUnsubscribed();
  }

  function row(key: string): AvatarRowVisibilityHandle {
    let handle = handles.get(key);
    if (!handle) {
      handle = {
        visible: () => !hidden.has(key),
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
              hidden.delete(key);
            }
          };
        },
      };
      handles.set(key, handle);
      pruneUnsubscribed();
    }
    return handle;
  }

  return { onViewableItemsChanged, row };
}
