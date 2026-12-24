import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { RemoteProtocolError, type RemoteRpcClient } from '@tidehand/remote-protocol';
import { downloadArtifactChunked, downloadAttachmentChunked } from '../files/diffAndFilesStore';
import { MOBILE_SHA256_CHUNK_BYTES, sha256BytesChunked } from '../media/nativeFileIo';
import {
  createBotChatController,
  normalizeActiveBotRuns,
  type MobileActiveRunStream,
  type MobileChatMessage,
} from './botChatStore';
import { normalizeMobileChatMessage } from './normalizeMobileChatMessage';
import { applyRunEventToStream, mergeHydratedActiveRunStream } from './run-event-reducer';
import {
  deriveSettledMessageRenderMeta,
  getStreamProjectionCacheStats,
  projectStreamMessages,
  resetStreamProjectionCacheStats,
} from './streamProjection';

test('Mobile run-event-reducer tracks ephemeral run.toolPreparing without adding a step, drops stale frames, and clears on step/delta/reasoning/reconnect/settle', () => {
  const stream: MobileActiveRunStream = {
    runId: 'run-mob-1',
    status: 'running',
    text: '',
    reasoningText: '',
    steps: [],
    lastSeq: 2,
  };

  applyRunEventToStream(
    stream,
    2,
    'run.toolPreparing',
    { active: true, toolName: 'write_file', targetPath: 'summary.md' },
    () => undefined,
  );
  assert.deepEqual(stream.toolPreparing, { active: true, toolName: 'write_file', targetPath: 'summary.md' });
  assert.equal(stream.steps.length, 0, 'tool_preparing must NOT persist a premature RunStep');

  applyRunEventToStream(
    stream,
    3,
    'run.step',
    { stepId: 'step-1', name: 'write_file', label: 'Write file', status: 'running' },
    () => undefined,
  );
  assert.equal(stream.toolPreparing, undefined);
  assert.equal(stream.steps.length, 1);

  // Stale out-of-order run.toolPreparing (seq < lastSeq) must be dropped.
  applyRunEventToStream(
    stream,
    2,
    'run.toolPreparing',
    { active: true, toolName: 'write_file', targetPath: 'stale.md' },
    () => undefined,
  );
  assert.equal(stream.toolPreparing, undefined);

  // Reasoning delta must also clear active toolPreparing.
  applyRunEventToStream(
    stream,
    3,
    'run.toolPreparing',
    { active: true, toolName: 'edit_file', targetPath: 'app.ts' },
    () => undefined,
  );
  assert.equal((stream as MobileActiveRunStream).toolPreparing?.active, true);
  applyRunEventToStream(stream, 4, 'run.reasoning', { text: 'Thinking next step...' }, () => undefined);
  assert.equal(stream.toolPreparing, undefined);

  // Reconnect hydrated snapshot with newer lastSeq clears stale toolPreparing.
  applyRunEventToStream(
    stream,
    4,
    'run.toolPreparing',
    { active: true, toolName: 'edit_file', targetPath: 'app.ts' },
    () => undefined,
  );
  const { merged: reconnected } = mergeHydratedActiveRunStream(
    stream,
    { ...stream, lastSeq: 5, text: 'Recovered text', toolPreparing: undefined },
    (s) => ({ ...s, steps: [...s.steps] }),
  );
  assert.equal(reconnected.toolPreparing, undefined);

  // Reconnect hydrated snapshot carrying active toolPreparing hydrates it immediately.
  const { merged: reconnectedPreparing } = mergeHydratedActiveRunStream(
    reconnected,
    {
      ...reconnected,
      lastSeq: 6,
      toolPreparing: { active: true, toolName: 'write_file', targetPath: '02-复盘笔记.md' },
    },
    (s) => ({ ...s, steps: [...s.steps] }),
  );
  assert.deepEqual(reconnectedPreparing.toolPreparing, {
    active: true,
    toolName: 'write_file',
    targetPath: '02-复盘笔记.md',
  });

  applyRunEventToStream(stream, 5, 'run.settled', { status: 'succeeded', text: 'Done' }, () => undefined);
  assert.equal(stream.toolPreparing, undefined);
});

