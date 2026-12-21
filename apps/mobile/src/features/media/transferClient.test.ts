import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { RemoteProtocolError, RemoteRpcClient, type RemoteMessage } from '@tidehand/remote-protocol';
import type { EffectiveAppState } from '../../context/remote-app/appForegroundState';
import { createDurableOutboxStore, MAX_UPLOAD_RETRY_ATTEMPTS } from '../bots/durableOutbox';
import { uploadAttachmentChunked } from './transferClient';

function createMockRpcClient(opts: {
  onInit: (params: Record<string, unknown>, callNum: number) => Promise<unknown>;
  onChunk: (
    chunk: Extract<RemoteMessage, { kind: 'bulk.chunk' }>,
    onAck: (ack: Extract<RemoteMessage, { kind: 'bulk.ack' }>) => void,
    callNum: number,
  ) => void;
  onCommit?: (params: Record<string, unknown>) => Promise<unknown>;
  onCancel?: (params: Record<string, unknown>) => void;
}): RemoteRpcClient {
  let initCalls = 0;
  let chunkCalls = 0;
  return {
    invoke: async (action: string, params?: Record<string, unknown>) => {
      if (action === 'remote.transferInit') {
        initCalls += 1;
        return opts.onInit(params ?? {}, initCalls);
      }
      if (action === 'remote.transferCommit') {
        return (
          (await opts.onCommit?.(params ?? {})) ?? {
            id: 'att-1',
            name: 'video.mp4',
            mimeType: 'video/mp4',
            bytes: 30,
            kind: 'video',
            sha256: 'abc',
          }
        );
      }
      if (action === 'remote.transferCancel') {
        opts.onCancel?.(params ?? {});
        return { ok: true };
      }
      throw new Error(`Unexpected action: ${action}`);
    },
    sendBulkChunk: (
      chunk: Extract<RemoteMessage, { kind: 'bulk.chunk' }>,
      onAck: (ack: Extract<RemoteMessage, { kind: 'bulk.ack' }>) => void,
    ) => {
      chunkCalls += 1;
      opts.onChunk(chunk, onAck, chunkCalls);
    },
    clearBulkListener: () => {},
  } as unknown as RemoteRpcClient;
}

