import assert from 'node:assert/strict';
import test from 'node:test';
import type { UnifiedInboxItem } from './inbox';
import {
  estimateInboxCopyOverflow,
  estimateTextLineOverflow,
  formatInboxDiagnosticDetails,
  resolveInboxItemFullCopy,
} from './inbox-card-copy';

function makeItem(overrides: Partial<UnifiedInboxItem>): UnifiedInboxItem {
  return {
    id: 'proactive_feedback:test',
    kind: 'proactive_feedback',
    group: 'suggest',
    ref: 'test',
    createdAt: 1_000,
    updatedAt: 1_000,
    fingerprint: 'fp',
    availability: 'all',
    blocking: false,
    batchActions: ['dismiss'],
    entity: { kind: 'bot', id: 'bot-1', name: 'Ops BOT', sessionId: 'sess-1' },
    title: 'Initiative',
    summary: 'Clipped summary…',
    payload: {},
    ...overrides,
  };
}

test('resolveInboxItemFullCopy reads unclipped deferred briefing title & multi-paragraph summary', () => {
  const fullSummary =
    '昨晚到今早两个例行任务出现新失败且都没有投递报告：\n1. 持仓同步任务今晨运行失败且当日无运行记录；\n2. 社区晨报任务运行被中断、会话无投递。\n\n建议先检查默认路由状态并决定是否手动重跑这两个例行任务。';
  const item = makeItem({
    kind: 'proactive_feedback',
    title: 'Initiative',
    summary: `${fullSummary.replace(/\s+/g, ' ').slice(0, 60)}…`,
    payload: {
      subkind: 'briefing',
      briefing: {
        id: 'br-1',
        title: 'Initiative',
        summary: fullSummary,
      },
    },
  });

  const resolved = resolveInboxItemFullCopy(item);
  assert.equal(resolved.title, 'Initiative');
  assert.equal(resolved.summary, fullSummary);
  assert.equal(resolved.isDeferredBriefing, true);
  assert.equal(resolved.sourceLinkKind, 'chat');
  assert.equal(estimateInboxCopyOverflow(resolved.title, resolved.summary), true);
});

test('resolveInboxItemFullCopy combines feedback_block reason and full messageText without duplicating', () => {
  const item = makeItem({
    kind: 'proactive_feedback',
    title: 'Initiative',
    summary: 'Clipped preview…',
    payload: {
      subkind: 'feedback_block',
      block: {
        sourceLabel: 'Initiative',
        reason: 'Two overnight jobs missed delivery',
      },
      messageText: 'Full details:\n- Job A failed at 04:15\n- Job B timed out at 08:06',
    },
  });

  const resolved = resolveInboxItemFullCopy(item);
  assert.equal(resolved.isDeferredBriefing, false);
  assert.equal(
    resolved.summary,
    'Two overnight jobs missed delivery\n\nFull details:\n- Job A failed at 04:15\n- Job B timed out at 08:06',
  );

  // Deduplicates when messageText already contains reason.
  const deduped = resolveInboxItemFullCopy(
    makeItem({
      kind: 'proactive_feedback',
      payload: {
        subkind: 'feedback_block',
        block: { sourceLabel: 'Initiative', reason: 'Job A failed' },
        messageText: 'Job A failed with timeout after 3 retries.',
      },
    }),
  );
  assert.equal(deduped.summary, 'Job A failed with timeout after 3 retries.');
});

