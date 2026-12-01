import {
  isRelayEnvironment,
  OFFICIAL_RELAY_URLS,
  remapOfficialRelayUrl,
  type RelayEnvironment,
} from '@tidehand/remote-protocol';

export const MOBILE_TEST_RELAY_ENV_STORAGE_KEY = 'tidehand.mobile.testRelayEnv.v1';

export interface MobileTestBuildInput {
  isDev: boolean;
  appEnv?: string;
}

export interface MobileRelayProbeResult {
  ok: boolean;
  url: string;
  latencyMs?: number;
  protocolVersion?: number;
  error?: string;
}

export interface SimpleKvStorage {
  getItem(key: string): string | null | Promise<string | null>;
  setItem(key: string, value: string): void | Promise<void>;
}

/**
 * Exposes the mobile test-build environment switcher (Production <-> Staging)
 * ONLY in development or internal preview/staging builds. Store production
 * releases (`!isDev && appEnv === 'production'`) strictly return `false`.
 */
export function isMobileTestBuild(input: MobileTestBuildInput): boolean {
  if (input.isDev) return true;
  const normalized = (input.appEnv ?? '').trim().toLowerCase();
  return normalized === 'development' || normalized === 'preview' || normalized === 'staging';
}

export async function loadMobileTestRelayEnv(
  storage: SimpleKvStorage,
  testEntryEnabled: boolean,
): Promise<RelayEnvironment> {
  if (!testEntryEnabled) return 'production';
  const raw = await Promise.resolve(storage.getItem(MOBILE_TEST_RELAY_ENV_STORAGE_KEY)).catch(() => null);
  return isRelayEnvironment(raw) ? raw : 'production';
}

export async function saveMobileTestRelayEnv(
  storage: SimpleKvStorage,
  env: RelayEnvironment,
): Promise<void> {
  await Promise.resolve(storage.setItem(MOBILE_TEST_RELAY_ENV_STORAGE_KEY, env));
}

/**
 * Resolves the effective relay URL for a paired host credential in mobile test builds:
 * - In release builds, always returns `relayUrl` unchanged.
 * - In test builds, remaps official `relay.tidehand.app` <-> `relay-staging.tidehand.app`
 *   to match `selectedEnv`, while leaving private self-hosted relays untouched.
 */
export function resolveMobileEffectiveRelayUrl(
  relayUrl: string,
  testEntryEnabled: boolean,
  selectedEnv: RelayEnvironment,
): string {
  if (!testEntryEnabled) return relayUrl;
  return remapOfficialRelayUrl(relayUrl, selectedEnv);
}

export async function probeMobileOfficialRelay(
  env: RelayEnvironment,
  fetchImpl: typeof fetch = fetch,
): Promise<MobileRelayProbeResult> {
  const url = OFFICIAL_RELAY_URLS[env];
  const started = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5_000);
  timer.unref?.();
  try {
    const res = await fetchImpl(`${url}/v1/info`, { signal: ctrl.signal });
    if (!res.ok) return { ok: false, url, error: `HTTP_${res.status}` };
    const body = (await res.json()) as { ok?: boolean; protocolVersion?: number };
    if (!body.ok) return { ok: false, url, error: 'INVALID_RESPONSE' };
    return {
      ok: true,
      url,
      latencyMs: Date.now() - started,
      protocolVersion: body.protocolVersion,
    };
  } catch {
    return { ok: false, url, error: 'UNREACHABLE' };
  } finally {
    clearTimeout(timer);
  }
}
