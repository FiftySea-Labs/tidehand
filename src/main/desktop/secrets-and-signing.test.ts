import { deepEqual, equal, ok, rejects } from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { HostError, type Item, type Store } from '../../shared/host';
import { resolveDesktopAppIdentity } from './keychain-identity';
import { createCachedSecrets, type SecretBackend } from './secret-cache';

const require = createRequire(import.meta.url);
const signing = require('../../../scripts/resolve-signing-identity.cjs') as {
  LOCAL_CODESIGN_CERT_NAME: string;
  parseSecurityIdentities(stdout: string): Array<{ sha1: string; name: string }>;
  selectSigningIdentity(input: {
    platform?: string;
    env?: Record<string, string | undefined>;
    identities?: Array<{ sha1: string; name: string }>;
  }): { identity: string; source: string; hardenedRuntime: boolean; isAdHoc: boolean; note?: string };
  resolveMacSigningConfig(input: {
    platform?: string;
    env?: Record<string, string | undefined>;
    identities?: Array<{ sha1: string; name: string }>;
    silent?: boolean;
  }): { identity: string; identityValidation: boolean; optionsForFile: () => { hardenedRuntime: boolean } };
};

function createMemoryStore(): Store {
  const tables = new Map<string, Map<string, Item>>();
  return {
    get<T extends Item>(scope: string, id: string) {
      return structuredClone(tables.get(scope)?.get(id)) as T | undefined;
    },
    list<T extends Item>(scope: string) {
      return structuredClone([...(tables.get(scope)?.values() ?? [])]) as T[];
    },
    put<T extends Item>(scope: string, item: T) {
      const rows = tables.get(scope) ?? new Map<string, Item>();
      rows.set(item.id, structuredClone(item));
      tables.set(scope, rows);
      return item;
    },
    remove(scope, id) {
      tables.get(scope)?.delete(id);
    },
    transaction<T>(write: () => T) {
      return write();
    },
  };
}

test('createCachedSecrets caches decrypted values, deduplicates concurrent reads, and invalidates on writes/removals', async () => {
  const store = createMemoryStore();
  let decryptCount = 0;
  let encryptCount = 0;
  let shouldReEncrypt = false;
  let available = true;

  const backend: SecretBackend = {
    async isAvailable() {
      return available;
    },
    async encrypt(plaintext) {
      encryptCount++;
      return Buffer.from(`enc:${encryptCount}:${plaintext}`, 'utf8');
    },
    async decrypt(ciphertext) {
      decryptCount++;
      await new Promise((resolve) => setTimeout(resolve, 10));
      const raw = ciphertext.toString('utf8');
      const parts = raw.split(':');
      return { result: parts.slice(2).join(':'), shouldReEncrypt };
    },
  };

  const secrets = createCachedSecrets(store, backend);

  // Seed persisted ciphertext directly to simulate cold launch reading an existing token.
  store.put('secret_material', {
    id: 'mcp-oauth:notion',
    value: Buffer.from('enc:0:tok-1', 'utf8').toString('base64'),
  });

  // Concurrent reads collapse into a single OS Keychain decryption call.
  const [a, b, c] = await Promise.all([
    secrets.get('mcp-oauth:notion'),
    secrets.get('mcp-oauth:notion'),
    secrets.get('mcp-oauth:notion'),
  ]);
  equal(a, 'tok-1');
  equal(b, 'tok-1');
  equal(c, 'tok-1');
  equal(decryptCount, 1);

  // Subsequent reads hit memory cache with zero additional decryptions.
  equal(await secrets.get('mcp-oauth:notion'), 'tok-1');
  equal(await secrets.get('mcp-oauth:notion'), 'tok-1');
  equal(decryptCount, 1);

  // Writing a new secret updates cache immediately so follow-up reads never trigger decrypt.
  await secrets.set('mcp-oauth:notion', 'tok-2');
  equal(encryptCount, 1);
  equal(await secrets.get('mcp-oauth:notion'), 'tok-2');
  equal(decryptCount, 1);

  // External ciphertext change invalidates cache and triggers re-decryption + shouldReEncrypt persistence.
  shouldReEncrypt = true;
  store.put('secret_material', {
    id: 'mcp-oauth:notion',
    value: Buffer.from('enc:9:tok-3', 'utf8').toString('base64'),
  });
  equal(await secrets.get('mcp-oauth:notion'), 'tok-3');
  equal(decryptCount, 2);
  equal(encryptCount, 2);
  // Cached ciphertext now matches the re-encrypted stored value -> no further decrypt needed.
  equal(await secrets.get('mcp-oauth:notion'), 'tok-3');
  equal(decryptCount, 2);

  // Removing clears both store and cache.
  await secrets.remove('mcp-oauth:notion');
  equal(await secrets.get('mcp-oauth:notion'), undefined);

  // clearCache forces re-decryption and honors KEYCHAIN_UNAVAILABLE when backend goes away.
  await secrets.set('mcp-oauth:notion', 'tok-4');
  secrets.clearCache();
  available = false;
  await rejects(
    secrets.get('mcp-oauth:notion'),
    (error: unknown) => error instanceof HostError && error.code === 'KEYCHAIN_UNAVAILABLE',
  );
});

