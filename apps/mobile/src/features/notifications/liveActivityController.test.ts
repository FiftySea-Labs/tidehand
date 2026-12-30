import assert from 'node:assert/strict';
import test from 'node:test';
import { avatarPresets, presetAvatar } from '@tidehand/avatar-kit';
import type { LiveActivityDismissEvent, LiveActivityPayload } from '../../../modules/tidehand-live-activity';
import {
  bindLiveActivityPrefsStorage,
  computeLiveActivitySnapshot,
  createLiveActivityController,
  createLiveActivitySyncScheduler,
  getLiveActivityEnabled,
  isDisconnectedForLiveActivity,
  LIVE_ACTIVITY_ENABLED_STORAGE_KEY,
  LIVE_ACTIVITY_HEARTBEAT_MS,
  LIVE_ACTIVITY_RUNNING_THROTTLE_MS,
  resetLiveActivityPreferenceForTests,
  setLiveActivityEnabled,
  type LiveActivityInputSnapshot,
  type LiveActivityNativeAdapter,
} from './liveActivityController';
import { createPlainMmkvStorage } from '../../transport/mmkvStorage';

function makeBaseInput(overrides: Partial<LiveActivityInputSnapshot> = {}): LiveActivityInputSnapshot {
  return {
    activeRuns: {},
    runTargets: {},
    failedRunBySession: {},
    bots: [{ id: 'bot-1', name: 'Research Assistant' }],
    flows: [{ id: 'flow-1', name: 'Nightly Release Pipeline' }],
    groupChats: [{ id: 'grp-1', name: 'Launch Room' }],
    attentions: [],
    allPendingAttentions: [],
    unifiedInbox: null,
    activeHostId: 'host-mac-1',
    language: 'en',
    nowMs: 1_760_000_000_000,
    ...overrides,
  };
}

function createFakeAdapter() {
  const started: LiveActivityPayload[] = [];
  const ended: Array<Partial<LiveActivityPayload> & { immediate?: boolean }> = [];
  let dismissListener: ((ev: LiveActivityDismissEvent) => void) | null = null;

  const adapter: LiveActivityNativeAdapter = {
    getSupportInfo: () => ({
      supported: true,
      enabled: true,
      promotedSupported: true,
      promotedEnabled: true,
    }),
    startOrUpdate: async (payload) => {
      started.push(payload);
      return true;
    },
    end: async (payload) => {
      ended.push(payload ?? { immediate: true });
      return true;
    },
    openPromotionSettings: () => true,
    addDismissListener: (listener) => {
      dismissListener = listener;
      return {
        remove: () => {
          dismissListener = null;
        },
      };
    },
  };

  return {
    adapter,
    started,
    ended,
    emitDismiss(cycleId: string) {
      dismissListener?.({ cycleId });
    },
  };
}

test('computeLiveActivitySnapshot builds running Flow progress and attention priority without lock-screen L1 approve actions', () => {
  const runningFlow = computeLiveActivitySnapshot(
    makeBaseInput({
      activeRuns: {
        'run-flow-1': {
          runId: 'run-flow-1',
          status: 'running',
          text: '',
          reasoningText: '',
          startedAt: 1_760_000_000_000,
          steps: [
            { id: 's1', title: 'Fetch repo', status: 'succeeded' },
            { id: 's2', title: 'Run integration tests', status: 'running', summary: 'Running test suite' },
            { id: 's3', title: 'Publish artifact', status: 'pending' },
          ],
          lastSeq: 5,
        },
      },
      runTargets: {
        'run-flow-1': { kind: 'flow', flowId: 'flow-1' },
      },
    }),
  );

  assert.ok(runningFlow);
  assert.equal(runningFlow.status, 'running');
  assert.equal(runningFlow.entityKind, 'flow');
  assert.equal(runningFlow.entityName, 'Nightly Release Pipeline');
  assert.equal(runningFlow.detail, 'Run integration tests');
  assert.equal(runningFlow.progressMode, 'determinate');
  assert.equal(runningFlow.stepCompleted, 1);
  assert.equal(runningFlow.stepTotal, 3);
  assert.equal(runningFlow.runningCount, 1);
  assert.equal(runningFlow.attentionCount, 0);
  assert.equal(runningFlow.deepLink, 'tidehand://host/host-mac-1/flows/flow-1/runs/run-flow-1');
  assert.equal(runningFlow.shortCriticalText, '1/3');

  // High-risk L1 approval takes visual priority and NEVER exposes quick-approve action fields;
  // deep link opens TideHand directly for unlocked review.
  const attentionSnap = computeLiveActivitySnapshot(
    makeBaseInput({
      activeRuns: {
        'run-bot-1': {
          runId: 'run-bot-1',
          status: 'waiting_approval',
          text: '',
          reasoningText: '',
          startedAt: 1_760_000_000_000,
          steps: [],
          lastSeq: 2,
        },
      },
      runTargets: {
        'run-bot-1': { kind: 'bot', botId: 'bot-1', sessionId: 'sess-1' },
      },
      attentions: [
        {
          id: 'att-l1',
          runId: 'run-bot-1',
          kind: 'approval',
          status: 'pending',
          createdAt: 1_760_000_010_000,
          version: 1,
          details: {
            title: 'Delete production bucket\nrm -rf /data',
            riskLevel: 'high',
            requiresUnlock: true,
          },
        },
      ],
    }),
  );

  assert.ok(attentionSnap);
  assert.equal(attentionSnap.status, 'attention');
  assert.equal(attentionSnap.attentionCount, 1);
  assert.equal(attentionSnap.deepLink, 'tidehand://host/host-mac-1/attention/att-l1');
  assert.doesNotMatch(attentionSnap.deepLink, /quickAction=/);
  assert.equal('quickActions' in (attentionSnap as Record<string, unknown>), false);
  assert.equal(attentionSnap.entityName.includes('\n'), false);
  assert.equal(attentionSnap.publicBody, 'TideHand needs your attention');
});

test('createLiveActivityController transitions running -> attention -> completed -> auto-end after 20s and deduplicates identical updates', () => {
  const fake = createFakeAdapter();
  const scheduled: { fn: (() => void) | null; ms: number } = { fn: null, ms: 0 };
  const nowVal = 1_760_000_000_000;

  const ctrl = createLiveActivityController({
    adapter: fake.adapter,
    isEnabled: () => true,
    now: () => nowVal,
    terminalHoldMs: 20_000,
    scheduleTimer: (fn, ms) => {
      scheduled.fn = fn;
      scheduled.ms = ms;
      return 1 as unknown as ReturnType<typeof setTimeout>;
    },
    cancelTimer: () => {
      scheduled.fn = null;
    },
  });

  const runningInput = makeBaseInput({
    activeRuns: {
      'run-1': {
        runId: 'run-1',
        status: 'running',
        text: '',
        reasoningText: '',
        startedAt: nowVal,
        steps: [],
        lastSeq: 1,
      },
    },
    runTargets: {
      'run-1': { kind: 'bot', botId: 'bot-1', sessionId: 'sess-1' },
    },
  });

  ctrl.reconcile(runningInput);
  // Duplicate identical reconcile must NOT push another native update.
  ctrl.reconcile(runningInput);
  assert.equal(fake.started.length, 1);
  assert.equal(fake.started[0]!.status, 'running');
  const cycleId = fake.started[0]!.cycleId;

  // Transition to attention inside the same cycle.
  ctrl.reconcile(
    makeBaseInput({
      activeRuns: runningInput.activeRuns,
      runTargets: runningInput.runTargets,
      attentions: [
        {
          id: 'att-1',
          runId: 'run-1',
          kind: 'approval',
          status: 'pending',
          createdAt: nowVal + 1000,
          version: 1,
          details: { summary: 'Approve shell command' },
        },
      ],
    }),
  );
  assert.equal(fake.started.length, 2);
  assert.equal(fake.started[1]!.status, 'attention');
  assert.equal(fake.started[1]!.cycleId, cycleId);

  // All runs & attentions settle -> sends terminal completed state and schedules 20s auto-end.
  ctrl.reconcile(makeBaseInput());
  assert.equal(fake.ended.length, 1);
  assert.equal(fake.ended[0]!.status, 'completed');
  assert.equal(fake.ended[0]!.immediate, false);
  assert.equal(scheduled.ms, 20_000);
  assert.ok(scheduled.fn);

  // Fire 20s timer -> immediate end & back to idle.
  scheduled.fn();
  assert.equal(fake.ended.length, 2);
  assert.equal(fake.ended[1]!.immediate, true);
  assert.equal(ctrl.getState().lastStatus, 'idle');

  ctrl.dispose();
});

