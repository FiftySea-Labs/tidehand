import assert from 'node:assert/strict';
import Module from 'node:module';
import test, { after } from 'node:test';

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

after(() => {
  moduleRuntime._load = originalLoad;
});

test('subscribeNativePushTokenChanges + createHostPushRegistrationDeduplicator deduplicates registered hosts while allowing failed-host retries with the same token', async () => {
  tokenListeners = [];
  const { createHostPushRegistrationDeduplicator, subscribeNativePushTokenChanges } = await import('./nativePushToken');

  const dedupe = createHostPushRegistrationDeduplicator();
  const rpcCalls: Array<{ hostId: string; token: string }> = [];
  let hostAFailOnce = true;

  const off = subscribeNativePushTokenChanges((token, env) => {
    for (const hostId of ['host-a', 'host-b']) {
      if (!dedupe.shouldRegister(hostId, token, env)) continue;
      dedupe.markRegistered(hostId, token, env);
      rpcCalls.push({ hostId, token });
      if (hostId === 'host-a' && hostAFailOnce) {
        hostAFailOnce = false;
        // Simulated failed registration clears only host-a so the next emission of the same token retries it.
        dedupe.clearHost(hostId);
      }
    }
  });

  assert.equal(tokenListeners.length, 1);
  const emit = tokenListeners[0]!;

  // First emission: registers host-a (fails -> cleared) and host-b (succeeds -> cached).
  emit({ type: 'android', data: '  fcm-token-abc  ' });
  assert.deepEqual(rpcCalls, [
    { hostId: 'host-a', token: 'fcm-token-abc' },
    { hostId: 'host-b', token: 'fcm-token-abc' },
  ]);

  // Second emission of the identical token MUST retry host-a without re-registering host-b.
  emit({ type: 'android', data: 'fcm-token-abc' });
  assert.deepEqual(rpcCalls, [
    { hostId: 'host-a', token: 'fcm-token-abc' },
    { hostId: 'host-b', token: 'fcm-token-abc' },
    { hostId: 'host-a', token: 'fcm-token-abc' },
  ]);

  // Third emission of the identical token now skips both registered hosts.
  emit({ type: 'android', data: 'fcm-token-abc' });
  assert.equal(rpcCalls.length, 3);

  // Genuine token rotation propagates to both hosts.
  emit({ type: 'android', data: 'fcm-token-xyz' });
  assert.equal(rpcCalls.length, 5);
  assert.equal(rpcCalls[3]?.token, 'fcm-token-xyz');
  assert.equal(rpcCalls[4]?.token, 'fcm-token-xyz');

  // Disconnecting host-a via retainHosts clears only host-a.
  dedupe.retainHosts(new Set(['host-b']));
  assert.equal(dedupe.shouldRegister('host-a', 'fcm-token-xyz'), true);
  assert.equal(dedupe.shouldRegister('host-b', 'fcm-token-xyz'), false);

  off();
});
