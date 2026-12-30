import '../transport/polyfills';
import { WorkspaceFrameCache } from '@tidehand/remote-protocol';
import {
  createEncryptedKeyValueStorage,
  createFileKeyValueStorage,
  createMobileSecretStorage,
  getSharedMobileEncryptedMetaStorage,
  getSharedMobilePrefsStorage,
} from '../transport/persistentStorage';
const secretStorage = createMobileSecretStorage();
const cacheStorage = getSharedMobilePrefsStorage();
const encryptedMetaStorage = getSharedMobileEncryptedMetaStorage(secretStorage);
const encryptedPagesStorage = createEncryptedKeyValueStorage({
  inner: createFileKeyValueStorage(),
  secrets: secretStorage,
});
const workspaceCache = new WorkspaceFrameCache(encryptedMetaStorage, Date.now, encryptedPagesStorage);
const mobileSessionDirectory = workspaceCache.sessions;
export {
  secretStorage,
  cacheStorage,
  encryptedMetaStorage,
  encryptedPagesStorage,
  workspaceCache,
  mobileSessionDirectory,
};
