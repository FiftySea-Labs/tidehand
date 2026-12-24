import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import type {
  ConnectionState,
  DeviceCert,
  EffectiveAclView,
  KeyValueStorage,
  RemoteRpcClient,
} from '@tidehand/remote-protocol';
import type { createBotChatController } from '../../features/bots/botChatStore';
import { createDurableOutboxStore, DURABLE_OUTBOX_KEY_PREFIX } from '../../features/bots/durableOutbox';
import type { createDebouncedMetaPersister } from '../../features/cache/workspaceCacheBridge';
import type { createFlowController } from '../../features/flows/flowStore';
import { createProjectOfflineCache } from '../../features/projects/projectOfflineCache';
import type { MobileLanguage } from '../../i18n';
import {
  resetAllRemoteStores,
  useHostSessionStore,
  useRosterStore,
  type WorkspaceHydrationState,
} from '../../stores/remoteStores';
import { createRemoteStoreRefs, createRemoteStoreSetters } from '../../stores/remoteStoreSetters';
import type { PairedHostCredential } from '../../transport/secureStore';
import { resetActiveWorkspaceView, type ClearWorkspaceViewRefs } from './clearWorkspaceView';
import { bindLiveMetaPersistence, shouldReconcileHostAcl } from './useLiveMetaPersistence';
import { bindOutboxAutoFlush } from './useOutboxAutoFlush';

function createMemoryKv(): KeyValueStorage {
  const map = new Map<string, string>();
  return {
    async getItem(key) {
      return map.get(key) ?? null;
    },
    async setItem(key, value) {
      map.set(key, value);
    },
    async removeItem(key) {
      map.delete(key);
    },
  };
}

function makeHostCred(hostId: string, hostName: string): PairedHostCredential {
  return {
    hostId,
    hostName,
    hostPubKey: `pub-${hostId}`,
    relayUrl: 'wss://relay.example.test',
    deviceId: `dev-${hostId}`,
    deviceSeedB64u: 'seed',
    cert: {} as DeviceCert,
    pairedAt: 1_000,
  };
}

function makeEffectiveAcl(principalId: string, aclVersion: number, isOwner = true): EffectiveAclView {
  return {
    principalId,
    aclVersion,
    isOwner,
    botIds: ['*'],
    groupChatIds: ['*'],
    flowIds: ['*'],
    projectIds: ['proj-1'],
    projectModes: { 'proj-1': 'manage' },
    capabilities: ['projects'],
  } as unknown as EffectiveAclView;
}

function makeWorkspaceRefs(
  chatCtrlRef: { current: ReturnType<typeof createBotChatController> | null },
  chatCtrlHostIdRef: { current: string | null },
  hydrationStateRef: { current: WorkspaceHydrationState },
): ClearWorkspaceViewRefs {
  return {
    streamBatcherRef: { current: null },
    chatCtrlRef,
    chatCtrlHostIdRef,
    flowCtrlRef: { current: null as ReturnType<typeof createFlowController> | null },
    runTargetRef: { current: new Map() },
    activeBotSessionRef: { current: new Map() },
    activeGroupSessionRef: { current: new Map() },
    nextBeforeSeqRef: { current: {} },
    pageEtagBySessionRef: { current: new Map() },
    hydrationStateRef,
  };
}

