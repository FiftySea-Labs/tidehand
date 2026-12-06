import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import {
  computeAllowlistHash,
  getRemoteActionKind,
  isRemoteActionAllowed,
  REMOTE_CAPABILITY_ACTIONS,
  REMOTE_DENIED_DESKTOP_ACTIONS,
  REMOTE_READ_ACTIONS,
  REMOTE_WRITE_ACTIONS,
} from '@tidehand/remote-protocol';
import { GATEWAY_NATIVE_ACTION_HANDLERS } from '../../src/main/remote/gateway-handlers';
import type { TideHandBridge } from '../../src/shared/host';
import { createTideHandHarness } from '../harness/tidehand-harness';

/**
 * Actions deliberately handled only by desktop-only Electron shell adapters or optional
 * model runtime providers outside the minimal headless CoreHost test boot.
 */
const DESKTOP_OR_MODEL_ONLY_ACTIONS = new Set([
  'appearance.get',
  'appearance.update',
  'appearance.reset',
  'models.connectFreeOpenCode',
  'models.startRemoteDeviceOAuth',
  'models.oauthStatus',
  'models.cancelOAuth',
  'models.commitOAuthConnection',
]);

test('preload.ts exposes TideHand bridge, multiplexes ipcRenderer listeners, isolates errors, and cleans up on unsubscribe', async () => {
  const exposed = new Map<string, unknown>();
  const sentMessages: Array<{ channel: string; args: unknown[] }> = [];
  const invokedCalls: Array<{ channel: string; args: unknown[] }> = [];
  const channelListeners = new Map<string, Array<(event: unknown, detail: unknown) => void>>();
  let bootstrapThrows = false;
  let onCallCount = 0;
  let removeCallCount = 0;

  const fakeElectron = {
    contextBridge: {
      exposeInMainWorld(key: string, api: unknown) {
        exposed.set(key, api);
      },
    },
    ipcRenderer: {
      send(channel: string, ...args: unknown[]) {
        sentMessages.push({ channel, args });
      },
      sendSync(channel: string) {
        if (bootstrapThrows) throw new Error('bootstrap unavailable');
        return { channel, mode: 'light' };
      },
      async invoke(channel: string, ...args: unknown[]) {
        invokedCalls.push({ channel, args });
        return { ok: true, value: { echoed: args } };
      },
      on(channel: string, fn: (event: unknown, detail: unknown) => void) {
        onCallCount += 1;
        const list = channelListeners.get(channel) ?? [];
        list.push(fn);
        channelListeners.set(channel, list);
      },
      removeListener(channel: string, fn: (event: unknown, detail: unknown) => void) {
        removeCallCount += 1;
        const list = channelListeners.get(channel) ?? [];
        channelListeners.set(
          channel,
          list.filter((entry) => entry !== fn),
        );
      },
    },
  };

  (globalThis as Record<string, unknown>).__TIDEHAND_TEST_ELECTRON__ = fakeElectron;
  const virtualElectronUrl = 'tidehand-test://electron';
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'electron') {
        return { shortCircuit: true, url: virtualElectronUrl };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === virtualElectronUrl) {
        return {
          shortCircuit: true,
          format: 'module',
          source:
            'export const contextBridge = globalThis.__TIDEHAND_TEST_ELECTRON__.contextBridge;\n' +
            'export const ipcRenderer = globalThis.__TIDEHAND_TEST_ELECTRON__.ipcRenderer;\n',
        };
      }
      return nextLoad(url, context);
    },
  });

  try {
    await import(`../../src/main/preload.ts?preloadTest=${Date.now()}`);
  } finally {
    hooks.deregister();
    delete (globalThis as Record<string, unknown>).__TIDEHAND_TEST_ELECTRON__;
  }

  const bridge = exposed.get('tidehand') as TideHandBridge | undefined;
  assert.ok(bridge, 'preload.ts must expose window.tidehand via contextBridge');

  bridge.setPresentation('zh-CN', 'dark');
  assert.deepEqual(sentMessages[0], { channel: 'presentation:set', args: ['zh-CN', 'dark'] });

  const invokeRes = await bridge.invoke('bots.list', { includeArchived: false });
  assert.equal(invokeRes.ok, true);
  assert.deepEqual(invokedCalls[0], {
    channel: 'tidehand:invoke',
    args: ['bots.list', { includeArchived: false }],
  });

  assert.deepEqual(bridge.getAppearanceBootstrap(), { channel: 'appearance:bootstrap', mode: 'light' });
  bootstrapThrows = true;
  assert.equal(bridge.getAppearanceBootstrap(), undefined);

  // Multiplexing: two subscribers attach ipcRenderer.on('tidehand:changed') only once.
  const received: unknown[] = [];
  const unsub1 = bridge.subscribe(() => {
    throw new Error('listener boom');
  });
  const unsub2 = bridge.subscribe((detail) => {
    received.push(detail);
  });
  assert.equal(onCallCount, 1);

  const ipcHandlers = channelListeners.get('tidehand:changed') ?? [];
  assert.equal(ipcHandlers.length, 1);
  // Error in listener 1 must NOT prevent listener 2 from receiving the event.
  ipcHandlers[0]!({}, { scopes: ['bots'] });
  assert.deepEqual(received, [{ scopes: ['bots'] }]);

  // Unsubscribing the first listener keeps IPC attached; unsubscribing the last detaches it.
  unsub1();
  assert.equal(removeCallCount, 0);
  unsub2();
  assert.equal(removeCallCount, 1);
  assert.equal((channelListeners.get('tidehand:changed') ?? []).length, 0);
});

