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
import {
  createBotConversationsLoader,
  type BotConversationsListController,
  type InFlightBotConversationLoad,
} from './context/remote-app/botConversationListLoader';
import {
  createBotChatController,
  type MobileBotSummary,
  type MobileConversationItem,
} from './features/bots/botChatStore';
import {
  resolveMasterSelectNavigationMode,
  resolveTabletDomainNavigationPlan,
  resolveTabletRouteContext,
} from './features/navigation/tabletShell';
import {
  buildVisibleDeliverySessions,
  filterActiveBotChatSessions,
  isScheduleDeliverySubmittable,
  mergeBotConversations,
  resolveAutoSelectedSessionId,
  resolveSavedScheduleSessionId,
} from './features/schedules/scheduleDelivery';
import {
  buildScheduleTargetHref,
  countSchedulesByMode,
  filterMobileSchedules,
  formatScheduleOccurrenceSubtitle,
  formatSchedulesEntrySummary,
  resolveScheduleIssueBadge,
  resolveScheduleOccurrenceTone,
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
        silentByDefault: true,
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
  assert.equal(cached.silentByDefault, true);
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
  assert.equal(hydrated.schedules[0]?.silentByDefault, true);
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

  // Symmetric phone header Workspace Tools button across BOTs, Flows, and Projects tabs (hidden when tablet Rail is visible)
  const rootHeaderSrc = readMobileSource('src/components/MobileRootTabHeader.tsx');
  const projectsSrc = readMobileSource('app/(tabs)/projects.tsx');
  assert.match(rootHeaderSrc, /!props\.showRail[\s\S]{0,200}\$\{props\.testIDPrefix\}\.headerWorkspaceButton/);
  assert.match(botsSrc, /<MobileRootTabHeader[\s\S]{0,400}testIDPrefix="bots"/);
  assert.match(flowsSrc, /<MobileRootTabHeader[\s\S]{0,400}testIDPrefix="flows"/);
  assert.match(projectsSrc, /<MobileRootTabHeader[\s\S]{0,400}testIDPrefix="projects"/);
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

test('Schedules result delivery (regression): merge, filter, pin selected beyond cap, and classify pending/unavailable bound sessions', () => {
  const cached: MobileConversationItem[] = [
    { id: 's-1', botId: 'bot-1', title: 'Old Title' },
    { id: 's-other', botId: 'bot-2', title: 'Other Bot Chat' },
  ];
  const fetched: MobileConversationItem[] = [
    { id: 's-1', botId: 'bot-1', title: 'Fresh Title' },
    { id: 's-2', botId: 'bot-1', title: 'Archived Chat', archived: true },
    { id: 's-3', botId: 'bot-1', title: 'Dedicated Schedule Run', purpose: 'schedule' },
    ...Array.from({ length: 14 }, (_, idx) => ({
      id: `s-extra-${idx + 1}`,
      botId: 'bot-1',
      title: `Chat #${idx + 1}`,
    })),
  ];

  const merged = mergeBotConversations(cached, fetched, 'bot-1');
  assert.equal(
    merged.some((s) => s.id === 's-other'),
    false,
  );
  assert.equal(merged.find((s) => s.id === 's-1')?.title, 'Fresh Title');

  const active = filterActiveBotChatSessions(merged, 'bot-1');
  assert.equal(
    active.some((s) => s.id === 's-2' || s.id === 's-3'),
    false,
  );
  assert.equal(active.length, 15);

  // Bound session at index 14 (beyond default maxVisible=12) must remain visible and pinned
  const visiblePinned = buildVisibleDeliverySessions({
    activeChatSessions: active,
    allTargetSessions: merged,
    selectedSessionId: 's-extra-14',
    isLoading: false,
    hasError: false,
    maxVisible: 12,
  });
  assert.equal(visiblePinned.length, 12);
  assert.equal(visiblePinned[0]?.id, 's-extra-14');
  assert.equal(visiblePinned[0]?.kind, 'active');

  // Bound session not yet in cache while loading -> pending (not falsely unavailable)
  const visibleLoading = buildVisibleDeliverySessions({
    activeChatSessions: [],
    allTargetSessions: [],
    selectedSessionId: 's-bound-42',
    isLoading: true,
    hasError: false,
  });
  assert.deepEqual(visibleLoading, [{ id: 's-bound-42', kind: 'pending' }]);

  // Bound session missing after load completes cleanly -> unavailable
  const visibleUnavailable = buildVisibleDeliverySessions({
    activeChatSessions: active,
    allTargetSessions: merged,
    selectedSessionId: 's-deleted',
    isLoading: false,
    hasError: false,
  });
  assert.equal(visibleUnavailable[0]?.id, 's-deleted');
  assert.equal(visibleUnavailable[0]?.kind, 'unavailable');

  // Bound session matched in archived/other list -> preserves real title
  const visibleArchived = buildVisibleDeliverySessions({
    activeChatSessions: active,
    allTargetSessions: merged,
    selectedSessionId: 's-2',
    isLoading: false,
    hasError: false,
  });
  assert.equal(visibleArchived[0]?.id, 's-2');
  assert.equal(visibleArchived[0]?.title, 'Archived Chat');
  assert.equal(visibleArchived[0]?.kind, 'archived_or_other');
});

test('Schedules result delivery (regression): auto-select, submit validation, and bound sessionId preservation on cold cache', () => {
  const active: MobileConversationItem[] = [
    { id: 'sess-a', botId: 'bot-1', title: 'Alpha' },
    { id: 'sess-b', botId: 'bot-1', title: 'Beta' },
  ];

  assert.equal(resolveAutoSelectedSessionId(active, '', 'sess-b'), 'sess-b');
  assert.equal(resolveAutoSelectedSessionId(active, '', 'sess-missing'), 'sess-a');
  assert.equal(resolveAutoSelectedSessionId(active, 'sess-b', 'sess-a'), 'sess-b');
  assert.equal(resolveAutoSelectedSessionId([], '', 'sess-a'), '');

  // Create mode: conversation delivery requires a valid selected session; background always submittable
  assert.equal(
    isScheduleDeliverySubmittable({
      mode: 'bot',
      deliveryMode: 'conversation',
      sessionId: '',
      targetId: 'bot-1',
      activeChatSessions: [],
      isEdit: false,
    }),
    false,
  );
  assert.equal(
    isScheduleDeliverySubmittable({
      mode: 'bot',
      deliveryMode: 'background',
      sessionId: '',
      targetId: 'bot-1',
      activeChatSessions: [],
      isEdit: false,
    }),
    true,
  );

  // Edit mode on cold cache (activeChatSessions empty): must preserve existing sessionId and stay submittable
  const existingRule = makeRule({
    id: 'sch-1',
    name: 'Daily Brief',
    mode: 'bot',
    targetId: 'bot-1',
    sessionId: 'sess-bound',
  });
  assert.equal(
    isScheduleDeliverySubmittable({
      mode: 'bot',
      deliveryMode: 'conversation',
      sessionId: 'sess-bound',
      targetId: 'bot-1',
      activeChatSessions: [],
      isEdit: true,
      existingRule,
    }),
    true,
  );
  assert.equal(
    resolveSavedScheduleSessionId({
      mode: 'bot',
      deliveryMode: 'conversation',
      sessionId: 'sess-bound',
      targetId: 'bot-1',
      activeChatSessions: [],
      isEdit: true,
      existingRule,
    }),
    'sess-bound',
  );

  // Switching existing rule to background explicitly clears sessionId
  assert.equal(
    resolveSavedScheduleSessionId({
      mode: 'bot',
      deliveryMode: 'background',
      sessionId: 'sess-bound',
      targetId: 'bot-1',
      activeChatSessions: active,
      isEdit: true,
      existingRule,
    }),
    undefined,
  );
});

test('Schedules result delivery (regression): editor always shows delivery section, loads BOT sessions on demand, and every caller wires sessions + onLoadBotSessions', () => {
  const editorSrc = readMobileSource('src/components/ScheduleEditorModal.tsx');
  const deliverySectionSrc = readMobileSource('src/components/schedules/ScheduleDeliverySection.tsx');
  const detailViewSrc = readMobileSource('src/components/ScheduleDetailView.tsx');
  const botConvActionsSrc = readMobileSource('src/context/remote-app/useBotConversationActions.ts');

  // Editor must never hide Result delivery behind cached sessions length, must load on demand with race guards,
  // and must support auto-creating a conversation without blocking submission when no active chats exist
  assert.doesNotMatch(editorSrc, /targetChatSessions\.length\s*>\s*0/);
  assert.match(editorSrc, /<ScheduleDeliverySection/);
  assert.match(editorSrc, /resolveSavedScheduleDelivery/);
  assert.match(deliverySectionSrc, /testID="scheduleEditor\.resultDeliverySection"/);
  assert.match(deliverySectionSrc, /testID="scheduleEditor\.sessionsLoading"/);
  assert.match(deliverySectionSrc, /testID="scheduleEditor\.sessionsEmptyHint"/);
  assert.match(deliverySectionSrc, /scheduleEditor\.autoCreateConversationChip/);
  assert.match(deliverySectionSrc, /testID="scheduleEditor\.sessionsErrorRow"/);
  assert.match(editorSrc, /loadedBotsRef/);
  assert.match(editorSrc, /sessionLoadSeqRef/);
  assert.match(editorSrc, /readyInitKey/);
  assert.match(editorSrc, /creatableBots/);

  // ScheduleDetailView hydrates bound BOT sessions on demand once online and renders Result delivery row
  assert.match(detailViewSrc, /onLoadBotSessions/);
  assert.match(detailViewSrc, /!isOnline\s*\|\|/);
  assert.match(detailViewSrc, /testID="scheduleDetail\.resultDeliveryRow"/);

  // useBotConversationActions exposes lightweight listBotConversations with in-flight deduplication and seq guard
  assert.match(botConvActionsSrc, /const listBotConversations = useCallback/);
  assert.match(botConvActionsSrc, /createBotConversationsLoader/);
  assert.match(botConvActionsSrc, /inFlightBotConvListRef/);

  // Every ScheduleEditorModal mount point must wire both sessions and onLoadBotSessions
  const callerPaths = [
    'app/schedules/index.tsx',
    'app/schedules/[scheduleId].tsx',
    'src/components/TabletShellModals.tsx',
    'app/flows/[flowId]/index.tsx',
    'src/components/bot-chat/BotChatScreenModals.tsx',
  ];
  for (const relPath of callerPaths) {
    const src = readMobileSource(relPath);
    assert.match(
      src,
      /<ScheduleEditorModal[\s\S]*?sessions=\{[\s\S]*?onLoadBotSessions=\{listBotConversations\}/,
      `${relPath} must wire both sessions and onLoadBotSessions to ScheduleEditorModal`,
    );
  }

  // ScheduleDetailScreen wires both onLoadBotSessions and isOnline to ScheduleDetailView
  const detailScreenSrc = readMobileSource('app/schedules/[scheduleId].tsx');
  assert.match(
    detailScreenSrc,
    /<ScheduleDetailView[\s\S]*?onLoadBotSessions=\{listBotConversations\}[\s\S]*?isOnline=\{isOnline\}/,
  );
});

test('Schedules result delivery (CR regression): listBotConversations uses read-only RPC without subscribe, rejects offline, guards reconnect/host-switch, and clears empty offline cache', async () => {
  // 1. Verify botChatStore.listConversations({ subscribe: false }) never calls client.subscribe (avoids 32-topic cap)
  const subscribedTopics: string[][] = [];
  const invokedCalls: Array<{ action: string; input: Record<string, unknown> }> = [];
  const chatCtrl = createBotChatController({
    onTopicEvent: () => () => {},
    subscribe: async (topics: string[]) => {
      subscribedTopics.push(topics);
    },
    invoke: async <T>(action: string, input: Record<string, unknown>) => {
      invokedCalls.push({ action, input });
      return [{ id: `sess-${String(input.botId)}`, botId: String(input.botId), title: 'Daily' }] as T;
    },
  } as never);

  for (let i = 1; i <= 40; i++) {
    const list = await chatCtrl.listConversations(`bot-${i}`, { subscribe: false });
    assert.equal(list.length, 1);
  }
  assert.equal(subscribedTopics.length, 0, 'read-only listConversations must not leak topic subscriptions');
  assert.equal(invokedCalls.length, 40);

  // 2. Verify createBotConversationsLoader offline rejection, in-flight dedupe, reconnect guard, and empty cache clear
  let activeCtrl: BotConversationsListController | null = null;
  let activeHostId = 'host-1';
  const convListSeqByBot = new Map<string, number>();
  const inFlightByKey = new Map<string, InFlightBotConversationLoad>();
  const projectedCommits: Array<{ botId: string; convs: MobileConversationItem[] }> = [];
  const cacheWrites: Array<{ hostId: string; patch: Record<string, unknown[]> }> = [];

  const load = createBotConversationsLoader({
    getChatCtrl: () => activeCtrl,
    getActiveHostId: () => activeHostId,
    convListSeqByBot,
    inFlightByKey,
    setProjectedBotConversations: (botId, convs) => {
      projectedCommits.push({ botId, convs });
    },
    runPageCacheWrite: (_hostId, task) => {
      void task();
    },
    saveBotConversationsCache: async (hostId, patch) => {
      cacheWrites.push({ hostId, patch });
    },
  });

  // Offline must reject with HOST_OFFLINE rather than silently resolving stale/empty cache
  await assert.rejects(
    () => load('bot-1'),
    (err: unknown) => {
      return Boolean(
        err && typeof err === 'object' && 'code' in err && (err as { code?: string }).code === 'HOST_OFFLINE',
      );
    },
  );

  // Reconnect + concurrent deduplication: old ctrl hanging promise must NOT be reused by new ctrl or commit stale data
  let resolveOld!: (items: MobileConversationItem[]) => void;
  let oldCalls = 0;
  const oldSubscribeFlags: Array<boolean | undefined> = [];
  const oldCtrl: BotConversationsListController = {
    listConversations: (_botId, options) => {
      oldCalls += 1;
      oldSubscribeFlags.push(options?.subscribe);
      return new Promise((resolve) => {
        resolveOld = resolve;
      });
    },
  };
  activeCtrl = oldCtrl;

  const pOld1 = load('bot-1');
  const pOld2 = load('bot-1');
  assert.equal(oldCalls, 1, 'concurrent calls on same ctrl must deduplicate');
  assert.deepEqual(oldSubscribeFlags, [false]);

  // Simulate reconnect on same host with a fresh ctrl returning empty [] (all conversations deleted on host)
  let newCalls = 0;
  const newCtrl: BotConversationsListController = {
    listConversations: async (_botId, options) => {
      newCalls += 1;
      assert.equal(options?.subscribe, false);
      return [];
    },
  };
  activeCtrl = newCtrl;

  const freshResult = await load('bot-1');
  assert.equal(newCalls, 1, 'reconnected ctrl must not reuse hanging promise from previous ctrl');
  assert.deepEqual(freshResult, []);
  assert.equal(projectedCommits.length, 1);
  assert.deepEqual(projectedCommits[0], { botId: 'bot-1', convs: [] });
  assert.equal(cacheWrites.length, 1, 'empty conversation list must still clear offline cache');
  assert.deepEqual(cacheWrites[0], { hostId: 'host-1', patch: { 'bot-1': [] } });

  // Late resolution from old ctrl must be ignored (must not overwrite fresh state or cache)
  resolveOld([{ id: 'stale-sess', botId: 'bot-1', title: 'Stale' }]);
  await Promise.all([pOld1, pOld2]);
  assert.equal(projectedCommits.length, 1, 'stale pre-reconnect response must not overwrite state');
  assert.equal(cacheWrites.length, 1, 'stale pre-reconnect response must not overwrite cache');

  // Host switch guard: response resolving after host switch must not commit to the new host
  let resolveSwitched!: (items: MobileConversationItem[]) => void;
  activeCtrl = {
    listConversations: () =>
      new Promise((resolve) => {
        resolveSwitched = resolve;
      }),
  };
  const pSwitch = load('bot-2');
  activeHostId = 'host-2';
  resolveSwitched([{ id: 'host1-sess', botId: 'bot-2', title: 'Host 1' }]);
  await pSwitch;
  assert.equal(projectedCommits.length, 1, 'response after host switch must not commit');
});

test('Manual schedule triggers propagate trigger metadata, clear stale failure badges on success, and format localized subtitles', async () => {
  const normalized = normalizeScheduleList({
    rules: [makeRule({ id: 'sch-manual', name: 'Daily Read' })],
    occurrences: [
      {
        id: 'sch-manual:trial:run-2',
        scheduleId: 'sch-manual',
        status: 'claimed',
        trigger: 'schedule_trial',
        runStatus: 'succeeded',
        scheduledForUtc: Date.UTC(2026, 11, 9, 7, 18, 20),
        actualStartedAt: Date.UTC(2026, 11, 9, 7, 18, 21),
        nominalLocal: '2026-12-09T15:18',
        runId: 'run-2',
      },
      {
        id: 'sch-manual:auto:run-1',
        scheduleId: 'sch-manual',
        status: 'claimed',
        runStatus: 'failed',
        scheduledForUtc: Date.UTC(2026, 11, 9, 1, 0, 0),
        actualStartedAt: Date.UTC(2026, 11, 9, 1, 0, 1),
        nominalLocal: '2026-12-09T09:00',
        runId: 'run-1',
      },
    ],
  });

  assert.equal(normalized[0]?.lastOccurrence?.trigger, 'schedule_trial');
  assert.equal(normalized[0]?.lastOccurrence?.runStatus, 'succeeded');
  assert.equal(normalized[0]?.lastOutcome, 'succeeded');
  assert.equal(resolveScheduleIssueBadge(normalized[0]!), null);

  assert.equal(resolveScheduleOccurrenceTone({ status: 'claimed', runStatus: 'running' }), 'accent');
  assert.equal(resolveScheduleOccurrenceTone({ status: 'claimed', runStatus: 'succeeded' }), 'success');
  assert.equal(resolveScheduleOccurrenceTone({ status: 'claimed', runStatus: 'failed' }), 'danger');
  assert.equal(resolveScheduleOccurrenceTone({ status: 'claimed', runStatus: 'interrupted' }), 'warning');

  assert.equal(
    formatScheduleOccurrenceSubtitle({ status: 'claimed', trigger: 'schedule_trial', runStatus: 'succeeded' }, 'zh-CN'),
    '试运行 · 成功',
  );
  assert.equal(
    formatScheduleOccurrenceSubtitle({ status: 'claimed', trigger: 'schedule_trial', runStatus: 'interrupted' }, 'en'),
    'Test run · Interrupted',
  );
  assert.equal(
    formatScheduleOccurrenceSubtitle({ status: 'missed', reason: 'APP_UNAVAILABLE' }, 'zh-CN'),
    '定时任务 · 已错过 · APP_UNAVAILABLE',
  );

  // P1-2 regression: mergeScheduleHistoryWithTrials preserves external IM channelDeliveries receipts.
  const { mergeScheduleHistoryWithTrials } = await import('./features/schedules/scheduleReadiness');
  const mergedHistory = mergeScheduleHistoryWithTrials(
    'sched-receipts',
    [
      {
        id: 'occ-r1',
        scheduleId: 'sched-receipts',
        scheduleVersion: 1,
        status: 'claimed',
        runStatus: 'succeeded',
        scheduledForUtc: Date.UTC(2026, 11, 12, 14, 0, 0),
        nominalLocal: '2026-12-12T22:00',
        runId: 'run-r1',
        channelDeliveries: [
          {
            channelId: 'ch-wx',
            channelName: '个人微信',
            platform: 'weixin',
            status: 'failed',
            errorCode: 'WEIXIN_REPLY_WINDOW_EXPIRED',
          },
        ],
      },
    ],
    [],
  );
  assert.equal(mergedHistory[0]?.channelDeliveries?.length, 1);
  assert.equal(mergedHistory[0]?.channelDeliveries?.[0]?.errorCode, 'WEIXIN_REPLY_WINDOW_EXPIRED');
});
