import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import type { TrackedDraftMention, TrayContextRef } from '@tidehand/composer-kit';
import { RemoteProtocolError, type RemoteRpcClient } from '@tidehand/remote-protocol';
import { resolveBotAttentionUpgradeTargetId } from './features/attention/trustUpgradeEligibility';
import { normalizeActiveBotRuns } from './features/bots/botChatStore';
import { downloadArtifactChunked, downloadAttachmentChunked } from './features/files/diffAndFilesStore';
import {
  requireOnlineHandle,
  sendGroupMessageWithRollback,
  type GroupSendRollbackSnapshot,
} from './features/groups/groupSendHelper';
import {
  MOBILE_DIRECT_BULK_WINDOW_SIZE,
  MOBILE_RELAY_BULK_WINDOW_SIZE,
  resolveMobileTransferConcurrency,
  uploadAttachmentChunked,
} from './features/media/transferClient';

test('R6-15: Mobile group chat throws HOST_OFFLINE when offline and cleanly rolls back unsent draft, mentions, tray refs, and reply quote', async () => {
  // 1. Offline guard throws explicit HOST_OFFLINE instead of silent no-op (used by sendGroupMessage & startFlow)
  assert.throws(
    () => requireOnlineHandle(null),
    (err: unknown) => err instanceof RemoteProtocolError && err.code === 'HOST_OFFLINE',
  );
  assert.equal(requireOnlineHandle({ ok: true }).ok, true);

  // 2. Failed offline/RPC group send restores full composer snapshot and surfaces error
  let draft = 'Hello @Reviewer check this';
  let mentions: TrackedDraftMention[] = [
    { kind: 'bot', id: 'bot-2', label: 'Reviewer', displayText: '@Reviewer', start: 6, end: 15 },
  ];
  let trayRefs: TrayContextRef[] = [{ kind: 'file', id: 'README.md', label: 'README.md' }];
  let replyTo: { id: string; text: string } | null = { id: 'msg-1', text: 'Original' };
  const surfacedErrors: unknown[] = [];

  const snapshot: GroupSendRollbackSnapshot<{ id: string; text: string }> = {
    draft,
    trackedMentions: [...mentions],
    trayContextRefs: [...trayRefs],
    replyTo,
  };

  const ok = await sendGroupMessageWithRollback({
    snapshot,
    clearComposer: () => {
      draft = '';
      mentions = [];
      trayRefs = [];
      replyTo = null;
    },
    getCurrentDraft: () => draft,
    restoreComposer: (snap) => {
      draft = snap.draft;
      mentions = snap.trackedMentions;
      trayRefs = snap.trayContextRefs;
      replyTo = snap.replyTo;
    },
    dispatch: async () => {
      throw new RemoteProtocolError('HOST_OFFLINE');
    },
    onError: (err) => surfacedErrors.push(err),
  });

  assert.equal(ok, false);
  assert.equal(draft, 'Hello @Reviewer check this');
  assert.equal(mentions.length, 1);
  assert.equal(trayRefs.length, 1);
  assert.deepEqual(replyTo, { id: 'msg-1', text: 'Original' });
  assert.equal(surfacedErrors.length, 1);
  assert.ok(surfacedErrors[0] instanceof RemoteProtocolError && surfacedErrors[0].code === 'HOST_OFFLINE');

  // 3. Does not clobber a new draft typed by the user while the failed send was in flight
  let liveDraft = 'First draft';
  const ok2 = await sendGroupMessageWithRollback({
    snapshot: { draft: liveDraft, trackedMentions: [], trayContextRefs: [], replyTo: null },
    clearComposer: () => {
      liveDraft = '';
    },
    getCurrentDraft: () => liveDraft,
    restoreComposer: (snap) => {
      liveDraft = snap.draft;
    },
    dispatch: async () => {
      liveDraft = 'User typed something new';
      throw new Error('NETWORK_TIMEOUT');
    },
    onError: () => {},
  });
  assert.equal(ok2, false);
  assert.equal(liveDraft, 'User typed something new');

  // 4. Does not restore old draft into a newly switched session
  let currentSessionId = 'sess-A';
  let switchedDraft = 'Session A draft';
  let switchedRestored = false;
  await sendGroupMessageWithRollback({
    snapshot: { draft: switchedDraft, trackedMentions: [], trayContextRefs: [], replyTo: null },
    sessionIdAtSend: 'sess-A',
    getCurrentSessionId: () => currentSessionId,
    clearComposer: () => {
      switchedDraft = '';
    },
    getCurrentDraft: () => switchedDraft,
    getCurrentTrayRefCount: () => 0,
    restoreComposer: () => {
      switchedRestored = true;
    },
    dispatch: async () => {
      currentSessionId = 'sess-B';
      throw new RemoteProtocolError('HOST_OFFLINE');
    },
    onError: () => {},
  });
  assert.equal(switchedRestored, false);
  assert.equal(switchedDraft, '');

  // 5. Does not clobber newer tray context refs added while send was in flight
  let trayCount = 0;
  let trayRestored = false;
  await sendGroupMessageWithRollback({
    snapshot: { draft: 'Old draft', trackedMentions: [], trayContextRefs: [], replyTo: null },
    sessionIdAtSend: 'sess-A',
    getCurrentSessionId: () => 'sess-A',
    clearComposer: () => {
      trayCount = 0;
    },
    getCurrentDraft: () => '',
    getCurrentTrayRefCount: () => trayCount,
    restoreComposer: () => {
      trayRestored = true;
    },
    dispatch: async () => {
      trayCount = 1;
      throw new Error('RPC_TIMEOUT');
    },
    onError: () => {},
  });
  assert.equal(trayRestored, false);

  // 6. normalizeActiveBotRuns preserves restorePaused & queuedText from projected summaries
  const hydrated = normalizeActiveBotRuns([
    {
      id: 'run-paused-mob',
      status: 'queued',
      restorePaused: true,
      lastSeq: 1,
      text: '',
      request: {
        target: { sessionId: 'sess-mob-1' },
        input: { text: 'Paused mobile turn' },
      },
    },
  ]);
  assert.equal(hydrated.length, 1);
  assert.equal(hydrated[0]!.restorePaused, true);
  assert.equal(hydrated[0]!.queuedText, 'Paused mobile turn');
});

