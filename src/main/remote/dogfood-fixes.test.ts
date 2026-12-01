import { deepEqual, equal, ok, rejects } from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { WorkspaceFrameCache } from '@tidehand/remote-protocol';
import { HostError, type AttachmentMeta, type Item, type Store } from '../../shared/host';
import { createActions } from '../desktop/actions';
import { refreshAccountQuota } from '../models/account-quota';
import type { Connection, Runtime } from '../models/types';
import { createRemoteGateway } from './gateway';
import { selectRankedLanIpv4 } from './lan-server';
import { createRemoteTransferManager } from './transfer';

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

test('P5: createActions allows >1 MiB base64 for attachments.stageFromData while keeping 800 KB cap on normal actions', async () => {
  let stagedLength = 0;
  const invoke = createActions({
    'attachments.stageFromData': (input) => {
      stagedLength = typeof input.dataBase64 === 'string' ? input.dataBase64.length : 0;
      return { id: 'att-large', name: input.name };
    },
    'bots.create': () => ({ id: 'bot-1' }),
  });

  const largePayload = 'A'.repeat(2_000_000); // ~1.5 MiB binary encoded as base64
  const attachRes = await invoke('attachments.stageFromData', {
    owner: { kind: 'bot', id: 'bot-1' },
    name: 'photo.jpg',
    dataBase64: largePayload,
  });
  equal(attachRes.ok, true);
  equal(stagedLength, 2_000_000);

  const normalRes = await invoke('bots.create', { name: largePayload });
  equal(normalRes.ok, false);
  if (!normalRes.ok) {
    equal(normalRes.error.code, 'INVALID_INPUT');
  }
});

test('P5: RemoteTransferManager commits >1 MiB upload via direct stageBuffer without base64 IPC truncation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-p5-transfer-'));
  try {
    const store = createMemoryStore();
    store.put('bots', { id: 'bot-1', name: 'Photo Bot' } as Item);
    const rawBytes = Buffer.alloc(1_200_000, 0x42);
    const sha256 = createHash('sha256').update(rawBytes).digest('hex');
    let ipcFallbackCalls = 0;
    let stagedBytesLen = 0;

    const mgr = createRemoteTransferManager({
      store,
      stagingRoot: dir,
      invokeHostAction: async () => {
        ipcFallbackCalls++;
        return { ok: false, error: { code: 'SHOULD_NOT_USE_IPC' } };
      },
      stageBuffer: (params): AttachmentMeta => {
        stagedBytesLen = params.bytes.length;
        return {
          id: 'att-direct-1',
          botId: params.owner.id,
          owner: params.owner,
          name: params.name,
          mimeType: params.mimeType,
          bytes: params.bytes.length,
          sha256,
          kind: 'image',
          createdAt: Date.now(),
        };
      },
    });

    const init = mgr.initTransfer('dev-1', {
      owner: { kind: 'bot', id: 'bot-1' },
      name: 'camera.jpg',
      mimeType: 'image/jpeg',
      bytes: rawBytes.length,
      sha256,
    }) as { transferId: string; chunkSize: number; totalChunks: number };

    for (let index = 0; index < init.totalChunks; index++) {
      const start = index * init.chunkSize;
      const slice = rawBytes.subarray(start, Math.min(start + init.chunkSize, rawBytes.length));
      mgr.ingestChunk('dev-1', {
        kind: 'bulk.chunk',
        transferId: init.transferId,
        index,
        total: init.totalChunks,
        dataB64: slice.toString('base64'),
      });
    }

    const committed = await mgr.commitTransfer('dev-1', {
      transferId: init.transferId,
    });
    equal(committed.ok, true);
    if (committed.ok) {
      const value = committed.value as { attachment?: AttachmentMeta; id?: string };
      equal(value.attachment?.id ?? value.id, 'att-direct-1');
    }
    equal(stagedBytesLen, rawBytes.length);
    equal(ipcFallbackCalls, 0);
    mgr.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P7: selectRankedLanIpv4 excludes VPN/TUN/link-local interfaces and prioritizes en0 RFC1918', () => {
  const ranked = selectRankedLanIpv4({
    lo0: [
      {
        address: '127.0.0.1',
        netmask: '255.0.0.0',
        family: 'IPv4',
        mac: '00:00:00:00:00:00',
        internal: true,
        cidr: '127.0.0.1/8',
      },
    ],
    utun3: [
      {
        address: '198.18.0.1',
        netmask: '255.254.0.0',
        family: 'IPv4',
        mac: '00:00:00:00:00:00',
        internal: false,
        cidr: '198.18.0.1/15',
      },
    ],
    utun4: [
      {
        address: '100.64.0.12',
        netmask: '255.192.0.0',
        family: 'IPv4',
        mac: '00:00:00:00:00:00',
        internal: false,
        cidr: '100.64.0.12/10',
      },
    ],
    bridge100: [
      {
        address: '192.168.64.1',
        netmask: '255.255.255.0',
        family: 'IPv4',
        mac: '00:00:00:00:00:00',
        internal: false,
        cidr: '192.168.64.1/24',
      },
    ],
    en5: [
      {
        address: '169.254.12.34',
        netmask: '255.255.0.0',
        family: 'IPv4',
        mac: '00:00:00:00:00:00',
        internal: false,
        cidr: '169.254.12.34/16',
      },
    ],
    en1: [
      {
        address: '10.0.0.24',
        netmask: '255.255.255.0',
        family: 'IPv4',
        mac: '00:00:00:00:00:00',
        internal: false,
        cidr: '10.0.0.24/24',
      },
    ],
    en0: [
      {
        address: '192.168.1.88',
        netmask: '255.255.255.0',
        family: 'IPv4',
        mac: '00:00:00:00:00:00',
        internal: false,
        cidr: '192.168.1.88/24',
      },
    ],
  });

  deepEqual(ranked, ['192.168.1.88', '10.0.0.24']);
});