describe('weak-network mobile upload & rpc-client teardown hardening', () => {
  it('notifies pending bulkAckListeners with TRANSPORT_CLOSED when RemoteRpcClient tears down', async () => {
    let closeCb: ((code: number, reason: string) => void) | undefined;
    const rpc = new RemoteRpcClient({
      link: {
        mode: 'lan',
        send: () => {},
        bufferedAmount: () => 0,
        onOpen: () => () => {},
        onFrame: () => () => {},
        onClose: (cb: (code: number, reason: string) => void) => {
          closeCb = cb;
          return () => {};
        },
        onDrain: () => () => {},
        close: () => {},
      },
      session: {
        encrypt: () => new Uint8Array(1),
        decrypt: () => new Uint8Array(1),
        close: () => {},
      } as never,
    });

    const ackPromise = new Promise<Extract<RemoteMessage, { kind: 'bulk.ack' }>>((resolve) => {
      rpc.sendBulkChunk(
        {
          kind: 'bulk.chunk',
          transferId: 'tx-drop',
          index: 0,
          total: 2,
          dataB64: 'AAAA',
          sha256: 'deadbeef',
        },
        resolve,
      );
    });

    closeCb?.(1006, 'network_lost');
    const ack = await ackPromise;
    assert.equal(ack.ok, false);
    assert.equal(ack.errorCode, 'TRANSPORT_CLOSED');
    assert.equal(ack.transferId, 'tx-drop');
  });

  it('pauses the stall timeout in background and resumes it cleanly on foreground return', async () => {
    let appState: EffectiveAppState = 'active';
    const listeners = new Set<(next: EffectiveAppState) => void>();
    const setAppState = (next: EffectiveAppState) => {
      appState = next;
      for (const fn of listeners) fn(next);
    };

    let cancelled = false;
    const client = createMockRpcClient({
      onInit: async () => ({
        transferId: 'tx-bg',
        chunkSize: 16,
        totalChunks: 2,
        resumeFromIndex: 0,
      }),
      onChunk: () => {
        // Deliberately never ack to simulate a stalled socket.
      },
      onCancel: () => {
        cancelled = true;
      },
    });

    const uploadPromise = uploadAttachmentChunked(client, {
      owner: { kind: 'bot', id: 'bot-1' },
      name: 'clip.mp4',
      mimeType: 'video/mp4',
      bytes: new Uint8Array(30),
      chunkSize: 16,
      idleTimeoutMs: 45,
      maxRetries: 1,
      retryDelayMs: 0,
      getAppState: () => appState,
      subscribeAppState: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    });

    // Move to background before the 45ms stall timer fires, stay 90ms in background.
    await new Promise((r) => setTimeout(r, 15));
    setAppState('background');
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(cancelled, false, 'upload must NOT time out while app is backgrounded');

    // Return to foreground -> fresh 45ms timer fires and exhausts retry=1 cleanly,
    // without cancelling the host staging session so resumeTransferId remains usable on retry.
    setAppState('active');
    await assert.rejects(
      uploadPromise,
      (err: unknown) => err instanceof RemoteProtocolError && err.code === 'UPLOAD_RETRY_EXHAUSTED',
    );
    assert.equal(cancelled, false);
  });

  it('resumes via resumeTransferId across transient drops and stops after 3 failures without progress', async () => {
    const initArgs: Array<Record<string, unknown>> = [];
    let attempt = 0;

    const client = createMockRpcClient({
      onInit: async (params) => {
        initArgs.push(params);
        attempt += 1;
        return {
          transferId: 'tx-resume',
          chunkSize: 10,
          totalChunks: 3,
          resumeFromIndex: attempt >= 2 ? 1 : 0,
        };
      },
      onChunk: (chunk, onAck) => {
        if (attempt === 1 && chunk.index === 0) {
          onAck({ kind: 'bulk.ack', transferId: chunk.transferId, receivedIndex: 0, ok: true });
          return;
        }
        if (attempt === 1 && chunk.index === 1) {
          onAck({
            kind: 'bulk.ack',
            transferId: chunk.transferId,
            receivedIndex: -1,
            ok: false,
            errorCode: 'TRANSPORT_CLOSED',
          });
          return;
        }
        // Attempt 2 resumes from index 1 and succeeds.
        onAck({ kind: 'bulk.ack', transferId: chunk.transferId, receivedIndex: chunk.index, ok: true });
      },
    });

    const result = await uploadAttachmentChunked(client, {
      owner: { kind: 'bot', id: 'bot-1' },
      name: 'doc.pdf',
      mimeType: 'application/pdf',
      bytes: new Uint8Array(25),
      chunkSize: 10,
      maxInFlight: 1,
      idleTimeoutMs: 500,
      retryDelayMs: 0,
      getAppState: () => 'active',
      subscribeAppState: () => () => {},
    });

    assert.equal(result.id, 'att-1');
    assert.equal(initArgs.length, 2);
    assert.equal(initArgs[1]?.transferId, 'tx-resume');

    // Now test 3 consecutive failures with zero progress -> UPLOAD_RETRY_EXHAUSTED.
    let failInits = 0;
    const failingClient = createMockRpcClient({
      onInit: async () => {
        failInits += 1;
        return { transferId: 'tx-fail', chunkSize: 10, totalChunks: 2, resumeFromIndex: 0 };
      },
      onChunk: (chunk, onAck) => {
        onAck({
          kind: 'bulk.ack',
          transferId: chunk.transferId,
          receivedIndex: -1,
          ok: false,
          errorCode: 'TRANSPORT_CLOSED',
        });
      },
    });

    await assert.rejects(
      uploadAttachmentChunked(failingClient, {
        owner: { kind: 'bot', id: 'bot-1' },
        name: 'doc.pdf',
        mimeType: 'application/pdf',
        bytes: new Uint8Array(20),
        chunkSize: 10,
        maxInFlight: 1,
        idleTimeoutMs: 500,
        getAppState: () => 'active',
        subscribeAppState: () => () => {},
      }),
      (err: unknown) => err instanceof RemoteProtocolError && err.code === 'UPLOAD_RETRY_EXHAUSTED',
    );
    assert.equal(failInits, 3);
  });

  it('recovers from expired resume TRANSFER_NOT_FOUND and switches to a reconnected RPC client via getClient', async () => {
    const initArgs: Array<Record<string, unknown>> = [];
    let attempt = 0;

    const firstClient = createMockRpcClient({
      onInit: async (params) => {
        initArgs.push(params);
        attempt += 1;
        return { transferId: 'tx-stale', chunkSize: 10, totalChunks: 2, resumeFromIndex: 0 };
      },
      onChunk: (chunk, onAck) => {
        onAck({
          kind: 'bulk.ack',
          transferId: chunk.transferId,
          receivedIndex: -1,
          ok: false,
          errorCode: 'TRANSPORT_CLOSED',
        });
      },
    });

    const reconnectedClient = createMockRpcClient({
      onInit: async (params) => {
        initArgs.push(params);
        attempt += 1;
        if (params.transferId === 'tx-stale') {
          throw new RemoteProtocolError('TRANSFER_NOT_FOUND');
        }
        return { transferId: 'tx-fresh', chunkSize: 10, totalChunks: 2, resumeFromIndex: 0 };
      },
      onChunk: (chunk, onAck) => {
        onAck({ kind: 'bulk.ack', transferId: chunk.transferId, receivedIndex: chunk.index, ok: true });
      },
    });

    const result = await uploadAttachmentChunked(firstClient, {
      owner: { kind: 'bot', id: 'bot-1' },
      name: 'report.pdf',
      mimeType: 'application/pdf',
      bytes: new Uint8Array(18),
      chunkSize: 10,
      maxInFlight: 1,
      idleTimeoutMs: 500,
      retryDelayMs: 0,
      getClient: () => (attempt === 0 ? firstClient : reconnectedClient),
      getAppState: () => 'active',
      subscribeAppState: () => () => {},
    });

    assert.equal(result.id, 'att-1');
    assert.equal(initArgs.length, 3);
    assert.equal(initArgs[0]?.transferId, undefined);
    assert.equal(initArgs[1]?.transferId, 'tx-stale');
    assert.equal(initArgs[2]?.transferId, undefined);
  });

  it('caps durableOutbox transient retries for attachment-bearing entries at 3 and resets attempts on manual retry', async () => {
    const storeMap = new Map<string, string>();
    const outbox = createDurableOutboxStore({
      storage: {
        getItem: async (k) => storeMap.get(k) ?? null,
        setItem: async (k, v) => {
          storeMap.set(k, v);
        },
        removeItem: async (k) => {
          storeMap.delete(k);
        },
      },
    });

    const entry = await outbox.enqueue({
      hostId: 'host-1',
      botId: 'bot-1',
      sessionId: 'sess-1',
      text: 'See video',
      attachmentIds: ['att-video-1'],
    });

    const transientSend = async () => {
      throw new RemoteProtocolError('TRANSPORT_CLOSED');
    };

    for (let i = 1; i < MAX_UPLOAD_RETRY_ATTEMPTS; i += 1) {
      const res = await outbox.flushHost('host-1', transientSend);
      assert.equal(res.deferred, 1);
      assert.equal(outbox.getEntry(entry.id)?.status, 'queued_offline');
    }

    // 3rd transient failure transitions attachment entry to `failed`.
    const finalRes = await outbox.flushHost('host-1', transientSend);
    assert.equal(finalRes.failed, 1);
    assert.equal(outbox.getEntry(entry.id)?.status, 'failed');
    assert.equal(outbox.getEntry(entry.id)?.attempts, MAX_UPLOAD_RETRY_ATTEMPTS);

    // Explicit manual retry resets attempts to 0 for a fresh budget.
    const retried = await outbox.retryEntry(entry.id);
    assert.equal(retried?.status, 'queued_offline');
    assert.equal(retried?.attempts, 0);
  });
});