test('Mobile botChatStore hydrates active toolPreparing from activeRuns/runs.get snapshots and clears on delta, snapshot clear, or settle', async () => {
  // 1. normalizeActiveBotRuns preserves toolPreparing ONLY for running runs.
  const hydratedRuns = normalizeActiveBotRuns([
    {
      id: 'run-join-1',
      status: 'running',
      lastSeq: 4,
      text: '',
      toolPreparing: { active: true, toolName: 'write_file', targetPath: '02-复盘笔记.md' },
      request: { target: { sessionId: 'sess-1' } },
    },
    {
      id: 'run-queued-2',
      status: 'queued',
      lastSeq: 1,
      text: '',
      toolPreparing: { active: true, toolName: 'write_file', targetPath: 'should-strip.md' },
      request: { target: { sessionId: 'sess-1' } },
    },
  ]);
  assert.deepEqual(hydratedRuns[0]?.toolPreparing, {
    active: true,
    toolName: 'write_file',
    targetPath: '02-复盘笔记.md',
  });
  assert.equal(hydratedRuns[1]?.toolPreparing, undefined);

  // 2. createBotChatController hydrates via seedActiveRun and reconcileRunSnapshot, then clears on delta/settle.
  const topicListeners = new Set<
    (ev: { topic: string; seq: number; type: string; payload: Record<string, unknown> }) => void
  >();
  const mockClient = {
    invoke: async (action: string) => {
      if (action === 'runs.events') return [];
      if (action === 'runs.get') {
        return {
          id: 'run-catchup-1',
          status: 'running',
          lastSeq: 3,
          text: '',
          toolPreparing: { active: true, toolName: 'edit_file', targetPath: 'notes.md' },
        };
      }
      return null;
    },
    subscribe: async () => undefined,
    unsubscribe: async () => undefined,
    hasNegotiatedCapability: () => true,
    onTopicEvent: (
      fn: (ev: { topic: string; seq: number; type: string; payload: Record<string, unknown> }) => void,
    ) => {
      topicListeners.add(fn);
      return () => topicListeners.delete(fn);
    },
  } as unknown as RemoteRpcClient;

  const ctrl = createBotChatController(mockClient);
  try {
    // Hydrate from conversations.openBot activeRuns snapshot mid-write.
    const seeded = ctrl.seedActiveRun(hydratedRuns[0]!);
    assert.deepEqual(seeded.toolPreparing, {
      active: true,
      toolName: 'write_file',
      targetPath: '02-复盘笔记.md',
    });
    assert.deepEqual(ctrl.getActiveRun('run-join-1')?.toolPreparing, {
      active: true,
      toolName: 'write_file',
      targetPath: '02-复盘笔记.md',
    });

    // Live delta immediately clears hydrated toolPreparing.
    for (const fn of topicListeners) {
      fn({ topic: 'run:run-join-1', seq: 5, type: 'run.delta', payload: { text: 'Wrote note.' } });
    }
    assert.equal(ctrl.getActiveRun('run-join-1')?.toolPreparing, undefined);

    // catchUpRun reconciles running runs.get snapshot carrying toolPreparing.
    const caught = await ctrl.catchUpRun('run-catchup-1');
    assert.deepEqual(caught?.toolPreparing, {
      active: true,
      toolName: 'edit_file',
      targetPath: 'notes.md',
    });

    // Authoritative snapshot reporting toolPreparing: undefined at same seq clears it.
    const cleared = ctrl.reconcileRunSnapshot('run-catchup-1', {
      id: 'run-catchup-1',
      status: 'running',
      lastSeq: 3,
      text: '',
    });
    assert.equal(cleared.toolPreparing, undefined);

    // Re-hydrate via reconcileRunSnapshot, then clear on settled snapshot.
    const rehydrated = ctrl.reconcileRunSnapshot('run-catchup-1', {
      id: 'run-catchup-1',
      status: 'running',
      lastSeq: 4,
      text: '',
      toolPreparing: { active: true, toolName: 'write_file', targetPath: '02-复盘笔记.md' },
    });
    assert.deepEqual(rehydrated.toolPreparing, {
      active: true,
      toolName: 'write_file',
      targetPath: '02-复盘笔记.md',
    });
    const settled = ctrl.reconcileRunSnapshot('run-catchup-1', {
      id: 'run-catchup-1',
      status: 'succeeded',
      lastSeq: 5,
      text: 'All done.',
    });
    assert.equal(settled.toolPreparing, undefined);
  } finally {
    ctrl.dispose();
  }
});

