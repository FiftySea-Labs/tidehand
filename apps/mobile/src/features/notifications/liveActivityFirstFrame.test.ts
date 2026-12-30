import assert from 'node:assert/strict';
import test from 'node:test';
import { presetAvatar } from '@tidehand/avatar-kit';
import type { LiveActivityPayload } from '../../../modules/tidehand-live-activity';
import {
  createLiveActivityController,
  type LiveActivityInputSnapshot,
  type LiveActivityNativeAdapter,
} from './liveActivityController';

const filename = 'p1-sequence-cobalt.png';
function fixture(deliver: LiveActivityNativeAdapter['startOrUpdate'] = async () => true) {
  const sent: LiveActivityPayload[] = [];
  const ended: Array<Partial<LiveActivityPayload> | undefined> = [];
  const starts = new Map<number, { fn: () => void; ms: number }>();
  let serial = 0;
  const ctrl = createLiveActivityController({
    adapter: {
      startOrUpdate: (payload) => {
        sent.push(payload);
        return deliver(payload);
      },
      end: async (payload) => {
        ended.push(payload);
        return true;
      },
      getSupportInfo: () => ({ supported: true, enabled: true, promotedSupported: false, promotedEnabled: false }),
      openPromotionSettings: () => false,
      addDismissListener: () => ({ remove() {} }),
    },
    isEnabled: () => true,
    heartbeatIntervalMs: 0,
    now: () => 1760000000000,
    scheduleTimer: (fn, ms) => {
      starts.set(++serial, { fn, ms });
      return serial as unknown as ReturnType<typeof setTimeout>;
    },
    cancelTimer: (handle) => {
      starts.delete(Number(handle));
    },
  });
  const input: LiveActivityInputSnapshot = {
    activeRuns: {
      r: {
        runId: 'r',
        status: 'running',
        startedAt: 1760000000000,
        text: '',
        reasoningText: '',
        steps: [],
        lastSeq: 1,
      },
    },
    runTargets: { r: { kind: 'flow', flowId: 'f' } },
    bots: [],
    flows: [{ id: 'f', name: 'Release', avatar: presetAvatar('sequence') }],
    groupChats: [],
    attentions: [],
    allPendingAttentions: [],
    unifiedInbox: null,
    activeHostId: 'h',
    language: 'en',
    resolveAvatarFile: () => null,
  };
  return { ctrl, sent, ended, starts, input, ready: { ...input, resolveAvatarFile: () => filename } };
}

test('a cold preset produces one complete first frame, even across duplicate running snapshots', () => {
  const { ctrl, sent, starts, input, ready } = fixture();
  ctrl.reconcile(input);
  ctrl.reconcile(input);
  assert.equal(sent.length, 0);
  assert.equal(starts.size, 1);
  const cycle = ctrl.getState().activeCycleId;
  ctrl.reconcile(ready);
  ctrl.reconcile(ready);
  assert.equal(starts.size, 0);
  assert.deepEqual(
    sent.map((p) => p.avatarFileName),
    [filename],
  );
  assert.equal(sent[0].cycleId, cycle);
  assert.equal(sent[0].startedAtEpochSec, 1760000000);
  assert.equal('avatarPending' in sent[0], false);
  ctrl.dispose();
});

test('the first deadline stays fixed, uses current content and allows one later image update', () => {
  const { ctrl, sent, starts, input, ready } = fixture();
  ctrl.reconcile(input);
  const [id, timer] = [...starts][0];
  assert.equal(timer.ms, 150);
  const flows = [{ ...input.flows[0], name: 'New name' }];
  ctrl.reconcile({ ...input, flows });
  assert.deepEqual([...starts.keys()], [id]);
  starts.delete(id);
  timer.fn();
  assert.equal(sent[0].entityName, 'New name');
  assert.equal(sent[0].avatarKind, 'initials');
  ctrl.reconcile({ ...ready, flows });
  assert.equal(sent[0].cycleId, sent[1].cycleId);
  assert.equal(sent[1].avatarFileName, filename);
  assert.equal(sent.length, 2);
  ctrl.dispose();
});

