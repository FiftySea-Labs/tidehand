import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { buildWorkspaceMetaPatch, projectMetaSnapshotToMobileState } from './features/cache/workspaceCacheBridge';
import {
  createFlowController,
  normalizeScheduleList,
  type MobileFlowSummary,
  type MobileScheduleSummary,
} from './features/flows/flowStore';
import type { MobileBotSummary, MobileConversationItem } from './features/bots/botChatStore';
import {
  resolveMasterSelectNavigationMode,
  resolveTabletDomainNavigationPlan,
  resolveTabletRouteContext,
} from './features/navigation/tabletShell';
import {
  buildScheduleTargetHref,
  countSchedulesByMode,
  filterMobileSchedules,
  formatSchedulesEntrySummary,
  resolveScheduleIssueBadge,
  resolveScheduleTargetMeta,
  sortMobileSchedules,
} from './features/schedules/schedulePresentation';

const MOBILE_ROOT = path.resolve(import.meta.dirname, '..');

function readMobileSource(rel: string): string {
  return fs.readFileSync(path.join(MOBILE_ROOT, rel), 'utf8');
}

function makeRule(overrides: Partial<MobileScheduleSummary> & { id: string; name: string }): MobileScheduleSummary {
  return {
    version: 1,
    mode: 'flow',
    targetId: 'flow-1',
    frequency: 'daily',
    time: '09:00',
    enabled: true,
    ...overrides,
  };
}

test('Schedules IA (AC-1): sortMobileSchedules puts enabled soonest first and paused at the bottom', () => {
  const rules: MobileScheduleSummary[] = [
    makeRule({ id: 'p-1', name: 'Beta Paused', enabled: false, nextAt: 100 }),
    makeRule({ id: 'e-late', name: 'Late Active', enabled: true, nextAt: 5000 }),
    makeRule({ id: 'e-soon', name: 'Soon Active', enabled: true, nextAt: 1000 }),
    makeRule({ id: 'p-0', name: 'Alpha Paused', enabled: false }),
    makeRule({ id: 'e-no-next', name: 'Active No Next', enabled: true }),
  ];

  const sorted = sortMobileSchedules(rules);
  assert.deepEqual(
    sorted.map((r) => r.id),
    ['e-soon', 'e-late', 'e-no-next', 'p-0', 'p-1'],
  );
});

test('Schedules IA (AC-2): countSchedulesByMode and filterMobileSchedules partition BOT vs Flow accurately', () => {
  const rules: MobileScheduleSummary[] = [
    makeRule({ id: 'b1', name: 'Morning Brief', mode: 'bot', targetId: 'bot-1', enabled: true, nextAt: 2000 }),
    makeRule({ id: 'f1', name: 'Daily Sync', mode: 'flow', targetId: 'flow-1', enabled: true, nextAt: 1000 }),
    makeRule({ id: 'b2', name: 'Nightly Check', mode: 'bot', targetId: 'bot-2', enabled: false }),
  ];

  assert.deepEqual(countSchedulesByMode(rules), { all: 3, bot: 2, flow: 1, enabled: 2 });
  assert.deepEqual(
    filterMobileSchedules(rules, 'all').map((r) => r.id),
    ['f1', 'b1', 'b2'],
  );
  assert.deepEqual(
    filterMobileSchedules(rules, 'bot').map((r) => r.id),
    ['b1', 'b2'],
  );
  assert.deepEqual(
    filterMobileSchedules(rules, 'flow').map((r) => r.id),
    ['f1'],
  );
});

