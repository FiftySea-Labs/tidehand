import type { Store } from '../../shared/host';
import { removeSecretGroup, replaceSecretGroup } from '../diagnostics/redact';
import { createCachedSecrets, type SecretBackend } from '../desktop/secret-cache';

export type { SecretBackend };

/**
 * Platform-agnostic secret store with ciphertext-keyed caching and automatic
 * log redaction registration. Callers inject a platform `SecretBackend`
 * (Electron `safeStorage` on desktop, encrypted file vault on headless server).
 */
export function createCoreSecrets(store: Store, backend: SecretBackend) {
  return createCachedSecrets(store, backend, {
    onSecret: (id, value) => replaceSecretGroup(`secret:${id}`, [value]),
    onRemove: (id) => removeSecretGroup(`secret:${id}`),
  });
}
