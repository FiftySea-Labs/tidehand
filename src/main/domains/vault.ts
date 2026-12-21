import { isIP } from 'node:net';
import { HostError, type Handlers, type Item, type Store } from '../../shared/host';
import { id, optionalText, text } from './common';
import type { DomainSecrets } from './mcp';
import { isLocalHostname } from './net-guard';
import type { SecretRedactionRegistry } from './vault-redaction-registry';

export type VaultScope = 'global' | 'mcp' | 'webhook' | 'ssh' | 'custom';
export type VaultExecutionPurpose = 'http' | 'shell' | 'browser';

export interface VaultExecutorRef {
  kind: 'bot' | 'flow';
  id: string;
}

export interface VaultEntryRecord extends Item {
  version: number;
  name: string;
  scope: VaultScope;
  description?: string;
  allowedHosts?: string[];
  allowedBotIds?: string[];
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
  allowedHosts?: string[];
  allowedBotIds?: string[];
  maskedHint: string;
  createdAt: number;
  updatedAt: number;
}

const VAULT_TABLE = 'vault_entries';
const VALID_SCOPES = new Set<VaultScope>(['global', 'mcp', 'webhook', 'ssh', 'custom']);
const SAFE_SECRET_NAME_RE = /^[A-Za-z][A-Za-z0-9._:-]{1,95}$/;
const HOST_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const MAX_ALLOWED_HOSTS = 16;
const MAX_ALLOWED_BOT_IDS = 100;

function maskSecretHint(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length <= 4) return '••••';
  return `••••${trimmed.slice(-4)}`;
}

/**
 * Validates and normalizes an optional list of allowed public HTTPS host patterns
 * (exact hostnames like `api.example.com` or single left-most wildcard `*.example.com`).
 * Rejects schemes, paths, ports, IP literals, local hostnames, and bare TLDs.
 */
export function normalizeVaultAllowedHosts(raw: unknown, field = 'allowedHosts'): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) {
    throw new HostError('INVALID_FIELD', { field, reason: 'Expected an array of hostnames.' });
  }
  if (raw.length > MAX_ALLOWED_HOSTS) {
    throw new HostError('INVALID_FIELD', {
      field,
      reason: `At most ${MAX_ALLOWED_HOSTS} allowed hosts are supported.`,
    });
  }
  const normalized = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') {
      throw new HostError('INVALID_FIELD', { field, reason: 'Each host pattern must be a string.' });
    }
    const candidate = item.trim().toLowerCase().replace(/\.$/u, '');
    if (!candidate) continue;
    if (
      candidate.length > 253 ||
      candidate.includes('://') ||
      candidate.includes('/') ||
      candidate.includes('?') ||
      candidate.includes('#') ||
      candidate.includes(':') ||
      /\s/u.test(candidate)
    ) {
      throw new HostError('INVALID_FIELD', {
        field,
        reason: `Invalid host pattern "${item}". Provide bare public hostnames like "api.example.com" or "*.example.com".`,
      });
    }
    const wildcard = candidate.startsWith('*.');
    const bare = wildcard ? candidate.slice(2) : candidate;
    if (!bare || bare.includes('*') || isIP(bare) || isLocalHostname(bare)) {
      throw new HostError('INVALID_FIELD', {
        field,
        reason: `Host pattern "${item}" must be a public domain name (not an IP, local host, or mid-label wildcard).`,
      });
    }
    const labels = bare.split('.');
    if (labels.length < 2 || labels.some((label) => !HOST_LABEL_RE.test(label))) {
      throw new HostError('INVALID_FIELD', {
        field,
        reason: `Host pattern "${item}" must be a valid public domain name.`,
      });
    }
    normalized.add(wildcard ? `*.${bare}` : bare);
  }
  return normalized.size > 0 ? [...normalized].sort((a, b) => a.localeCompare(b)) : undefined;
}

/**
 * Validates and normalizes an optional list of authorized BOT IDs.
 * Empty or omitted means all owner BOTs (and owner Flows) may access the entry.
 */
export function normalizeVaultAllowedBotIds(raw: unknown, field = 'allowedBotIds'): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) {
    throw new HostError('INVALID_FIELD', { field, reason: 'Expected an array of BOT IDs.' });
  }
  if (raw.length > MAX_ALLOWED_BOT_IDS) {
    throw new HostError('INVALID_FIELD', {
      field,
      reason: `At most ${MAX_ALLOWED_BOT_IDS} BOT IDs are supported.`,
    });
  }
  const normalized = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') {
      throw new HostError('INVALID_FIELD', { field, reason: 'Each BOT ID must be a string.' });
    }
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (trimmed.length > 128) {
      throw new HostError('INVALID_FIELD', { field, reason: 'BOT ID exceeds maximum length.' });
    }
    normalized.add(trimmed);
  }
  return normalized.size > 0 ? [...normalized].sort((a, b) => a.localeCompare(b)) : undefined;
}