test('decision, unavailable avatar and foreground exit bypass the preset wait', () => {
  for (const action of ['decision', 'failed', 'background']) {
    const { ctrl, input, sent, starts } = fixture();
    ctrl.reconcile(input);
    if (action === 'decision')
      ctrl.reconcile({ ...input, activeRuns: { r: { ...input.activeRuns.r, status: 'waiting_input' } } });
    if (action === 'failed') ctrl.reconcile({ ...input, resolveAvatarFile: () => undefined });
    if (action === 'background') ctrl.flushPendingStart();
    assert.equal(starts.size, 0, action);
    assert.equal(sent.length, 1, action);
    assert.equal(sent[0].status, action === 'decision' ? 'attention' : 'running');
    assert.equal('avatarPending' in sent[0], false);
    ctrl.dispose();
  }
});

test('pending frames are cancelled without posting a terminal summary or resurrecting a closed cycle', () => {
  for (const action of ['idle', 'dismiss', 'disconnect', 'disable', 'dispose']) {
    const { ctrl, input, sent, ended, starts } = fixture();
    ctrl.reconcile(input);
    const [timer] = starts.values();
    if (action === 'idle') ctrl.reconcile({ ...input, activeRuns: {} });
    if (action === 'dismiss') ctrl.handleNativeDismissed(ctrl.getState().activeCycleId!);
    if (action === 'disconnect')
      ctrl.reconcile({
        ...input,
        subscriptionMode: 'disconnected',
        connectionState: { kind: 'online', route: 'relay', connectedAt: 1760000000000 },
      });
    if (action === 'disable') ctrl.setEnabled(false);
    if (action === 'dispose') ctrl.dispose();
    assert.equal(starts.size, 0, action);
    timer.fn();
    assert.equal(sent.length, 0, action);
    assert.equal(
      ended.some((p) => p?.status === 'completed'),
      false,
      action,
    );
    ctrl.dispose();
  }
});

test('failed native starts retry the current snapshot only on foreground return', async () => {
  for (const rejection of [false, true]) {
    let attempts = 0;
    const { ctrl, sent, ready } = fixture(async () => {
      if (++attempts > 1) return true;
      if (rejection) throw new Error('not in foreground');
      return false;
    });
    ctrl.reconcile(ready);
    await Promise.resolve();
    ctrl.reconcile(ready);
    assert.equal(sent.length, 1);
    ctrl.onForeground();
    ctrl.reconcile(ready);
    await Promise.resolve();
    ctrl.onForeground();
    ctrl.reconcile(ready);
    assert.equal(sent.length, 2);
    assert.deepEqual(sent[0], sent[1]);
    ctrl.dispose();
  }
});

test('late rejection and manual dismissal cannot force delivery on foreground return', async () => {
  let rejectFirst!: (accepted: boolean) => void;
  const first = new Promise<boolean>((resolve) => {
    rejectFirst = resolve;
  });
  const { ctrl, sent, ready } = fixture((p) => (p.entityName === 'Release' ? first : Promise.resolve(true)));
  ctrl.reconcile(ready);
  const latest = { ...ready, flows: [{ ...ready.flows[0], name: 'Next' }] };
  ctrl.reconcile(latest);
  rejectFirst(false);
  await Promise.resolve();
  ctrl.onForeground();
  ctrl.reconcile(latest);
  assert.equal(sent.length, 2);
  ctrl.handleNativeDismissed(sent[1].cycleId);
  ctrl.onForeground();
  ctrl.reconcile(ready);
  assert.equal(sent.length, 2);
  ctrl.dispose();
});

test('an older dismissal cannot clear suppression for the current cycle after a rejected update', async () => {
  const { ctrl, ready, sent } = fixture(async () => false);
  ctrl.reconcile(ready);
  await Promise.resolve();
  ctrl.handleNativeDismissed(sent[0].cycleId);
  ctrl.handleNativeDismissed('an-older-cycle');
  ctrl.onForeground();
  ctrl.reconcile(ready);
  assert.equal(sent.length, 1);
  ctrl.dispose();
});

test('photos never hold a new cycle and an already visible cycle does not wait for another preset', () => {
  const { ctrl, input, sent, starts } = fixture();
  ctrl.reconcile({
    ...input,
    flows: [
      {
        id: 'f',
        name: 'Photo',
        avatar: { kind: 'image', version: 2, assetId: 'e'.repeat(64), mimeType: 'image/png', tone: 'cobalt' },
      },
    ],
  });
  assert.equal(sent.length, 1);
  ctrl.reconcile(input);
  assert.equal(starts.size, 0);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].entityName, 'Release');
  ctrl.dispose();
});