test('createLiveActivityController transitions to failed terminal state when cycle run fails', () => {
  const fake = createFakeAdapter();
  const ctrl = createLiveActivityController({
    adapter: fake.adapter,
    isEnabled: () => true,
    scheduleTimer: () => 1 as unknown as ReturnType<typeof setTimeout>,
    cancelTimer: () => {},
  });

  ctrl.reconcile(
    makeBaseInput({
      activeRuns: {
        'run-fail': {
          runId: 'run-fail',
          status: 'running',
          text: '',
          reasoningText: '',
          startedAt: 1_760_000_000_000,
          steps: [],
          lastSeq: 1,
        },
      },
      runTargets: {
        'run-fail': { kind: 'bot', botId: 'bot-1', sessionId: 'sess-1' },
      },
    }),
  );
  assert.equal(fake.started.length, 1);

  ctrl.reconcile(
    makeBaseInput({
      activeRuns: {
        'run-fail': {
          runId: 'run-fail',
          status: 'failed',
          text: '',
          reasoningText: '',
          startedAt: 1_760_000_000_000,
          endedAt: 1_760_000_005_000,
          steps: [],
          lastSeq: 2,
          error: 'TOOL_ERROR',
        },
      },
      runTargets: {
        'run-fail': { kind: 'bot', botId: 'bot-1', sessionId: 'sess-1' },
      },
    }),
  );

  assert.equal(fake.ended.length, 1);
  assert.equal(fake.ended[0]!.status, 'failed');
  assert.equal(fake.ended[0]!.immediate, false);
  ctrl.dispose();
});

test('manual swipe-dismiss suppresses re-posting for the same run cycle and resumes cleanly on a new cycle', () => {
  const fake = createFakeAdapter();
  let nowVal = 1_760_000_000_000;
  const ctrl = createLiveActivityController({
    adapter: fake.adapter,
    isEnabled: () => true,
    now: () => nowVal,
    scheduleTimer: () => 1 as unknown as ReturnType<typeof setTimeout>,
    cancelTimer: () => {},
  });

  const makeRun = (runId: string, stepTitle: string) =>
    makeBaseInput({
      activeRuns: {
        [runId]: {
          runId,
          status: 'running',
          text: '',
          reasoningText: '',
          startedAt: nowVal,
          steps: [{ id: 's1', title: stepTitle, status: 'running' }],
          lastSeq: 1,
        },
      },
      runTargets: {
        [runId]: { kind: 'bot', botId: 'bot-1', sessionId: 'sess-1' },
      },
    });

  ctrl.reconcile(makeRun('run-a', 'Step 1'));
  assert.equal(fake.started.length, 1);
  const firstCycleId = fake.started[0]!.cycleId;

  // User swipes away Live Activity -> further updates in same cycle are suppressed.
  fake.emitDismiss(firstCycleId);
  ctrl.reconcile(makeRun('run-a', 'Step 2'));
  assert.equal(fake.started.length, 1);

  // Cycle ends -> does NOT re-post a terminal card after manual dismiss.
  ctrl.reconcile(makeBaseInput());
  assert.equal(fake.ended.length, 0);

  // Brand-new run cycle starts -> Live Activity resumes with a fresh cycleId.
  nowVal += 60_000;
  ctrl.reconcile(makeRun('run-b', 'Fresh task'));
  assert.equal(fake.started.length, 2);
  assert.notEqual(fake.started[1]!.cycleId, firstCycleId);

  ctrl.dispose();
});

test('Live Activity settings toggle persists in MMKV and immediately ends active Live Activity when turned off', () => {
  resetLiveActivityPreferenceForTests();
  const backing = new Map<string, string>();
  const mmkv = createPlainMmkvStorage({
    id: 'test-live-activity',
    factory: () => ({
      getString: (k) => backing.get(k),
      set: (k, v) => backing.set(k, v),
      delete: (k) => backing.delete(k),
      getAllKeys: () => [...backing.keys()],
      clearAll: () => backing.clear(),
    }),
  });
  bindLiveActivityPrefsStorage(() => mmkv);
  assert.equal(getLiveActivityEnabled(), true);

  setLiveActivityEnabled(false);
  assert.equal(getLiveActivityEnabled(), false);
  assert.equal(backing.get(LIVE_ACTIVITY_ENABLED_STORAGE_KEY), '0');

  // Re-bind simulates cold restart reading persisted '0' synchronously from MMKV.
  resetLiveActivityPreferenceForTests();
  bindLiveActivityPrefsStorage(() => mmkv);
  assert.equal(getLiveActivityEnabled(), false);

  // Controller ends active Live Activity immediately on disable.
  const fake = createFakeAdapter();
  const ctrl = createLiveActivityController({
    adapter: fake.adapter,
    isEnabled: () => true,
  });
  ctrl.reconcile(
    makeBaseInput({
      activeRuns: {
        'run-1': {
          runId: 'run-1',
          status: 'running',
          text: '',
          reasoningText: '',
          startedAt: 1_760_000_000_000,
          steps: [],
          lastSeq: 1,
        },
      },
      runTargets: { 'run-1': { kind: 'bot', botId: 'bot-1', sessionId: 'sess-1' } },
    }),
  );
  assert.equal(fake.started.length, 1);

  ctrl.setEnabled(false);
  assert.equal(fake.ended.length, 1);
  assert.equal(fake.ended[0]!.immediate, true);

  ctrl.dispose();
  resetLiveActivityPreferenceForTests();
});

test('cold-start idle reconcile sweeps orphaned native Live Activity once and never repeats on subsequent idle ticks', () => {
  const fake = createFakeAdapter();
  const ctrl = createLiveActivityController({
    adapter: fake.adapter,
    isEnabled: () => true,
  });

  // Cold start with no active runs or attentions sweeps any orphaned Live Activity immediately once.
  ctrl.reconcile(makeBaseInput());
  assert.equal(fake.ended.length, 1);
  assert.equal(fake.ended[0]!.immediate, true);

  // Subsequent idle reconciles do not spam native end calls.
  ctrl.reconcile(makeBaseInput());
  ctrl.reconcile(makeBaseInput());
  assert.equal(fake.ended.length, 1);
  ctrl.dispose();
});