test('resolveInboxItemFullCopy handles memory_candidate, follow_up, failed runs, switch_offer, and system items', () => {
  const mem = resolveInboxItemFullCopy(
    makeItem({
      kind: 'memory_candidate',
      title: 'Clipped memory…',
      summary: 'Clipped memory…',
      payload: {
        text: 'Always run pnpm test before pushing to main and include regression tests for inbox helpers.',
        previousText: 'Run tests before pushing.',
      },
    }),
  );
  assert.equal(
    mem.title,
    'Always run pnpm test before pushing to main and include regression tests for inbox helpers.',
  );
  assert.equal(mem.summary, '');
  assert.equal(mem.previousText, 'Run tests before pushing.');

  const fu = resolveInboxItemFullCopy(
    makeItem({
      kind: 'follow_up',
      title: 'Clipped follow-up',
      summary: 'Clipped reason',
      payload: {
        followUp: {
          title: 'Confirm Q4 renewal terms with vendor',
          reason: 'Waiting on revised SLA schedule from legal team.\nSecond paragraph with full context.',
        },
      },
    }),
  );
  assert.equal(fu.title, 'Confirm Q4 renewal terms with vendor');
  assert.match(fu.summary, /Second paragraph with full context/);

  const flowFailure = resolveInboxItemFullCopy(
    makeItem({
      kind: 'failed_flow_run',
      group: 'fix',
      entity: { kind: 'flow', id: 'flow-1', name: 'Morning Digest', runId: 'run-1' },
      title: 'MODEL_STREAM_INTERRUPTED',
      summary: 'MODEL_STREAM_INTERRUPTED',
      payload: {
        error: 'MODEL_STREAM_INTERRUPTED',
        errorDetail: {
          reason: 'idle timeout',
          protocolMessage: 'Upstream closed stream early',
          errRef: 'runtime/MODEL_STREAM_INTERRUPTED',
        },
      },
    }),
    { localizedTitle: '模型流式响应中断' },
  );
  assert.equal(flowFailure.title, '模型流式响应中断');
  assert.equal(flowFailure.summary, '');
  assert.equal(flowFailure.sourceLinkKind, 'run');

  const diag = formatInboxDiagnosticDetails(
    {
      error: 'MODEL_STREAM_INTERRUPTED',
      errorDetail: {
        reason: 'idle timeout',
        protocolMessage: 'Upstream closed stream early',
        errRef: 'runtime/MODEL_STREAM_INTERRUPTED',
      },
    },
    'tool loop summary',
  );
  assert.equal(
    diag,
    'MODEL_STREAM_INTERRUPTED\nidle timeout\ntool loop summary\nUpstream closed stream early\nref: runtime/MODEL_STREAM_INTERRUPTED',
  );

  const sysAlert = resolveInboxItemFullCopy(
    makeItem({
      kind: 'model_auth_issue',
      group: 'fix',
      entity: { kind: 'system', id: 'model:1', name: 'OpenAI' },
      title: 'OpenAI requires attention',
      summary: 'API key rejected with HTTP 401',
    }),
  );
  assert.equal(sysAlert.sourceLinkKind, 'none');
  assert.equal(sysAlert.summary, 'API key rejected with HTTP 401');
  assert.equal(estimateInboxCopyOverflow('Short title', 'Short summary'), false);
});

test('CR regressions: CJK visual width overflow, skill/watcher/privilege full payload, and diagnostic dedup', () => {
  // 1. CJK 75-char single paragraph and 70-char 2-paragraph summaries overflow 3 lines on iPhone.
  const cjk75 = '一'.repeat(75);
  assert.equal(estimateInboxCopyOverflow('Initiative', cjk75), true);

  const cjk2Paragraphs = `${'一'.repeat(35)}\n${'二'.repeat(35)}`;
  assert.equal(estimateInboxCopyOverflow('Initiative', cjk2Paragraphs), true);

  // AttentionCard 4-line quote box with 92 CJK chars overflows.
  const quoteCjk92 = '字'.repeat(92);
  assert.equal(estimateTextLineOverflow(quoteCjk92, 4, 44), true);

  // Desktop 4-line clamp does NOT false-positive on 3 short lines (161 ASCII chars).
  const desktop3Lines = `${'a'.repeat(53)}\n${'b'.repeat(53)}\n${'c'.repeat(53)}`;
  assert.equal(estimateTextLineOverflow(desktop3Lines, 4, 84), false);

  // 2. skill_learning_suggestion, schedule_or_watcher_paused, remote_privilege_elevated read full payload fields.
  const longRationale = `${'Detailed rationale line for updating skill guidance. '.repeat(8)}End.`;
  const skillItem = resolveInboxItemFullCopy(
    makeItem({
      kind: 'skill_learning_suggestion',
      title: 'Clipped skill summary…',
      summary: `${longRationale.slice(0, 279)}…`,
      payload: {
        targetSkillName: 'release-ops',
        summary: 'Add pre-flight checksum verification before publishing artifacts',
        rationale: longRationale,
      },
    }),
  );
  assert.equal(skillItem.title, 'release-ops · Add pre-flight checksum verification before publishing artifacts');
  assert.equal(skillItem.summary, longRationale);

  const watcherFull = 'Watcher paused because the target folder generated 120 rapid events in 10 seconds. '
    .repeat(4)
    .trim();
  const pausedItem = resolveInboxItemFullCopy(
    makeItem({
      kind: 'schedule_or_watcher_paused',
      group: 'fix',
      title: 'Docs Watcher',
      summary: `${watcherFull.slice(0, 120)}…`,
      payload: { kind: 'watcher', pausedReason: watcherFull },
    }),
  );
  assert.equal(pausedItem.summary, watcherFull);

  // 3. formatInboxDiagnosticDetails deduplicates repeated error lines.
  const dedupDiag = formatInboxDiagnosticDetails({
    error: 'Upstream connection reset by peer',
    errorDetail: {
      reason: 'Upstream connection reset by peer',
      protocolMessage: 'Upstream   connection reset by peer',
      errRef: 'runtime/NETWORK_RESET',
    },
  });
  assert.equal(dedupDiag, 'Upstream connection reset by peer\nref: runtime/NETWORK_RESET');
});
