import assert from 'node:assert/strict';
import test from 'node:test';
import type { EffectiveAclView } from '@tidehand/remote-protocol';
import { buildBotInspectorActivitySections } from '../bots/bot-inspector-helpers';
import { resolveTabletDomainNavigationPlan, resolveTabletRouteContext } from '../navigation/tabletShell';
import { interceptIncomingDeepLink } from '../../transport/pairIntentStore';
import {
  buildClientRunMarkdown,
  canCancelMobileRun,
  filterMobileRuns,
  formatCompactRunDuration,
  formatMobileActualModel,
  shouldAutoUnfilterDeepLinkedRun,
  summarizeMobileRunExcerpt,
  type MobileRunDetail,
  type MobileRunSummary,
} from './runHistoryStore';

function makeRun(overrides: Partial<MobileRunSummary> = {}): MobileRunSummary {
  return {
    id: 'run_1',
    status: 'succeeded',
    createdAt: 1_700_000_000_000,
    startedAt: 1_700_000_000_000,
    endedAt: 1_700_000_004_200,
    request: {
      executor: { kind: 'bot', id: 'bot_1' },
      trigger: 'schedule',
    },
    text: 'Daily briefing complete.',
    ...overrides,
  };
}

test('tabletShell resolves /runs and /runs/[runId] routes and navigation plans', () => {
  const rootCtx = resolveTabletRouteContext('/runs');
  assert.equal(rootCtx.domain, 'runs');
  assert.equal(rootCtx.isDetail, false);
  assert.equal(rootCtx.activeEntityKind, null);
  assert.equal(rootCtx.supportsSplitMaster, true);

  const detailCtx = resolveTabletRouteContext('/runs/run_abc%2F1');
  assert.equal(detailCtx.domain, 'runs');
  assert.equal(detailCtx.isDetail, true);
  assert.equal(detailCtx.activeEntityKind, 'run');
  assert.equal(detailCtx.activeEntityId, 'run_abc/1');
  assert.equal(detailCtx.supportsSplitMaster, true);

  const botsRoot = resolveTabletRouteContext('/(tabs)/bots');
  assert.deepEqual(resolveTabletDomainNavigationPlan(botsRoot, 'runs'), { kind: 'push', href: '/runs' });
  assert.deepEqual(resolveTabletDomainNavigationPlan(rootCtx, 'runs'), { kind: 'noop' });

  const flowSubDetail = resolveTabletRouteContext('/flows/flow_1/runs/run_1');
  assert.deepEqual(resolveTabletDomainNavigationPlan(flowSubDetail, 'runs', { rootStackDepth: 3 }), {
    kind: 'dismissAndReplace',
    href: '/runs',
  });
});

test('pairIntentStore routes runs deep links directly to /runs and /runs/[runId]', () => {
  assert.equal(interceptIncomingDeepLink('tidehand://host/host_1/runs/run_42'), '/runs/run_42');
  assert.equal(interceptIncomingDeepLink('tidehand://host/host_1/runs'), '/runs');
  assert.equal(interceptIncomingDeepLink('tidehand://runs/run_99'), '/runs/run_99');
  assert.equal(interceptIncomingDeepLink('tidehand://runs'), '/runs');
});

test('filterMobileRuns mirrors Desktop background/live/attention/all filtering and search', () => {
  const runs: MobileRunSummary[] = [
    makeRun({ id: 'r_sched', request: { executor: { kind: 'bot', id: 'b1' }, trigger: 'schedule' } }),
    makeRun({ id: 'r_chat', request: { executor: { kind: 'bot', id: 'b1' }, trigger: 'bot_message' } }),
    makeRun({
      id: 'r_live',
      status: 'running',
      request: { executor: { kind: 'flow', id: 'f1' }, trigger: 'flow_manual' },
    }),
    makeRun({
      id: 'r_fail',
      status: 'failed',
      error: 'MCP timeout',
      request: { executor: { kind: 'bot', id: 'b2' }, trigger: 'object_call' },
    }),
  ];
  const resolveExecutorName = (r: MobileRunSummary) =>
    r.request?.executor?.id === 'f1' ? 'Release Flow' : r.request?.executor?.id === 'b2' ? 'Analyst BOT' : 'Daily BOT';

  const bg = filterMobileRuns(runs, { view: 'background', resolveExecutorName, language: 'en' });
  assert.deepEqual(
    bg.map((r) => r.id),
    ['r_sched', 'r_live', 'r_fail'],
  );

  const live = filterMobileRuns(runs, { view: 'live', resolveExecutorName, language: 'en' });
  assert.deepEqual(
    live.map((r) => r.id),
    ['r_live'],
  );

  const attention = filterMobileRuns(runs, { view: 'attention', resolveExecutorName, language: 'en' });
  assert.deepEqual(
    attention.map((r) => r.id),
    ['r_fail'],
  );

  const searched = filterMobileRuns(runs, {
    view: 'all',
    query: 'mcp timeout',
    resolveExecutorName,
    language: 'en',
  });
  assert.deepEqual(
    searched.map((r) => r.id),
    ['r_fail'],
  );

  const scopedBot = filterMobileRuns(runs, {
    view: 'all',
    botId: 'b1',
    resolveExecutorName,
    language: 'en',
  });
  assert.deepEqual(
    scopedBot.map((r) => r.id),
    ['r_sched', 'r_chat'],
  );

  assert.equal(shouldAutoUnfilterDeepLinkedRun(runs[1], 'background'), true);
  assert.equal(shouldAutoUnfilterDeepLinkedRun(runs[0], 'background'), false);
  assert.equal(shouldAutoUnfilterDeepLinkedRun(runs[1], 'all'), false);
});

