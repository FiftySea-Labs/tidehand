import type { ProjectCacheSecurityFence } from './projectOfflineCache';

/** A delayed biometric result or confirmation must not survive a relock, even after reauthentication. */
export function createProjectUnlocks() {
  const unlocked = new Set<string>();
  const listeners = new Set<() => void>();
  let revision = 0;
  const key = (fence: ProjectCacheSecurityFence, projectId: string) =>
    JSON.stringify([fence.hostId, fence.principalId, fence.aclVersion, projectId]);

  function changed() {
    revision++;
    for (const listener of listeners) listener();
  }

  function has(fence: ProjectCacheSecurityFence | null, projectId: string) {
    return !!fence && unlocked.has(key(fence, projectId));
  }

  return {
    revision: () => revision,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    has,
    capture(fence: ProjectCacheSecurityFence | null, projectId: string) {
      const captured = revision;
      const current = (active: ProjectCacheSecurityFence | null) =>
        !!projectId && !!active && !!fence && captured === revision && key(active, projectId) === key(fence, projectId);
      return {
        current,
        unlock(active: ProjectCacheSecurityFence | null) {
          if (!active || !current(active)) return false;
          unlocked.add(key(active, projectId));
          changed();
          return true;
        },
      };
    },
    lock(fence: ProjectCacheSecurityFence | null, projectId: string) {
      if (fence) unlocked.delete(key(fence, projectId));
      changed();
    },
    clear() {
      unlocked.clear();
      changed();
    },
  };
}