/**
 * Checks whether a target hostname matches the Vault entry's `allowedHosts` binding.
 * Entries without `allowedHosts` are unrestricted by host pattern (still guarded by
 * HTTPS-only, SSRF checks, and approval policy).
 */
export function isVaultHostAllowed(entry: Pick<VaultPublicEntry, 'allowedHosts'>, rawHostname: string): boolean {
  if (!entry.allowedHosts || entry.allowedHosts.length === 0) return true;
  const host = rawHostname.trim().toLowerCase().replace(/\.$/u, '');
  if (!host) return false;
  for (const pattern of entry.allowedHosts) {
    if (pattern.startsWith('*.')) {
      const suffix = pattern.slice(2);
      if (host.endsWith(`.${suffix}`) && host.length > suffix.length + 1) return true;
    } else if (host === pattern) {
      return true;
    }
  }
  return false;
}

/**
 * Checks whether the current executor is permitted to consume a Vault entry.
 * Entries without `allowedBotIds` are shared across all owner BOTs and Flows.
 */
export function isVaultExecutorAllowed(
  entry: Pick<VaultPublicEntry, 'allowedBotIds'>,
  executor?: VaultExecutorRef,
): boolean {
  if (!entry.allowedBotIds || entry.allowedBotIds.length === 0) return true;
  if (executor?.kind !== 'bot') return false;
  return entry.allowedBotIds.includes(executor.id);
}