test('host disconnect or unpair immediately resets Live Activity to idle without emitting a 20s Completed card', () => {
  const fake = createFakeAdapter();
  const ctrl = createLiveActivityController({
    adapter: fake.adapter,
    isEnabled: () => true,
    scheduleTimer: () => 1 as unknown as ReturnType<typeof setTimeout>,
    cancelTimer: () => {},
  });

  ctrl.reconcile(
    makeBaseInput({
      connectionState: { kind: 'online', route: 'lan', connectedAt: 1_760_000_000_000 },
      activeRuns: {
        'run-1': {
          runId: 'run-1',
          status: 'running',
          text: '',
          reasoningText: '',
          startedAt: 1_760_000_000_000,
          steps: [],
          lastSeq: 1,
        },
      },
      runTargets: { 'run-1': { kind: 'bot', botId: 'bot-1', sessionId: 'sess-1' } },
    }),
  );
  assert.equal(fake.started.length, 1);

  // Host transitions to host_offline -> immediate reset to idle (no "completed" terminal status).
  ctrl.reconcile(makeBaseInput({ connectionState: { kind: 'host_offline', reason: 'offline' } }));
  assert.equal(fake.ended.length, 1);
  assert.equal(fake.ended[0]!.immediate, true);
  assert.equal(fake.ended[0]!.status, undefined);
  assert.equal(ctrl.getState().lastStatus, 'idle');

  // Repeat with unpaired transition.
  ctrl.reconcile(
    makeBaseInput({
      connectionState: { kind: 'online', route: 'relay', connectedAt: 1_760_000_010_000 },
      activeRuns: {
        'run-2': {
          runId: 'run-2',
          status: 'running',
          text: '',
          reasoningText: '',
          startedAt: 1_760_000_010_000,
          steps: [],
          lastSeq: 1,
        },
      },
      runTargets: { 'run-2': { kind: 'bot', botId: 'bot-1', sessionId: 'sess-1' } },
    }),
  );
  assert.equal(fake.started.length, 2);
  ctrl.reconcile(makeBaseInput({ connectionState: { kind: 'unpaired' } }));
  assert.equal(fake.ended.length, 2);
  assert.equal(fake.ended[1]!.immediate, true);
  assert.equal(ctrl.getState().lastStatus, 'idle');
  ctrl.dispose();
});

test('missing stream.startedAt pins cycleStartedAtMs across ticks so deduplication holds and timer never resets', () => {
  const fake = createFakeAdapter();
  let nowVal = 1_760_000_000_000;
  const ctrl = createLiveActivityController({
    adapter: fake.adapter,
    isEnabled: () => true,
    now: () => nowVal,
  });

  const makeRunWithoutStartedAt = () =>
    makeBaseInput({
      nowMs: undefined,
      activeRuns: {
        'run-nostart': {
          runId: 'run-nostart',
          status: 'running',
          text: 'streaming tokens',
          reasoningText: '',
          steps: [],
          lastSeq: 1,
        },
      },
      runTargets: { 'run-nostart': { kind: 'bot', botId: 'bot-1', sessionId: 'sess-1' } },
    });

  ctrl.reconcile(makeRunWithoutStartedAt());
  assert.equal(fake.started.length, 1);
  const initialStartedEpoch = fake.started[0]!.startedAtEpochSec;
  assert.equal(initialStartedEpoch, Math.floor(1_760_000_000_000 / 1000));

  // Advance clock by 5 seconds without startedAt -> startedAtEpochSec remains pinned & deduplicated!
  nowVal += 5_000;
  ctrl.reconcile(makeRunWithoutStartedAt());
  assert.equal(fake.started.length, 1);

  // Even when a step changes later in the cycle, startedAtEpochSec stays anchored to cycle start.
  nowVal += 5_000;
  ctrl.reconcile(
    makeBaseInput({
      nowMs: undefined,
      activeRuns: {
        'run-nostart': {
          runId: 'run-nostart',
          status: 'running',
          text: 'more tokens',
          reasoningText: '',
          steps: [{ id: 's1', title: 'Analyzing files', status: 'running' }],
          lastSeq: 2,
        },
      },
      runTargets: { 'run-nostart': { kind: 'bot', botId: 'bot-1', sessionId: 'sess-1' } },
    }),
  );
  assert.equal(fake.started.length, 2);
  assert.equal(fake.started[1]!.startedAtEpochSec, initialStartedEpoch);
  ctrl.dispose();
});

test('createLiveActivitySyncScheduler throttles bursty running updates to 1500ms while keeping flushNow immediate', () => {
  assert.equal(LIVE_ACTIVITY_RUNNING_THROTTLE_MS, 1_500);
  let nowVal = 10_000;
  let flushCount = 0;
  let pendingFn: (() => void) | null = null;
  let pendingDelay = 0;

  const scheduler = createLiveActivitySyncScheduler({
    throttleMs: LIVE_ACTIVITY_RUNNING_THROTTLE_MS,
    now: () => nowVal,
    scheduleTimer: (fn, ms) => {
      pendingFn = fn;
      pendingDelay = ms;
      return 1 as unknown as ReturnType<typeof setTimeout>;
    },
    cancelTimer: () => {
      pendingFn = null;
    },
    onFlush: () => {
      flushCount += 1;
    },
  });

  // Leading running update fires immediately.
  scheduler.scheduleRunning();
  assert.equal(flushCount, 1);
  assert.equal(pendingFn, null);

  // Burst of rapid token ticks within 1500ms coalesces into a single trailing timer.
  nowVal += 250;
  scheduler.scheduleRunning();
  nowVal += 250;
  scheduler.scheduleRunning();
  assert.equal(flushCount, 1);
  assert.equal(pendingDelay, 1_250);
  assert.ok(pendingFn);

  // Trailing timer fires once.
  nowVal += 1_250;
  (pendingFn as () => void)();
  assert.equal(flushCount, 2);

  // Attention / terminal flushNow cancels any pending timer and executes immediately.
  nowVal += 100;
  scheduler.scheduleRunning();
  assert.ok(pendingFn);
  scheduler.flushNow();
  assert.equal(flushCount, 3);
  assert.equal(pendingFn, null);
  scheduler.dispose();
});

test('screenshot regression: BOT run with 11 confirmed steps and raw JSON run_shell summary renders clean Chinese intent with no 0/12 bar', () => {
  const confirmedSteps = Array.from({ length: 11 }, (_, idx) => ({
    id: `s-${idx + 1}`,
    name: 'read_file',
    title: `Read file-${idx + 1}.ts`,
    status: 'confirmed',
  }));
  const snap = computeLiveActivitySnapshot(
    makeBaseInput({
      language: 'zh-CN',
      bots: [
        {
          id: 'bot-adou',
          name: '阿斗',
          avatar: { kind: 'initials', version: 2, tone: 'coral' },
        },
      ],
      activeRuns: {
        'run-adou': {
          runId: 'run-adou',
          status: 'running',
          text: '',
          reasoningText: '',
          startedAt: 1_760_000_000_000,
          steps: [
            ...confirmedSteps,
            {
              id: 's-12',
              name: 'run_shell',
              title: 'run_shell',
              status: 'running',
              summary: '{"command":"date \\"+%Y-%m-%d %H:%M %Z\\""}',
            },
          ],
          lastSeq: 24,
        },
      },
      runTargets: {
        'run-adou': { kind: 'bot', botId: 'bot-adou', sessionId: 'sess-adou' },
      },
    }),
  );

  assert.ok(snap);
  assert.equal(snap.status, 'running');
  assert.equal(snap.phase, 'tool');
  assert.equal(snap.phaseLabel, '执行中');
  assert.equal(snap.entityKind, 'bot');
  assert.equal(snap.entityName, '阿斗');
  assert.equal(snap.avatarKind, 'initials');
  assert.equal(snap.avatarTone, 'coral');
  assert.equal(snap.avatarGlyph, '阿');
  assert.equal(snap.detail, '正在查看当前系统时间');
  assert.equal(snap.detail.includes('{'), false);
  assert.equal(snap.progressMode, 'indeterminate');
  assert.equal(snap.stepCompleted, 0);
  assert.equal(snap.stepTotal, 0);
  assert.equal(snap.shortCriticalText, '运行中');
});