test('Schedules IA (AC-3): resolveScheduleTargetMeta and buildScheduleTargetHref distinguish BOT, Flow, delivery mode, and missing targets', () => {
  const bots = new Map<string, MobileBotSummary>([['bot-1', { id: 'bot-1', name: 'Researcher' }]]);
  const flows = new Map<string, MobileFlowSummary>([
    ['flow-1', { id: 'flow-1', version: 2, name: 'Daily Digest', paused: true }],
  ]);
  const sessionsByBot: Record<string, MobileConversationItem[]> = {
    'bot-1': [{ id: 'sess-42', botId: 'bot-1', title: 'Morning Desk' }],
  };

  const botInChat = resolveScheduleTargetMeta(
    makeRule({ id: 's1', name: 'Brief', mode: 'bot', targetId: 'bot-1', sessionId: 'sess-42' }),
    bots,
    flows,
    sessionsByBot,
  );
  assert.equal(botInChat.mode, 'bot');
  assert.equal(botInChat.targetName, 'Researcher');
  assert.equal(botInChat.deliveryMode, 'conversation');
  assert.equal(botInChat.sessionTitle, 'Morning Desk');
  assert.equal(botInChat.missing, false);
  assert.equal(buildScheduleTargetHref(botInChat), '/bots/bot-1?sessionId=sess-42');

  const botBg = resolveScheduleTargetMeta(
    makeRule({ id: 's2', name: 'Audit', mode: 'bot', targetId: 'bot-1' }),
    bots,
    flows,
    sessionsByBot,
  );
  assert.equal(botBg.deliveryMode, 'background');
  assert.equal(buildScheduleTargetHref(botBg), '/bots/bot-1');

  const pausedFlow = resolveScheduleTargetMeta(
    makeRule({ id: 's3', name: 'Digest', mode: 'flow', targetId: 'flow-1' }),
    bots,
    flows,
  );
  assert.equal(pausedFlow.mode, 'flow');
  assert.equal(pausedFlow.flowPaused, true);
  assert.equal(buildScheduleTargetHref(pausedFlow), '/flows/flow-1');

  const missingBot = resolveScheduleTargetMeta(
    makeRule({ id: 's4', name: 'Orphan', mode: 'bot', targetId: 'deleted-bot' }),
    bots,
    flows,
  );
  assert.equal(missingBot.missing, true);
  assert.equal(buildScheduleTargetHref(missingBot), null);
});

test('Schedules IA (AC-4): normalizeScheduleList merges occurrences and resolveScheduleIssueBadge surfaces failures only', () => {
  const normalized = normalizeScheduleList({
    rules: [
      { id: 'r1', version: 1, name: 'Fail Rule', mode: 'flow', targetId: 'f1', enabled: true, frequency: 'daily' },
      { id: 'r2', version: 1, name: 'Miss Rule', mode: 'bot', targetId: 'b1', enabled: true, frequency: 'daily' },
      { id: 'r3', version: 1, name: 'Ok Rule', mode: 'bot', targetId: 'b1', enabled: true, frequency: 'daily' },
    ],
    occurrences: [
      {
        id: 'o1',
        scheduleId: 'r1',
        status: 'claimed',
        runStatus: 'completed',
        actualStartedAt: 1000,
        nominalLocal: '2026-12-05T08:00',
      },
      {
        id: 'o2',
        scheduleId: 'r1',
        status: 'claimed',
        runStatus: 'failed',
        actualStartedAt: 2000,
        nominalLocal: '2026-12-05T09:00',
        runId: 'run-fail',
      },
      {
        id: 'o3',
        scheduleId: 'r2',
        status: 'missed',
        scheduledForUtc: 1500,
        nominalLocal: '2026-12-05T08:30',
        reason: 'APP_UNAVAILABLE',
      },
      {
        id: 'o4',
        scheduleId: 'r3',
        status: 'claimed',
        runStatus: 'completed',
        actualStartedAt: 3000,
        nominalLocal: '2026-12-05T10:00',
      },
    ],
  });

  assert.equal(normalized.length, 3);
  assert.deepEqual(resolveScheduleIssueBadge(normalized[0]!), {
    labelKey: 'mobile.flows.scheduleLastFailed',
    tone: 'danger',
  });
  assert.deepEqual(resolveScheduleIssueBadge(normalized[1]!), {
    labelKey: 'mobile.flows.scheduleLastMissed',
    tone: 'warning',
  });
  assert.equal(resolveScheduleIssueBadge(normalized[2]!), null);
});

