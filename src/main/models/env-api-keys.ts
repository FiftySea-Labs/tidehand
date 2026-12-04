import { HostError } from '../../shared/host';
import { providerPreset, type ProviderPreset } from '../../shared/provider-presets';
import type { Connection } from './types';

export interface EnvApiKeyRule {
  envVar: string;
  presetId: string;
  providerName: string;
}

/**
 * Strict allowlist of shell environment variables probed read-only during cold start.
 * Raw values are NEVER sent to the renderer or logged; only the env var name, provider,
 * and last-4 masked tail are exposed for explicit user confirmation.
 */
export const ENV_API_KEY_ALLOWLIST: readonly EnvApiKeyRule[] = [
  { envVar: 'OPENAI_API_KEY', presetId: 'openai-api', providerName: 'OpenAI' },
  { envVar: 'ANTHROPIC_API_KEY', presetId: 'anthropic-api', providerName: 'Anthropic' },
  { envVar: 'DEEPSEEK_API_KEY', presetId: 'deepseek', providerName: 'DeepSeek' },
  { envVar: 'GEMINI_API_KEY', presetId: 'google-gemini-api', providerName: 'Google Gemini' },
  { envVar: 'OPENROUTER_API_KEY', presetId: 'openrouter', providerName: 'OpenRouter' },
  { envVar: 'XAI_API_KEY', presetId: 'xai-api', providerName: 'xAI' },
];

export interface DetectedEnvApiKey {
  envVar: string;
  presetId: string;
  providerName: string;
  maskedTail: string;
}

const PLACEHOLDER_VALUES = new Set([
  'your-api-key',
  'your_api_key',
  'changeme',
  'replace_me',
  'replace-me',
  'placeholder',
  'test',
  'dummy',
  'none',
  'null',
  'undefined',
]);

function isPlausibleApiKey(raw: string | undefined): raw is string {
  if (!raw) return false;
  const trimmed = raw.trim();
  if (trimmed.length < 8 || trimmed.length > 512) return false;
  if (/\s/u.test(trimmed)) return false;
  const lower = trimmed.toLowerCase();
  if (PLACEHOLDER_VALUES.has(lower) || lower.startsWith('your_') || lower.startsWith('your-')) {
    return false;
  }
  return true;
}

export function maskApiKeyTail(raw: string): string {
  const trimmed = raw.trim();
  const tail = trimmed.slice(-4);
  return `…${tail}`;
}

/**
 * Read-only detection of allowlisted shell environment API keys.
 * Skips presets that already have an active connection, never touches OS Keychain,
 * and never exposes raw key values.
 */
export function probeEnvApiKeys(
  env: Readonly<Record<string, string | undefined>>,
  existingConnections: readonly Connection[],
): DetectedEnvApiKey[] {
  const activePresets = new Set(
    existingConnections
      .filter((c) => !c.removed && !c.disconnected && !c.pendingLogin && c.enabled && c.presetId)
      .map((c) => c.presetId!),
  );

  const detected: DetectedEnvApiKey[] = [];
  for (const rule of ENV_API_KEY_ALLOWLIST) {
    if (activePresets.has(rule.presetId)) continue;
    const raw = env[rule.envVar];
    if (!isPlausibleApiKey(raw)) continue;
    detected.push({
      envVar: rule.envVar,
      presetId: rule.presetId,
      providerName: rule.providerName,
      maskedTail: maskApiKeyTail(raw),
    });
  }
  return detected;
}

/**
 * Main-process-only resolution of an allowlisted environment API key for explicit
 * user-confirmed encrypted import into TideHand's Secrets vault.
 */
export function resolveEnvApiKeyForImport(
  envVar: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): { rule: EnvApiKeyRule; preset: ProviderPreset; apiKey: string; maskedTail: string } {
  const rule = ENV_API_KEY_ALLOWLIST.find((item) => item.envVar === envVar);
  if (!rule) throw new HostError('INVALID_FIELD', { field: 'envVar' });
  const raw = env[rule.envVar];
  if (!isPlausibleApiKey(raw)) throw new HostError('MODEL_CREDENTIAL_UNAVAILABLE');
  const preset = providerPreset(rule.presetId);
  if (!preset) throw new HostError('INVALID_MODEL_DESTINATION');
  const apiKey = raw.trim();
  return {
    rule,
    preset,
    apiKey,
    maskedTail: maskApiKeyTail(apiKey),
  };
}