test('Flow DAG uses flow.steps + stepResults for determinate progress and supports confirmed status', () => {
  const snap = computeLiveActivitySnapshot(
    makeBaseInput({
      language: 'zh-CN',
      flows: [
        {
          id: 'flow-dag',
          name: '夜间发布流程',
          avatar: { kind: 'initials', version: 2, tone: 'cobalt' },
          steps: [
            { id: 'n1', title: '拉取代码' },
            { id: 'n2', title: '安装依赖' },
            { id: 'n3', title: '执行集成测试' },
            { id: 'n4', title: '构建产物' },
            { id: 'n5', title: '发布通知' },
          ],
        },
      ],
      activeRuns: {
        'run-dag': {
          runId: 'run-dag',
          status: 'running',
          text: '',
          reasoningText: '',
          startedAt: 1_760_000_000_000,
          steps: [],
          stepResults: {
            n1: { status: 'succeeded', required: true },
            n2: { status: 'cached', required: true },
            n3: { status: 'running', required: true },
            n4: { status: 'pending', required: true },
            n5: { status: 'pending', required: false },
          },
          lastSeq: 9,
        },
      },
      runTargets: {
        'run-dag': { kind: 'flow', flowId: 'flow-dag' },
      },
    }),
  );

  assert.ok(snap);
  assert.equal(snap.entityKind, 'flow');
  assert.equal(snap.progressMode, 'determinate');
  assert.equal(snap.stepCompleted, 2);
  assert.equal(snap.stepTotal, 5);
  assert.equal(snap.detail, '执行集成测试');
  assert.equal(snap.shortCriticalText, '2/5');
});

test('BOT phases distinguish thinking, responding, attention kinds without repeating entity name, and resolve custom avatar cache', () => {
  const assetId = 'a'.repeat(64);
  const thinkingSnap = computeLiveActivitySnapshot(
    makeBaseInput({
      language: 'zh-CN',
      bots: [
        {
          id: 'bot-1',
          name: '采采分析员',
          avatar: { kind: 'image', version: 2, assetId, mimeType: 'image/png', tone: 'violet' },
        },
      ],
      avatarFilesByAssetId: { [assetId]: 'avatar-aaaaaaaaaaaaaaaa.png' },
      activeRuns: {
        'run-think': {
          runId: 'run-think',
          status: 'running',
          text: '',
          reasoningText: '1. 先核对数据\n\n- **比对近七日持仓收益变化**',
          startedAt: 1_760_000_000_000,
          steps: [],
          lastSeq: 3,
        },
      },
      runTargets: { 'run-think': { kind: 'bot', botId: 'bot-1', sessionId: 's1' } },
    }),
  );
  assert.ok(thinkingSnap);
  assert.equal(thinkingSnap.phase, 'thinking');
  assert.equal(thinkingSnap.phaseLabel, '思考中');
  assert.equal(thinkingSnap.detail, '比对近七日持仓收益变化');
  assert.equal(thinkingSnap.avatarKind, 'image');
  assert.equal(thinkingSnap.avatarFileName, 'avatar-aaaaaaaaaaaaaaaa.png');

  const replyingSnap = computeLiveActivitySnapshot(
    makeBaseInput({
      language: 'zh-CN',
      bots: [{ id: 'bot-1', name: '阿斗', avatar: { kind: 'emoji', version: 2, emoji: '🦊', tone: 'amber' } }],
      activeRuns: {
        'run-reply': {
          runId: 'run-reply',
          status: 'running',
          text: '这是非常私密的草稿内容不应该直接露在锁屏上',
          reasoningText: '',
          startedAt: 1_760_000_000_000,
          steps: [],
          lastSeq: 4,
        },
      },
      runTargets: { 'run-reply': { kind: 'bot', botId: 'bot-1', sessionId: 's1' } },
    }),
  );
  assert.ok(replyingSnap);
  assert.equal(replyingSnap.phase, 'responding');
  assert.equal(replyingSnap.phaseLabel, '回复中');
  assert.equal(replyingSnap.detail, '正在整理并输出回复…');
  assert.equal(replyingSnap.avatarKind, 'emoji');
  assert.equal(replyingSnap.avatarGlyph, '🦊');

  const shellApprovalSnap = computeLiveActivitySnapshot(
    makeBaseInput({
      language: 'zh-CN',
      bots: [{ id: 'bot-1', name: '阿斗' }],
      activeRuns: {
        'run-att': {
          runId: 'run-att',
          status: 'waiting_approval',
          text: '',
          reasoningText: '',
          startedAt: 1_760_000_000_000,
          steps: [],
          lastSeq: 5,
        },
      },
      runTargets: { 'run-att': { kind: 'bot', botId: 'bot-1', sessionId: 's1' } },
      attentions: [
        {
          id: 'att-shell',
          runId: 'run-att',
          kind: 'approval',
          status: 'pending',
          createdAt: 1_760_000_010_000,
          version: 1,
          details: { toolName: 'run_shell', entityName: '阿斗' },
        },
      ],
    }),
  );
  assert.ok(shellApprovalSnap);
  assert.equal(shellApprovalSnap.status, 'attention');
  assert.equal(shellApprovalSnap.phaseLabel, '待批准');
  assert.equal(shellApprovalSnap.detail, '请求执行终端命令，轻点进入应用审阅');
  assert.equal(shellApprovalSnap.detail.includes('阿斗'), false);
  assert.equal(shellApprovalSnap.progressMode, 'none');
});