test('Schedules IA (AC-5): formatSchedulesEntrySummary produces concise EN and zh-CN summaries', () => {
  const nowMs = new Date(2026, 11, 5, 8, 0, 0).getTime();
  const nextSameDay = new Date(2026, 11, 5, 9, 30, 0).getTime();

  assert.equal(formatSchedulesEntrySummary([], 'en', nowMs), 'None');
  assert.equal(formatSchedulesEntrySummary([], 'zh-CN', nowMs), '暂无');

  const pausedOnly = [makeRule({ id: 'p1', name: 'P', enabled: false })];
  assert.equal(formatSchedulesEntrySummary(pausedOnly, 'en', nowMs), '1 paused');
  assert.equal(formatSchedulesEntrySummary(pausedOnly, 'zh-CN', nowMs), '1 条已暂停');

  const active = [
    makeRule({ id: 'a1', name: 'A1', enabled: true, nextAt: nextSameDay }),
    makeRule({ id: 'a2', name: 'A2', enabled: true, nextAt: nextSameDay + 3_600_000 }),
  ];
  assert.match(formatSchedulesEntrySummary(active, 'en', nowMs), /^2 active · Next 09:30$/);
  assert.match(formatSchedulesEntrySummary(active, 'zh-CN', nowMs), /^2 条启用 · 下次 09:30$/);
});

test('Schedules IA (AC-6): tabletShell classifies /schedules routes and keeps root stack navigation safe', () => {
  const listCtx = resolveTabletRouteContext('/schedules');
  assert.equal(listCtx.domain, 'schedules');
  assert.equal(listCtx.isDetail, false);
  assert.equal(listCtx.supportsSplitMaster, true);
  assert.equal(listCtx.activeEntityKind, null);

  const detailCtx = resolveTabletRouteContext('/schedules/sched-42');
  assert.equal(detailCtx.domain, 'schedules');
  assert.equal(detailCtx.isDetail, true);
  assert.equal(detailCtx.supportsSplitMaster, true);
  assert.equal(detailCtx.activeEntityKind, 'schedule');
  assert.equal(detailCtx.activeEntityId, 'sched-42');

  const botsRoot = resolveTabletRouteContext('/(tabs)/bots');
  const botDetail = resolveTabletRouteContext('/bots/b-1');
  const libraryCtx = resolveTabletRouteContext('/library');
  const runSubDetail = resolveTabletRouteContext('/flows/f-1/runs/r-1');

  assert.deepEqual(resolveTabletDomainNavigationPlan(botsRoot, 'schedules', { rootStackDepth: 1 }), {
    kind: 'push',
    href: '/schedules',
  });
  assert.deepEqual(resolveTabletDomainNavigationPlan(botDetail, 'schedules', { rootStackDepth: 2 }), {
    kind: 'replace',
    href: '/schedules',
  });
  assert.deepEqual(resolveTabletDomainNavigationPlan(libraryCtx, 'schedules', { rootStackDepth: 2 }), {
    kind: 'replace',
    href: '/schedules',
  });
  assert.deepEqual(resolveTabletDomainNavigationPlan(listCtx, 'library', { rootStackDepth: 2 }), {
    kind: 'replace',
    href: '/library',
  });
  assert.deepEqual(resolveTabletDomainNavigationPlan(listCtx, 'schedules'), { kind: 'noop' });
  assert.deepEqual(resolveTabletDomainNavigationPlan(detailCtx, 'schedules'), {
    kind: 'replace',
    href: '/schedules',
  });
  assert.deepEqual(resolveTabletDomainNavigationPlan(runSubDetail, 'schedules', { rootStackDepth: 3 }), {
    kind: 'dismissAndReplace',
    href: '/schedules',
  });
  assert.deepEqual(resolveTabletDomainNavigationPlan(detailCtx, 'bots', { canDismiss: true }), {
    kind: 'dismissToTab',
    href: '/(tabs)/bots',
  });

  // Stack depth invariants for `/schedules` (non-tab root) and depth-3 `/schedules/[id]` recovery
  assert.equal(resolveMasterSelectNavigationMode(listCtx, { rootStackDepth: 2 }), 'replace');
  assert.equal(resolveMasterSelectNavigationMode(detailCtx, { rootStackDepth: 3 }), 'dismissAndReplace');
  assert.deepEqual(resolveTabletDomainNavigationPlan(detailCtx, 'library', { rootStackDepth: 3 }), {
    kind: 'dismissAndReplace',
    href: '/library',
  });
  assert.deepEqual(resolveTabletDomainNavigationPlan(detailCtx, 'schedules', { rootStackDepth: 3 }), {
    kind: 'dismissAndReplace',
    href: '/schedules',
  });
});

