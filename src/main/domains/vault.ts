import { HostError, type Handlers, type Item, type Store } from '../../shared/host';
import { id, optionalText, text } from './common';
import type { DomainSecrets } from './mcp';

export type VaultScope = 'global' | 'mcp' | 'webhook' | 'ssh' | 'custom';

export interface VaultEntryRecord extends Item {
  version: number;
  name: string;
  scope: VaultScope;
  description?: string;
  secretRef: string;
  maskedHint: string;
  createdAt: number;
  updatedAt: number;
}

export interface VaultPublicEntry {
  id: string;
  version: number;
  name: string;
  scope: VaultScope;
  description?: string;
  maskedHint: string;
  createdAt: number;
  updatedAt: number;
}

const VAULT_TABLE = 'vault_entries';
const VALID_SCOPES = new Set<VaultScope>(['global', 'mcp', 'webhook', 'ssh', 'custom']);
const SAFE_SECRET_NAME_RE = /^[A-Za-z][A-Za-z0-9._:-]{1,95}$/;

function maskSecretHint(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length <= 4) return '••••';
  return `••••${trimmed.slice(-4)}`;
}

function toPublicEntry(row: VaultEntryRecord): VaultPublicEntry {
  return {
    id: row.id,
    version: row.version,
    name: row.name,
    scope: row.scope,
    ...(row.description ? { description: row.description } : {}),
    maskedHint: row.maskedHint,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/**
 * Built-in encrypted credentials vault backed by OS Keychain / `safeStorage` (`DomainSecrets`).
 * Plaintext values are stored exclusively in the encrypted secret store and are NEVER
 * serialized to renderer IPC responses or remote clients.
 */
export function createVault(store: Store, secrets: DomainSecrets | undefined) {
  function findByName(name: string): VaultEntryRecord | undefined {
    return store.list<VaultEntryRecord>(VAULT_TABLE).find((row) => row.name === name);
  }

  async function resolveSecret(name: string): Promise<string | undefined> {
    if (!secrets) return undefined;
    const entry = findByName(name);
    if (!entry) return undefined;
    return secrets.get(entry.secretRef);
  }

  const handlers: Handlers = {
    'vault.list': (input) => {
      const scopeFilter =
        typeof input.scope === 'string' && VALID_SCOPES.has(input.scope as VaultScope)
          ? (input.scope as VaultScope)
          : undefined;
      return store
        .list<VaultEntryRecord>(VAULT_TABLE)
        .filter((row) => !scopeFilter || row.scope === scopeFilter)
        .sort((a, b) => a.name.localeCompare(b.name))
        .map(toPublicEntry);
    },

    'vault.set': async (input) => {
      if (!secrets) throw new HostError('VAULT_SECRET_STORE_UNAVAILABLE');
      const name = text(input.name, 'name', 96).trim();
      if (!SAFE_SECRET_NAME_RE.test(name)) {
        throw new HostError('INVALID_FIELD', { field: 'name' });
      }
      const value = text(input.value, 'value', 16_384);
      const rawScope = typeof input.scope === 'string' ? input.scope : 'global';
      if (!VALID_SCOPES.has(rawScope as VaultScope)) {
        throw new HostError('INVALID_FIELD', { field: 'scope' });
      }
      const scope = rawScope as VaultScope;
      const description = optionalText(input.description, 'description', 240);

      const existing = findByName(name);
      const secretRef = existing?.secretRef ?? `vault:${id()}`;
      await secrets.set(secretRef, value);

      const now = Date.now();
      const saved = store.put<VaultEntryRecord>(VAULT_TABLE, {
        id: existing?.id ?? id(),
        version: (existing?.version ?? 0) + 1,
        name,
        scope,
        description,
        secretRef,
        maskedHint: maskSecretHint(value),
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      });
      return toPublicEntry(saved);
    },

    'vault.delete': async (input) => {
      const key = text(input.id ?? input.name, 'id', 200);
      const existing = store.get<VaultEntryRecord>(VAULT_TABLE, key) ?? findByName(key);
      if (!existing) throw new HostError('VAULT_ENTRY_NOT_FOUND');
      store.remove(VAULT_TABLE, existing.id);
      if (secrets) {
        await secrets.remove(existing.secretRef).catch(() => {});
      }
      return { id: existing.id, deleted: true };
    },
  };

  function getEntryMeta(name: string): VaultPublicEntry | undefined {
    const entry = findByName(name);
    return entry ? toPublicEntry(entry) : undefined;
  }

  return {
    handlers,
    resolveSecret,
    getEntryMeta,
  };
}

export type Vault = ReturnType<typeof createVault>;
