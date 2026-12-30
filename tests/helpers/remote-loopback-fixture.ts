import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import WebSocket from 'ws';
import { parsePairUri } from '@tidehand/remote-protocol';
import type { WebSocketFactory, WebSocketLike } from '@tidehand/remote-client';
import { connectPairedHost } from '../../apps/mobile/src/transport/connectHost';
import { executePairingSubmission } from '../../apps/mobile/src/transport/pairingClient';
import { resolveProjectCacheFence } from '../../apps/mobile/src/features/projects/projectOfflineCache';
import { HostError, type Data } from '../../src/shared/host';
import { createDomains } from '../../src/main/domains';
import { createRuntime } from '../../src/main/runtime/runs';
import { openWorkspace } from '../../src/main/storage/sqlite';
import {
  createHostIdentityService,
  createRemoteAclStore,
  createRemoteEventBus,
  createRemoteGateway,
  createRemoteService,
} from '../../src/main/remote';

function createMemoryVault() {
  const map = new Map<string, string>();
  return {
    map,
    get: async (id: string) => map.get(id),
    set: async (id: string, value: string) => {
      map.set(id, value);
    },
  };
}

function createNodeWsFactory(): WebSocketFactory {
  return (url: string): WebSocketLike => {
    assert.equal(new URL(url).hostname, '127.0.0.1');
    const raw = new WebSocket(url);
    const wrapper: WebSocketLike = {
      get readyState() {
        return raw.readyState;
      },
      get bufferedAmount() {
        return raw.bufferedAmount;
      },
      onopen: null,
      onmessage: null,
      onerror: null,
      onclose: null,
      send(data: string) {
        raw.send(data);
      },
      close(code?: number, reason?: string) {
        raw.close(code, reason);
      },
    };
    raw.on('open', () => wrapper.onopen?.());
    raw.on('message', (data) => wrapper.onmessage?.({ data }));
    raw.on('error', (err) => wrapper.onerror?.(err));
    raw.on('close', (code, reason) => wrapper.onclose?.({ code, reason: reason.toString('utf8') }));
    return wrapper;
  };
}

export async function createMobileLoopback(t: TestContext) {
  let connection: Awaited<ReturnType<typeof connectPairedHost>> | undefined;
  const root = mkdtempSync(join(tmpdir(), 'th-mobile-journey-'));
  const data = join(root, 'data');
  const folder = join(root, 'notes');
  mkdirSync(folder);
  const store = openWorkspace(data);
  const runtime = createRuntime(store);
  runtime.pause();
  const aclStore = createRemoteAclStore(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: data, aclStore });
  // No provider is configured. Paused runs use only the real settlement path.
  runtime.configure(domains, {} as Parameters<typeof runtime.configure>[1]);
  const actions = { ...runtime.handlers, ...domains.handlers };
  const secrets = createMemoryVault();
  const identity = createHostIdentityService(store, secrets);
  const { hostId } = await identity.ensure();
  const gateway = createRemoteGateway({
    store,
    aclStore,
    eventBus: createRemoteEventBus({ store, aclStore }),
    hostVersion: '0.1.0',
    stagingRoot: data,
    getHostIdentity: async () => ({ hostId, hostName: 'Loopback' }),
    isEnabled: () => true,
    async invokeHostAction(action, input: Data = {}) {
      const fn = actions[action];
      if (!fn) return { ok: false, error: { code: 'ACTION_UNSUPPORTED' } };
      try {
        return { ok: true, value: await fn(input) };
      } catch (error) {
        if (error instanceof HostError) return { ok: false, error: { code: error.code, details: error.details } };
        throw error;
      }
    },
  });
  const service = createRemoteService({
    store,
    secrets,
    aclStore,
    getIdentity: () => identity.ensure(),
    gateway,
    lanHost: '127.0.0.1',
    lanPort: 0,
    advertiseMdns: false,
  });
  t.after(async () => {
    connection?.close();
    await service.close();
    gateway.close();
    await runtime.shutdown();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const { id: botId } = (await actions['bots.save']!({
    name: 'Notes',
    role: 'Collect notes',
    permissionPolicy: 'ask',
  })) as { id: string };
  const { project } = (await actions['projects.create']!({ name: 'Notes', rootPath: folder, leadBotId: botId })) as {
    project: { id: string };
  };
  await service.handlers['remote.setRelayMode']!({ relayMode: 'lan_only' });
  await service.handlers['remote.setEnabled']!({ enabled: true });
  const started = (await service.handlers['remote.startPairing']!({})) as { pairUri: string };
  const payload = parsePairUri(started.pairUri);
  assert.ok(payload);
  const lanHint = '127.0.0.1:' + service.lanServer!.port;
  const pairing = executePairingSubmission({
    payload: { ...payload, lanHint },
    deviceName: 'Loopback phone',
    platform: 'ios',
  });
  for (let i = 0; i < 100 && !service.pairing.listPending().length; i++)
    await new Promise((resolve) => setTimeout(resolve, 25));
  const pending = service.pairing.listPending()[0];
  assert.ok(pending);
  await service.handlers['remote.decidePairing']!({ requestId: pending.requestId, approve: true });
  const { credential, pairedVia } = await pairing;
  assert.equal(pairedVia, 'lan');
  connection = await connectPairedHost({
    cred: { ...credential, lanHint },
    networkKind: 'wifi',
    createSocket: createNodeWsFactory(),
  });
  assert.equal(connection.route, 'lan');
  const { rpc, ready } = connection;
  const fence = resolveProjectCacheFence(hostId, ready.effectiveAcl);
  assert.ok(fence);
  return { credential, rpc, ready, fence, hostId, botId, folder, project, store, actions, connection, runtime };
}
