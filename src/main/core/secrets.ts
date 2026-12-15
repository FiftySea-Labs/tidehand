import type { Store } from '../../shared/host';
import { removeSecretGroup, replaceSecretGroup } from '../diagnostics/redact';
import { createCachedSecrets, type SecretBackend } from '../desktop/secret-cache';

export type { SecretBackend };

const MIN_JSON_SECRET_VALUE_LENGTH = 8;

const NON_SECRET_METADATA_KEYS = new Set([
  'tokenendpointauthmethod',
  'tokentype',
  'scope',
  'scopes',
  'issuer',
  'redirecturi',
  'redirecturis',
  'nodeenv',
  'tz',
  'hostid',
  'relayurl',
  'endpoint',
  'tokenendpoint',
  'authorizationendpoint',
  'registrationendpoint',
  'mode',
  'kind',
  'provider',
  'appid',
  'clientid',
  'botid',
  'ilinkbotid',
  'authmethod',
  'granttype',
  'responsetype',
  'expiresat',
  'expiresin',
]);

const CREDENTIAL_SECRET_NAMESPACE_RE =
  /^(?:channel-secret:|channel:|model-conn:|mcp-oauth(?:-client)?:|mcp:|remote-client-host-|webhook-secret:|sec[-:]|secret:|oauth[-:])/i;

/**
 * Determines whether a structured JSON property name represents a sensitive
 * credential field eligible for global secret redaction, while explicitly
 * excluding common metadata/environment keys (`NODE_ENV`, `TZ`, `issuer`,
 * `tokenEndpointAuthMethod`, `relayUrl`, `hostId`, etc.).
 */
export function isRedactableCredentialKey(key: string): boolean {
  const trimmed = key.trim();
  if (!trimmed) return false;
  const compact = trimmed.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!compact || NON_SECRET_METADATA_KEYS.has(compact)) return false;
  return (
    /(?:^|[_-])(?:secret|token|password|passwd|passphrase|seed)$/i.test(trimmed) ||
    /(?:Secret|Token|Password|Passphrase|Seed)$/.test(trimmed) ||
    /^(?:secret|token|password|passwd|passphrase|seed|authorization|cookie|credential)$/i.test(trimmed) ||
    /^(?:api|aes|encrypt(?:ion)?|encoding_?aes|private|signing|secret|access)_?key$/i.test(trimmed) ||
    /(?:^|[_-])(?:api|aes|encrypt(?:ion)?|encoding_?aes|private|signing|secret|access)_?key$/i.test(trimmed) ||
    /(?:Api|Aes|AES|Encrypt(?:ion)?|Private|Signing|Secret|Access)Key$/.test(trimmed) ||
    /(?:^|[_-])webhook_?url$/i.test(trimmed) ||
    /WebhookUrl$/.test(trimmed)
  );
}

function shouldExtractStructuredJsonFields(secretId?: string): boolean {
  if (secretId === undefined) return true;
  const trimmed = secretId.trim();
  if (!trimmed) return false;
  return CREDENTIAL_SECRET_NAMESPACE_RE.test(trimmed);
}

/**
 * Extracts individual secret token strings from JSON-encoded credential
 * payloads (such as channel credentials) so global log and cross-channel
 * redaction masks each configured token independently, without false-redacting
 * metadata or generic environment variables.
 */
export function extractRedactableSecretValues(raw: string, secretId?: string): string[] {
  const values = new Set<string>();
  if (raw) values.add(raw);
  const trimmed = raw.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}') && shouldExtractStructuredJsonFields(secretId)) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const visit = (obj: Record<string, unknown>, depth: number) => {
          if (depth > 3) return;
          for (const [key, val] of Object.entries(obj)) {
            if (typeof val === 'string') {
              if (!isRedactableCredentialKey(key)) continue;
              const cleaned = val.trim();
              if (cleaned.length >= MIN_JSON_SECRET_VALUE_LENGTH) {
                values.add(cleaned);
              }
            } else if (val && typeof val === 'object' && !Array.isArray(val)) {
              visit(val as Record<string, unknown>, depth + 1);
            }
          }
        };
        visit(parsed as Record<string, unknown>, 0);
      }
    } catch {
      // Non-JSON secret string: retain the raw value only.
    }
  }
  return [...values];
}

/**
 * Platform-agnostic secret store with ciphertext-keyed caching and automatic
 * log redaction registration. Callers inject a platform `SecretBackend`
 * (Electron `safeStorage` on desktop, encrypted file vault on headless server).
 */
export function createCoreSecrets(store: Store, backend: SecretBackend) {
  return createCachedSecrets(store, backend, {
    onSecret: (id, value) => replaceSecretGroup(`secret:${id}`, extractRedactableSecretValues(value, id)),
    onRemove: (id) => removeSecretGroup(`secret:${id}`),
  });
}
