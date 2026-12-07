import { createHash } from 'node:crypto';
import {
  BROWSER_PROFILE_COLORS,
  DEFAULT_BROWSER_PROFILE_ID,
  normalizeBrowserProfileBinding,
  type BrowserProfileBinding,
  type BrowserProfileColor,
  type BrowserProfileRecord,
  type BrowserProfileSummary,
} from '../../shared/browser';
import { HostError, type Data, type Item, type ObjectRef, type Run, type Store } from '../../shared/host';
import { id, optionalText, text, version } from '../domains/common';
import { isExternalGroupChannel } from '../policy/trusted-policy';
import { buildSessionUserAgent } from './identity';
import type { ResolvedBrowserProfile } from './types';

export const BROWSER_PROFILES_TABLE = 'browser_profiles';
const MAX_NAMED_PROFILES = 24;
const COLOR_SET = new Set<string>(BROWSER_PROFILE_COLORS);

function shortHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

export function normalizeProfileColor(value: unknown, fallback: BrowserProfileColor = 'slate'): BrowserProfileColor {
  if (typeof value === 'string' && COLOR_SET.has(value)) {
    return value as BrowserProfileColor;
  }
  return fallback;
}

export function normalizeAllowedDomains(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new HostError('INVALID_FIELD', { field: 'allowedDomains' });
  return raw
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim().toLowerCase())
    .filter((item) => Boolean(item) && item.length <= 200)
    .slice(0, 50);
}

export function normalizeProxyUrl(raw: unknown): string | undefined {
  const val = optionalText(raw, 'proxyUrl', 500);
  if (!val) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(val);
  } catch {
    throw new HostError('INVALID_FIELD', {
      field: 'proxyUrl',
      reason: 'Must be a valid http, https, or socks5 proxy URL.',
    });
  }
  if (!['http:', 'https:', 'socks5:', 'socks4:'].includes(parsed.protocol)) {
    throw new HostError('INVALID_FIELD', { field: 'proxyUrl', reason: 'Unsupported proxy protocol.' });
  }
  return parsed.href;
}

/**
 * Produces a reduced desktop Chrome User-Agent string (`Chrome/<major>.0.0.0`)
 * matching the embedded Chromium major version while stripping Electron/TideHand tokens.
 */
export function buildChromeSpoofUserAgent(
  chromeVersion?: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return buildSessionUserAgent(chromeVersion, platform);
}

export function ensureDefaultBrowserProfile(store: Store): BrowserProfileRecord {
  const existing = store.get<BrowserProfileRecord & Item>(BROWSER_PROFILES_TABLE, DEFAULT_BROWSER_PROFILE_ID);
  if (existing) return existing;
  const now = Date.now();
  return store.put<BrowserProfileRecord & Item>(BROWSER_PROFILES_TABLE, {
    id: DEFAULT_BROWSER_PROFILE_ID,
    version: 1,
    name: 'Default',
    color: 'slate',
    partition: 'persist:tidehand-bp-default',
    allowedDomains: [],
    createdAt: now,
    updatedAt: now,
  });
}

export function listBrowserProfileRecords(store: Store): BrowserProfileRecord[] {
  const def = ensureDefaultBrowserProfile(store);
  const others = store
    .list<BrowserProfileRecord & Item>(BROWSER_PROFILES_TABLE)
    .filter((row) => row.id !== DEFAULT_BROWSER_PROFILE_ID)
    .sort((a, b) => a.createdAt - b.createdAt);
  return [def, ...others];
}

export function countProfileBindings(store: Store, profileId: string): number {
  let count = 0;
  const check = (table: 'bots' | 'flows') => {
    for (const row of store.list<
      Item & { archived?: boolean; deleted?: boolean; browserProfile?: BrowserProfileBinding }
    >(table)) {
      if (row.archived || row.deleted) continue;
      const binding = normalizeBrowserProfileBinding(row.browserProfile) ?? { mode: 'default' };
      if (profileId === DEFAULT_BROWSER_PROFILE_ID && binding.mode === 'default') count++;
      if (binding.mode === 'named' && binding.profileId === profileId) count++;
    }
  };
  check('bots');
  check('flows');
  return count;
}

