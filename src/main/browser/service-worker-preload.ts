/**
 * Sandboxed zero-IPC Service Worker preload script for embedded browser partitions.
 * Silences `navigator.setAppBadge()` and `navigator.clearAppBadge()` inside Service
 * Workers so background push/sync handlers from embedded web apps never mutate the
 * host desktop application's Dock or taskbar badge count.
 */
function silenceServiceWorkerAppBadge(scope: typeof globalThis): void {
  const workerNavProto = (scope as unknown as { WorkerNavigator?: { prototype?: Record<string, unknown> } })
    .WorkerNavigator?.prototype;
  const navObj = (scope as unknown as { navigator?: Record<string, unknown> }).navigator;
  const targets = [workerNavProto, navObj].filter((obj): obj is Record<string, unknown> => Boolean(obj));
  const noopAsync = () => scope.Promise.resolve(undefined);

  for (const target of targets) {
    for (const methodName of ['setAppBadge', 'clearAppBadge'] as const) {
      const descriptor = Object.getOwnPropertyDescriptor(target, methodName);
      if (!descriptor || typeof descriptor.value !== 'function') continue;
      try {
        Object.defineProperty(target, methodName, {
          ...descriptor,
          value: noopAsync,
        });
      } catch {
        // Ignore non-configurable navigator properties in restricted runtimes.
      }
    }
  }
}

silenceServiceWorkerAppBadge(globalThis);