test('Schedules IA (CR regression): normalizeScheduleList breaks equal-timestamp ties by nominalLocal descending and runScheduleNow forwards expectedVersion', async () => {
  const normalized = normalizeScheduleList({
    rules: [makeRule({ id: 'sch-tie', name: 'Morning Sync' })],
    occurrences: [
      {
        id: 'o-new',
        scheduleId: 'sch-tie',
        status: 'claimed',
        runStatus: 'completed',
        nominalLocal: '2026-12-05T09:00',
      },
      { id: 'o-old', scheduleId: 'sch-tie', status: 'skipped', reason: 'DST_GAP', nominalLocal: '2026-12-04T09:00' },
    ],
  });
  assert.equal(normalized[0]?.lastOutcome, 'succeeded');
  assert.equal(normalized[0]?.lastOccurrence?.nominalLocal, '2026-12-05T09:00');

  const invoked: Array<{ action: string; input: Record<string, unknown> }> = [];
  const ctrl = createFlowController({
    invoke: async <T>(action: string, input: Record<string, unknown>) => {
      invoked.push({ action, input });
      return { id: 'run-1', request: { target: { sessionId: 'sess-bg-1' } } } as T;
    },
    subscribe: async () => {},
  } as never);
  const runRes = await ctrl.runScheduleNow('sch-tie', 4);
  assert.equal(invoked[0]?.action, 'schedules.runNow');
  assert.equal(invoked[0]?.input.id, 'sch-tie');
  assert.equal(invoked[0]?.input.expectedVersion, 4);
  assert.equal(runRes?.request?.target?.sessionId, 'sess-bg-1');
});

test('Schedules IA (AC-7): offline workspace cache persists sessionId and lastOutcome while stripping prompt instruction', () => {
  const patch = buildWorkspaceMetaPatch({
    bots: [],
    botGroups: [],
    flowGroups: [],
    sidebarPrefs: null,
    groupChats: [],
    flows: [],
    schedules: [
      makeRule({
        id: 'sch-bot-1',
        name: 'Morning Report',
        mode: 'bot',
        targetId: 'bot-1',
        sessionId: 'sess-9',
        instruction: 'SECRET_PROMPT_BODY_DO_NOT_CACHE',
        lastOutcome: 'failed',
      }),
    ],
    effectiveAcl: null,
    hostCapabilities: new Set(),
    hostSummary: null,
    inboxSnapshot: null,
    language: 'en',
  });

  const cached = patch.schedules?.[0];
  assert.ok(cached);
  assert.equal(cached.sessionId, 'sess-9');
  assert.equal(cached.lastOutcome, 'failed');
  assert.equal('instruction' in cached, false);

  const hydrated = projectMetaSnapshotToMobileState({
    hostId: 'h1',
    savedAt: 1,
    bots: [],
    botGroups: [],
    flowGroups: [],
    sidebarPrefs: null,
    groupChats: [],
    flows: [],
    schedules: patch.schedules ?? [],
    hostMeta: null,
    inboxSnapshot: null,
  });
  assert.equal(hydrated.schedules[0]?.sessionId, 'sess-9');
  assert.equal(hydrated.schedules[0]?.lastOutcome, 'failed');
});