test('P1-5: normalizeMobileChatMessage validates all shallow fields so mutating text/outboxStatus/attachments never returns a stale shallow copy', () => {
  const msg: MobileChatMessage = {
    id: 'm-1',
    seq: 1,
    role: 'assistant',
    text: 'Initial reply',
    createdAt: 1000,
    // Invalid extra field forces shallow copy on normalization.
    compaction: {
      beforeTokens: 12_000,
      afterTokens: 3_000,
      auto: true,
      extra: 'drop',
    } as unknown as MobileChatMessage['compaction'],
  };
  const first = normalizeMobileChatMessage(msg);
  assert.notEqual(first, msg, 'Normalized copy expected when compaction metadata changed');
  const second = normalizeMobileChatMessage(msg);
  assert.equal(second, first, 'Unchanged object hits WeakMap cache');

  // Mutating content/status/attachments on `msg` MUST NOT return the stale shallow copy!
  msg.text = 'Mutated reply text';
  const afterTextMut = normalizeMobileChatMessage(msg);
  assert.notEqual(afterTextMut, first);
  assert.equal(afterTextMut.text, 'Mutated reply text');

  msg.outboxStatus = 'failed';
  const afterStatusMut = normalizeMobileChatMessage(msg);
  assert.notEqual(afterStatusMut, afterTextMut);
  assert.equal(afterStatusMut.outboxStatus, 'failed');

  msg.attachments = [{ id: 'a-1', name: 'doc.pdf', kind: 'file', mimeType: 'application/pdf', bytes: 1024 }];
  const afterAttMut = normalizeMobileChatMessage(msg);
  assert.notEqual(afterAttMut, afterStatusMut);
  assert.equal(afterAttMut.attachments?.length, 1);

  // Mutating metadata field also invalidates cleanly.
  msg.compaction = { beforeTokens: 15_000, afterTokens: 2_500, auto: false };
  const afterMetaMut = normalizeMobileChatMessage(msg);
  assert.notEqual(afterMetaMut, afterAttMut);
  assert.equal(afterMetaMut.compaction?.beforeTokens, 15_000);
});

test('P1-5: WeakMap memoization on settled render projections and object signatures genuinely hits cache across streaming batches', () => {
  resetStreamProjectionCacheStats();
  const settledRows = Array.from({ length: 10 }, (_, idx) => ({
    id: `m-${idx}`,
    role: 'assistant' as const,
    text: `Here is image ![chart](https://example.com/c${idx}.png)\n${'Detailed analysis paragraph.\n'.repeat(12)}`,
    seq: idx + 1,
    attachments: [{ id: `att-${idx}`, name: `chart-${idx}.png`, mimeType: 'image/png', bytes: 2048 }],
    uiBlocks: [{ id: `ui-${idx}`, kind: 'card', title: `Summary ${idx}` }],
  }));

  let current = [...settledRows, { id: 'm-live', role: 'assistant' as const, text: 'S', seq: 11, streaming: true }];

  // Simulate 20 streaming ticks where the tail row changes and settled rows re-project + render.
  for (let tick = 1; tick <= 20; tick += 1) {
    const incoming = [
      ...settledRows.map((row) => ({
        ...row,
        attachments: row.attachments.map((a) => ({ ...a })),
        uiBlocks: row.uiBlocks.map((b) => ({ ...b })),
      })),
      { id: 'm-live', role: 'assistant' as const, text: `Streaming chunk ${tick}`, seq: 11, streaming: true },
    ];
    current = projectStreamMessages(current, incoming);
    for (let i = 0; i < settledRows.length; i += 1) {
      assert.equal(current[i], settledRows[i], 'Settled row identity stays preserved across streaming ticks');
      const meta = deriveSettledMessageRenderMeta(current[i]!);
      assert.deepEqual(meta.inlineImageUrls, [`https://example.com/c${i}.png`]);
      assert.deepEqual(meta.toolBlockIds, [`ui-${i}`]);
    }
  }

  const stats = getStreamProjectionCacheStats();
  assert.equal(stats.derivedMetaComputations, 10, 'Settled rows must only be parsed once across 20 streaming ticks');
  assert.equal(stats.derivedMetaHits, 190, 'Subsequent 19 ticks x 10 settled rows must hit WeakMap cache');
  assert.ok(
    stats.objectSignatureHits >= 19 * 20,
    'Settled attachment/uiBlock WeakMap signatures must hit across ticks',
  );
});

