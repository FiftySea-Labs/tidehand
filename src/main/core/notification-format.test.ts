import assert from 'node:assert/strict';
import test from 'node:test';
import {
  dedupeLeadingNotificationPrefix,
  formatAttentionNotification,
  formatMcpAuthNotification,
  formatRunNotification,
  formatTccWaitNotification,
  formatTestPushNotification,
  stripMarkdownForNotification,
} from './notification-format';

test('stripMarkdownForNotification strips Markdown syntax, tables, checkboxes, links, and HTML cleanly', () => {
  const raw = [
    '## 每日持仓汇总',
    '- [x] **本轮有实际变更**：`601138.SH` 已从 [长桥](https://longbridge.com) 移除（price<max && count>0）',
    '| 股票 | 状态 |',
    '| --- | :---: |',
    '| 工业富联 | 清仓 |',
    '<!-- internal -->',
  ].join('\n');

  const cleaned = stripMarkdownForNotification(raw, 200);
  assert.ok(!cleaned.includes('##'));
  assert.ok(!cleaned.includes('**'));
  assert.ok(!cleaned.includes('`'));
  assert.ok(!cleaned.includes('https://longbridge.com'));
  assert.ok(!cleaned.includes('---'));
  assert.ok(!cleaned.includes('[x]'));
  assert.ok(!cleaned.includes('<!--'));
  assert.ok(cleaned.includes('本轮有实际变更'));
  assert.ok(cleaned.includes('长桥'));
  assert.ok(cleaned.includes('price<max && count>0'));
  assert.ok(cleaned.includes('工业富联 · 清仓'));
});

test('dedupeLeadingNotificationPrefix removes repeated entity and schedule prefixes while preserving fallback', () => {
  assert.equal(
    dedupeLeadingNotificationPrefix(
      '采采交易员 · 每日持仓与关注同步：本轮有实际变更：12-28 清仓的 601138.SH 工业富联已从长桥移除',
      ['采采交易员', '每日持仓与关注同步'],
    ),
    '本轮有实际变更：12-28 清仓的 601138.SH 工业富联已从长桥移除',
  );

  // Bracketed prefix form
  assert.equal(
    dedupeLeadingNotificationPrefix('【采采交易员】每日持仓与关注同步 - 今日无新增持仓变动', [
      '采采交易员',
      '每日持仓与关注同步',
    ]),
    '今日无新增持仓变动',
  );

  // Safety fallback: never strip down to empty string
  assert.equal(dedupeLeadingNotificationPrefix('采采交易员：', ['采采交易员']), '采采交易员：');
});

test('formatRunNotification formats scheduled zh-CN BOT run cleanly with zero English and zero raw Markdown', () => {
  const res = formatRunNotification({
    locale: 'zh-CN',
    entityKind: 'bot',
    entityName: '采采交易员',
    scheduleName: '每日持仓与关注同步',
    status: 'succeeded',
    rawSummary: '采采交易员 · 每日持仓与关注同步：**本轮有实际变更：12-28 清仓的 601138.SH 工业富联已从长桥移除**',
  });

  assert.equal(res.title, '采采交易员');
  assert.equal(res.subtitle, '每日持仓与关注同步');
  assert.equal(res.body, '本轮有实际变更：12-28 清仓的 601138.SH 工业富联已从长桥移除');
  assert.ok(!res.title.includes('finished'));
  assert.ok(!res.body.includes('**'));
});