export function resolveProfileByKey(store: Store, profileKey: string): ResolvedBrowserProfile | null {
  if (profileKey === DEFAULT_BROWSER_PROFILE_ID) {
    const rec = ensureDefaultBrowserProfile(store);
    return {
      key: DEFAULT_BROWSER_PROFILE_ID,
      name: rec.name,
      color: rec.color,
      partition: rec.partition,
      persistent: true,
      profileId: rec.id,
      proxyUrl: rec.proxyUrl,
      allowedDomains: rec.allowedDomains ?? [],
    };
  }
  if (profileKey.startsWith('named:')) {
    const profileId = profileKey.slice('named:'.length);
    const rec = store.get<BrowserProfileRecord & Item>(BROWSER_PROFILES_TABLE, profileId);
    if (!rec) return null;
    return {
      key: `named:${rec.id}`,
      name: rec.name,
      color: rec.color,
      partition: rec.partition,
      persistent: true,
      profileId: rec.id,
      proxyUrl: rec.proxyUrl,
      allowedDomains: rec.allowedDomains ?? [],
    };
  }
  const ownMatch = /^own:(bot|flow):(.+)$/.exec(profileKey);
  if (ownMatch) {
    const kind = ownMatch[1] as 'bot' | 'flow';
    const entityId = ownMatch[2]!;
    const entity = store.get<Item & { name?: string }>(kind === 'bot' ? 'bots' : 'flows', entityId);
    const label = entity?.name
      ? `${entity.name} (${kind === 'bot' ? 'BOT' : 'Flow'})`
      : `${kind}:${entityId.slice(0, 8)}`;
    return {
      key: `own:${kind}:${entityId}`,
      name: label,
      color: 'coral',
      partition: `persist:tidehand-bp-${kind}-${shortHash(entityId)}`,
      persistent: true,
      allowedDomains: [],
    };
  }
  if (profileKey.startsWith('ephemeral:')) {
    const suffix = profileKey.slice('ephemeral:'.length);
    return {
      key: profileKey,
      name: 'Guest (Temporary)',
      color: 'ink',
      partition: `tidehand-bp-temp-${shortHash(suffix)}`,
      persistent: false,
      allowedDomains: [],
    };
  }
  // Allow passing raw profileId directly for UI convenience.
  const direct = store.get<BrowserProfileRecord & Item>(BROWSER_PROFILES_TABLE, profileKey);
  if (direct) {
    return {
      key: direct.id === DEFAULT_BROWSER_PROFILE_ID ? DEFAULT_BROWSER_PROFILE_ID : `named:${direct.id}`,
      name: direct.name,
      color: direct.color,
      partition: direct.partition,
      persistent: true,
      profileId: direct.id,
      proxyUrl: direct.proxyUrl,
      allowedDomains: direct.allowedDomains ?? [],
    };
  }
  return null;
}

export function resolveExecutorBrowserProfile(
  store: Store,
  executor: ObjectRef,
  options?: { nonOwner?: boolean; runId?: string },
): ResolvedBrowserProfile | null {
  if (options?.nonOwner) {
    const suffix = options.runId || `${executor.kind}:${executor.id}:${Date.now()}`;
    return {
      key: `ephemeral:${suffix}`,
      name: 'Guest (Temporary)',
      color: 'ink',
      partition: `tidehand-bp-temp-${shortHash(suffix)}`,
      persistent: false,
      allowedDomains: [],
    };
  }

  const table = executor.kind === 'bot' ? 'bots' : 'flows';
  const entity = store.get<Item & { name?: string; browserProfile?: BrowserProfileBinding }>(table, executor.id);
  const binding = normalizeBrowserProfileBinding(entity?.browserProfile) ?? { mode: 'default' };
  if (binding.mode === 'disabled') return null;

  if (binding.mode === 'own') {
    const label = entity?.name ? `${entity.name}` : `${executor.kind}:${executor.id.slice(0, 8)}`;
    return {
      key: `own:${executor.kind}:${executor.id}`,
      name: label,
      color: 'coral',
      partition: `persist:tidehand-bp-${executor.kind}-${shortHash(executor.id)}`,
      persistent: true,
      allowedDomains: [],
    };
  }

  if (binding.mode === 'named') {
    const rec = store.get<BrowserProfileRecord & Item>(BROWSER_PROFILES_TABLE, binding.profileId);
    if (!rec) return null;
    return {
      key: `named:${rec.id}`,
      name: rec.name,
      color: rec.color,
      partition: rec.partition,
      persistent: true,
      profileId: rec.id,
      proxyUrl: rec.proxyUrl,
      allowedDomains: rec.allowedDomains ?? [],
    };
  }

  const def = ensureDefaultBrowserProfile(store);
  return {
    key: DEFAULT_BROWSER_PROFILE_ID,
    name: def.name,
    color: def.color,
    partition: def.partition,
    persistent: true,
    profileId: def.id,
    proxyUrl: def.proxyUrl,
    allowedDomains: def.allowedDomains ?? [],
  };
}

export function resolveRunBrowserProfile(store: Store, run: Run, nonOwner: boolean): ResolvedBrowserProfile | null {
  const forceEphemeral = nonOwner || isExternalGroupChannel(run);
  return resolveExecutorBrowserProfile(store, run.request.executor, { nonOwner: forceEphemeral, runId: run.id });
}

