import assert from 'node:assert/strict';
import Module from 'node:module';
import test from 'node:test';

type TokenEvent = { type?: string; data?: string };
let tokenListeners: Array<(ev: TokenEvent) => void> = [];

type ModuleLoadFn = (request: string, parent: unknown, isMain: boolean) => unknown;
const moduleRuntime = Module as unknown as { _load: ModuleLoadFn };
const originalLoad = moduleRuntime._load;
moduleRuntime._load = function patchedLoad(request: string, parent: unknown, isMain: boolean) {
  if (request === 'expo-modules-core') {
    return { requireOptionalNativeModule: () => null };
  }
  if (request === 'expo-notifications') {
    return {
      getDevicePushTokenAsync: async () => ({ type: 'android', data: 'fcm-token-1' }),
      addPushTokenListener: (cb: (ev: TokenEvent) => void) => {
        tokenListeners.push(cb);
        return {
          remove: () => {
            tokenListeners = tokenListeners.filter((item) => item !== cb);
          },
        };
      },
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};

test('subscribeNativePushTokenChanges deduplicates consecutive identical FCM push token emissions', async () => {
  tokenListeners = [];
  const mod = await import('./nativePushToken');
  const received: Array<{ token: string; env?: string }> = [];

  const off = mod.subscribeNativePushTokenChanges((token, env) => {
    received.push({ token, env });
  });

  assert.equal(tokenListeners.length, 1);
  const emit = tokenListeners[0]!;

  // Android FCM frequently emits the same token multiple times on cold start and resume.
  emit({ type: 'android', data: 'fcm-token-abc' });
  emit({ type: 'android', data: 'fcm-token-abc' });
  emit({ type: 'android', data: '  fcm-token-abc  ' });
  assert.equal(received.length, 1, 'Identical FCM token must only be emitted once');
  assert.equal(received[0]?.token, 'fcm-token-abc');

  // Genuine token rotation still propagates.
  emit({ type: 'android', data: 'fcm-token-xyz' });
  assert.equal(received.length, 2);
  assert.equal(received[1]?.token, 'fcm-token-xyz');

  off();
});

test('createHostPushRegistrationDeduplicator deduplicates per (hostId, token, apnsEnvironment) and clears on host disconnect', async () => {
  const mod = (await import('./nativePushToken')) as Record<string, unknown>;
  assert.equal(
    typeof mod.createHostPushRegistrationDeduplicator,
    'function',
    'Expected createHostPushRegistrationDeduplicator export in nativePushToken.ts',
  );
  const createDedupe = mod.createHostPushRegistrationDeduplicator as () => {
    shouldRegister: (hostId: string, token: string, apnsEnvironment?: string) => boolean;
    markRegistered: (hostId: string, token: string, apnsEnvironment?: string) => void;
    clearHost: (hostId: string) => void;
  };

  const dedupe = createDedupe();
  assert.equal(dedupe.shouldRegister('host-a', 'tok-1', 'production'), true);
  dedupe.markRegistered('host-a', 'tok-1', 'production');
  assert.equal(dedupe.shouldRegister('host-a', 'tok-1', 'production'), false);

  // Different host or different environment or rotated token is allowed.
  assert.equal(dedupe.shouldRegister('host-b', 'tok-1', 'production'), true);
  assert.equal(dedupe.shouldRegister('host-a', 'tok-1', 'development'), true);
  assert.equal(dedupe.shouldRegister('host-a', 'tok-2', 'production'), true);

  // Disconnecting/unpairing host clears its dedupe entry so re-registering after reconnect works.
  dedupe.clearHost('host-a');
  assert.equal(dedupe.shouldRegister('host-a', 'tok-1', 'production'), true);
});