test('resolveDesktopAppIdentity isolates unpackaged dev/test Keychain service from packaged TideHand', () => {
  const packaged = resolveDesktopAppIdentity({
    isPackaged: true,
    argv: ['/Applications/TideHand.app/Contents/MacOS/TideHand'],
    env: {},
    defaultAppDataDir: '/Users/test/Library/Application Support',
  });
  deepEqual(packaged, { appName: 'TideHand', isolatedDev: false });

  const unpackagedDev = resolveDesktopAppIdentity({
    isPackaged: false,
    argv: ['electron', '.'],
    env: {},
    defaultAppDataDir: '/Users/test/Library/Application Support',
  });
  deepEqual(unpackagedDev, {
    appName: 'TideHandDev',
    userDataDir: '/Users/test/Library/Application Support/TideHandDev',
    isolatedDev: true,
  });

  const testLaunch = resolveDesktopAppIdentity({
    isPackaged: false,
    argv: ['electron', '.', '--tidehand-test-data=/tmp/tidehand-e2e'],
    env: {},
    defaultAppDataDir: '/Users/test/Library/Application Support',
  });
  deepEqual(testLaunch, {
    appName: 'TideHandDev',
    userDataDir: '/tmp/tidehand-e2e',
    isolatedDev: true,
  });

  const optInShared = resolveDesktopAppIdentity({
    isPackaged: false,
    argv: ['electron', '.'],
    env: { TIDEHAND_DEV_SHARE_PROFILE: '1' },
    defaultAppDataDir: '/Users/test/Library/Application Support',
  });
  deepEqual(optInShared, { appName: 'TideHand', isolatedDev: false });
});

test('resolve-signing-identity parses security output and selects stable macOS signing identity by priority', () => {
  const sampleOutput = [
    '  1) 1111111111111111111111111111111111111111 "Apple Development: Alice (TEAM111111)"',
    '  2) 2222222222222222222222222222222222222222 "Developer ID Application: TideHand Inc (TEAM222222)"',
    `  3) 3333333333333333333333333333333333333333 "${signing.LOCAL_CODESIGN_CERT_NAME}"`,
    '     3 valid identities found',
  ].join('\n');

  const identities = signing.parseSecurityIdentities(sampleOutput);
  equal(identities.length, 3);
  equal(identities[1]!.sha1, '2222222222222222222222222222222222222222');

  // 1. Developer ID Application wins by default and enables hardenedRuntime.
  const devId = signing.selectSigningIdentity({ platform: 'darwin', env: {}, identities });
  equal(devId.identity, '2222222222222222222222222222222222222222');
  equal(devId.source, 'keychain:developer-id');
  equal(devId.hardenedRuntime, true);
  equal(devId.isAdHoc, false);

  // 2. Apple Development wins when no Developer ID exists.
  const appleDev = signing.selectSigningIdentity({
    platform: 'darwin',
    env: {},
    identities: [identities[0]!, identities[2]!],
  });
  equal(appleDev.identity, '1111111111111111111111111111111111111111');
  equal(appleDev.source, 'keychain:apple-development');
  equal(appleDev.hardenedRuntime, false);

  // 3. Dedicated local self-signed cert wins when no Apple certs exist.
  const localCert = signing.selectSigningIdentity({
    platform: 'darwin',
    env: {},
    identities: [identities[2]!],
  });
  equal(localCert.identity, '3333333333333333333333333333333333333333');
  equal(localCert.source, 'keychain:local-cert');
  equal(localCert.hardenedRuntime, false);

  // 4. Explicit env var overrides auto-discovery (including explicit '-' for ad-hoc).
  const explicitAdHoc = signing.resolveMacSigningConfig({
    platform: 'darwin',
    env: { TIDEHAND_CODESIGN_IDENTITY: '-' },
    identities,
    silent: true,
  });
  equal(explicitAdHoc.identity, '-');
  equal(explicitAdHoc.identityValidation, false);
  equal(explicitAdHoc.optionsForFile().hardenedRuntime, false);

  // 5. Fallback cleanly to ad-hoc when 0 certs exist.
  const fallback = signing.selectSigningIdentity({ platform: 'darwin', env: {}, identities: [] });
  equal(fallback.identity, '-');
  equal(fallback.isAdHoc, true);
  equal(fallback.source, 'fallback:adhoc');
  ok(fallback.note?.includes(signing.LOCAL_CODESIGN_CERT_NAME));
});