test('CoreHost + Gateway cover every allowlisted base and capability action and reject unknown actions', async (t) => {
  const h = createTideHandHarness(t, {
    modelHandlers: {
      'models.readinessSummary': () => ({ ready: true, connections: 0 }),
    },
  });

  // Unknown actions must fail cleanly with ACTION_UNAVAILABLE (never throw unhandled).
  const unknownRes = await h.invoke('internal.nonexistentAction', {});
  assert.equal(unknownRes.ok, false);
  assert.equal(unknownRes.error?.code, 'ACTION_UNAVAILABLE');

  // Verify core read actions are wired on CoreHost and return ok envelopes.
  for (const action of [
    'bots.list',
    'flows.list',
    'schedules.list',
    'runs.list',
    'attention.list',
    'models.list',
    'inbox.snapshot',
    'skills.listSystem',
  ]) {
    const res = await h.invoke(action, {});
    assert.equal(res.ok, true, `Expected CoreHost action "${action}" to succeed, got: ${JSON.stringify(res)}`);
  }

  // Every remote-allowlisted action (base read, base write, AND capability-gated) must exist
  // either in GATEWAY_NATIVE_ACTION_HANDLERS, desktop/model adapters, or CoreHost.invoke.
  const allAllowlistedActions = [
    ...new Set([...REMOTE_READ_ACTIONS, ...REMOTE_WRITE_ACTIONS, ...Object.keys(REMOTE_CAPABILITY_ACTIONS)]),
  ];
  assert.ok(allAllowlistedActions.length > 100, 'Expected base + capability allowlist to cover >100 actions');

  for (const action of allAllowlistedActions) {
    if (GATEWAY_NATIVE_ACTION_HANDLERS.has(action)) continue;
    if (DESKTOP_OR_MODEL_ONLY_ACTIONS.has(action)) continue;

    const res = await h.invoke(action, {});
    if (!res.ok) {
      assert.notEqual(
        res.error?.code,
        'ACTION_UNAVAILABLE',
        `Allowlisted action "${action}" is neither in GATEWAY_NATIVE_ACTION_HANDLERS nor CoreHost.invoke`,
      );
    }
  }
});

test('Remote allowlist and live RemoteGateway deny all 78 REMOTE_DENIED_DESKTOP_ACTIONS even with all capabilities enabled', async (t) => {
  const h = createTideHandHarness(t);
  await h.invokeOk('remote.setEnabled', { enabled: true });

  const allCaps = new Set(Object.values(REMOTE_CAPABILITY_ACTIONS).map((meta) => meta.capability));
  const ownerDevice = {
    deviceId: 'dev-owner-allowlist',
    deviceName: 'Owner Phone',
    capabilities: allCaps,
  };

  assert.ok(REMOTE_DENIED_DESKTOP_ACTIONS.length >= 70, 'Expected authoritative denied desktop action catalog');
  for (const action of [...REMOTE_DENIED_DESKTOP_ACTIONS, '__proto__', 'constructor']) {
    assert.equal(
      isRemoteActionAllowed(action, allCaps),
      false,
      `Denied desktop action "${action}" must remain denied even with all capabilities negotiated`,
    );
    assert.equal(getRemoteActionKind(action, allCaps), 'denied');

    const gatewayRes = await h.host.remote.gateway.dispatchInvoke(ownerDevice, action, {});
    assert.equal(gatewayRes.ok, false, `Gateway must reject "${action}"`);
    assert.equal(
      gatewayRes.error?.code,
      'REMOTE_ACTION_NOT_ALLOWED',
      `Expected REMOTE_ACTION_NOT_ALLOWED for "${action}", got ${JSON.stringify(gatewayRes)}`,
    );
  }

  // Capability-gated actions are denied until both peers negotiate the required capability.
  for (const [action, meta] of Object.entries(REMOTE_CAPABILITY_ACTIONS)) {
    assert.equal(isRemoteActionAllowed(action), false, `Capability action "${action}" must be denied without cap`);
    assert.equal(isRemoteActionAllowed(action, new Set([meta.capability])), true);
    assert.equal(getRemoteActionKind(action, new Set([meta.capability])), meta.kind);
  }

  // Allowlist hash is deterministic and sensitive to negotiated capabilities.
  const baseHash1 = computeAllowlistHash();
  const baseHash2 = computeAllowlistHash(new Set());
  const diffHash = computeAllowlistHash(new Set(['diff-v1']));
  assert.equal(baseHash1, baseHash2);
  assert.match(baseHash1, /^[0-9a-f]{8}$/);
  assert.notEqual(baseHash1, diffHash);
});

test('CoreHost persists BOT state and encrypted host identity secrets across clean shutdown and reopen', async (t) => {
  const h = createTideHandHarness(t);

  const bot = await h.invokeOk<{ id: string; name: string }>('bots.save', {
    name: 'Persistence Anchor',
    role: 'Verifies host restart durability.',
    workspacePath: h.workspaceDir,
  });
  // Creating the remote host identity encrypts and persists its private key via SecretBackend.
  const identityBefore = await h.host.remote.identity.ensure();
  assert.ok(identityBefore.hostId);
  assert.ok(identityBefore.hostPubKeyB64u);

  await h.reopen({ cold: true });

  const botsAfterReopen = await h.invokeOk<Array<{ id: string; name: string }>>('bots.list', {});
  assert.equal(
    botsAfterReopen.some((item) => item.id === bot.id && item.name === 'Persistence Anchor'),
    true,
  );
  const identityAfter = await h.host.remote.identity.ensure();
  assert.equal(identityAfter.hostId, identityBefore.hostId);
  assert.equal(identityAfter.hostPubKeyB64u, identityBefore.hostPubKeyB64u);
});