test('R6-25: Mobile transfer client caps concurrency at 4 on direct LAN/overlay and 2 on Relay', async () => {
  assert.equal(resolveMobileTransferConcurrency('lan'), MOBILE_DIRECT_BULK_WINDOW_SIZE);
  assert.equal(resolveMobileTransferConcurrency('overlay'), MOBILE_DIRECT_BULK_WINDOW_SIZE);
  assert.equal(resolveMobileTransferConcurrency('relay'), MOBILE_RELAY_BULK_WINDOW_SIZE);
  assert.equal(MOBILE_DIRECT_BULK_WINDOW_SIZE, 4);
  assert.equal(MOBILE_RELAY_BULK_WINDOW_SIZE, 2);

  const measureUploadPeak = async (transport: 'lan' | 'relay') => {
    let active = 0;
    let peak = 0;
    const payload = new Uint8Array(6 * 1024).fill(9);
    const rpc = {
      invoke: async (action: string) => {
        if (action === 'remote.transferInit') {
          return { transferId: 'mob-up-1', chunkSize: 1024, totalChunks: 6, resumeFromIndex: 0 };
        }
        return {
          id: 'att-1',
          name: 'photo.jpg',
          mimeType: 'image/jpeg',
          bytes: payload.byteLength,
          kind: 'image',
          sha256: 'abc',
        };
      },
      sendBulkChunk: (chunk: { index: number }, onAck: (ack: { receivedIndex: number; ok: boolean }) => void) => {
        active += 1;
        peak = Math.max(peak, active);
        setTimeout(() => {
          active -= 1;
          onAck({ receivedIndex: chunk.index, ok: true });
        }, 15);
      },
      clearBulkListener: () => {},
    } as unknown as RemoteRpcClient;

    await uploadAttachmentChunked(rpc, {
      owner: { kind: 'bot', id: 'bot-1' },
      name: 'photo.jpg',
      mimeType: 'image/jpeg',
      bytes: payload,
      chunkSize: 1024,
      transport,
    });
    return peak;
  };

  assert.equal(await measureUploadPeak('lan'), 4);
  assert.equal(await measureUploadPeak('relay'), 2);

  const measureDownloadPeak = async (kind: 'artifact' | 'attachment', transport: 'lan' | 'relay') => {
    let active = 0;
    let peak = 0;
    const chunkBuf = Buffer.from('mobile-chunk');
    const chunkSha = createHash('sha256').update(chunkBuf).digest('hex');
    const totalChunks = 6;
    const fullBuf = Buffer.concat(Array.from({ length: totalChunks }, () => chunkBuf));
    const fullSha = createHash('sha256').update(fullBuf).digest('hex');

    const rpc = {
      invoke: async (action: string, input: Record<string, unknown>) => {
        if (action === 'remote.transferInit') {
          return {
            transferId: 'mob-dl-1',
            name: 'file.bin',
            mimeType: 'application/octet-stream',
            bytes: fullBuf.byteLength,
            sha256: fullSha,
            chunkSize: chunkBuf.byteLength,
            totalChunks,
          };
        }
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 15));
        active -= 1;
        return {
          transferId: 'mob-dl-1',
          index: input.index,
          total: totalChunks,
          dataB64: chunkBuf.toString('base64'),
          sha256: chunkSha,
        };
      },
    } as unknown as RemoteRpcClient;

    if (kind === 'artifact') {
      await downloadArtifactChunked(rpc, { runId: 'r1', artifactId: 'a1', transport });
    } else {
      await downloadAttachmentChunked(rpc, { attachmentId: 'att-1', transport });
    }
    return peak;
  };

  assert.equal(await measureDownloadPeak('artifact', 'lan'), 4);
  assert.equal(await measureDownloadPeak('artifact', 'relay'), 2);
  assert.equal(await measureDownloadPeak('attachment', 'relay'), 2);
});

test('R6-27: Mobile BotChatStreamView supports delegated child BOT trust upgrade parity without elevating Flow targets', () => {
  // Direct approval resolves to outer BOT
  assert.equal(
    resolveBotAttentionUpgradeTargetId({ executor: { kind: 'bot', id: 'bot-outer' } }, 'bot-outer'),
    'bot-outer',
  );
  assert.equal(resolveBotAttentionUpgradeTargetId({}, 'bot-outer'), 'bot-outer');

  // Delegated child BOT resolves to the child BOT ID (NOT outer BOT)
  assert.equal(
    resolveBotAttentionUpgradeTargetId({ executor: { kind: 'bot', id: 'bot-child' } }, 'bot-outer'),
    'bot-child',
  );
  assert.equal(resolveBotAttentionUpgradeTargetId({ botId: 'bot-child' }, 'bot-outer'), 'bot-child');

  // Delegated Flow approval is excluded from BOT trust upgrade
  assert.equal(
    resolveBotAttentionUpgradeTargetId({ executor: { kind: 'flow', id: 'flow-1' } }, 'bot-outer'),
    undefined,
  );
  assert.equal(resolveBotAttentionUpgradeTargetId({ flowId: 'flow-1' }, 'bot-outer'), undefined);
});
