import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  compareEntityAttention,
  deriveEntityAttentionMap,
  resolveInboxItemKindLabelKey,
  stripMarkdownPreview,
  type UnifiedInboxItem,
  type UnifiedInboxSnapshot,
} from './index';

function makeInboxItem(
  overrides: Partial<UnifiedInboxItem> & Pick<UnifiedInboxItem, 'id' | 'kind' | 'group'>,
): UnifiedInboxItem {
  return {
    ref: overrides.id,
    createdAt: 1_000,
    updatedAt: 1_000,
    fingerprint: `fp:${overrides.id}`,
    availability: 'all',
    blocking: overrides.group === 'decide',
    batchActions: overrides.group === 'fix' ? ['dismiss'] : [],
    entity: { kind: 'bot', id: 'bot-1', name: 'Harbor' },
    title: 'Action needed',
    summary: 'Action needed',
    payload: {},
    ...overrides,
  };
}

function makeSnapshot(items: UnifiedInboxItem[]): UnifiedInboxSnapshot {
  const decide = items.filter((i) => i.group === 'decide').length;
  const fix = items.filter((i) => i.group === 'fix').length;
  const suggest = items.filter((i) => i.group === 'suggest').length;
  return {
    schemaVersion: 1,
    revision: 1,
    generatedAt: 5_000,
    counts: { decide, fix, suggest, actionable: decide + fix, totalPending: decide + fix + suggest, unread: 0 },
    items,
    unreadConversations: [],
    resolved: [],
  };
}

