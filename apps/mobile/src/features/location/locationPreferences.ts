/**
 * Privacy-first mobile location capability preferences.
 *
 * Security invariants:
 * - Global switch (`enabled`) defaults to true (still requires JIT OS permission
 *   and explicit user tap on every request unless the user opts into session city sharing).
 * - Per-session city-only auto-share grants live STRICTLY in memory and NEVER
 *   persist across restarts or authorize precise GPS coordinates.
 * - Pure TypeScript (no React Native top-level imports) so unit tests run under Node.
 */

import { useSyncExternalStore } from 'react';

const ENABLED_STORAGE_KEY = 'tidehand.mobile.location.enabled.v1';

export interface LocationPreferenceSnapshot {
  enabled: boolean;
  sessionCityGrantCount: number;
}

let locationEnabled = true;
let hydrated = false;
const sessionCityGrants = new Set<string>();
const listeners = new Set<() => void>();
let cachedSnapshot: LocationPreferenceSnapshot = {
  enabled: locationEnabled,
  sessionCityGrantCount: sessionCityGrants.size,
};

function emit(): void {
  cachedSnapshot = {
    enabled: locationEnabled,
    sessionCityGrantCount: sessionCityGrants.size,
  };
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // Ignore subscriber errors.
    }
  }
}

export function buildSessionLocationKey(params: {
  hostId?: string | null;
  botId?: string | null;
  sessionId?: string | null;
}): string | null {
  const botId = params.botId?.trim();
  const sessionId = params.sessionId?.trim();
  if (!botId || !sessionId) return null;
  const hostId = params.hostId?.trim() || 'active';
  return `${hostId}\n${botId}\n${sessionId}`;
}

export function getLocationCapabilityEnabled(): boolean {
  return locationEnabled;
}

export function setLocationCapabilityEnabled(enabled: boolean): void {
  const next = Boolean(enabled);
  if (locationEnabled === next) return;
  locationEnabled = next;
  if (!next) {
    sessionCityGrants.clear();
  }
  emit();
  void persistEnabledPreference(next);
}

export function isSessionCityLocationAllowed(params: {
  hostId?: string | null;
  botId?: string | null;
  sessionId?: string | null;
}): boolean {
  if (!locationEnabled) return false;
  const key = buildSessionLocationKey(params);
  return key ? sessionCityGrants.has(key) : false;
}

export function setSessionCityLocationAllowed(
  params: {
    hostId?: string | null;
    botId?: string | null;
    sessionId?: string | null;
  },
  allowed: boolean,
): void {
  const key = buildSessionLocationKey(params);
  if (!key) return;
  const changed = allowed ? !sessionCityGrants.has(key) : sessionCityGrants.has(key);
  if (!changed) return;
  if (allowed) {
    sessionCityGrants.add(key);
  } else {
    sessionCityGrants.delete(key);
  }
  emit();
}

export function clearSessionLocationGrantsForHost(hostId: string): void {
  const prefix = `${hostId.trim()}\n`;
  let removed = false;
  for (const key of [...sessionCityGrants]) {
    if (key.startsWith(prefix)) {
      sessionCityGrants.delete(key);
      removed = true;
    }
  }
  if (removed) emit();
}

export function clearAllSessionLocationGrants(): void {
  if (sessionCityGrants.size === 0) return;
  sessionCityGrants.clear();
  emit();
}

async function persistEnabledPreference(value: boolean): Promise<void> {
  try {
    const SecureStore = await import('expo-secure-store');
    await SecureStore.setItemAsync(ENABLED_STORAGE_KEY, value ? '1' : '0');
  } catch {
    // Non-native test environment or unavailable keystore: stay in memory.
  }
}

export async function hydrateLocationPreferences(): Promise<void> {
  if (hydrated) return;
  hydrated = true;
  try {
    const SecureStore = await import('expo-secure-store');
    const raw = await SecureStore.getItemAsync(ENABLED_STORAGE_KEY);
    if (raw === '0' || raw === '1') {
      const next = raw === '1';
      if (next !== locationEnabled) {
        locationEnabled = next;
        if (!next) sessionCityGrants.clear();
        emit();
      }
    }
  } catch {
    // Ignore when running outside Expo native runtime.
  }
}

export function subscribeLocationPreferences(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getLocationPreferencesSnapshot(): LocationPreferenceSnapshot {
  return cachedSnapshot;
}

export function useLocationPreferences(): LocationPreferenceSnapshot {
  return useSyncExternalStore(
    subscribeLocationPreferences,
    getLocationPreferencesSnapshot,
    getLocationPreferencesSnapshot,
  );
}

/** Test-only reset helper. */
export function resetLocationPreferencesForTests(): void {
  locationEnabled = true;
  hydrated = false;
  sessionCityGrants.clear();
  emit();
}
