import assert from 'node:assert/strict';
import test from 'node:test';
import {
  estimateInboxCopyOverflow,
  estimateTextLineOverflow,
  formatInboxDiagnosticDetails,
  resolveInboxItemFullCopy,
  type UnifiedInboxItem,
} from '@tidehand/remote-protocol';
import { tMobile } from '../../i18n';
import { buildMobileEntitySourceRoute } from './inboxSourceRoute';

test('Mobile inbox i18n keys exist for inline expansion, diagnostics, deferred briefing, and explicit source links', () => {
  assert.equal(tMobile('zh-CN', 'inbox.action.showMore'), '展开全文');
  assert.equal(tMobile('zh-CN', 'inbox.action.showLess'), '收起');
  assert.equal(tMobile('zh-CN', 'inbox.action.diagnosticDetails'), '诊断详情');
  assert.equal(tMobile('zh-CN', 'inbox.action.openChat'), '在聊天中查看');
  assert.equal(tMobile('zh-CN', 'inbox.action.openRun'), '查看运行');
  assert.match(tMobile('zh-CN', 'inbox.status.deferredBriefing'), /待投递简报/u);

  assert.equal(tMobile('en', 'inbox.action.showMore'), 'Show full text');
  assert.equal(tMobile('en', 'inbox.action.showLess'), 'Show less');
  assert.equal(tMobile('en', 'inbox.action.diagnosticDetails'), 'Diagnostic details');
  assert.equal(tMobile('en', 'inbox.action.openChat'), 'Open in chat');
  assert.equal(tMobile('en', 'inbox.action.openRun'), 'View run');
  assert.match(tMobile('en', 'inbox.status.deferredBriefing'), /Pending briefing/i);
});

test('MobileInboxTriageCard resolves full deferred briefing copy beyond 260-char host clip and detects CJK overflow', () => {
  const longBriefing =
    '昨晚到今早两个例行任务出现新失败且都没有投递报告（持仓同步任务今晨运行失败且当日无运行记录；社区晨报任务运行被中断、会话无投递），当前处于信息缺失状态。\n\n进一步核查发现两项任务共享同一个默认模型路由，建议在确认模型连接恢复后分别手动补跑并核对写入结果。';
  const item: UnifiedInboxItem = {
    id: 'proactive_feedback:briefing:br-1',
    kind: 'proactive_feedback',
    group: 'suggest',
    ref: 'briefing:br-1',
    createdAt: 1_000,
    updatedAt: 1_000,
    fingerprint: 'briefing:br-1',
    availability: 'all',
    blocking: false,
    batchActions: ['dismiss'],
    entity: { kind: 'bot', id: 'bot-ops', name: 'Ops BOT', sessionId: 'sess-1' },
    title: 'Initiative',
    summary: `${longBriefing.replace(/\s+/g, ' ').slice(0, 120)}…`,
    payload: {
      subkind: 'briefing',
      briefing: {
        id: 'br-1',
        botId: 'bot-ops',
        sessionId: 'sess-1',
        sourceKind: 'heartbeat',
        sourceKey: 'heartbeat:bot-ops',
        sourceLabel: 'Initiative',
        title: 'Initiative',
        summary: longBriefing,
        dataSources: [],
        createdAt: 1_000,
        deliverAfterMs: 2_000,
      },
    },
  };

  const fullCopy = resolveInboxItemFullCopy(item);
  assert.equal(fullCopy.isDeferredBriefing, true);
  assert.equal(fullCopy.summary, longBriefing);
  assert.equal(estimateInboxCopyOverflow(fullCopy.title, fullCopy.summary), true);
  assert.equal(fullCopy.sourceLinkKind, 'chat');

  // 75-char CJK summary and 92-char AttentionCard quote preview trigger overflow reliably.
  assert.equal(estimateInboxCopyOverflow('Initiative', '中'.repeat(75)), true);
  assert.equal(estimateTextLineOverflow('字'.repeat(92), 4, 44), true);

  // Short previousText does not falsely trigger overflow on 1-line check.
  assert.equal(estimateTextLineOverflow('简短旧记忆', 1, 48), false);

  // Diagnostic formatter deduplicates identical error strings.
  assert.equal(
    formatInboxDiagnosticDetails({
      error: 'Timeout',
      errorDetail: { reason: 'Timeout', protocolMessage: 'Timeout', errRef: 'runtime/TIMEOUT' },
    }),
    'Timeout\nref: runtime/TIMEOUT',
  );
});

test('buildMobileEntitySourceRoute navigates Flow items with runId directly to run detail', () => {
  assert.equal(buildMobileEntitySourceRoute({ flowId: 'flow-1', runId: 'run-42' }), '/flows/flow-1/runs/run-42');
  assert.equal(buildMobileEntitySourceRoute({ flowId: 'flow-1' }), '/flows/flow-1');
  assert.equal(buildMobileEntitySourceRoute({ botId: 'bot-1', sessionId: 'sess-9' }), '/bots/bot-1?sessionId=sess-9');
  assert.equal(buildMobileEntitySourceRoute({ groupId: 'grp-3', sessionId: 'gs-7' }), '/groups/grp-3?sessionId=gs-7');
  assert.equal(buildMobileEntitySourceRoute({}), null);
});