function toPublicEntry(row: VaultEntryRecord): VaultPublicEntry {
  return {
    id: row.id,
    version: row.version,
    name: row.name,
    scope: row.scope,
    ...(row.description ? { description: row.description } : {}),
    ...(row.allowedHosts?.length ? { allowedHosts: [...row.allowedHosts] } : {}),
    ...(row.allowedBotIds?.length ? { allowedBotIds: [...row.allowedBotIds] } : {}),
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
export function createVault(
  store: Store,
  secrets: DomainSecrets | undefined,
  redactionRegistry?: SecretRedactionRegistry,
) {
  function findByName(name: string): VaultEntryRecord | undefined {
    return store.list<VaultEntryRecord>(VAULT_TABLE).find((row) => row.name === name);
  }

  async function resolveSecret(name: string): Promise<string | undefined> {
    if (!secrets) return undefined;
    const entry = findByName(name);
    if (!entry) return undefined;
    return secrets.get(entry.secretRef);
  }

  function listAccessibleMeta(options?: {
    scope?: VaultScope;
    executor?: VaultExecutorRef;
    includeSsh?: boolean;
  }): VaultPublicEntry[] {
    return store
      .list<VaultEntryRecord>(VAULT_TABLE)
      .filter((row) => !options?.scope || row.scope === options.scope)
      .filter((row) => options?.includeSsh === true || row.scope !== 'ssh')
      .filter((row) => isVaultExecutorAllowed(row, options?.executor))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(toPublicEntry);
  }

  function validateExecutionAccess(params: {
    name: string;
    purpose: VaultExecutionPurpose;
    executor?: VaultExecutorRef;
    hostname?: string;
    protocol?: string;
  }): VaultEntryRecord {
    const row = findByName(params.name);
    if (!row) {
      throw new HostError('VAULT_ENTRY_NOT_FOUND', { name: params.name });
    }
    if (row.scope === 'ssh') {
      throw new HostError('VAULT_SCOPE_NOT_ALLOWED', {
        name: row.name,
        scope: row.scope,
        reason: 'SSH key Vault entries can only be used with SSH engineering tools.',
      });
    }
    if (!isVaultExecutorAllowed(row, params.executor)) {
      throw new HostError('VAULT_ACCESS_DENIED', {
        name: row.name,
        reason: 'This Vault credential is restricted to specific BOTs.',
      });
    }
    if (params.purpose === 'shell' && row.allowedHosts?.length) {
      throw new HostError('VAULT_HOST_NOT_ALLOWED', {
        name: row.name,
        allowedHosts: row.allowedHosts,
        reason:
          'This Vault credential is pinned to specific HTTPS hosts and cannot be injected into run_shell. Use http_request instead, or clear allowedHosts in Settings for CLI use.',
      });
    }
    if (params.purpose === 'browser' && row.allowedHosts?.length) {
      const isHttpsPage = params.protocol === 'https:';
      if (!isHttpsPage || !params.hostname || !isVaultHostAllowed(row, params.hostname)) {
        throw new HostError('VAULT_HOST_NOT_ALLOWED', {
          name: row.name,
          host: params.hostname ?? '',
          allowedHosts: row.allowedHosts,
        });
      }
    }
    if (params.purpose === 'http' && params.hostname && !isVaultHostAllowed(row, params.hostname)) {
      throw new HostError('VAULT_HOST_NOT_ALLOWED', {
        name: row.name,
        host: params.hostname,
        allowedHosts: row.allowedHosts ?? [],
      });
    }
    return row;
  }

  /**
   * Validates metadata, scope, executor ACL, and host pinning WITHOUT touching
   * OS Keychain / secret storage so approval prompts never pre-decrypt plaintext.
   */
  function preflightForExecution(params: {
    name: string;
    purpose: VaultExecutionPurpose;
    executor?: VaultExecutorRef;
    hostname?: string;
    protocol?: string;
  }): VaultPublicEntry {
    if (!secrets) {
      throw new HostError('VAULT_SECRET_STORE_UNAVAILABLE', { name: params.name });
    }
    const row = validateExecutionAccess(params);
    return toPublicEntry(row);
  }

  async function resolveForExecution(params: {
    name: string;
    purpose: VaultExecutionPurpose;
    executor?: VaultExecutorRef;
    hostname?: string;
    protocol?: string;
  }): Promise<{ entry: VaultPublicEntry; value: string }> {
    if (!secrets) {
      throw new HostError('VAULT_SECRET_STORE_UNAVAILABLE', { name: params.name });
    }
    const row = validateExecutionAccess(params);
    const value = await secrets.get(row.secretRef);
    if (value === undefined) {
      throw new HostError('VAULT_ENTRY_NOT_FOUND', { name: row.name });
    }
    redactionRegistry?.registerValue(row.secretRef, value);
    return { entry: toPublicEntry(row), value };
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
      const existing = findByName(name);
      const hasDescription = Object.hasOwn(input, 'description');
      const description = hasDescription ? optionalText(input.description, 'description', 240) : existing?.description;

      const hasAllowedHosts = Object.hasOwn(input, 'allowedHosts');
      const hasAllowedBotIds = Object.hasOwn(input, 'allowedBotIds');
      const allowedHosts = hasAllowedHosts ? normalizeVaultAllowedHosts(input.allowedHosts) : existing?.allowedHosts;
      const allowedBotIds = hasAllowedBotIds
        ? normalizeVaultAllowedBotIds(input.allowedBotIds)
        : existing?.allowedBotIds;

      const secretRef = existing?.secretRef ?? `vault:${id()}`;
      await secrets.set(secretRef, value);
      redactionRegistry?.registerValue(secretRef, value);

      const now = Date.now();
      const saved = store.put<VaultEntryRecord>(VAULT_TABLE, {
        id: existing?.id ?? id(),
        version: (existing?.version ?? 0) + 1,
        name,
        scope,
        ...(description ? { description } : {}),
        ...(allowedHosts?.length ? { allowedHosts } : {}),
        ...(allowedBotIds?.length ? { allowedBotIds } : {}),
        secretRef,
        maskedHint: maskSecretHint(value),
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      });
      return toPublicEntry(saved);
    },

    'vault.updateMeta': (input) => {
      const key = text(input.id ?? input.name, 'id', 200).trim();
      const existing = store.get<VaultEntryRecord>(VAULT_TABLE, key) ?? findByName(key);
      if (!existing) throw new HostError('VAULT_ENTRY_NOT_FOUND');

      let scope = existing.scope;
      if (input.scope !== undefined) {
        if (typeof input.scope !== 'string' || !VALID_SCOPES.has(input.scope as VaultScope)) {
          throw new HostError('INVALID_FIELD', { field: 'scope' });
        }
        scope = input.scope as VaultScope;
      }

      const hasDescription = Object.hasOwn(input, 'description');
      const description = hasDescription ? optionalText(input.description, 'description', 240) : existing.description;

      const hasAllowedHosts = Object.hasOwn(input, 'allowedHosts');
      const allowedHosts = hasAllowedHosts ? normalizeVaultAllowedHosts(input.allowedHosts) : existing.allowedHosts;

      const hasAllowedBotIds = Object.hasOwn(input, 'allowedBotIds');
      const allowedBotIds = hasAllowedBotIds
        ? normalizeVaultAllowedBotIds(input.allowedBotIds)
        : existing.allowedBotIds;

      const saved = store.put<VaultEntryRecord>(VAULT_TABLE, {
        id: existing.id,
        version: existing.version + 1,
        name: existing.name,
        scope,
        ...(description ? { description } : {}),
        ...(allowedHosts?.length ? { allowedHosts } : {}),
        ...(allowedBotIds?.length ? { allowedBotIds } : {}),
        secretRef: existing.secretRef,
        maskedHint: existing.maskedHint,
        createdAt: existing.createdAt,
        updatedAt: Date.now(),
      });
      return toPublicEntry(saved);
    },

    'vault.delete': async (input) => {
      const key = text(input.id ?? input.name, 'id', 200);
      const existing = store.get<VaultEntryRecord>(VAULT_TABLE, key) ?? findByName(key);
      if (!existing) throw new HostError('VAULT_ENTRY_NOT_FOUND');
      store.remove(VAULT_TABLE, existing.id);
      redactionRegistry?.unregisterPrefix(existing.secretRef);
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
    listAccessibleMeta,
    preflightForExecution,
    resolveForExecution,
  };
}

export type Vault = ReturnType<typeof createVault>;
