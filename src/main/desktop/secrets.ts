import { safeStorage } from 'electron';
import type { Store } from '../../shared/host';
import { createCoreSecrets, type SecretBackend } from '../core/secrets';

export const electronSecretBackend: SecretBackend = {
  isAvailable: () => safeStorage.isAsyncEncryptionAvailable(),
  encrypt: (plaintext) => safeStorage.encryptStringAsync(plaintext),
  decrypt: (ciphertext) => safeStorage.decryptStringAsync(ciphertext),
};

export function createSecrets(store: Store, backend: SecretBackend = electronSecretBackend) {
  return createCoreSecrets(store, backend);
}