test('canCancelMobileRun enforces owner and non-owner principal boundaries', () => {
  const activeBotRun = makeRun({
    status: 'running',
    request: {
      executor: { kind: 'bot', id: 'bot_1' },
      origin: { principalId: 'member_a' },
      trigger: 'bot_message',
    },
  });
  const ownerAcl = { isOwner: true, principalId: 'owner' } as EffectiveAclView;
  const memberAAcl = {
    isOwner: false,
    principalId: 'member_a',
    botModes: { bot_1: 'chat_isolated' },
  } as unknown as EffectiveAclView;
  const memberBAcl = {
    isOwner: false,
    principalId: 'member_b',
    botModes: { bot_1: 'chat_isolated' },
  } as unknown as EffectiveAclView;

  assert.equal(canCancelMobileRun(activeBotRun, ownerAcl, true), true);
  assert.equal(canCancelMobileRun(activeBotRun, ownerAcl, false), false);
  assert.equal(canCancelMobileRun(activeBotRun, memberAAcl, true), true);
  assert.equal(canCancelMobileRun(activeBotRun, memberBAcl, true), false);
  assert.equal(canCancelMobileRun(makeRun({ status: 'succeeded' }), ownerAcl, true), false);

  // Scheduled or desktop-initiated runs without an origin principalId can only be cancelled by the owner.
  const scheduledFlowRun = makeRun({
    status: 'running',
    request: {
      executor: { kind: 'flow', id: 'f1' },
      trigger: 'schedule',
    },
  });
  const memberWithFlowRunAcl = {
    isOwner: false,
    principalId: 'member_a',
    flowModes: { f1: 'run' },
  } as unknown as EffectiveAclView;
  assert.equal(canCancelMobileRun(scheduledFlowRun, ownerAcl, true), true);
  assert.equal(canCancelMobileRun(scheduledFlowRun, memberWithFlowRunAcl, true), false);
});

test('summarizeMobileRunExcerpt, duration formatting, and client markdown export work cleanly', () => {
  const skipped = makeRun({ result: { preRunSkipped: true } });
  assert.equal(summarizeMobileRunExcerpt(skipped, 'en').text, '0-token skip');
  assert.equal(formatCompactRunDuration(4_200), '4.2s');
  assert.equal(formatCompactRunDuration(125_000), '2m 5s');

  const detail: MobileRunDetail = {
    ...makeRun({ id: 'run_md', actualModel: 'claude-sonnet-4', usage: { totalTokens: 1200 } }),
    steps: [{ id: 's1', label: 'read_file', status: 'succeeded', summary: 'Read README.md' }],
  };
  const md = buildClientRunMarkdown(
    detail,
    'Daily BOT',
    [
      {
        id: 'c1',
        rootRunId: 'run_md',
        parentRunId: 'run_md',
        childRunId: 'run_child',
        executor: { kind: 'bot', id: 'bot_1' },
        target: { kind: 'bot', id: 'bot_2' },
        required: true,
        status: 'succeeded',
        targetName: 'Helper BOT',
        resultExcerpt: 'Checked status',
      },
    ],
    'en',
  );
  assert.match(md, /# Daily BOT/);
  assert.match(md, /`run_md`/);
  assert.match(md, /Helper BOT/);
  assert.match(md, /read_file/);

  assert.equal(
    formatMobileActualModel({ modelId: 'deepseek-flash', connectionName: 'MiniMax (CN)' }),
    'deepseek-flash · MiniMax (CN)',
  );
  assert.equal(formatMobileActualModel({ modelId: 'e2e-model' }), 'e2e-model');
  assert.equal(formatMobileActualModel('claude-sonnet-4'), 'claude-sonnet-4');
  assert.equal(formatMobileActualModel({}), undefined);
  const objModelMd = buildClientRunMarkdown(
    { ...makeRun({ id: 'run_obj', actualModel: { modelId: 'deepseek-flash', connectionName: 'DeepSeek' } }) },
    'News BOT',
    [],
    'en',
  );
  assert.match(objModelMd, /- \*\*Model\*\*: deepseek-flash · DeepSeek/);
  assert.doesNotMatch(objModelMd, /\[object Object\]/);
});

test('summarizeMobileRunExcerpt formats structured MODEL_TOOL_DENIED toolDenial copy in zh-CN and en', () => {
  const deniedRun = makeRun({
    status: 'failed',
    error: 'MODEL_TOOL_DENIED',
    errorDetail: {
      errRef: 'runtime/MODEL_TOOL_DENIED',
      reason: 'ACP_PERMISSION_REJECTED',
      protocolMessage: 'ACP_PERMISSION_REJECTED: run_command (data_root_protected)',
      toolDenial: {
        code: 'data_root_protected',
        toolName: 'run_command',
        kind: 'execute',
      },
    },
  });
  const zhExcerpt = summarizeMobileRunExcerpt(deniedRun, 'zh-CN');
  const enExcerpt = summarizeMobileRunExcerpt(deniedRun, 'en');
  assert.equal(zhExcerpt.tone, 'danger');
  assert.match(zhExcerpt.text, /受保护的内部应用数据/);
  assert.equal(enExcerpt.tone, 'danger');
  assert.match(enExcerpt.text, /protected internal app data/i);
});

test('BotInspectorActivityTab sections expose Recent Runs link when enabled', () => {
  const sections = buildBotInspectorActivitySections({
    language: 'en',
    webhookCount: 0,
    activeWaits: [],
    openFollowUps: [],
    botSchedules: [],
    hasRecentRunsLink: true,
  });
  assert.equal(sections[0]?.key, 'runs');
  assert.equal(sections[0]?.data[0]?.kind, 'runs_link');
});