test('P2-10: sha256BytesChunked skips redundant trailing yield after final chunk, matches Node crypto, and downloaders call cancelOnHost on hash abort', async () => {
  assert.equal(MOBILE_SHA256_CHUNK_BYTES, 256 * 1024);

  // Single-chunk payload (<= 256 KiB) needs 0 yields.
  let smallYields = 0;
  const smallPayload = new Uint8Array([1, 2, 3, 4]);
  const smallHex = await sha256BytesChunked(smallPayload, {
    yieldChunk: async () => {
      smallYields += 1;
    },
  });
  assert.equal(smallHex, createHash('sha256').update(smallPayload).digest('hex'));
  assert.equal(smallYields, 0, 'Single-chunk payload must not perform a redundant trailing yield');

  const size = 1024 * 1024 + 123; // 1 MiB + 123 bytes -> 5 chunks -> 4 inter-chunk yields
  const payload = new Uint8Array(size);
  for (let i = 0; i < size; i += 1) payload[i] = (i * 31) & 0xff;
  const expectedHex = createHash('sha256').update(payload).digest('hex');

  const seenChunks: Array<{ offset: number; length: number }> = [];
  let yields = 0;
  const actualHex = await sha256BytesChunked(payload, {
    onChunk: (offset, length) => seenChunks.push({ offset, length }),
    yieldChunk: async () => {
      yields += 1;
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    },
  });

  assert.equal(actualHex, expectedHex);
  assert.equal(seenChunks.length, 5);
  assert.equal(yields, 4, 'Must yield strictly between chunks and skip redundant yield after final chunk');
  assert.deepEqual(
    seenChunks.map((c) => c.offset),
    [0, 262_144, 524_288, 786_432, 1_048_576],
  );
  assert.ok(seenChunks.every((c) => c.length <= MOBILE_SHA256_CHUNK_BYTES));

  // Abort during mid-stream yield
  const midAbort = new AbortController();
  let midChunks = 0;
  await assert.rejects(
    () =>
      sha256BytesChunked(payload, {
        signal: midAbort.signal,
        onChunk: () => {
          midChunks += 1;
        },
        yieldChunk: async () => {
          if (midChunks === 2) midAbort.abort();
        },
      }),
    (err: unknown) => err instanceof RemoteProtocolError && err.code === 'TRANSFER_CANCELLED',
  );
  assert.equal(midChunks, 2);

  // Abort before the final chunk (during 4th yield)
  const finalAbort = new AbortController();
  let finalChunks = 0;
  await assert.rejects(
    () =>
      sha256BytesChunked(payload, {
        signal: finalAbort.signal,
        onChunk: () => {
          finalChunks += 1;
        },
        yieldChunk: async () => {
          if (finalChunks === 4) finalAbort.abort();
        },
      }),
    (err: unknown) => err instanceof RemoteProtocolError && err.code === 'TRANSFER_CANCELLED',
  );
  assert.equal(finalChunks, 4);

  // Verify downloadArtifactChunked & downloadAttachmentChunked notify host via remote.transferCancel
  // when aborted right before/during chunked SHA-256 verification.
  const cancelledTransfers: string[] = [];
  const makeStubClient = (transferId: string, abortCtrl: AbortController): RemoteRpcClient =>
    ({
      invoke: async (method: string, params: Record<string, unknown>) => {
        if (method === 'remote.transferInit') {
          return {
            transferId,
            name: 'test.bin',
            mimeType: 'application/octet-stream',
            bytes: 8,
            sha256: createHash('sha256').update(new Uint8Array(8)).digest('hex'),
            chunkSize: 8,
            totalChunks: 1,
          };
        }
        if (method === 'remote.transferPullChunk') {
          const data = Buffer.alloc(8);
          // Abort asynchronously right as chunk hashing starts (or before hash finishes).
          queueMicrotask(() => abortCtrl.abort());
          return {
            transferId,
            index: 0,
            total: 1,
            dataB64: data.toString('base64'),
            sha256: createHash('sha256').update(data).digest('hex'),
          };
        }
        if (method === 'remote.transferCancel') {
          cancelledTransfers.push(String(params.transferId));
          return { ok: true };
        }
        throw new Error(`Unexpected RPC ${method}`);
      },
    }) as unknown as RemoteRpcClient;

  const artAbort = new AbortController();
  await assert.rejects(
    () =>
      downloadArtifactChunked(makeStubClient('xfer-art-1', artAbort), {
        runId: 'run-1',
        artifactId: 'art-1',
        signal: artAbort.signal,
      }),
    (err: unknown) => err instanceof RemoteProtocolError && err.code === 'TRANSFER_CANCELLED',
  );
  assert.ok(cancelledTransfers.includes('xfer-art-1'), 'downloadArtifactChunked must call cancelOnHost on hash abort');

  const attAbort = new AbortController();
  await assert.rejects(
    () =>
      downloadAttachmentChunked(makeStubClient('xfer-att-1', attAbort), {
        attachmentId: 'att-1',
        signal: attAbort.signal,
      }),
    (err: unknown) => err instanceof RemoteProtocolError && err.code === 'TRANSFER_CANCELLED',
  );
  assert.ok(
    cancelledTransfers.includes('xfer-att-1'),
    'downloadAttachmentChunked must call cancelOnHost on hash abort',
  );
});