test('formatRunNotification handles 1:1 replies, group chats, Flows, failures, briefings, and auto-pause across zh-CN and en', () => {
  // 1:1 BOT minimalist reply (no subtitle)
  const directZh = formatRunNotification({
    locale: 'zh-CN',
    entityKind: 'bot',
    entityName: '写作搭档',
    status: 'succeeded',
    rawSummary: '**第一版草稿**已经整理好了。',
  });
  assert.equal(directZh.title, '写作搭档');
  assert.equal(directZh.subtitle, undefined);
  assert.equal(directZh.body, '第一版草稿已经整理好了。');

  // 1:1 BOT empty summary fallback
  const emptyEn = formatRunNotification({
    locale: 'en',
    entityKind: 'bot',
    entityName: 'Writer',
    status: 'succeeded',
  });
  assert.equal(emptyEn.title, 'Writer');
  assert.equal(emptyEn.subtitle, undefined);
  assert.equal(emptyEn.body, 'Reply ready');

  // Group chat puts group name in Title and speaking BOT in Subtitle
  const groupZh = formatRunNotification({
    locale: 'zh-CN',
    entityKind: 'group',
    entityName: '投资研究群',
    senderBotName: '采采交易员',
    status: 'succeeded',
    rawSummary: '采采交易员：已完成早盘跟踪。',
  });
  assert.equal(groupZh.title, '投资研究群');
  assert.equal(groupZh.subtitle, '采采交易员');
  assert.equal(groupZh.body, '已完成早盘跟踪。');

  // Flow completion
  const flowZh = formatRunNotification({
    locale: 'zh-CN',
    entityKind: 'flow',
    entityName: '每日收盘复盘',
    status: 'succeeded',
  });
  assert.equal(flowZh.title, '每日收盘复盘');
  assert.equal(flowZh.subtitle, '流程已完成');
  assert.equal(flowZh.body, '点击查看运行结果。');

  // Failure with schedule context
  const failedZh = formatRunNotification({
    locale: 'zh-CN',
    entityKind: 'bot',
    entityName: '采采交易员',
    scheduleName: '每日持仓与关注同步',
    status: 'failed',
    rawError: 'MODEL_TIMEOUT',
  });
  assert.equal(failedZh.title, '采采交易员');
  assert.equal(failedZh.subtitle, '每日持仓与关注同步 · 运行失败');
  assert.equal(failedZh.body, '原因：MODEL_TIMEOUT');

  // Multi-item briefing localized
  const briefingZh = formatRunNotification({
    locale: 'zh-CN',
    entityKind: 'bot',
    entityName: '采采新闻官',
    briefingCount: 3,
    status: 'succeeded',
  });
  assert.equal(briefingZh.title, '采采新闻官');
  assert.equal(briefingZh.subtitle, '离线简报 · 3 条更新');
  assert.equal(briefingZh.body, '离开期间共汇总了 3 条更新。');

  // Schedule auto-pause localized (reason enum code mapped to localized Chinese)
  const pausedZh = formatRunNotification({
    locale: 'zh-CN',
    entityKind: 'bot',
    entityName: '每日持仓与关注同步',
    status: 'failed',
    autoPaused: { consecutiveBlocks: 3, reason: 'UNATTENDED_APPROVAL_REQUIRED' },
  });
  assert.equal(pausedZh.title, '每日持仓与关注同步');
  assert.equal(pausedZh.subtitle, '定时任务已自动暂停');
  assert.equal(pausedZh.body, '连续 3 次受阻，已自动暂停（后台运行需要授权）。');

  const pausedToolEn = formatRunNotification({
    locale: 'en',
    entityKind: 'flow',
    entityName: 'Nightly Sync',
    status: 'failed',
    autoPaused: { consecutiveBlocks: 2, reason: 'UNATTENDED_BLOCKED (run_shell)' },
  });
  assert.equal(pausedToolEn.body, 'Auto-paused after 2 blocked runs (blocked in background: run_shell).');
});

test('formatAttentionNotification, MCP auth, TCC wait, and test push are fully localized in zh-CN and en', () => {
  const approvalZh = formatAttentionNotification({
    locale: 'zh-CN',
    kind: 'approval',
    actorName: '代码搭档',
    intentText: '执行终端命令',
    summaryText: '`git push origin main`',
  });
  assert.equal(approvalZh.title, '代码搭档');
  assert.equal(approvalZh.subtitle, '需要授权 · 执行终端命令');
  assert.equal(approvalZh.body, 'git push origin main');

  const delegatedEn = formatAttentionNotification({
    locale: 'en',
    kind: 'approval',
    actorName: 'Home Helper',
    requesterName: 'Alice',
    intentText: 'Write file',
    summaryText: 'Update grocery.md',
  });
  assert.equal(delegatedEn.title, '[Alice] Home Helper');
  assert.equal(delegatedEn.subtitle, 'Approval needed · Write file');
  assert.equal(delegatedEn.body, 'Update grocery.md');

  const locZh = formatAttentionNotification({
    locale: 'zh-CN',
    kind: 'input',
    actorName: '出行助手',
    isLocationRequest: true,
    summaryText: '需要获取你当前城市以查询天气',
  });
  assert.equal(locZh.title, '出行助手');
  assert.equal(locZh.subtitle, '请求位置信息');
  assert.equal(locZh.body, '需要获取你当前城市以查询天气');

  const mcpZh = formatMcpAuthNotification('zh-CN', 'Notion');
  assert.equal(mcpZh.title, 'Notion');
  assert.equal(mcpZh.subtitle, '需要重新授权');
  assert.ok(mcpZh.body.includes('Notion'));

  const tccZh = formatTccWaitNotification('zh-CN', 'accessibility');
  assert.equal(tccZh.title, 'Mac 需要确认权限');
  assert.equal(tccZh.subtitle, '辅助功能');
  assert.ok(tccZh.body.includes('辅助功能'));
  assert.ok(!tccZh.body.includes('accessibility'));

  const tccScreenZh = formatTccWaitNotification('zh-CN', 'screen_recording');
  assert.equal(tccScreenZh.subtitle, '录屏与系统录音');

  const testZh = formatTestPushNotification('zh-CN', 'Home');
  assert.equal(testZh.title, '搭把手');
  assert.equal(testZh.subtitle, 'Home · 测试推送');
  assert.equal(testZh.body, '端到端加密移动推送已正常工作。');
});
