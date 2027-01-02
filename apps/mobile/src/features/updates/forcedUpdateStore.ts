import { useSyncExternalStore } from 'react';

/**
 * In-memory forced-update gate store.
 *
 * Intentionally NEVER persisted to disk:
 * - Clearing `minimumVersion` on the static policy server immediately unblocks users
 *   on next cold launch or foreground recheck.
 * - Uses monotonic `revision` compare-and-set so stale async responses cannot clear
 *   a newer forced-update observation.
 */

export interface ForcedUpdateTarget {
  minimumVersion: string;
  latestVersion: string;
  installUrl: string;
  apkUrl?: string;
  fallbackApkUrl?: string;
  apkSha256?: string;
  apkSize?: number;
  canInstallInApp?: boolean;
  notes?: string;
}

let currentTarget: ForcedUpdateTarget | null = null;
let revision = 0;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // Isolate listener errors.
    }
  }
}

function isSameTarget(a: ForcedUpdateTarget | null, b: ForcedUpdateTarget | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.minimumVersion === b.minimumVersion &&
    a.latestVersion === b.latestVersion &&
    a.installUrl === b.installUrl &&
    a.apkUrl === b.apkUrl &&
    a.fallbackApkUrl === b.fallbackApkUrl &&
    a.apkSha256 === b.apkSha256 &&
    a.apkSize === b.apkSize &&
    a.canInstallInApp === b.canInstallInApp &&
    a.notes === b.notes
  );
}

export function getForcedUpdateRevision(): number {
  return revision;
}

export function getForcedUpdateTarget(): ForcedUpdateTarget | null {
  return currentTarget;
}

export function enterForcedUpdate(target: ForcedUpdateTarget, expectedRevision?: number): void {
  if (expectedRevision !== undefined && expectedRevision !== revision) return;
  if (isSameTarget(currentTarget, target)) {
    if (expectedRevision === undefined) revision += 1;
    return;
  }
  currentTarget = target;
  revision += 1;
  notify();
}

export function clearForcedUpdate(expectedRevision?: number): void {
  if (expectedRevision !== undefined && expectedRevision !== revision) return;
  if (currentTarget === null) return;
  currentTarget = null;
  revision += 1;
  notify();
}

export function subscribeForcedUpdate(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useForcedUpdateTarget(): ForcedUpdateTarget | null {
  return useSyncExternalStore(subscribeForcedUpdate, getForcedUpdateTarget, getForcedUpdateTarget);
}

export function resetForcedUpdateStoreForTest(): void {
  currentTarget = null;
  revision = 0;
  listeners.clear();
}
