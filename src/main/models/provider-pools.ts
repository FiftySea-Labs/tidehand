import { createHash } from 'node:crypto';
import type { Store } from '../../shared/host';
import { providerOAuthDescriptor } from '../../shared/provider-oauth';
import type { Connection, Model, Route } from './types';

const officialEndpoints: Record<string, { key: string; name: string }> = {
  'https://api.openai.com/v1': { key: 'openai', name: 'OpenAI' },
  'https://api.anthropic.com': { key: 'anthropic', name: 'Anthropic' },
  'https://api.anthropic.com/v1': { key: 'anthropic', name: 'Anthropic' },
  'https://api.x.ai/v1': { key: 'xai', name: 'xAI' },
};

const oauthFamilies: Record<string, { key: string; name: string }> = {
  'openai-chatgpt': { key: 'openai', name: 'OpenAI' },
  'xai-api': { key: 'xai', name: 'xAI' },
  openrouter: { key: 'openrouter', name: 'OpenRouter' },
  'github-copilot': { key: 'github-copilot', name: 'GitHub Copilot' },
  'minimax-global': { key: 'minimax', name: 'MiniMax' },
  'minimax-cn': { key: 'minimax-cn', name: 'MiniMax (CN)' },
  'moonshot-kimi-code': { key: 'kimi-coding', name: 'Kimi Code' },
  nous: { key: 'nous', name: 'Nous Research' },
};

export function providerFamily(connection: Connection): { key: string; name: string } | undefined {
  if (connection.kind === 'codex') return officialEndpoints['https://api.openai.com/v1'];
  if (connection.kind === 'claude') return officialEndpoints['https://api.anthropic.com'];
  if (connection.kind === 'antigravity') return { key: 'antigravity', name: 'Antigravity' };
  if (connection.presetId && Object.hasOwn(oauthFamilies, connection.presetId)) {
    return oauthFamilies[connection.presetId];
  }
  if (connection.kind === 'pi' && connection.baseUrl && Object.hasOwn(officialEndpoints, connection.baseUrl)) {
    return officialEndpoints[connection.baseUrl];
  }
  return undefined;
}

export function isSubscriptionConnection(connection: Connection): boolean {
  if (connection.kind === 'codex') return true;
  if (connection.kind === 'claude' && (connection.authMode === 'local' || connection.authMode === 'subscription'))
    return true;
  if (connection.kind === 'antigravity' && (connection.authMode === 'local' || connection.authMode === 'subscription'))
    return true;
  if (
    connection.authMode === 'oauth' ||
    (connection.presetId && providerOAuthDescriptor(connection.presetId) && connection.authMode === 'subscription')
  ) {
    return true;
  }
  return false;
}

export function providerIdentity(connection: Connection): string {
  return providerFamily(connection)?.key ?? connection.id;
}

/**
 * Computes the data-controller domain for a model connection so multi-account pools
 * owned by the same vendor (or custom endpoints sharing the same API host) can fail over
 * smoothly without triggering cross-provider data handoff confirmations (DEC-02 Option A).
 */
export function providerDataDomain(connection: Connection): string {
  const family = providerFamily(connection);
  if (family) return `vendor:${family.key}`;
  if (connection.presetId) return `preset:${connection.presetId}`;
  if (connection.baseUrl) {
    try {
      const host = new URL(connection.baseUrl).host.toLowerCase();
      if (host) return `host:${host}`;
    } catch {
      // Fall back to connection-specific domain for non-standard base URLs.
    }
  }
  return `conn:${connection.id}`;
}

export function automaticPools(connections: Connection[], overrides: Route[]): Route[] {
  const families = new Map<string, { name: string; connections: Connection[] }>();
  for (const connection of connections.slice().sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))) {
    const family = providerFamily(connection);
    if (!family || connection.pendingLogin || connection.removed) continue;
    const group = families.get(family.key) ?? { name: family.name, connections: [] };
    group.connections.push(connection);
    families.set(family.key, group);
  }
  return [...families].flatMap(([key, group]) => {
    // Only subscription accounts not explicitly marked standalone participate in the vendor account pool.
    const accounts = group.connections.filter(
      (connection) =>
        isSubscriptionConnection(connection) &&
        connection.poolMode !== 'standalone' &&
        (connection.accountFingerprint || connection.authMode === 'oauth' || connection.authMode === 'subscription'),
    );
    const accountId = 'accounts-' + createHash('sha256').update(key).digest('hex').slice(0, 32);
    const accountOverride = overrides.find((route) => route.id === accountId);
    const accountPool =
      accounts.length > 1 || accountOverride
        ? [automaticRoute(accountId, group.name, accounts, accountOverride, true)]
        : [];
    const id = 'pool-' + createHash('sha256').update(key).digest('hex').slice(0, 32);
    const override = overrides.find((route) => route.id === id);
    const poolMembers = group.connections.filter(
      (connection) => !(isSubscriptionConnection(connection) && connection.poolMode === 'standalone'),
    );
    if (poolMembers.length < 2 && !override) return accountPool;
    return [automaticRoute(id, group.name, poolMembers, override), ...accountPool];
  });
}

function automaticRoute(
  id: string,
  name: string,
  connections: Connection[],
  override?: Route,
  accountPool?: boolean,
): Route {
  const pending = new Set(connections.map((connection) => connection.id));
  const saved = (override?.candidates ?? []).filter((entry) => pending.delete(entry.connectionId));
  return {
    id,
    version: override?.version ?? 0,
    name,
    kind: 'providerRoute',
    automatic: true,
    accountPool,
    strategy: override?.strategy ?? 'expiring',
    enabled: override?.enabled ?? true,
    autoFallback: override?.autoFallback ?? true,
    candidates: [...saved, ...[...pending].map((connectionId) => ({ connectionId, enabled: true }))],
  };
}

export function modelRoutes(store: Store): Route[] {
  const saved = store.list<Route>('model_routes');
  const generated = automaticPools(store.list<Connection>('model_connections'), saved);
  return [
    ...saved.filter((route) => !route.automatic),
    ...generated,
    ...saved
      .filter((route) => route.automatic && !generated.some((pool) => pool.id === route.id))
      .map((route) => ({ ...route, candidates: [] })),
  ];
}

export function catalogIdentity(connection: Connection, model: Model): string {
  const family = providerFamily(connection);
  return family ? family.key + '/' + model.modelId : model.modelKey;
}
