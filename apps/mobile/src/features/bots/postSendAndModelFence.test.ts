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

test('createPostSendClearGuard suppresses CJK dictation/Pinyin tail flushes while preserving 1-char follow-ups', async () => {
  const { createPostSendClearGuard, isLikelyPostSendEcho } = await import('./postSendClearGuard');
  let nowMs = 20_000;
  const guard = createPostSendClearGuard({ windowMs: 600, now: () => nowMs });

  // Exact incident pattern: "帮我看看最新" sent, then "帮我看看最新的新闻" flushes 145ms later.
  guard.arm('帮我看看最新');
  nowMs = 20_145;
  assert.equal(guard.shouldSuppressChange('帮我看看最新的新闻'), true);
  // Longer multi-char dictation tail within window is also suppressed.
  nowMs = 20_260;
  assert.equal(guard.shouldSuppressChange('帮我看看最新的新闻报道和解读'), true);

  // Trailing unconfirmed ASCII Pinyin marked text committed on Send (including iOS spaced syllables).
  assert.equal(isLikelyPostSendEcho('帮我看看zuixin', '帮我看看最新'), true);
  assert.equal(isLikelyPostSendEcho('帮我看看 zui xin', '帮我看看最新'), true);
  assert.equal(isLikelyPostSendEcho('帮我看看zui xin', '帮我看看最新'), true);
  assert.equal(isLikelyPostSendEcho('帮我看看最新 de xin wen', '帮我看看最新的新闻'), true);
  assert.equal(isLikelyPostSendEcho('帮我看看zuixin', '完全不同的新问题'), false);
  assert.equal(isLikelyPostSendEcho('帮我看看 zui xin', '完全不同的新问题'), false);

  // 1-character message safety: "好" followed immediately by "好的，谢谢" must NOT be suppressed.
  nowMs = 22_000;
  guard.arm('好');
  nowMs = 22_120;
  assert.equal(guard.shouldSuppressChange('好的，谢谢'), false);
});

test('createSendSubmissionGate blocks re-entrancy, 145ms bounce, and post-send echoes while allowing rollback retry', async () => {
  const { createSendSubmissionGate } = await import('./postSendClearGuard');
  let nowMs = 30_000;
  const gate = createSendSubmissionGate({ cooldownMs: 350, echoWindowMs: 1200, now: () => nowMs });

  // 1. Synchronous commit lock blocks same-frame re-entrancy.
  assert.equal(gate.beginCommit(), true);
  assert.equal(gate.beginCommit(), false);

  // Commit first send ("帮我看看最新").
  const first = gate.commitPayload({ text: '帮我看看最新' });
  assert.equal(first.allowed, true);
  gate.finishCommit();

  // 2. 145ms later: blocked by anti-bounce cooldown regardless of content.
  nowMs = 30_145;
  assert.equal(gate.beginCommit(), true);
  const secondBounce = gate.commitPayload({ text: '帮我看看最新的新闻' });
  assert.deepEqual(secondBounce, { allowed: false, reason: 'cooldown' });
  gate.finishCommit();

  // 3. 500ms later (past 350ms cooldown, inside 1200ms echo window): echoed prefix extension still blocked.
  nowMs = 30_500;
  assert.equal(gate.beginCommit(), true);
  const lateEcho = gate.commitPayload({ text: '帮我看看最新的新闻' });
  assert.deepEqual(lateEcho, { allowed: false, reason: 'echo' });
  gate.finishCommit();

  // 4. Genuine distinct message after 350ms passes cleanly (e.g. intentional steer/queue).
  nowMs = 30_550;
  assert.equal(gate.beginCommit(), true);
  const distinct = gate.commitPayload({ text: '顺便查下今天的天气' });
  assert.equal(distinct.allowed, true);
  gate.finishCommit();

  // 5. Failed send rollback clears cooldown immediately and returns true only for the latest token.
  if (distinct.allowed) {
    assert.equal(gate.rollback(first.allowed ? first.token : -1), false);
    assert.equal(gate.rollback(distinct.token), true);
  }
  assert.equal(gate.beginCommit(), true);
  const retried = gate.commitPayload({ text: '顺便查下今天的天气' });
  assert.equal(retried.allowed, true);
  gate.finishCommit();

  // Stale rollback from an earlier token must NOT clear cooldown for the newer committed send.
  if (distinct.allowed) {
    assert.equal(gate.rollback(distinct.token), false);
  }
  nowMs = 30_650;
  assert.equal(gate.beginCommit(), true);
  assert.deepEqual(gate.commitPayload({ text: '紧随其后' }), { allowed: false, reason: 'cooldown' });
  gate.finishCommit();

  // 6. Extras (attachment/location) after 350ms cooldown bypass text-echo rejection.
  nowMs = 31_000;
  assert.equal(gate.beginCommit(), true);
  const withAttachment = gate.commitPayload({ text: '顺便查下今天的天气', hasPayloadExtras: true });
  assert.equal(withAttachment.allowed, true);
  gate.finishCommit();

  // 7. Reset clears cooldown on session/BOT switch.
  gate.reset();
  assert.equal(gate.beginCommit(), true);
  const afterSwitch = gate.commitPayload({ text: '顺便查下今天的天气' });
  assert.equal(afterSwitch.allowed, true);
  gate.finishCommit();
});
