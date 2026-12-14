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

test('createModelSwitchWriteFence prevents stale snapshot refreshes and out-of-order responses from bouncing selected model', async () => {
  const mod = (await import('./modelSelection')) as Record<string, unknown>;
  assert.equal(
    typeof mod.createModelSwitchWriteFence,
    'function',
    'Expected createModelSwitchWriteFence export in modelSelection.ts',
  );
  const createFence = mod.createModelSwitchWriteFence as () => {
    beginWrite: (
      targetKey: string,
      nextSelection: Record<string, unknown> | undefined,
    ) => {
      targetKey: string;
      epoch: number;
    };
    finishWrite: (token: { targetKey: string; epoch: number }, committed: boolean) => boolean;
    getFencedSelection: (targetKey: string) => { fenced: boolean; selection: Record<string, unknown> | undefined };
    reconcileBotList: <T extends { id: string; selection?: Record<string, unknown> }>(bots: readonly T[]) => T[];
    reconcileConversations: <T extends { id: string; modelOverride?: Record<string, unknown> }>(
      botId: string,
      conversations: readonly T[],
    ) => T[];
  };

  const fence = createFence();
  const modelOld = { kind: 'direct', connectionId: 'c1', modelId: 'old-model' };
  const modelA = { kind: 'direct', connectionId: 'c1', modelId: 'model-a' };
  const modelB = { kind: 'direct', connectionId: 'c1', modelId: 'model-b' };

  // Start switch 1 -> modelA, then rapid switch 2 -> modelB while switch 1 is still in-flight.
  const tok1 = fence.beginWrite('bot:b1', modelA);
  const tok2 = fence.beginWrite('bot:b1', modelB);

  // Stale snapshot from server still carrying modelOld must NOT bounce UI back from modelB.
  const reconciledBots = fence.reconcileBotList([{ id: 'b1', selection: modelOld }]);
  assert.deepEqual(reconciledBots[0]?.selection, modelB);

  // Switch 1 resolves late -> superseded (returns false) and must NOT release fence for modelB.
  assert.equal(fence.finishWrite(tok1, true), false);
  assert.equal(fence.getFencedSelection('bot:b1').fenced, true);
  assert.deepEqual(fence.getFencedSelection('bot:b1').selection, modelB);

  // Switch 2 resolves -> latest (returns true) and releases in-flight fence.
  assert.equal(fence.finishWrite(tok2, true), true);
  assert.equal(fence.getFencedSelection('bot:b1').fenced, false);

  // Same fencing works for session-scoped overrides.
  const sessTok = fence.beginWrite('session:b1:s1', modelA);
  const reconciledConvs = fence.reconcileConversations('b1', [{ id: 's1', modelOverride: modelOld }]);
  assert.deepEqual(reconciledConvs[0]?.modelOverride, modelA);
  assert.equal(fence.finishWrite(sessTok, false), true);
  assert.equal(fence.getFencedSelection('session:b1:s1').fenced, false);
});
