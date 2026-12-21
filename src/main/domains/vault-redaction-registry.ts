import type { Store } from '../../shared/host';
import {
  buildSecretAutomaton,
  maskTextWithAutomaton,
  ReplyMaskLane,
  type ReplyMaskProvider,
} from '../policy/reply-mask';
import type { SecretAutomaton } from '../policy/secret-automaton';
import type { DomainSecrets, McpServerRecord } from './mcp';
import type { VaultEntryRecord } from './vault';

const VAULT_TABLE = 'vault_entries';
const MCP_TABLE = 'mcp_servers';

export interface SecretRedactionRegistry extends ReplyMaskProvider {
  /** Hydrates all Vault and MCP plaintext values from OS Keychain / DomainSecrets into memory. */
  hydrate(): Promise<void>;
  /** Registers or updates a single secret source key (e.g. `vault:<id>` or `mcp:<serverId>:<envKey>`). */
  registerValue(sourceKey: string, value: string | undefined): void;
  /** Registers a map of key-value secrets for an MCP server. */
  registerSecretMap(prefix: string, map: Record<string, string> | undefined): void;
  /** Removes all registered values whose key equals `sourceKey` or starts with `${sourceKey}:`. */
  unregisterPrefix(sourceKey: string): void;
  /** Monotonic revision counter bumped whenever registered secret values change. */
  getRevision(): number;
}

export async function persistAndRegisterMcpSecrets(
  secrets: DomainSecrets | undefined,
  secretRef: string | undefined,
  mergedSecrets: Record<string, string> | undefined,
  registry?: SecretRedactionRegistry,
  onUnavailable?: () => never,
): Promise<void> {
  if (mergedSecrets === undefined || !secretRef) return;
  if (!secrets) {
    if (onUnavailable) onUnavailable();
    return;
  }
  await secrets.set(secretRef, JSON.stringify(mergedSecrets));
  registry?.registerSecretMap(secretRef, mergedSecrets);
}

/**
 * In-memory, revision-stamped registry of all Vault (including SSH) and MCP secrets.
 * Compiles an Aho-Corasick automaton lazily per revision so streaming delta hot paths
 * perform zero OS Keychain I/O.
 */
export function createSecretRedactionRegistry(store?: Store, secrets?: DomainSecrets): SecretRedactionRegistry {
  const valuesByKey = new Map<string, string>();
  const mutatedKeys = new Set<string>();
  let revision = 0;
  let compiledRevision = -1;
  let cachedAutomaton: SecretAutomaton | null = null;

  const bump = () => {
    revision += 1;
  };

  function applyValue(sourceKey: string, value: string | undefined): void {
    const trimmed = typeof value === 'string' ? value.trim() : '';
    if (!trimmed) {
      if (valuesByKey.delete(sourceKey)) bump();
      return;
    }
    if (valuesByKey.get(sourceKey) !== value) {
      valuesByKey.set(sourceKey, value!);
      bump();
    }
  }

  function registerValue(sourceKey: string, value: string | undefined): void {
    mutatedKeys.add(sourceKey);
    applyValue(sourceKey, value);
  }

  function applySecretMap(prefix: string, map: Record<string, string> | undefined): void {
    let changed = false;
    const nextKeys = new Set<string>();
    if (map) {
      for (const [k, v] of Object.entries(map)) {
        if (typeof v !== 'string' || !v.trim()) continue;
        const fullKey = `${prefix}:${k}`;
        nextKeys.add(fullKey);
        if (valuesByKey.get(fullKey) !== v) {
          valuesByKey.set(fullKey, v);
          changed = true;
        }
      }
    }
    for (const existingKey of [...valuesByKey.keys()]) {
      if (existingKey.startsWith(`${prefix}:`) && !nextKeys.has(existingKey)) {
        valuesByKey.delete(existingKey);
        changed = true;
      }
    }
    if (changed) bump();
  }

  function registerSecretMap(prefix: string, map: Record<string, string> | undefined): void {
    mutatedKeys.add(prefix);
    applySecretMap(prefix, map);
  }

  function unregisterPrefix(sourceKey: string): void {
    mutatedKeys.add(sourceKey);
    let changed = false;
    if (valuesByKey.delete(sourceKey)) changed = true;
    const prefix = `${sourceKey}:`;
    for (const existingKey of [...valuesByKey.keys()]) {
      if (existingKey.startsWith(prefix)) {
        valuesByKey.delete(existingKey);
        changed = true;
      }
    }
    if (changed) bump();
  }

  async function hydrate(): Promise<void> {
    if (!store || !secrets) return;
    // Hydrate all Vault entries (including SSH private keys).
    const vaultRows = store.list<VaultEntryRecord>(VAULT_TABLE);
    for (const row of vaultRows) {
      if (!row.secretRef || mutatedKeys.has(row.secretRef)) continue;
      const val = await secrets.get(row.secretRef).catch(() => undefined);
      if (mutatedKeys.has(row.secretRef)) continue;
      if (typeof val === 'string' && val.trim()) {
        applyValue(row.secretRef, val);
      }
    }
    // Hydrate all MCP server secret maps.
    const mcpRows = store.list<McpServerRecord>(MCP_TABLE);
    for (const row of mcpRows) {
      if (!row.secretRef || mutatedKeys.has(row.secretRef)) continue;
      const rawJson = await secrets.get(row.secretRef).catch(() => undefined);
      if (!rawJson || mutatedKeys.has(row.secretRef)) continue;
      try {
        const parsed = JSON.parse(rawJson) as Record<string, unknown>;
        const map: Record<string, string> = {};
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === 'string' && v.trim()) map[k] = v;
        }
        applySecretMap(row.secretRef, map);
      } catch {
        // Ignore malformed secret payloads gracefully.
      }
    }
  }

  function getAutomaton(): SecretAutomaton {
    if (!cachedAutomaton || compiledRevision !== revision) {
      cachedAutomaton = buildSecretAutomaton(valuesByKey.values());
      compiledRevision = revision;
    }
    return cachedAutomaton;
  }

  function maskText(input: string): string {
    if (!input) return input;
    return maskTextWithAutomaton(getAutomaton(), input);
  }

  function createLane(): ReplyMaskLane {
    return new ReplyMaskLane(getAutomaton);
  }

  return {
    hydrate,
    registerValue,
    registerSecretMap,
    unregisterPrefix,
    getRevision: () => revision,
    getAutomaton,
    maskText,
    createLane,
  };
}
