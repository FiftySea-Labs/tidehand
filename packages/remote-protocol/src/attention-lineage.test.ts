import assert from 'node:assert/strict';
import test from 'node:test';
import {
  attentionMatchesScopedRuns,
  formatDelegationChainLabel,
  isDelegatedAttention,
  resolveAttentionExecutor,
} from './attention-lineage';

test('attentionMatchesScopedRuns matches direct, 2-level child Flow, and 3-level grandchild BOT approvals without cross-session leakage', () => {
  const childFlowAttention = {
    runId: 'run-flow-1',
    details: {
      executor: { kind: 'flow', id: 'flow-1' },
      flowId: 'flow-1',
      executorPermissionPolicy: 'workspace_auto',
      parentRunId: 'run-root-1',
      rootRunId: 'run-root-1',
      ancestorRunIds: ['run-root-1'],
      rootBotId: 'bot-root',
      rootSessionId: 'sess-a',
      delegationChain: [
        { kind: 'bot', id: 'bot-root', name: 'Root Bot', runId: 'run-root-1' },
        { kind: 'flow', id: 'flow-1', name: 'Daily Sync Flow', runId: 'run-flow-1' },
      ],
    },
  };

  const grandchildBotAttention = {
    runId: 'run-child-bot-1',
    details: {
      executor: { kind: 'bot', id: 'bot-worker' },
      botId: 'bot-worker',
      executorPermissionPolicy: 'trusted',
      parentRunId: 'run-flow-1',
      rootRunId: 'run-root-1',
      ancestorRunIds: ['run-flow-1', 'run-root-1'],
      rootBotId: 'bot-root',
      rootSessionId: 'sess-a',
      delegationChain: [
        { kind: 'bot', id: 'bot-root', name: 'Root Bot', runId: 'run-root-1' },
        { kind: 'flow', id: 'flow-1', name: 'Daily Sync Flow', runId: 'run-flow-1' },
        { kind: 'bot', id: 'bot-worker', name: 'Reader Bot', runId: 'run-child-bot-1' },
      ],
    },
  };

  // Root BOT session A matches both child Flow and grandchild BOT approvals.
  assert.equal(
    attentionMatchesScopedRuns(childFlowAttention, ['run-root-1'], { botId: 'bot-root', sessionId: 'sess-a' }),
    true,
  );
  assert.equal(
    attentionMatchesScopedRuns(grandchildBotAttention, ['run-root-1'], { botId: 'bot-root', sessionId: 'sess-a' }),
    true,
  );

  // Flow view matches its own run directly and bubbles its grandchild BOT approval.
  assert.equal(attentionMatchesScopedRuns(childFlowAttention, ['run-flow-1'], { flowId: 'flow-1' }), true);
  assert.equal(attentionMatchesScopedRuns(grandchildBotAttention, ['run-flow-1'], { flowId: 'flow-1' }), true);

  // Sibling session B of the same root BOT MUST NOT match session A's bubbled approvals.
  assert.equal(
    attentionMatchesScopedRuns(childFlowAttention, ['run-root-b'], { botId: 'bot-root', sessionId: 'sess-b' }),
    false,
  );
  assert.equal(
    attentionMatchesScopedRuns(grandchildBotAttention, ['run-root-b'], { botId: 'bot-root', sessionId: 'sess-b' }),
    false,
  );

  // Fallback scope works when remote/mobile client has not yet hydrated root run IDs.
  assert.equal(
    attentionMatchesScopedRuns(grandchildBotAttention, [], { botId: 'bot-root', sessionId: 'sess-a' }),
    true,
  );

  // Delegated flags & breadcrumb labels adapt to viewer's level in the chain.
  assert.equal(isDelegatedAttention(childFlowAttention, ['run-root-1']), true);
  assert.equal(isDelegatedAttention(childFlowAttention, ['run-flow-1']), false);
  assert.equal(
    formatDelegationChainLabel(childFlowAttention, { omitThroughRunIds: ['run-root-1'] }),
    'Daily Sync Flow',
  );
  assert.equal(
    formatDelegationChainLabel(grandchildBotAttention, { omitThroughRunIds: ['run-root-1'] }),
    'Daily Sync Flow → Reader Bot',
  );
  assert.equal(formatDelegationChainLabel(grandchildBotAttention, { omitThroughRunIds: ['run-flow-1'] }), 'Reader Bot');

  // Executor resolution always identifies the true owning entity (never conflates with parent).
  assert.deepEqual(resolveAttentionExecutor(childFlowAttention), {
    kind: 'flow',
    id: 'flow-1',
    permissionPolicy: 'workspace_auto',
  });
  assert.deepEqual(resolveAttentionExecutor(grandchildBotAttention), {
    kind: 'bot',
    id: 'bot-worker',
    permissionPolicy: 'trusted',
  });
});
