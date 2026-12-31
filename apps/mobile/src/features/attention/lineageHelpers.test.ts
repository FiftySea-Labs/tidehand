import assert from 'node:assert/strict';
import test from 'node:test';
import type { MobileAttentionItem } from './attentionStore';
import {
  formatMobileAttentionExpiry,
  filterInlineBotAttentions,
  resolveMobileBotActiveStreamState,
} from './lineageHelpers';

function makeAttention(
  id: string,
  runId: string,
  details: Record<string, unknown>,
  status = 'pending',
): MobileAttentionItem {
  return {
    id,
    version: 1,
    runId,
    kind: 'approval',
    status,
    details,
    createdAt: 1_700_000_000_000,
  };
}

test('filterInlineBotAttentions isolates Session 1 vs Session 2 on the same BOT and preserves direct + delegated matches', () => {
  const sess1Direct = makeAttention('att-s1-direct', 'run-s1', {
    botId: 'bot-a',
    sessionId: 'sess-1',
  });
  const sess1Untagged = makeAttention('att-s1-untagged', 'run-s1-untagged', {
    botId: 'bot-a',
  });
  const sess1Delegated = makeAttention('att-s1-delegated', 'run-child-1', {
    botId: 'bot-a',
    parentRunId: 'run-s1',
    rootRunId: 'run-s1',
    rootBotId: 'bot-a',
    rootSessionId: 'sess-1',
  });
  const sess2Direct = makeAttention('att-s2-direct', 'run-s2', {
    botId: 'bot-a',
    sessionId: 'sess-2',
  });
  const settledAtt = makeAttention('att-s2-done', 'run-s2-done', { botId: 'bot-a', sessionId: 'sess-2' }, 'approved');

  const all = [sess1Direct, sess1Untagged, sess1Delegated, sess2Direct, settledAtt];

  // Viewing Session 2 of BOT A must NEVER receive Session 1 direct, untagged, or delegated attentions.
  const inSess2 = filterInlineBotAttentions({
    attentions: all,
    botId: 'bot-a',
    sessionId: 'sess-2',
    messages: [{ runId: 'run-s2' }],
  });
  assert.deepEqual(
    inSess2.map((a) => a.id),
    ['att-s2-direct'],
  );

  // Viewing Session 1 before messages hydrate still matches Session 1 direct and Session 1 delegated via sessionId/rootSessionId.
  const inSess1Cold = filterInlineBotAttentions({
    attentions: all,
    botId: 'bot-a',
    sessionId: 'sess-1',
    messages: [],
  });
  assert.deepEqual(
    inSess1Cold.map((a) => a.id),
    ['att-s1-direct', 'att-s1-delegated'],
  );

  // Viewing Session 1 with hydrated message runId also matches untagged direct attention via knownRunIds.
  const inSess1Hydrated = filterInlineBotAttentions({
    attentions: all,
    botId: 'bot-a',
    sessionId: 'sess-1',
    messages: [{ runId: 'run-s1-untagged' }],
  });
  assert.deepEqual(
    inSess1Hydrated.map((a) => a.id),
    ['att-s1-direct', 'att-s1-untagged', 'att-s1-delegated'],
  );

  // Delegated attention with only ancestorRunIds (no parentRunId/rootRunId) must not bleed via details.botId.
  const ancestorOnlyDelegated = makeAttention('att-s1-ancestor-only', 'run-child-2', {
    botId: 'bot-a',
    sessionId: 'sess-2',
    ancestorRunIds: ['run-other-root'],
  });
  assert.deepEqual(
    filterInlineBotAttentions({
      attentions: [ancestorOnlyDelegated],
      botId: 'bot-a',
      sessionId: 'sess-2',
      messages: [{ runId: 'run-s2' }],
    }),
    [],
  );

  // Whitespace-only parentRunId does not falsely suppress a matching direct attention for this session.
  const whitespaceParentDirect = makeAttention('att-s2-ws-parent', 'run-s2-ws', {
    botId: 'bot-a',
    sessionId: 'sess-2',
    parentRunId: '   ',
  });
  assert.deepEqual(
    filterInlineBotAttentions({
      attentions: [whitespaceParentDirect],
      botId: 'bot-a',
      sessionId: 'sess-2',
      messages: [],
    }).map((a) => a.id),
    ['att-s2-ws-parent'],
  );
});

test('resolveMobileBotActiveStreamState keeps hasActionableWaiting false for read-only delegated approvals', () => {
  const readonlyAtt: MobileAttentionItem = {
    ...makeAttention('att-ro-1', 'run-ro-1', { botId: 'bot-a', sessionId: 'sess-1' }),
    delegatedToOwner: true,
    approvalViewMode: 'readonly_waiting',
  };
  const stateReadonly = resolveMobileBotActiveStreamState({
    streamStatus: 'waiting_approval',
    inlineAttentions: [readonlyAtt],
  });
  assert.equal(stateReadonly.isStreaming, true);
  assert.equal(stateReadonly.isWaiting, true);
  assert.equal(stateReadonly.hasActionableWaiting, false);

  const actionableAtt = makeAttention('att-act-1', 'run-act-1', { botId: 'bot-a', sessionId: 'sess-1' });
  const stateActionable = resolveMobileBotActiveStreamState({
    streamStatus: 'waiting_approval',
    inlineAttentions: [actionableAtt],
  });
  assert.equal(stateActionable.hasActionableWaiting, true);
});

test('approval deadlines show the local cutoff without rounding to a later hour', () => {
  const deadline = new Date(2026, 11, 31, 23, 7).getTime();
  assert.equal(
    formatMobileAttentionExpiry(deadline, (_, p) => String(p?.time)),
    '23:07',
  );
  assert.equal(
    formatMobileAttentionExpiry(undefined, () => 'unexpected'),
    '',
  );
});