export function createProfileRecord(store: Store, input: Data): BrowserProfileRecord {
  ensureDefaultBrowserProfile(store);
  const existing = listBrowserProfileRecords(store);
  if (existing.length >= MAX_NAMED_PROFILES + 1) {
    throw new HostError('BROWSER_PROFILE_LIMIT_REACHED', { limit: MAX_NAMED_PROFILES });
  }
  const name = text(input.name, 'name', 80).trim();
  const color = normalizeProfileColor(input.color, 'coral');
  const proxyUrl = normalizeProxyUrl(input.proxyUrl);
  const allowedDomains = normalizeAllowedDomains(input.allowedDomains);
  const profileId = id();
  const now = Date.now();
  return store.put<BrowserProfileRecord & Item>(BROWSER_PROFILES_TABLE, {
    id: profileId,
    version: 1,
    name,
    color,
    partition: `persist:tidehand-bp-profile-${shortHash(profileId)}`,
    ...(proxyUrl ? { proxyUrl } : {}),
    allowedDomains,
    createdAt: now,
    updatedAt: now,
  });
}

export function updateProfileRecord(store: Store, input: Data): BrowserProfileRecord {
  const profileId = text(input.id ?? input.profileId, 'profileId', 120);
  const existing =
    profileId === DEFAULT_BROWSER_PROFILE_ID
      ? ensureDefaultBrowserProfile(store)
      : store.get<BrowserProfileRecord & Item>(BROWSER_PROFILES_TABLE, profileId);
  if (!existing) throw new HostError('BROWSER_PROFILE_NOT_FOUND', { profileId });
  if (input.expectedVersion !== undefined) version(existing as unknown as Item, input.expectedVersion);

  const name = input.name === undefined ? existing.name : text(input.name, 'name', 80).trim();
  const color = input.color === undefined ? existing.color : normalizeProfileColor(input.color, existing.color);
  const proxyUrl = Object.hasOwn(input, 'proxyUrl') ? normalizeProxyUrl(input.proxyUrl) : existing.proxyUrl;
  const allowedDomains = Object.hasOwn(input, 'allowedDomains')
    ? normalizeAllowedDomains(input.allowedDomains)
    : (existing.allowedDomains ?? []);

  return store.put<BrowserProfileRecord & Item>(BROWSER_PROFILES_TABLE, {
    ...existing,
    version: existing.version + 1,
    name,
    color,
    ...(proxyUrl ? { proxyUrl } : { proxyUrl: undefined }),
    allowedDomains,
    updatedAt: Date.now(),
  });
}

export function deleteProfileRecord(
  store: Store,
  input: Data,
): { deleted: BrowserProfileRecord; unboundCount: number } {
  const profileId = text(input.id ?? input.profileId, 'profileId', 120);
  if (profileId === DEFAULT_BROWSER_PROFILE_ID) {
    throw new HostError('BROWSER_DEFAULT_PROFILE_IMMUTABLE');
  }
  const existing = store.get<BrowserProfileRecord & Item>(BROWSER_PROFILES_TABLE, profileId);
  if (!existing) throw new HostError('BROWSER_PROFILE_NOT_FOUND', { profileId });
  if (input.expectedVersion !== undefined) version(existing as unknown as Item, input.expectedVersion);

  let unboundCount = 0;
  store.transaction(() => {
    const unbindTable = (table: 'bots' | 'flows') => {
      for (const row of store.list<Item & { version: number; browserProfile?: BrowserProfileBinding }>(table)) {
        const binding = normalizeBrowserProfileBinding(row.browserProfile);
        if (binding?.mode === 'named' && binding.profileId === profileId) {
          store.put(table, {
            ...row,
            version: (row.version ?? 0) + 1,
            browserProfile: { mode: 'disabled' } satisfies BrowserProfileBinding,
            updatedAt: Date.now(),
          });
          unboundCount++;
        }
      }
    };
    unbindTable('bots');
    unbindTable('flows');
    store.remove(BROWSER_PROFILES_TABLE, profileId);
  });

  return { deleted: existing, unboundCount };
}

export function toProfileSummary(
  store: Store,
  record: BrowserProfileRecord,
  runtimeState: { openTabCount: number; running: boolean; humanTakeover: boolean },
): BrowserProfileSummary {
  return {
    id: record.id,
    version: record.version,
    name: record.name,
    color: record.color,
    isDefault: record.id === DEFAULT_BROWSER_PROFILE_ID,
    partition: record.partition,
    ...(record.proxyUrl ? { proxyUrl: record.proxyUrl } : {}),
    allowedDomains: record.allowedDomains ?? [],
    openTabCount: runtimeState.openTabCount,
    running: runtimeState.running,
    humanTakeover: runtimeState.humanTakeover,
    boundExecutorCount: countProfileBindings(store, record.id),
    ...(record.lastUsedAt ? { lastUsedAt: record.lastUsedAt } : {}),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}