test('Schedules IA (AC-8): top-bar parity, pure Flows tab, zero sidebar modals, and CR regression invariants hold', () => {
  const botsSrc = readMobileSource('app/(tabs)/bots.tsx');
  const flowsSrc = readMobileSource('app/(tabs)/flows.tsx');
  const schedulesIndexSrc = readMobileSource('app/schedules/index.tsx');
  const scheduleDetailScreenSrc = readMobileSource('app/schedules/[scheduleId].tsx');
  const scheduleDetailViewSrc = readMobileSource('src/components/ScheduleDetailView.tsx');
  const tabletFlowsSrc = readMobileSource('src/components/TabletFlowsMasterPane.tsx');
  const tabletSchedulesSrc = readMobileSource('src/components/TabletSchedulesMasterPane.tsx');
  const editorSrc = readMobileSource('src/components/ScheduleEditorModal.tsx');
  const inspectorSrc = readMobileSource('src/components/BotInspectorModal.tsx');
  const flowScheduleActionsSrc = readMobileSource('src/context/remote-app/useFlowAndScheduleActions.ts');
  const flowStructuredSrc = readMobileSource('src/components/FlowStructuredResult.tsx');

  // Symmetric phone header Workspace Tools button on both BOTs and Flows tabs (hidden when tablet Rail is visible)
  assert.match(botsSrc, /!shell\.geometry\.showRail[\s\S]{0,120}bots\.headerWorkspaceButton/);
  assert.match(flowsSrc, /!shell\.geometry\.showRail[\s\S]{0,120}flows\.headerWorkspaceButton/);
  assert.doesNotMatch(flowsSrc, /flowsSegmentSchedules/);

  // Legacy deep link pushes `/schedules` after clearing `segment` without replacing `(tabs)`
  assert.match(flowsSrc, /router\.setParams\(\{\s*segment:\s*undefined\s*\}\)/);
  assert.match(flowsSrc, /router\.push\('\/schedules'/);
  assert.doesNotMatch(flowsSrc, /router\.replace\('\/schedules'/);

  // Cold-start safe back navigation and depth-3-safe delete exit
  assert.match(schedulesIndexSrc, /router\.canGoBack\(\)/);
  assert.match(scheduleDetailScreenSrc, /router\.canGoBack\(\)/);
  assert.match(scheduleDetailScreenSrc, /readRootStackDepth/);
  assert.match(schedulesIndexSrc, /scheduleAfterDismiss\([\s\S]{0,80}Alert\.alert/);

  // Pure Tablet Flows Master & modal-free Tablet Schedules Master with toggle error handling
  assert.doesNotMatch(tabletFlowsSrc, /flowsSegmentSchedules/);
  assert.doesNotMatch(tabletSchedulesSrc, /<(?:SafeModal|Modal|KeyboardAwareBottomSheet)\b/);
  assert.match(tabletSchedulesSrc, /toggleSchedule\(rule\)\.catch\(/);

  // ScheduleDetailView guards rapid switching with loadSeqRef
  assert.match(scheduleDetailViewSrc, /loadSeqRef/);

  // useFlowAndScheduleActions parses request.target.sessionId and passes expectedVersion
  assert.match(flowScheduleActionsSrc, /res\.request\?\.target\?\.sessionId/);
  assert.match(flowScheduleActionsSrc, /runScheduleNow\(scheduleId,\s*resolvedVersion\)/);

  // ScheduleEditorModal guards init-once, preserves BOT instruction, and preserves sessionId even when other sessions are loaded
  assert.match(editorSrc, /initializedKeyRef/);
  assert.match(editorSrc, /setInstruction\(props\.rule\.instruction \?\? ''\)/);
  assert.match(editorSrc, /scheduleEditor\.readonlyTarget/);
  assert.doesNotMatch(editorSrc, /targetChatSessions\.length === 0/);

  // BotInspectorModal provides interactive schedule management + link to all schedules
  assert.match(inspectorSrc, /botInspector\.addScheduleButton/);
  assert.match(inspectorSrc, /botInspector\.viewAllSchedulesButton/);

  // Dead ScheduleOccurrencesModal removed
  assert.doesNotMatch(flowStructuredSrc, /ScheduleOccurrencesModal/);
});