test('CR P1 regressions: multi-attention localized phaseLabel, clock-skew clamp, Flow DAG boundaries, and Flow terminal after attention', () => {
  const nowMs = 1_760_000_000_000;
  // 1. Multi-attention phaseLabel uses localized phrase instead of bare digit, and clamps future host clock skew.
  const multiAtt = computeLiveActivitySnapshot(
    makeBaseInput({
      language: 'zh-CN',
      nowMs,
      attentions: [
        {
          id: 'att-1',
          runId: 'run-1',
          kind: 'approval',
          status: 'pending',
          createdAt: nowMs + 15_000,
          version: 1,
          details: { entityName: '阿斗' },
        },
        {
          id: 'att-2',
          runId: 'run-2',
          kind: 'input',
          status: 'pending',
          createdAt: nowMs + 20_000,
          version: 1,
          details: { entityName: '阿斗' },
        },
      ],
    }),
  );
  assert.ok(multiAtt);
  assert.equal(multiAtt.phaseLabel, '2 项待确认');
  assert.equal(multiAtt.startedAtEpochSec, Math.floor(nowMs / 1000));

  // 2. Flow with stepResults before flow.steps hydrates stays determinate.
  const unhydratedFlow = computeLiveActivitySnapshot(
    makeBaseInput({
      language: 'zh-CN',
      flows: [{ id: 'flow-unhydrated', name: '早报流程' }],
      activeRuns: {
        'run-f1': {
          runId: 'run-f1',
          status: 'running',
          text: '',
          reasoningText: '',
          startedAt: nowMs + 5_000,
          steps: [],
          stepResults: {
            a: { status: 'succeeded', required: true },
            b: { status: 'running', required: true },
            c: { status: 'pending', required: true },
          },
          lastSeq: 3,
        },
      },
      runTargets: { 'run-f1': { kind: 'flow', flowId: 'flow-unhydrated' } },
      nowMs,
    }),
  );
  assert.ok(unhydratedFlow);
  assert.equal(unhydratedFlow.progressMode, 'determinate');
  assert.equal(unhydratedFlow.stepCompleted, 1);
  assert.equal(unhydratedFlow.stepTotal, 3);
  assert.equal(unhydratedFlow.startedAtEpochSec, Math.floor(nowMs / 1000));

  // 3. Flow with known flow.steps (5) never lets 12 inner tool steps inflate denominator before stepResults arrives.
  const innerTools = Array.from({ length: 12 }, (_, idx) => ({
    id: `t-${idx}`,
    name: 'read_file',
    title: `Read doc-${idx}.md`,
    status: idx < 11 ? 'confirmed' : 'running',
  }));
  const flowWithInnerTools = computeLiveActivitySnapshot(
    makeBaseInput({
      language: 'zh-CN',
      flows: [
        {
          id: 'flow-5',
          name: '五步发布',
          steps: Array.from({ length: 5 }, (_, i) => ({ id: `n-${i}`, title: `步骤 ${i + 1}` })),
        },
      ],
      activeRuns: {
        'run-f2': {
          runId: 'run-f2',
          status: 'running',
          text: '',
          reasoningText: '',
          startedAt: nowMs,
          steps: innerTools,
          lastSeq: 12,
        },
      },
      runTargets: { 'run-f2': { kind: 'flow', flowId: 'flow-5' } },
      nowMs,
    }),
  );
  assert.ok(flowWithInnerTools);
  assert.equal(flowWithInnerTools.stepTotal, 5);
  assert.equal(flowWithInnerTools.stepCompleted, 0);

  // 4. Flow transitioning running (5 steps) -> attention -> completed retains Flow terminal completion copy.
  const fake = createFakeAdapter();
  const ctrl = createLiveActivityController({
    adapter: fake.adapter,
    isEnabled: () => true,
    now: () => nowMs,
    scheduleTimer: () => 1 as unknown as ReturnType<typeof setTimeout>,
    cancelTimer: () => {},
  });
  ctrl.reconcile(
    makeBaseInput({
      language: 'zh-CN',
      nowMs,
      flows: [
        {
          id: 'flow-5',
          name: '五步发布',
          steps: Array.from({ length: 5 }, (_, i) => ({ id: `n-${i}`, title: `步骤 ${i + 1}` })),
        },
      ],
      activeRuns: {
        'run-f3': {
          runId: 'run-f3',
          status: 'running',
          text: '',
          reasoningText: '',
          startedAt: nowMs,
          steps: [],
          stepResults: {
            'n-0': { status: 'succeeded', required: true },
            'n-1': { status: 'running', required: true },
          },
          lastSeq: 2,
        },
      },
      runTargets: { 'run-f3': { kind: 'flow', flowId: 'flow-5' } },
    }),
  );
  ctrl.reconcile(
    makeBaseInput({
      language: 'zh-CN',
      nowMs: nowMs + 2_000,
      flows: [
        {
          id: 'flow-5',
          name: '五步发布',
          steps: Array.from({ length: 5 }, (_, i) => ({ id: `n-${i}`, title: `步骤 ${i + 1}` })),
        },
      ],
      activeRuns: {
        'run-f3': {
          runId: 'run-f3',
          status: 'waiting_approval',
          text: '',
          reasoningText: '',
          startedAt: nowMs,
          steps: [],
          lastSeq: 3,
        },
      },
      runTargets: { 'run-f3': { kind: 'flow', flowId: 'flow-5' } },
      attentions: [
        {
          id: 'att-flow',
          runId: 'run-f3',
          kind: 'approval',
          status: 'pending',
          createdAt: nowMs + 2_000,
          version: 1,
          details: { toolName: 'run_shell' },
        },
      ],
    }),
  );
  ctrl.reconcile(makeBaseInput({ language: 'zh-CN', nowMs: nowMs + 5_000 }));
  assert.equal(fake.ended.length, 1);
  assert.equal(fake.ended[0]!.detail, '流程已完成 · 共 5 步');
  ctrl.dispose();
});

test('running heartbeat renews long quiet tasks every 90s without resetting cycleId/startedAt and cancels on terminal/disconnect', () => {
  assert.equal(LIVE_ACTIVITY_HEARTBEAT_MS, 90_000);
  const fake = createFakeAdapter();
  let nowVal = 1_760_000_000_000;
  let nextTimerId = 1;
  const timers = new Map<number, { fn: () => void; ms: number }>();

  const ctrl = createLiveActivityController({
    adapter: fake.adapter,
    isEnabled: () => true,
    now: () => nowVal,
    heartbeatIntervalMs: LIVE_ACTIVITY_HEARTBEAT_MS,
    scheduleTimer: (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { fn, ms });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    cancelTimer: (handle) => {
      timers.delete(handle as unknown as number);
    },
  });

  const makeQuietRun = () =>
    makeBaseInput({
      nowMs: undefined,
      connectionState: { kind: 'online', route: 'relay', connectedAt: nowVal },
      subscriptionMode: 'full',
      activeRuns: {
        'run-long': {
          runId: 'run-long',
          status: 'running',
          text: '',
          reasoningText: 'Let me search:',
          startedAt: 1_760_000_000_000,
          steps: [],
          lastSeq: 2,
        },
      },
      runTargets: { 'run-long': { kind: 'bot', botId: 'bot-1', sessionId: 'sess-1' } },
    });

  ctrl.reconcile(makeQuietRun());
  assert.equal(fake.started.length, 1);
  assert.equal(timers.size, 1);
  const initialCycleId = fake.started[0]!.cycleId;
  const initialStartedEpoch = fake.started[0]!.startedAtEpochSec;
  const firstTimerEntry = [...timers.entries()][0]!;
  assert.equal(firstTimerEntry[1].ms, LIVE_ACTIVITY_HEARTBEAT_MS);

  // Advance 90s and fire heartbeat -> refreshes native notification to extend Android setTimeoutAfter.
  nowVal += LIVE_ACTIVITY_HEARTBEAT_MS;
  timers.delete(firstTimerEntry[0]);
  firstTimerEntry[1].fn();
  assert.equal(fake.started.length, 2);
  assert.equal(fake.started[1]!.cycleId, initialCycleId);
  assert.equal(fake.started[1]!.startedAtEpochSec, initialStartedEpoch);
  assert.equal(timers.size, 1, 'Heartbeat must re-arm while run remains active');

  // Background disconnect (online connectionState + disconnected subscriptionMode) cancels heartbeat & resets without Completed banner.
  ctrl.reconcile(
    makeBaseInput({
      nowMs: undefined,
      connectionState: { kind: 'online', route: 'relay', connectedAt: 1_760_000_000_000 },
      subscriptionMode: 'disconnected',
      activeRuns: makeQuietRun().activeRuns,
      runTargets: makeQuietRun().runTargets,
    }),
  );
  assert.equal(isDisconnectedForLiveActivity({ kind: 'online', route: 'relay', connectedAt: 1 }, 'disconnected'), true);
  assert.equal(timers.size, 0);
  assert.equal(fake.ended.length, 1);
  assert.equal(fake.ended[0]!.immediate, true);
  assert.equal(fake.ended[0]!.status, undefined);
  assert.equal(ctrl.getState().lastStatus, 'idle');

  ctrl.dispose();
});

