import { HostError } from '../../shared/host';
import type { Secrets } from './types';

export const CUSTOM_ENV_KEY_RE = /^[A-Z_][A-Z0-9_]{0,63}$/u;

/**
 * Environment variables that could hijack dynamic linking, runtime loaders, or
 * isolated TideHand process boundaries are permanently rejected.
 */
export const BLOCKED_CUSTOM_ENV_KEYS: ReadonlySet<string> = new Set([
  'PATH',
  'HOME',
  'USER',
  'SHELL',
  'TMPDIR',
  'TEMP',
  'TMP',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'DYLD_FRAMEWORK_PATH',
  'DYLD_FALLBACK_LIBRARY_PATH',
  'NODE_OPTIONS',
  'NODE_EXTRA_CA_CERTS',
  'NODE_PATH',
  'ELECTRON_RUN_AS_NODE',
  'ELECTRON_NO_ATTACH_CONSOLE',
  'SSLKEYLOGFILE',
  'BASH_ENV',
  'ENV',
  'PYTHONSTARTUP',
  'PYTHONPATH',
  'CODEX_HOME',
  'GEMINI_HOME',
  'CLAUDE_CONFIG_DIR',
  'OPENCODE_CONFIG',
  'PI_CODING_AGENT_DIR',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_API_KEY',
  'OPENAI_BASE_URL',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'SSL_CERT_FILE',
  'TIDEHAND_CODEX_BRIDGE_URL',
  'TIDEHAND_CODEX_BRIDGE_TOKEN',
  'TIDEHAND_CLAUDE_BRIDGE_URL',
]);

export type CustomEnvPatchEntry = {
  key: string;
  value?: string;
  remove?: boolean;
};

export function connectionEnvSecretKey(connectionId: string): string {
  return `connection-env:${connectionId}`;
}

export function isValidCustomEnvKey(raw: string): boolean {
  const key = raw.trim();
  if (!CUSTOM_ENV_KEY_RE.test(key)) return false;
  if (BLOCKED_CUSTOM_ENV_KEYS.has(key)) return false;
  if (key.startsWith('DYLD_') || key.startsWith('LD_') || key.startsWith('TIDEHAND_')) return false;
  return true;
}

export function parseEnvVarPatch(raw: unknown): CustomEnvPatchEntry[] {
  if (!Array.isArray(raw) || raw.length > 48) {
    throw new HostError('INVALID_MODEL_INPUT');
  }
  const seen = new Set<string>();
  const entries: CustomEnvPatchEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new HostError('INVALID_MODEL_INPUT');
    }
    const obj = item as Record<string, unknown>;
    const key = typeof obj.key === 'string' ? obj.key.trim() : '';
    if (!isValidCustomEnvKey(key) || seen.has(key)) {
      throw new HostError('INVALID_MODEL_ENV_VAR');
    }
    seen.add(key);
    const remove = obj.remove === true;
    if (remove) {
      entries.push({ key, remove: true });
      continue;
    }
    if (obj.value !== undefined) {
      if (typeof obj.value !== 'string' || obj.value.length > 8_192 || /[\u0000]/u.test(obj.value)) {
        throw new HostError('INVALID_MODEL_ENV_VAR');
      }
      entries.push({ key, value: obj.value });
    } else {
      // Preserve existing secret value when editing metadata without changing the value.
      entries.push({ key });
    }
  }
  return entries;
}

export async function readConnectionEnvVars(
  secrets: Secrets,
  connectionId: string,
): Promise<Record<string, string> | undefined> {
  let raw: string | undefined;
  try {
    raw = await secrets.get(connectionEnvSecretKey(connectionId));
  } catch {
    return undefined;
  }
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const clean: Record<string, string> = Object.create(null) as Record<string, string>;
    let count = 0;
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (isValidCustomEnvKey(k) && typeof v === 'string' && !/[\u0000]/u.test(v)) {
        clean[k] = v;
        count += 1;
      }
    }
    return count > 0 ? clean : undefined;
  } catch {
    return undefined;
  }
}

export async function applyConnectionEnvVarPatch(
  secrets: Secrets,
  connectionId: string,
  patch: readonly CustomEnvPatchEntry[],
): Promise<string[]> {
  const existing = (await readConnectionEnvVars(secrets, connectionId)) ?? {};
  const next: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [k, v] of Object.entries(existing)) {
    next[k] = v;
  }
  for (const entry of patch) {
    if (entry.remove) {
      delete next[entry.key];
    } else if (entry.value !== undefined) {
      next[entry.key] = entry.value;
    }
  }
  const keys = Object.keys(next).sort();
  if (keys.length === 0) {
    await secrets.remove(connectionEnvSecretKey(connectionId)).catch(() => {});
    return [];
  }
  await secrets.set(connectionEnvSecretKey(connectionId), JSON.stringify(next));
  return keys;
}

export async function removeConnectionEnvVars(secrets: Secrets, connectionId: string): Promise<void> {
  await secrets.remove(connectionEnvSecretKey(connectionId)).catch(() => {});
}
