import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { estimateInboxCopyOverflow, resolveInboxItemFullCopy, type UnifiedInboxItem } from '@tidehand/remote-protocol';
import { tMobile } from '../../i18n';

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

test('MobileInboxTriageCard resolves full deferred briefing copy beyond 260-char host clip and detects overflow', () => {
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
});

test('MobileInboxTriageCard wires explicit source link, inline expand toggle, selectable expanded text, and diagnostics', () => {
  const cardPath = resolve(__dirname, '../../components/MobileInboxTriageCard.tsx');
  const source = readFileSync(cardPath, 'utf8');

  // Header source navigation uses explicit localized openChat / openRun labels instead of bare chevron.
  assert.match(source, /inbox\.action\.openRun/);
  assert.match(source, /inbox\.action\.openChat/);

  // Copy region toggles inline expansion with Show full text / Show less, selectable text, and FlatList reset.
  assert.match(source, /resolveInboxItemFullCopy/);
  assert.match(source, /estimateInboxCopyOverflow/);
  assert.match(source, /inbox\.action\.showMore/);
  assert.match(source, /inbox\.action\.showLess/);
  assert.match(source, /selectable=\{expanded\}/);
  assert.match(source, /setExpanded\(false\)/);
  assert.match(source, /inbox\.status\.deferredBriefing/);
  assert.match(source, /inbox\.action\.diagnosticDetails/);
});