test('sweepOrphanIfIdle clears leftover native notification on foreground resume even after cold-start sweep', () => {
  let nativeHasActive = false;
  const fake = createFakeAdapter();
  fake.adapter.hasActiveNotification = () => nativeHasActive;

  const ctrl = createLiveActivityController({
    adapter: fake.adapter,
    isEnabled: () => true,
  });

  // Cold-start idle reconcile sweeps once.
  ctrl.reconcile(makeBaseInput());
  assert.equal(fake.ended.length, 1);

  // Foreground resume with no native notification active must NOT spam native end.
  nativeHasActive = false;
  ctrl.sweepOrphanIfIdle();
  assert.equal(fake.ended.length, 1);

  // Foreground resume when an orphaned native 7042 notification is still present MUST cancel it immediately.
  nativeHasActive = true;
  ctrl.sweepOrphanIfIdle();
  assert.equal(fake.ended.length, 2);
  assert.equal(fake.ended[1]!.immediate, true);

  ctrl.dispose();
});

test('heartbeat skips redundant renewal when regular updates arrive and cancels cleanly on attention, dismiss, disable, and dispose', () => {
  const fake = createFakeAdapter();
  let nowVal = 1_760_000_000_000;
  let nextTimerId = 1;
  const timers = new Map<number, { fn: () => void; ms: number }>();

  const ctrl = createLiveActivityController({
    adapter: fake.adapter,
    isEnabled: () => true,
    now: () => nowVal,
    heartbeatIntervalMs: LIVE_ACTIVITY_HEARTBEAT_MS,
    scheduleTimer: (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { fn, ms });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    cancelTimer: (handle) => {
      timers.delete(handle as unknown as number);
    },
  });

  const runInput = (stepTitle: string, waitingApproval = false) =>
    makeBaseInput({
      nowMs: undefined,
      activeRuns: {
        'run-hb': {
          runId: 'run-hb',
          status: waitingApproval ? 'waiting_approval' : 'running',
          text: '',
          reasoningText: '',
          startedAt: 1_760_000_000_000,
          steps: [{ id: 's1', title: stepTitle, status: 'running' }],
          lastSeq: 1,
        },
      },
      runTargets: { 'run-hb': { kind: 'bot', botId: 'bot-1', sessionId: 'sess-1' } },
      attentions: waitingApproval
        ? [
            {
              id: 'att-hb',
              runId: 'run-hb',
              kind: 'approval',
              status: 'pending',
              createdAt: nowVal,
              version: 1,
              details: { toolName: 'run_shell' },
            },
          ]
        : [],
    });

  // Initial running update arms heartbeat for 90s.
  ctrl.reconcile(runInput('Step 1'));
  assert.equal(fake.started.length, 1);
  assert.equal(timers.size, 1);

  // Regular update at +40s reschedules heartbeat without issuing a redundant heartbeat.
  nowVal += 40_000;
  ctrl.reconcile(runInput('Step 2'));
  assert.equal(fake.started.length, 2);
  assert.equal(timers.size, 1);
  assert.equal([...timers.values()][0]!.ms, LIVE_ACTIVITY_HEARTBEAT_MS);

  // Transition to attention cancels running heartbeat.
  nowVal += 10_000;
  ctrl.reconcile(runInput('Step 2', true));
  assert.equal(timers.size, 0);

  // Back to running re-arms heartbeat; manual swipe-dismiss cancels it.
  nowVal += 10_000;
  ctrl.reconcile(runInput('Step 3'));
  assert.equal(timers.size, 1);
  fake.emitDismiss(fake.started.at(-1)!.cycleId);
  assert.equal(timers.size, 0);

  // New cycle after idle -> disable cancels heartbeat.
  nowVal += 10_000;
  ctrl.reconcile(makeBaseInput({ nowMs: undefined }));
  ctrl.reconcile(runInput('Step 4'));
  assert.equal(timers.size, 1);
  ctrl.setEnabled(false);
  assert.equal(timers.size, 0);

  // Re-enable -> running -> dispose cancels heartbeat cleanly.
  ctrl.setEnabled(true);
  ctrl.reconcile(runInput('Step 5'));
  assert.equal(timers.size, 1);
  ctrl.dispose();
  assert.equal(timers.size, 0);
});