describe('host-switch atomicity and synchronous Zustand subscriber guards (P0-1 & P0-2)', () => {
  beforeEach(() => {
    resetAllRemoteStores();
  });

  it('P0-1: switching Host A -> Host B atomically never wipes Host B offline project cache/PDFs or pollutes prevAclByHost', async () => {
    const kv = createMemoryKv();
    const wipedHosts: string[] = [];
    const removedPdfUris: string[] = [];
    const projectCache = createProjectOfflineCache({
      storage: kv,
      onWipeHost: (hostId) => {
        wipedHosts.push(hostId);
      },
      onRemovePdfFile: (uri) => {
        removedPdfUris.push(uri);
      },
    });

    const hostA = makeHostCred('host-a', 'Mac Studio A');
    const hostB = makeHostCred('host-b', 'MacBook B');
    const aclA = makeEffectiveAcl('principal-a', 1, true);
    const aclB = makeEffectiveAcl('principal-b', 7, true);

    // Seed Host B offline project cache + cached PDF under Host B's security fence.
    const fenceB = { hostId: hostB.hostId, principalId: 'principal-b', aclVersion: 7 };
    const savedFile = await projectCache.saveFile(fenceB, 'proj-1', {
      relPath: 'notes.md',
      name: 'notes.md',
      ext: '.md',
      size: 16,
      mtimeMs: 1_000,
      binary: false,
      content: '# Host B Offline',
      capability: { relPath: 'notes.md', tier: 'editable', editable: true, aiReadOnly: false },
    });
    assert.equal(savedFile, true);
    const savedPdf = await projectCache.savePdfMeta(fenceB, 'proj-1', {
      sha256: 'a'.repeat(64),
      localUri: 'file:///cache/host-b/paper.pdf',
      bytes: 2048,
      file: {
        relPath: 'paper.pdf',
        name: 'paper.pdf',
        ext: '.pdf',
        size: 2048,
        mtimeMs: 1_000,
        binary: true,
        mimeType: 'application/pdf',
        capability: { relPath: 'paper.pdf', tier: 'view_only', editable: false, aiReadOnly: true },
      },
    });
    assert.equal(savedPdf, true);

    // Activate Host A live + online.
    const setters = createRemoteStoreSetters();
    const refs = createRemoteStoreRefs(setters);
    useHostSessionStore.getState().patch({
      activeHost: hostA,
      effectiveAcl: aclA,
      hydrationState: 'live',
      connectionState: { kind: 'online', route: 'lan', connectedAt: 1_000 },
    });
    useRosterStore.getState().patch({
      botGroups: [{ id: 'grp-a', name: 'Group A', order: 0, version: 1 }],
    });

    const prevAclByHost = new Map<string, EffectiveAclView | null>();
    const scheduledMetaHosts: string[] = [];
    const fakeMetaPersister = {
      schedule: (hostId: string) => {
        scheduledMetaHosts.push(hostId);
      },
      flushHost: async () => {},
      cancelHost: () => {},
      resetSignatures: () => {},
    } as unknown as ReturnType<typeof createDebouncedMetaPersister>;

    const unbind = bindLiveMetaPersistence({
      metaPersister: fakeMetaPersister,
      activeHostRef: refs.activeHostRef,
      hydrationStateRef: refs.hydrationStateRef,
      languageRef: { current: 'en' as MobileLanguage },
      prevAclByHost,
      getProjectOfflineCache: () => projectCache,
    });

    const observedTransitions: Array<{
      hostId: string | undefined;
      aclPrincipal: string | undefined;
      connKind: ConnectionState['kind'];
      ctrlPresent: boolean;
    }> = [];
    let disposedCount = 0;
    const chatCtrlRef: { current: ReturnType<typeof createBotChatController> | null } = {
      current: {
        dispose: () => {
          disposedCount += 1;
        },
      } as unknown as ReturnType<typeof createBotChatController>,
    };
    const chatCtrlHostIdRef: { current: string | null } = { current: hostA.hostId };

    const unsubObserver = useHostSessionStore.subscribe((state) => {
      observedTransitions.push({
        hostId: state.activeHost?.hostId,
        aclPrincipal: state.effectiveAcl?.principalId,
        connKind: state.connectionState.kind,
        ctrlPresent: chatCtrlRef.current !== null,
      });
    });

    try {
      assert.equal(prevAclByHost.get(hostA.hostId), aclA);
      scheduledMetaHosts.length = 0;

      // Perform atomic switch from Host A -> Host B.
      resetActiveWorkspaceView(makeWorkspaceRefs(chatCtrlRef, chatCtrlHostIdRef, refs.hydrationStateRef), {
        nextActiveHost: hostB,
        nextConnectionState: { kind: 'connecting', attempt: 1 },
      });
      await new Promise<void>((r) => setImmediate(r));

      // Controller must be disposed and nulled BEFORE the single atomic store commit fires.
      assert.equal(disposedCount, 1);
      assert.equal(chatCtrlRef.current, null);
      assert.equal(chatCtrlHostIdRef.current, null);
      assert.equal(observedTransitions.length, 1);
      assert.deepEqual(observedTransitions[0], {
        hostId: hostB.hostId,
        aclPrincipal: undefined,
        connKind: 'connecting',
        ctrlPresent: false,
      });

      // Zero spurious meta persist schedules during clear and zero Host B cache wipes.
      assert.deepEqual(scheduledMetaHosts, []);
      assert.deepEqual(wipedHosts, []);
      assert.deepEqual(removedPdfUris, []);
      assert.equal(prevAclByHost.has(hostB.hostId), false);

      // Host B's offline file and PDF metadata remain 100% intact.
      const cachedNote = await projectCache.readFile(fenceB, 'proj-1', 'notes.md');
      assert.equal(cachedNote?.content, '# Host B Offline');
      const cachedPdf = await projectCache.readPdfMeta(fenceB, 'proj-1', 'paper.pdf');
      assert.equal(cachedPdf?.localUri, 'file:///cache/host-b/paper.pdf');

      // Defense-in-depth PoC: even if a rogue caller directly emits a torn (hostB, aclA) state
      // without clearing effectiveAcl first, useLiveMetaPersistence MUST ignore stale ACL carryover.
      useHostSessionStore.getState().patch({ activeHost: hostA, effectiveAcl: aclA });
      useHostSessionStore.getState().patch({ activeHost: hostB }); // torn: effectiveAcl is still aclA!
      await new Promise<void>((r) => setImmediate(r));

      assert.equal(
        shouldReconcileHostAcl({ activeHost: hostB, effectiveAcl: aclA }, { activeHost: hostA, effectiveAcl: aclA }),
        false,
      );
      assert.deepEqual(wipedHosts, []);
      assert.deepEqual(removedPdfUris, []);
      assert.equal(prevAclByHost.has(hostB.hostId), false);

      // Once Host B receives its own genuine ACL, reconciliation runs cleanly and preserves Host B's cache.
      useHostSessionStore.getState().patch({ effectiveAcl: aclB });
      await new Promise<void>((r) => setImmediate(r));
      assert.equal(prevAclByHost.get(hostB.hostId), aclB);
      assert.deepEqual(wipedHosts, []);
      assert.equal((await projectCache.readFile(fenceB, 'proj-1', 'notes.md'))?.content, '# Host B Offline');
    } finally {
      unsubObserver();
      unbind();
    }
  });

  it('P0-2: switching Host A (online) -> Host B (with queued offline attachment at attempts: 2) never prematurely flushes with Host A controller or marks entry failed', async () => {
    const kv = createMemoryKv();
    const hostA = makeHostCred('host-a', 'Mac Studio A');
    const hostB = makeHostCred('host-b', 'MacBook B');

    // Pre-seed Host B durable outbox with a queued offline attachment already at attempts: 2 (one failure away from permanent `failed`).
    await kv.setItem(
      `${DURABLE_OUTBOX_KEY_PREFIX}${hostB.hostId}`,
      JSON.stringify({
        version: 1,
        nextSeq: 2,
        entries: [
          {
            id: 'outbox-b-1',
            hostId: hostB.hostId,
            botId: 'bot-b',
            sessionId: 'sess-b',
            clientRequestId: 'req-b-1',
            text: 'Offline photo from Host B',
            attachmentIds: ['att-1'],
            createdAt: 1_000,
            seq: 1,
            status: 'queued_offline',
            attempts: 2,
          },
        ],
      }),
    );

    const durableOutbox = createDurableOutboxStore({ storage: kv });
    const loadedB = await durableOutbox.loadHost(hostB.hostId);
    assert.equal(loadedB.length, 1);
    assert.equal(loadedB[0]?.attempts, 2);
    assert.equal(loadedB[0]?.status, 'queued_offline');

    const setters = createRemoteStoreSetters();
    const refs = createRemoteStoreRefs(setters);

    const sentToHostACtrl: string[] = [];
    const sentToHostBCtrl: string[] = [];
    const hostACtrl = {
      dispose: () => {},
      sendMessage: async (payload: { text: string }) => {
        sentToHostACtrl.push(payload.text);
        return { messageId: 'msg-a', runId: 'run-a' };
      },
    } as unknown as ReturnType<typeof createBotChatController>;
    const hostBCtrl = {
      dispose: () => {},
      sendMessage: async (payload: { text: string }) => {
        sentToHostBCtrl.push(payload.text);
        return { messageId: 'msg-b', runId: 'run-b' };
      },
    } as unknown as ReturnType<typeof createBotChatController>;

    const chatCtrlRef: { current: ReturnType<typeof createBotChatController> | null } = { current: hostACtrl };
    const chatCtrlHostIdRef: { current: string | null } = { current: hostA.hostId };
    // Simulate MultiHostPool holding a background presence RPC for Host B alongside Host A's full RPC.
    const rpcsByHost = new Map<string, RemoteRpcClient>([
      [hostA.hostId, {} as RemoteRpcClient],
      [hostB.hostId, {} as RemoteRpcClient],
    ]);
    const getActiveRpc = () => {
      const id = refs.activeHostRef.current?.hostId;
      return id ? (rpcsByHost.get(id) ?? null) : null;
    };

    let flushInvocations = 0;
    const flushHostOutbox = async (hostId: string) => {
      flushInvocations += 1;
      const ctrl = chatCtrlRef.current;
      if (
        !ctrl ||
        !getActiveRpc() ||
        refs.activeHostRef.current?.hostId !== hostId ||
        chatCtrlHostIdRef.current !== hostId
      ) {
        return undefined;
      }
      return durableOutbox.flushHost(hostId, async (entry) => {
        const activeCtrl = chatCtrlRef.current;
        if (
          !activeCtrl ||
          !getActiveRpc() ||
          refs.activeHostRef.current?.hostId !== hostId ||
          chatCtrlHostIdRef.current !== hostId
        ) {
          throw Object.assign(new Error('Host disconnected'), { code: 'NOT_CONNECTED' });
        }
        return activeCtrl.sendMessage({
          botId: entry.botId,
          sessionId: entry.sessionId,
          text: entry.text,
          attachmentIds: entry.attachmentIds,
          requestId: entry.clientRequestId,
        });
      });
    };

    // Host A starts online with Host A's controller active.
    useHostSessionStore.getState().patch({
      activeHost: hostA,
      connectionState: { kind: 'online', route: 'lan', connectedAt: 1_000 },
    });

    const binding = bindOutboxAutoFlush({
      durableOutbox,
      activeHostRef: refs.activeHostRef,
      chatCtrlRef,
      chatCtrlHostIdRef,
      getActiveRpc,
      flushHostOutbox,
    });

    try {
      // 1. Atomic switch Host A -> Host B via resetActiveWorkspaceView.
      resetActiveWorkspaceView(makeWorkspaceRefs(chatCtrlRef, chatCtrlHostIdRef, refs.hydrationStateRef), {
        nextActiveHost: hostB,
        nextConnectionState: { kind: 'connecting', attempt: 1 },
      });
      await new Promise<void>((r) => setImmediate(r));

      assert.equal(flushInvocations, 0);
      assert.deepEqual(sentToHostACtrl, []);
      assert.equal(durableOutbox.getEntry('outbox-b-1')?.status, 'queued_offline');
      assert.equal(durableOutbox.getEntry('outbox-b-1')?.attempts, 2);

      // 2. Defense-in-depth PoC: restore Host A online + Host A controller, then simulate a torn
      //    non-atomic `setActiveHost(hostB)` while connectionState is still Host A's `online` and
      //    `chatCtrlRef.current` is still Host A's controller.
      chatCtrlRef.current = hostACtrl;
      chatCtrlHostIdRef.current = hostA.hostId;
      useHostSessionStore.getState().patch({
        activeHost: hostA,
        connectionState: { kind: 'online', route: 'lan', connectedAt: 2_000 },
      });
      // Torn transition: activeHost becomes hostB while connectionState stays the exact Host A online ref!
      useHostSessionStore.getState().patch({ activeHost: hostB });
      await new Promise<void>((r) => setImmediate(r));

      assert.equal(flushInvocations, 0);
      assert.deepEqual(sentToHostACtrl, []);
      assert.equal(durableOutbox.getEntry('outbox-b-1')?.status, 'queued_offline');
      assert.equal(durableOutbox.getEntry('outbox-b-1')?.attempts, 2);

      // 3. Once Host B actually promotes to full with Host B's controller and fresh online state,
      //    the outbox flushes cleanly to Host B's controller.
      chatCtrlRef.current = hostBCtrl;
      chatCtrlHostIdRef.current = hostB.hostId;
      useHostSessionStore.getState().patch({
        connectionState: { kind: 'connecting', attempt: 1 },
      });
      useHostSessionStore.getState().patch({
        connectionState: { kind: 'online', route: 'lan', connectedAt: 3_000 },
      });
      await new Promise<void>((r) => setImmediate(r));

      assert.deepEqual(sentToHostACtrl, []);
      assert.deepEqual(sentToHostBCtrl, ['Offline photo from Host B']);
      assert.equal(durableOutbox.getEntry('outbox-b-1')?.deliveryAcceptedAt !== undefined, true);
    } finally {
      binding.dispose();
    }
  });
});