test('P7: remote gateway advertises active LAN hints in session.ready for automatic relay-to-LAN upgrade', async () => {
  const store = createMemoryStore();
  const gateway = createRemoteGateway({
    store,
    hostVersion: '0.1.0',
    getHostIdentity: async () => ({ hostId: 'host-1', hostName: 'Studio Mac' }),
    getLanHints: () => ['192.168.1.88:49218', '10.0.0.24:49218'],
    isEnabled: () => true,
    invokeHostAction: async () => ({ ok: true, value: {} }),
  });

  const replies: Array<Record<string, unknown>> = [];
  await gateway.handleMessage(
    { deviceId: 'dev-1', deviceName: 'iPhone', platform: 'ios' },
    { kind: 'session.hello', protocolVersion: 1, appVersion: '0.1.0', allowlistHash: '', capabilities: [] },
    (msg) => replies.push(msg as Record<string, unknown>),
  );

  const ready = replies[0];
  equal(ready?.kind, 'session.ready');
  equal(ready?.lanHint, '192.168.1.88:49218');
  deepEqual(ready?.lanHints, ['192.168.1.88:49218', '10.0.0.24:49218']);
  gateway.close();
});

test('M5: refreshAccountQuota bypasses TTL and failure backoff when forced and surfaces error code', async () => {
  const store = createMemoryStore();
  const connection: Connection = {
    id: 'conn-codex',
    version: 1,
    name: 'OpenAI Codex',
    kind: 'codex',
    enabled: true,
    identityEpoch: 1,
    configStatus: 'passed',
    catalogStatus: 'passed',
    authStatus: 'passed',
    createdAt: Date.now(),
  };
  store.put('model_connections', connection);

  let calls = 0;
  let shouldFail = true;
  const runtime: Runtime = {
    tools: true,
    async run() {
      throw new Error('unused');
    },
    async quota() {
      calls++;
      if (shouldFail) throw new HostError('CODEX_QUOTA_TIMEOUT');
      return {
        windows: [{ remaining: 82, minutes: 300 }],
        credits: false,
        observedAt: Date.now(),
      };
    },
  };

  // Initial failure triggers backoff.
  await rejects(() => refreshAccountQuota(store, connection, runtime), /CODEX_QUOTA_TIMEOUT/);
  equal(calls, 1);

  // Non-forced call during backoff is rejected immediately without re-invoking runtime.quota.
  await rejects(() => refreshAccountQuota(store, connection, runtime), /MODEL_QUOTA_UNAVAILABLE/);
  equal(calls, 1);

  // Forced manual refresh bypasses backoff and succeeds once backend recovers.
  shouldFail = false;
  await refreshAccountQuota(store, connection, runtime, { force: true });
  equal(calls, 2);

  // Non-forced call within 4-min TTL uses cache (no new call).
  await refreshAccountQuota(store, connection, runtime);
  equal(calls, 2);

  // Forced call bypasses TTL and surfaces failure even when cached data exists.
  shouldFail = true;
  await rejects(() => refreshAccountQuota(store, connection, runtime, { force: true }), /CODEX_QUOTA_TIMEOUT/);
  equal(calls, 3);
});

test('P4: WorkspaceFrameCache preserves BOT summary, workspaceLabel, and hasWorkspace for offline cold launch', async () => {
  const kv = new Map<string, string>();
  const cache = new WorkspaceFrameCache({
    async getItem(k: string) {
      return kv.get(k) ?? null;
    },
    async setItem(k: string, v: string) {
      kv.set(k, v);
    },
    async removeItem(k: string) {
      kv.delete(k);
    },
  });

  await cache.saveSkeleton('host-1', {
    bots: [
      {
        id: 'bot-1',
        name: 'TideHand Dev',
        summary: 'Local engineering assistant',
        workspaceLabel: 'TideHand',
        hasWorkspace: true,
        updatedAt: Date.now(),
      },
    ],
    flows: [],
  });

  const hydrated = await cache.read('host-1');
  ok(hydrated);
  equal(hydrated.bots.length, 1);
  equal(hydrated.bots[0]?.name, 'TideHand Dev');
  equal(hydrated.bots[0]?.summary, 'Local engineering assistant');
  equal(hydrated.bots[0]?.workspaceLabel, 'TideHand');
  equal(hydrated.bots[0]?.hasWorkspace, true);
});