test('delegated read-only approvals never trigger Live Activity attention alerts and keep requester runs in calm running state', () => {
  const nowMs = 1_760_000_000_000;

  // 1. Delegated approval with no active local run produces null (no Live Activity started for bystander).
  const bystanderSnap = computeLiveActivitySnapshot(
    makeBaseInput({
      language: 'zh-CN',
      nowMs,
      attentions: [
        {
          id: 'att-del-1',
          runId: 'run-other',
          kind: 'approval',
          status: 'pending',
          createdAt: nowMs,
          version: 1,
          delegatedToOwner: true,
          approvalViewMode: 'readonly_waiting',
          details: { botName: 'Home Helper' },
        },
      ],
    }),
  );
  assert.equal(bystanderSnap, null);

  // 2. Requester's own active run paused on a delegated approval stays in calm `running` state
  //    with zero `attentionCount`, neutral waiting copy, and conversation deep link (never attention deep link).
  const requesterSnap = computeLiveActivitySnapshot(
    makeBaseInput({
      language: 'zh-CN',
      nowMs,
      activeHostId: 'host-1',
      bots: [{ id: 'bot-1', name: '家庭助手' }],
      activeRuns: {
        'run-req': {
          runId: 'run-req',
          status: 'waiting_approval',
          text: '',
          reasoningText: '',
          startedAt: nowMs - 2_000,
          steps: [],
          lastSeq: 2,
        },
      },
      runTargets: { 'run-req': { kind: 'bot', botId: 'bot-1', sessionId: 'sess-1' } },
      attentions: [
        {
          id: 'att-del-2',
          runId: 'run-req',
          kind: 'approval',
          status: 'pending',
          createdAt: nowMs - 1_000,
          version: 1,
          delegatedToOwner: true,
          approvalViewMode: 'readonly_waiting',
          canCancelRequest: true,
          details: { botName: '家庭助手' },
        },
      ],
    }),
  );
  assert.ok(requesterSnap);
  assert.equal(requesterSnap.status, 'running');
  assert.equal(requesterSnap.attentionCount, 0);
  assert.equal(requesterSnap.phaseLabel, '等待中');
  assert.equal(requesterSnap.detail, '等待管理员审批');
  assert.equal(requesterSnap.deepLink.includes('/attention/'), false);
  assert.equal(requesterSnap.deepLink.includes('/bots/bot-1/sessions/sess-1'), true);

  // 3. Even before attention.list hydrates, a non-owner with `delegate_to_owner` / `none` never escalates
  //    `waiting_approval` into an `attention` Live Activity alert.
  const preHydrateSnap = computeLiveActivitySnapshot(
    makeBaseInput({
      language: 'en',
      nowMs,
      activeHostId: 'host-1',
      effectiveAcl: {
        principalId: 'member:family',
        displayName: 'Family',
        preset: 'family',
        aclVersion: 1,
        isOwner: false,
        allowRemotePrivilegeElevation: false,
        botModes: { 'bot-1': 'chat_shared' },
        groupModes: {},
        flowModes: {},
        projectModes: {},
        capabilities: {
          canApproveTools: 'delegate_to_owner',
          workspaceBrowseAndDiff: false,
          workspaceApplyUndo: false,
          artifactDownload: true,
          attachmentUpload: true,
          canSelectBotModel: false,
          canToggleSchedules: false,
          canCreateDedicatedBot: false,
          canManageBots: false,
          canManageFlows: false,
          canManageGroups: false,
          canManageProjects: false,
          canManageSchedules: false,
          memoryAccess: 'none',
          skillAccess: 'none',
          shellAccess: 'none',
          allowTrustedMode: false,
          allowOverlayDirect: false,
          allowHostUpdates: false,
          allowHostMcpAndCua: false,
        },
      },
      bots: [{ id: 'bot-1', name: 'Home Helper' }],
      activeRuns: {
        'run-pre': {
          runId: 'run-pre',
          status: 'waiting_approval',
          text: '',
          reasoningText: '',
          startedAt: nowMs - 1_000,
          steps: [],
          lastSeq: 1,
        },
      },
      runTargets: { 'run-pre': { kind: 'bot', botId: 'bot-1', sessionId: 'sess-1' } },
      attentions: [],
    }),
  );
  assert.ok(preHydrateSnap);
  assert.equal(preHydrateSnap.status, 'running');
  assert.equal(preHydrateSnap.attentionCount, 0);
  assert.equal(preHydrateSnap.detail, 'Waiting for admin approval');

  // 4. Bystander watching another member's shared session (`activeRuns` present + `canCancelRequest: false`)
  //    MUST NOT start a Live Activity at all (`null`).
  const bystanderSharedRunSnap = computeLiveActivitySnapshot(
    makeBaseInput({
      language: 'zh-CN',
      nowMs,
      activeHostId: 'host-1',
      bots: [{ id: 'bot-1', name: '家庭助手' }],
      activeRuns: {
        'run-owner-shared': {
          runId: 'run-owner-shared',
          status: 'waiting_approval',
          text: '',
          reasoningText: '',
          startedAt: nowMs - 1_000,
          steps: [],
          lastSeq: 2,
        },
      },
      runTargets: { 'run-owner-shared': { kind: 'bot', botId: 'bot-1', sessionId: 'sess-shared' } },
      attentions: [
        {
          id: 'att-bystander',
          runId: 'run-owner-shared',
          kind: 'approval',
          status: 'pending',
          createdAt: nowMs - 500,
          version: 1,
          delegatedToOwner: true,
          approvalViewMode: 'readonly_waiting',
          canCancelRequest: false,
          details: { botName: '家庭助手' },
        },
      ],
    }),
  );
  assert.equal(bystanderSharedRunSnap, null);

  // 5. `low_risk_only` collaborator before `attention.list` hydrates MUST NOT prematurely escalate
  //    `waiting_approval` into an `attention` alert.
  const lowRiskPreHydrate = computeLiveActivitySnapshot(
    makeBaseInput({
      language: 'zh-CN',
      nowMs,
      activeHostId: 'host-1',
      effectiveAcl: {
        principalId: 'member:collab',
        displayName: 'Collaborator',
        preset: 'collaborator',
        aclVersion: 1,
        isOwner: false,
        allowRemotePrivilegeElevation: false,
        botModes: { 'bot-1': 'chat_shared' },
        groupModes: {},
        flowModes: {},
        projectModes: {},
        capabilities: {
          canApproveTools: 'low_risk_only',
          workspaceBrowseAndDiff: true,
          workspaceApplyUndo: true,
          artifactDownload: true,
          attachmentUpload: true,
          canSelectBotModel: true,
          canToggleSchedules: true,
          canCreateDedicatedBot: true,
          canManageBots: false,
          canManageFlows: false,
          canManageGroups: false,
          canManageProjects: false,
          canManageSchedules: false,
          memoryAccess: 'member_isolated',
          skillAccess: 'bound_safe',
          shellAccess: 'none',
          allowTrustedMode: false,
          allowOverlayDirect: false,
          allowHostUpdates: false,
          allowHostMcpAndCua: false,
        },
      },
      bots: [{ id: 'bot-1', name: '家庭助手' }],
      activeRuns: {
        'run-high-pre': {
          runId: 'run-high-pre',
          status: 'waiting_approval',
          text: '',
          reasoningText: '',
          startedAt: nowMs - 1_000,
          steps: [],
          lastSeq: 1,
        },
      },
      runTargets: { 'run-high-pre': { kind: 'bot', botId: 'bot-1', sessionId: 'sess-1' } },
      attentions: [],
    }),
  );
  assert.ok(lowRiskPreHydrate);
  assert.equal(lowRiskPreHydrate.status, 'running');
  assert.equal(lowRiskPreHydrate.attentionCount, 0);
  assert.equal(lowRiskPreHydrate.detail, '等待管理员审批');
});

