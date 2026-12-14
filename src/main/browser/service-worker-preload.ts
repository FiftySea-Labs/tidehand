import { contextBridge } from 'electron';

/**
 * Sandboxed zero-IPC Service Worker preload script for embedded browser partitions.
 * Silences `navigator.setAppBadge()` and `navigator.clearAppBadge()` inside Service
 * Workers so background push/sync handlers from embedded web apps never mutate the
 * host desktop application's Dock or taskbar badge count.
 *
 * Self-contained with zero outer closures and zero IPC so Electron's
 * `contextBridge.executeInMainWorld()` can serialize and run it directly inside
 * the Service Worker main world (`ServiceWorkerGlobalScope`).
 */
export function silenceServiceWorkerAppBadge(scope?: typeof globalThis): void {
  const targetScope = (scope ?? globalThis) as unknown as {
    WorkerNavigator?: { prototype?: Record<string, unknown> };
    navigator?: Record<string, unknown>;
    Promise?: PromiseConstructor;
  };
  const workerNavProto = targetScope.WorkerNavigator?.prototype;
  const navObj = targetScope.navigator;
  const targets = [workerNavProto, navObj].filter((obj): obj is Record<string, unknown> => Boolean(obj));
  const promiseCtor = targetScope.Promise ?? Promise;
  const noopAsync = () => promiseCtor.resolve(undefined);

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

export interface ServiceWorkerContextBridgeLike {
  executeInMainWorld?: (options: { func: () => void }) => unknown;
}

/**
 * Installs the Service Worker app-badge guard via `contextBridge.executeInMainWorld()`
 * when running inside Electron's isolated `PreloadRealmGlobalScope`, falling back to
 * direct execution on `fallbackScope` when `contextBridge` is unavailable.
 */
export function installServiceWorkerBadgeGuard(
  bridge: ServiceWorkerContextBridgeLike | undefined = contextBridge,
  fallbackScope: typeof globalThis = globalThis,
): 'main-world' | 'direct' {
  if (bridge && typeof bridge.executeInMainWorld === 'function') {
    bridge.executeInMainWorld({ func: silenceServiceWorkerAppBadge });
    return 'main-world';
  }
  silenceServiceWorkerAppBadge(fallbackScope);
  return 'direct';
}

installServiceWorkerBadgeGuard(contextBridge, globalThis);
