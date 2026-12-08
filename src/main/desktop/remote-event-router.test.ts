import assert from 'node:assert/strict';
import test from 'node:test';
import { mapRemoteTopicEventToRendererDispatch } from './remote-event-router';

test('mapRemoteTopicEventToRendererDispatch forwards run.stepNote as an ephemeral remote_run_event without query invalidation', () => {
  const payload = {
    runId: 'run-42',
    resetText: true,
    note: { id: 'note-1', text: 'Checking repository status…', createdAt: 1_700_000_000_000, afterStepCount: 1 },
  };
  const dispatch = mapRemoteTopicEventToRendererDispatch('host-1', {
    topic: 'run:run-42',
    seq: 12,
    type: 'run.stepNote',
    payload,
  });

  assert.equal(dispatch.scopes, undefined);
  assert.deepEqual(dispatch.runtime, {
    kind: 'remote_run_event',
    hostId: 'host-1',
    topic: 'run:run-42',
    seq: 12,
    type: 'run.stepNote',
    payload,
  });
});

test('mapRemoteTopicEventToRendererDispatch keeps run.usage scoped to runs:usage without runtime payload', () => {
  const dispatch = mapRemoteTopicEventToRendererDispatch('host-1', {
    topic: 'run:run-42',
    seq: 0,
    type: 'run.usage',
    payload: { runId: 'run-42' },
  });

  assert.deepEqual(dispatch, { scopes: ['runs:usage'] });
});
