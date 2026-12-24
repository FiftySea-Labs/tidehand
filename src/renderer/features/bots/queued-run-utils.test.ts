import assert from 'node:assert/strict';
import test from 'node:test';
import type { Run } from '../../../shared/host';
import { isInternalProactiveReflectionRun, isUserQueuedMessageRun, selectActiveSessionRun } from './queued-run-utils';

const ACTIVE_STATUSES = new Set(['queued', 'preparing', 'running', 'waiting_approval', 'waiting_input']);

function makeRun(overrides: Omit<Partial<Run>, 'request'> & { request?: Partial<Run['request']> }): Run {
  return {
    id: 'run-1',
    status: 'running',
    lastSeq: 1,
    createdAt: Date.now(),
    text: '',
    ...overrides,
    request: {
      requestId: 'req-1',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-1' },
      input: { text: 'Hello' },
      ...(overrides.request ?? {}),
    },
  };
}

test('isInternalProactiveReflectionRun identifies heartbeat_bootstrap and loop_capture runs while keeping user/proactive notices visible', () => {
  const bootstrapRun = makeRun({
    id: 'run-bootstrap',
    text: '{"focuses":[{"title":"Track release"}]}',
    request: {
      trigger: 'proactive',
      origin: { kind: 'heartbeat_bootstrap' },
      input: { instruction: 'Bootstrap', silentByDefault: true },
    },
  });
  const loopCaptureRun = makeRun({
    id: 'run-loop',
    text: '{"loops":[]}',
    request: {
      trigger: 'proactive',
      origin: { kind: 'loop_capture' },
      input: { instruction: 'Capture loops', silentByDefault: true },
    },
  });
  const modeFallbackRun = makeRun({
    id: 'run-mode',
    request: {
      trigger: 'proactive',
      input: { mode: 'loop_capture' },
    },
  });
  const normalProactiveCheckin = makeRun({
    id: 'run-checkin',
    request: {
      trigger: 'proactive',
      origin: { kind: 'proactive_heartbeat' },
      input: { instruction: 'Check open tasks' },
    },
  });
  const userMessageRun = makeRun({ id: 'run-user' });

  assert.equal(isInternalProactiveReflectionRun(bootstrapRun), true);
  assert.equal(isInternalProactiveReflectionRun(loopCaptureRun), true);
  assert.equal(isInternalProactiveReflectionRun(modeFallbackRun), true);
  assert.equal(isInternalProactiveReflectionRun(normalProactiveCheckin), false);
  assert.equal(isInternalProactiveReflectionRun(userMessageRun), false);
});

test('selectActiveSessionRun and isUserQueuedMessageRun exclude internal proactive reflection runs', () => {
  const bootstrapRunning = makeRun({
    id: 'run-bootstrap',
    status: 'running',
    text: '{"raw":"json"}',
    request: {
      trigger: 'proactive',
      origin: { kind: 'heartbeat_bootstrap' },
    },
  });
  const loopQueued = makeRun({
    id: 'run-loop-q',
    status: 'queued',
    request: {
      trigger: 'proactive',
      origin: { kind: 'loop_capture' },
    },
  });
  const interactiveQueued = makeRun({
    id: 'run-user-q',
    status: 'queued',
    request: {
      trigger: 'bot_message',
      input: { text: 'Summarize today' },
    },
  });

  // When only internal reflection runs are active, selectActiveSessionRun returns undefined.
  assert.equal(selectActiveSessionRun([bootstrapRunning, loopQueued], ACTIVE_STATUSES), undefined);

  // When an interactive run coexists with a reflection run, the interactive run is selected.
  assert.equal(
    selectActiveSessionRun([bootstrapRunning, loopQueued, interactiveQueued], ACTIVE_STATUSES)?.id,
    'run-user-q',
  );

  assert.equal(isUserQueuedMessageRun(loopQueued), false);
  assert.equal(isUserQueuedMessageRun(interactiveQueued), true);
});

test('selectActiveSessionRun excludes userPaused and restorePaused queued turns so they remain in ComposerQueueCollar', () => {
  const userPaused = makeRun({
    id: 'run-user-paused',
    status: 'queued',
    userPaused: true,
  });
  const restorePaused = makeRun({
    id: 'run-restore-paused',
    status: 'queued',
    restorePaused: true,
  });
  const activeQueued = makeRun({
    id: 'run-active-q',
    status: 'queued',
  });

  assert.equal(selectActiveSessionRun([userPaused, restorePaused], ACTIVE_STATUSES), undefined);
  assert.equal(selectActiveSessionRun([userPaused, restorePaused, activeQueued], ACTIVE_STATUSES)?.id, 'run-active-q');
});
