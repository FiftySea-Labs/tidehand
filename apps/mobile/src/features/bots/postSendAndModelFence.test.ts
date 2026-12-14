import assert from 'node:assert/strict';
import test from 'node:test';

test('createPostSendClearGuard suppresses late iOS autocorrect echoes within 400ms while permitting new user input', async () => {
  const { createPostSendClearGuard } = await import('./postSendClearGuard');
  let nowMs = 5_000;
  const guard = createPostSendClearGuard({ windowMs: 400, now: () => nowMs });

  // Arm guard when user sends "Hello wrld" and draft clears to "".
  guard.arm('Hello wrld');

  // Empty clear confirmation passes through.
  assert.equal(guard.shouldSuppressChange(''), false);

  // Late iOS autocorrect echoes the just-sent text (or corrected last word) 120ms later -> MUST suppress!
  nowMs = 5_120;
  assert.equal(guard.shouldSuppressChange('Hello world'), true);
  assert.equal(guard.shouldSuppressChange('Hello wrld '), true);

  // Genuine new user typing disarms guard and passes through immediately.
  nowMs = 5_200;
  assert.equal(guard.shouldSuppressChange('Next question'), false);
  // Once disarmed, subsequent changes pass through.
  assert.equal(guard.shouldSuppressChange('Hello wrld'), false);

  // Re-arm and verify expiry after 400ms window.
  nowMs = 6_000;
  guard.arm('Ping');
  nowMs = 6_450;
  assert.equal(guard.shouldSuppressChange('Ping'), false);
});

test('applySendCommitToClearGuard arms only on explicit sendCommitSeq transitions and disarms on rollback', async () => {
  const { applySendCommitToClearGuard, createPostSendClearGuard } = await import('./postSendClearGuard');
  let nowMs = 10_000;
  const guard = createPostSendClearGuard({ windowMs: 400, now: () => nowMs });
  let clearCalls = 0;
  let lastSeq = 0;

  // Backspacing a draft to "" without a sendCommitSeq bump must never arm or clear native input.
  lastSeq = applySendCommitToClearGuard({
    platformOs: 'ios',
    sendCommitSeq: 0,
    lastHandledSeq: lastSeq,
    sentText: 'a',
    guard,
    clearNativeInput: () => {
      clearCalls += 1;
    },
  });
  assert.equal(lastSeq, 0);
  assert.equal(clearCalls, 0);
  assert.equal(guard.shouldSuppressChange('a'), false);

  // Committed send bumps sendCommitSeq -> arms guard and clears native input exactly once.
  lastSeq = applySendCommitToClearGuard({
    platformOs: 'ios',
    sendCommitSeq: 1,
    lastHandledSeq: lastSeq,
    sentText: 'Hello wrld',
    guard,
    clearNativeInput: () => {
      clearCalls += 1;
    },
  });
  assert.equal(lastSeq, 1);
  assert.equal(clearCalls, 1);
  nowMs += 80;
  assert.equal(guard.shouldSuppressChange('Hello world'), true);

  // Re-rendering with the same sendCommitSeq is an idempotent no-op.
  lastSeq = applySendCommitToClearGuard({
    platformOs: 'ios',
    sendCommitSeq: 1,
    lastHandledSeq: lastSeq,
    sentText: 'Hello wrld',
    guard,
    clearNativeInput: () => {
      clearCalls += 1;
    },
  });
  assert.equal(clearCalls, 1);

  // Failed send rollback bumps seq with empty sentText -> disarms guard without clearing restored draft.
  lastSeq = applySendCommitToClearGuard({
    platformOs: 'ios',
    sendCommitSeq: 2,
    lastHandledSeq: lastSeq,
    sentText: '',
    guard,
    clearNativeInput: () => {
      clearCalls += 1;
    },
  });
  assert.equal(lastSeq, 2);
  assert.equal(clearCalls, 1);
  assert.equal(guard.shouldSuppressChange('Hello world'), false);
});

test('createModelSwitchWriteFence isolates hosts, cleans up on clearHost, and prevents stale snapshot bounces', async () => {
  const { createModelSwitchWriteFence } = await import('./modelSelection');
  const fence = createModelSwitchWriteFence();
  const modelOld = { kind: 'direct', connectionId: 'c1', modelId: 'old-model' };
  const modelA = { kind: 'direct', connectionId: 'c1', modelId: 'model-a' };
  const modelB = { kind: 'direct', connectionId: 'c1', modelId: 'model-b' };

  // Start switch 1 -> modelA, then rapid switch 2 -> modelB on host-a while switch 1 is still in-flight.
  const tok1 = fence.beginWrite('bot:b1', modelA, 'host-a');
  const tok2 = fence.beginWrite('bot:b1', modelB, 'host-a');

  // Stale snapshot on host-a carrying modelOld must NOT bounce UI back from modelB.
  const reconciledHostA = fence.reconcileBotList([{ id: 'b1', selection: modelOld }], 'host-a');
  assert.deepEqual(reconciledHostA[0]?.selection, modelB);

  // Same botId on host-b MUST be completely isolated from host-a's in-flight write fence.
  const reconciledHostB = fence.reconcileBotList([{ id: 'b1', selection: modelOld }], 'host-b');
  assert.deepEqual(reconciledHostB[0]?.selection, modelOld);

  // Switch 1 resolves late -> superseded (returns false) and must NOT release fence for modelB.
  assert.equal(fence.finishWrite(tok1, true), false);
  assert.equal(fence.getFencedSelection('bot:b1', 'host-a').fenced, true);
  assert.deepEqual(fence.getFencedSelection('bot:b1', 'host-a').selection, modelB);

  // Switch 2 resolves -> latest (returns true) and releases in-flight fence.
  assert.equal(fence.finishWrite(tok2, true), true);
  assert.equal(fence.getFencedSelection('bot:b1', 'host-a').fenced, false);

  // Host switch cleanup via clearHost invalidates host-a without disturbing host-b.
  const tokA = fence.beginWrite('bot:b1', modelA, 'host-a');
  const tokB = fence.beginWrite('session:b1:s1', modelB, 'host-b');
  fence.clearHost('host-a');
  assert.equal(fence.getFencedSelection('bot:b1', 'host-a').fenced, false);
  assert.equal(fence.finishWrite(tokA, true), false);
  assert.equal(fence.getFencedSelection('session:b1:s1', 'host-b').fenced, true);
  const reconciledConvsB = fence.reconcileConversations('b1', [{ id: 's1', modelOverride: modelOld }], 'host-b');
  assert.deepEqual(reconciledConvsB[0]?.modelOverride, modelB);
  assert.equal(fence.finishWrite(tokB, false), true);
  assert.equal(fence.getFencedSelection('session:b1:s1', 'host-b').fenced, false);
});
