import type { Store } from '../../shared/host';
import { removeSecretGroup, replaceSecretGroup } from '../diagnostics/redact';
import { createCachedSecrets, type SecretBackend } from '../desktop/secret-cache';

export type { SecretBackend };

const MIN_JSON_SECRET_VALUE_LENGTH = 8;

/**
 * Extracts individual secret token strings from JSON-encoded credential
 * payloads (such as channel credentials) so global log and cross-channel
 * redaction masks each configured token independently, not only the full JSON.
 */
export function extractRedactableSecretValues(raw: string): string[] {
  const values = new Set<string>();
  if (raw) values.add(raw);
  const trimmed = raw.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const visit = (obj: Record<string, unknown>, depth: number) => {
          if (depth > 3) return;
          for (const val of Object.values(obj)) {
            if (typeof val === 'string') {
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
    onSecret: (id, value) => replaceSecretGroup(`secret:${id}`, extractRedactableSecretValues(value)),
    onRemove: (id) => removeSecretGroup(`secret:${id}`),
  });
}
