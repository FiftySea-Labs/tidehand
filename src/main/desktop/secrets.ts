import { safeStorage } from 'electron';
import type { SecretBackend } from '../core/secrets';

export const electronSecretBackend: SecretBackend = {
  isAvailable: () => safeStorage.isAsyncEncryptionAvailable(),
  encrypt: (plaintext) => safeStorage.encryptStringAsync(plaintext),
  decrypt: (ciphertext) => safeStorage.decryptStringAsync(ciphertext),
};