describe('deriveEntityAttentionMap', () => {
  it('separates decide (waiting) from fix (error) and excludes suggest/system items', () => {
    const snap = makeSnapshot([
      makeInboxItem({
        id: 'failed_bot_turn:s1',
        kind: 'failed_bot_turn',
        group: 'fix',
        entity: { kind: 'bot', id: 'bot-err', name: 'ErrBot', sessionId: 's1', runId: 'r1' },
        title: 'Rate limit exceeded',
      }),
      makeInboxItem({
        id: 'attention_approval:a1',
        kind: 'attention_approval',
        group: 'decide',
        entity: { kind: 'bot', id: 'bot-wait', name: 'WaitBot', sessionId: 's2', runId: 'r2' },
        title: 'Run shell command · git push',
      }),
      makeInboxItem({
        id: 'memory_candidate:m1',
        kind: 'memory_candidate',
        group: 'suggest',
        entity: { kind: 'bot', id: 'bot-sug', name: 'SugBot' },
      }),
      makeInboxItem({
        id: 'model_auth_issue:c1',
        kind: 'model_auth_issue',
        group: 'fix',
        entity: { kind: 'system', id: 'model:c1', name: 'OpenAI' },
      }),
    ]);

    const map = deriveEntityAttentionMap({ inbox: snap, nowMs: 10_000 });
    assert.equal(map.size, 2);

    const err = map.get('bot:bot-err');
    assert.equal(err?.tier, 'fix');
    assert.equal(err?.chipKind, 'failed');
    assert.equal(err?.decideCount, 0);
    assert.equal(err?.fixCount, 1);
    assert.equal(err?.dismissItemId, 'failed_bot_turn:s1');

    const wait = map.get('bot:bot-wait');
    assert.equal(wait?.tier, 'decide');
    assert.equal(wait?.chipKind, 'approval');
    assert.equal(wait?.decideCount, 1);
    assert.equal(wait?.fixCount, 0);
    assert.equal(wait?.sessionId, 's2');
  });

  it('aggregates multiple items on the same entity with decide outranking fix', () => {
    const snap = makeSnapshot([
      makeInboxItem({
        id: 'failed_flow_run:f1',
        kind: 'failed_flow_run',
        group: 'fix',
        entity: { kind: 'flow', id: 'f1', name: 'Daily', runId: 'run-fail' },
        payload: { browserAuthRequired: { domain: 'github.com' } },
        title: 'github.com requires sign-in',
        updatedAt: 9_000,
      }),
      makeInboxItem({
        id: 'attention_input:a2',
        kind: 'attention_input',
        group: 'decide',
        entity: { kind: 'flow', id: 'f1', name: 'Daily', runId: 'run-wait' },
        title: 'Provide release tag',
        createdAt: 2_000,
      }),
    ]);

    const map = deriveEntityAttentionMap({ inbox: snap, nowMs: 10_000 });
    const entry = map.get('flow:f1');
    assert.ok(entry);
    assert.equal(entry.tier, 'decide');
    assert.equal(entry.chipKind, 'input');
    assert.equal(entry.count, 2);
    assert.equal(entry.decideCount, 1);
    assert.equal(entry.fixCount, 1);
    assert.equal(entry.runId, 'run-wait');
  });

  it('bubbles delegated child approvals to root entity lineage and supports legacy fallback', () => {
    const map = deriveEntityAttentionMap({
      inbox: null,
      attentions: [
        {
          id: 'att-child',
          kind: 'approval',
          status: 'pending',
          runId: 'run-child',
          createdAt: 1_500,
          details: {
            summary: 'Write file',
            botId: 'child-bot',
            rootGroupChatId: 'grp-1',
            rootGroupSessionId: 'gs-1',
            rootRunId: 'run-root',
          },
        },
      ],
      nowMs: 5_000,
    });
    assert.equal(map.get('group:grp-1')?.chipKind, 'approval');
    assert.equal(map.get('group:grp-1')?.sessionId, 'gs-1');
    assert.equal(map.get('bot:child-bot')?.chipKind, 'approval');
  });

  it('orders expiring-soon decide items first, then FIFO decide, then newest fix', () => {
    const now = 100_000;
    const snap = makeSnapshot([
      makeInboxItem({
        id: 'failed_bot_turn:s-old',
        kind: 'failed_bot_turn',
        group: 'fix',
        entity: { kind: 'bot', id: 'fix-old', name: 'OldFix' },
        updatedAt: 50_000,
      }),
      makeInboxItem({
        id: 'failed_bot_turn:s-new',
        kind: 'failed_bot_turn',
        group: 'fix',
        entity: { kind: 'bot', id: 'fix-new', name: 'NewFix' },
        updatedAt: 90_000,
      }),
      makeInboxItem({
        id: 'attention_input:i1',
        kind: 'attention_input',
        group: 'decide',
        entity: { kind: 'bot', id: 'decide-fifo', name: 'Fifo' },
        createdAt: 10_000,
      }),
      makeInboxItem({
        id: 'attention_approval:a-exp',
        kind: 'attention_approval',
        group: 'decide',
        entity: { kind: 'bot', id: 'decide-exp', name: 'Expiring' },
        createdAt: 80_000,
        expiresAt: now + 60_000,
      }),
    ]);

    const sorted = [...deriveEntityAttentionMap({ inbox: snap, nowMs: now }).values()].sort((a, b) =>
      compareEntityAttention(a, b, now),
    );
    assert.deepEqual(
      sorted.map((e) => e.entityId),
      ['decide-exp', 'decide-fifo', 'fix-new', 'fix-old'],
    );
  });

  it('skips expired inbox items and strips markdown while preserving in-word underscores', () => {
    const snap = makeSnapshot([
      makeInboxItem({
        id: 'attention_approval:expired',
        kind: 'attention_approval',
        group: 'decide',
        entity: { kind: 'bot', id: 'bot-expired', name: 'Expired' },
        expiresAt: 4_000,
      }),
      makeInboxItem({
        id: 'attention_approval:live',
        kind: 'attention_approval',
        group: 'decide',
        entity: { kind: 'bot', id: 'bot-live', name: 'Live' },
        expiresAt: 15_000,
      }),
    ]);
    const map = deriveEntityAttentionMap({ inbox: snap, nowMs: 10_000 });
    assert.equal(map.has('bot:bot-expired'), false);
    assert.equal(map.has('bot:bot-live'), true);

    assert.equal(
      stripMarkdownPreview('## Summary\n- Checked **[PR #42](https://example.com)**\n```ts\nconst x = 1;\n```', 80),
      'Summary Checked PR #42 const x = 1;',
    );
    assert.equal(
      stripMarkdownPreview('Ran `run_shell` on _my_file.ts_ and __bold__'),
      'Ran run_shell on my_file.ts and bold',
    );
    assert.equal(stripMarkdownPreview('   \u200B  '), '');
  });

  it('classifies failed_bot_turn guardrail items as browser_auth / unattended_blocked with matching kind label keys', () => {
    const botBrowserAuth = makeInboxItem({
      id: 'failed_bot_turn:sess-auth',
      kind: 'failed_bot_turn',
      group: 'fix',
      entity: { kind: 'bot', id: 'bot-auth', name: 'Reader', sessionId: 'sess-auth' },
      payload: { browserAuthRequired: { profileKey: 'default', profileName: 'Default', domain: 'example.com' } },
      title: 'example.com requires sign-in (Default)',
    });
    const botBlocked = makeInboxItem({
      id: 'failed_bot_turn:sess-block',
      kind: 'failed_bot_turn',
      group: 'fix',
      entity: { kind: 'bot', id: 'bot-block', name: 'Ops', sessionId: 'sess-block' },
      payload: { unattendedBlocked: { toolName: 'run_shell', reason: 'UNATTENDED_APPROVAL_REQUIRED' } },
      title: 'Blocked unattended action (run_shell)',
    });
    const botRealFailure = makeInboxItem({
      id: 'failed_bot_turn:sess-fail',
      kind: 'failed_bot_turn',
      group: 'fix',
      entity: { kind: 'bot', id: 'bot-fail', name: 'Helper', sessionId: 'sess-fail' },
      payload: { error: 'MODEL_NETWORK_ERROR' },
      title: 'Network error',
    });

    const map = deriveEntityAttentionMap({
      inbox: makeSnapshot([botBrowserAuth, botBlocked, botRealFailure]),
      nowMs: 10_000,
    });
    assert.equal(map.get('bot:bot-auth')?.chipKind, 'browser_auth');
    assert.equal(map.get('bot:bot-block')?.chipKind, 'unattended_blocked');
    assert.equal(map.get('bot:bot-fail')?.chipKind, 'failed');

    assert.equal(resolveInboxItemKindLabelKey(botBrowserAuth), 'inbox.kind.browser_auth_required');
    assert.equal(resolveInboxItemKindLabelKey(botBlocked), 'inbox.kind.unattended_blocked');
    assert.equal(resolveInboxItemKindLabelKey(botRealFailure), 'inbox.kind.failed_bot_turn');
    assert.equal(
      resolveInboxItemKindLabelKey({ kind: 'failed_flow_run', payload: { browserAuthRequired: { domain: 'x.com' } } }),
      'inbox.kind.browser_auth_required',
    );
    assert.equal(resolveInboxItemKindLabelKey({ kind: 'failed_bot_turn' }), 'inbox.kind.failed_bot_turn');
    assert.equal(
      resolveInboxItemKindLabelKey({ kind: 'failed_bot_turn', kindLabelKey: 'inbox.kind.browser_auth_required' }),
      'inbox.kind.browser_auth_required',
    );
    assert.equal(
      resolveInboxItemKindLabelKey({ kind: 'failed_flow_run', kindLabelKey: 'inbox.kind.unattended_blocked' }),
      'inbox.kind.unattended_blocked',
    );
  });
});
