import assert from 'node:assert/strict';
import test from 'node:test';
import type { LiveActivityDismissEvent, LiveActivityPayload } from '../../../modules/tidehand-live-activity';
import {
  bindLiveActivityPrefsStorage,
  computeLiveActivitySnapshot,
  createLiveActivityController,
  getLiveActivityEnabled,
  LIVE_ACTIVITY_ENABLED_STORAGE_KEY,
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
  assert.equal(runningFlow.entityName, 'Nightly Release Pipeline');
  assert.equal(runningFlow.detail, 'Running test suite');
  assert.equal(runningFlow.stepCompleted, 1);
  assert.equal(runningFlow.stepTotal, 3);
  assert.equal(runningFlow.runningCount, 1);
  assert.equal(runningFlow.attentionCount, 0);
  assert.equal(runningFlow.deepLink, 'tidehand://host/host-mac-1/flows/flow-1');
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