test('computeLiveActivitySnapshot and controller resolve cached preset avatars for BOTs, Flows, and pending attentions', () => {
  const nowMs = 1_760_000_200_000;
  const botWithPreset = {
    id: 'bot-maker',
    name: '硬件创客搭档',
    avatar: { kind: 'preset' as const, id: 'pocket-bot', tone: 'sage' as const },
  };
  const flowWithPreset = {
    id: 'flow-archive',
    name: '链接归档到 Notion',
    avatar: { kind: 'preset' as const, id: 'sequence', tone: 'cobalt' as const },
  };

  // 1. Before rasterization finishes, preset falls back cleanly to initials with preserved tone.
  const uncachedSnap = computeLiveActivitySnapshot(
    makeBaseInput({
      language: 'zh-CN',
      nowMs,
      bots: [botWithPreset],
      activeRuns: {
        'run-maker-1': {
          runId: 'run-maker-1',
          status: 'running',
          text: '正在生成结构方案',
          reasoningText: '',
          startedAt: nowMs - 5_000,
          steps: [],
          lastSeq: 1,
        },
      },
      runTargets: { 'run-maker-1': { kind: 'bot', botId: 'bot-maker', sessionId: 'sess-1' } },
    }),
  );
  assert.ok(uncachedSnap);
  assert.equal(uncachedSnap.avatarKind, 'initials');
  assert.equal(uncachedSnap.avatarTone, 'sage');
  assert.equal(uncachedSnap.avatarGlyph, '硬');
  assert.equal(uncachedSnap.avatarFileName, undefined);

  // 2. Once cached in `avatarFilesByKey`, BOT preset emits `avatarKind: 'image'` with its PNG filename.
  const cachedBotSnap = computeLiveActivitySnapshot(
    makeBaseInput({
      language: 'zh-CN',
      nowMs,
      bots: [botWithPreset],
      activeRuns: {
        'run-maker-1': {
          runId: 'run-maker-1',
          status: 'running',
          text: '正在生成结构方案',
          reasoningText: '',
          startedAt: nowMs - 5_000,
          steps: [],
          lastSeq: 1,
        },
      },
      runTargets: { 'run-maker-1': { kind: 'bot', botId: 'bot-maker', sessionId: 'sess-1' } },
      avatarFilesByKey: {
        'preset:pocket-bot:sage': 'p1-pocket-bot-sage.png',
      },
    }),
  );
  assert.ok(cachedBotSnap);
  assert.equal(cachedBotSnap.avatarKind, 'image');
  assert.equal(cachedBotSnap.avatarTone, 'sage');
  assert.equal(cachedBotSnap.avatarGlyph, '硬');
  assert.equal(cachedBotSnap.avatarFileName, 'p1-pocket-bot-sage.png');

  // 3. Flow preset resolves through `avatarFilesByKey` as well.
  const cachedFlowSnap = computeLiveActivitySnapshot(
    makeBaseInput({
      language: 'zh-CN',
      nowMs,
      flows: [flowWithPreset],
      activeRuns: {
        'run-flow-1': {
          runId: 'run-flow-1',
          status: 'running',
          text: '',
          reasoningText: '',
          startedAt: nowMs - 2_000,
          steps: [{ id: 's1', title: '抓取网页', status: 'running' }],
          lastSeq: 1,
        },
      },
      runTargets: { 'run-flow-1': { kind: 'flow', flowId: 'flow-archive' } },
      avatarFilesByKey: {
        'preset:sequence:cobalt': 'p1-sequence-cobalt.png',
      },
    }),
  );
  assert.ok(cachedFlowSnap);
  assert.equal(cachedFlowSnap.entityKind, 'flow');
  assert.equal(cachedFlowSnap.avatarKind, 'image');
  assert.equal(cachedFlowSnap.avatarFileName, 'p1-sequence-cobalt.png');

  // 4. Pending attention matched by botName without active runTarget resolves preset avatar.
  const attentionPresetSnap = computeLiveActivitySnapshot(
    makeBaseInput({
      language: 'zh-CN',
      nowMs,
      bots: [botWithPreset],
      attentions: [
        {
          id: 'att-maker',
          runId: 'run-untracked-maker',
          kind: 'approval',
          status: 'pending',
          createdAt: nowMs - 1_000,
          version: 1,
          details: { botName: '硬件创客搭档', toolName: 'run_shell' },
        },
      ],
      avatarFilesByKey: {
        'preset:pocket-bot:sage': 'p1-pocket-bot-sage.png',
      },
    }),
  );
  assert.ok(attentionPresetSnap);
  assert.equal(attentionPresetSnap.status, 'attention');
  assert.equal(attentionPresetSnap.avatarKind, 'image');
  assert.equal(attentionPresetSnap.avatarFileName, 'p1-pocket-bot-sage.png');

  // 5. Legacy `avatarFilesByAssetId` stays backward-compatible for custom uploaded photos.
  const assetId = 'f'.repeat(64);
  const legacyPhotoSnap = computeLiveActivitySnapshot(
    makeBaseInput({
      nowMs,
      bots: [
        {
          id: 'bot-photo',
          name: 'Photo Bot',
          avatar: { kind: 'image', version: 2, assetId, mimeType: 'image/png', tone: 'coral' },
        },
      ],
      activeRuns: {
        'run-photo': {
          runId: 'run-photo',
          status: 'running',
          text: '',
          reasoningText: '',
          startedAt: nowMs - 1_000,
          steps: [],
          lastSeq: 1,
        },
      },
      runTargets: { 'run-photo': { kind: 'bot', botId: 'bot-photo', sessionId: 'sess-p' } },
      avatarFilesByAssetId: { [assetId]: 'avatar-ffffffffffffffff.png' },
    }),
  );
  assert.ok(legacyPhotoSnap);
  assert.equal(legacyPhotoSnap.avatarKind, 'image');
  assert.equal(legacyPhotoSnap.avatarFileName, 'avatar-ffffffffffffffff.png');

  // 6. Controller pushes an immediate update when a BOT switches presets mid-run.
  const fake = createFakeAdapter();
  const ctrl = createLiveActivityController({ adapter: fake.adapter, isEnabled: () => true, now: () => nowMs });
  const baseRunInput = makeBaseInput({
    language: 'zh-CN',
    nowMs,
    bots: [botWithPreset],
    activeRuns: {
      'run-maker-1': {
        runId: 'run-maker-1',
        status: 'running',
        text: '正在输出',
        reasoningText: '',
        startedAt: nowMs - 1_000,
        steps: [],
        lastSeq: 1,
      },
    },
    runTargets: { 'run-maker-1': { kind: 'bot', botId: 'bot-maker', sessionId: 'sess-1' } },
    avatarFilesByKey: { 'preset:pocket-bot:sage': 'p1-pocket-bot-sage.png' },
  });
  ctrl.reconcile(baseRunInput);
  assert.equal(fake.started.length, 1);
  assert.equal(fake.started[0]?.avatarFileName, 'p1-pocket-bot-sage.png');

  // Updating preset to `snail` produces a new filename and bypasses payload deduplication.
  ctrl.reconcile({
    ...baseRunInput,
    bots: [{ ...botWithPreset, avatar: { kind: 'preset', id: 'snail', tone: 'sage' } }],
    avatarFilesByKey: { 'preset:snail:sage': 'p1-snail-sage.png' },
  });
  assert.equal(fake.started.length, 2);
  assert.equal(fake.started[1]?.avatarFileName, 'p1-snail-sage.png');
  ctrl.dispose();
});

test('only the displayed run resolves an avatar even when the active roster exceeds disk capacity', () => {
  const bots = avatarPresets('bot')
    .slice(0, 59)
    .map(({ id }) => ({ id, name: id, avatar: presetAvatar(id) }));
  const input = makeBaseInput({ bots });
  const resolved: string[] = [];
  input.resolveAvatarFile = (_config, _kind, name) => {
    resolved.push(name);
    return 'p1-sequence-cobalt.png';
  };
  for (let i = 0; i < 60; i++) {
    const runId = 'run ' + i;
    input.activeRuns[runId] = {
      runId,
      startedAt: 1000 + i,
      status: 'running',
      text: '',
      reasoningText: '',
      steps: [],
      lastSeq: 1,
    };
    input.runTargets[runId] =
      i === 0 ? { kind: 'flow', flowId: 'flow-1' } : { kind: 'bot', botId: bots[i - 1]!.id, sessionId: 's' + i };
  }
  const { adapter, started } = createFakeAdapter();
  const controller = createLiveActivityController({ adapter, isEnabled: () => false });
  try {
    controller.reconcile(input);
    assert.deepEqual(resolved, []);
    controller.setEnabled(true);
    controller.reconcile(input);
    assert.deepEqual(resolved, ['Nightly Release Pipeline']);
    assert.equal(started[0]?.avatarFileName, 'p1-sequence-cobalt.png');
    assert.equal(started[0]?.deepLink, 'tidehand://host/host-mac-1/flows/flow-1/runs/run%200');
    assert.equal(started[0]?.runningCount, 60);
    assert.equal('resolveAvatarFile' in started[0]!, false);
  } finally {
    controller.dispose();
  }
});

test('a pending Flow resolved by entityName warms its own badge and keeps its review link', () => {
  const chosen: string[] = [];
  const snapshot = computeLiveActivitySnapshot(
    makeBaseInput({
      attentions: [
        {
          id: 'decision',
          version: 1,
          runId: 'untracked',
          kind: 'approval',
          status: 'pending',
          createdAt: 1000,
          details: { entityName: 'Nightly Release Pipeline' },
        },
      ],
      resolveAvatarFile: (_config, kind, name) => {
        chosen.push(kind + '/' + name);
        return 'p1-sequence-cobalt.png';
      },
    }),
  );
  assert.deepEqual(chosen, ['flow/Nightly Release Pipeline']);
  assert.equal(snapshot?.avatarKind, 'image');
  assert.equal(snapshot?.deepLink, 'tidehand://host/host-mac-1/attention/decision');
});

test('a pending decision on another host never borrows an active host portrait', () => {
  const snapshot = computeLiveActivitySnapshot(
    makeBaseInput({
      allPendingAttentions: [
        {
          id: 'other-approval',
          version: 1,
          runId: 'same-run',
          hostId: 'other-host',
          hostAlias: 'Other',
          kind: 'approval',
          status: 'pending',
          createdAt: 1000,
          details: { entityName: 'Research Assistant' },
        },
      ],
      runTargets: { 'same-run': { kind: 'bot', botId: 'bot-1', sessionId: 's' } },
      resolveAvatarFile: () => 'active-host-photo.png',
    }),
  );
  assert.equal(snapshot?.avatarFileName, undefined);
  assert.equal(snapshot?.avatarKind, 'initials');
  assert.equal(snapshot?.avatarGlyph, 'R');
  assert.equal(snapshot?.deepLink, 'tidehand://host/other-host/attention/other-approval');
});
