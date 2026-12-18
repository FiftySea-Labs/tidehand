import assert from 'node:assert/strict';
import test from 'node:test';
import {
  HOST_UPDATE_CAPABILITY,
  parseRemoteHostUpdateState,
  type RemoteHostUpdateState,
} from '@tidehand/remote-protocol';
import { handleHostUpdateTopicEvent } from './context/remote-app/hostTopicHandlers';
import {
  HOST_UPDATE_RESTART_TIMEOUT_MS,
  isHostUpdateRestarting,
  useHostUpdateStore,
} from './features/updates/hostUpdateStore';
import { MOBILE_REMOTE_CAPABILITIES } from './transport/connectHost';

function sampleState(overrides: Partial<RemoteHostUpdateState> = {}): RemoteHostUpdateState {
  return {
    currentVersion: '0.1.24',
    platform: 'darwin',
    channel: 'stable',
    status: 'available',
    nativeSupported: true,
    availableRelease: { version: '0.1.25', notes: 'Bug fixes' },
    readiness: {
      safeToRestart: true,
      reasons: [],
      activeRunCount: 0,
      activeFileTransferCount: 0,
      activeRuntimeDownloadCount: 0,
      activeTerminalCount: 0,
      browserTakeoverActive: false,
    },
    ...overrides,
  };
}

test('AC-RHU-2: MOBILE_REMOTE_CAPABILITIES advertises host-update-v1', () => {
  assert.equal((MOBILE_REMOTE_CAPABILITIES as readonly string[]).includes(HOST_UPDATE_CAPABILITY), true);
});

test('AC-RHU-7: host update topic events, calm restarting transition, reconnect version verification, and 180s timeout', () => {
  useHostUpdateStore.getState().resetAll();
  const hostId = 'host-mac-1';

  // 1. Live host.update_state event populates store cleanly.
  const handledState = handleHostUpdateTopicEvent(hostId, {
    topic: 'host:status',
    type: 'host.update_state',
    payload: sampleState({
      status: 'downloading',
      downloadProgress: { percent: 42.5, transferredBytes: 425, totalBytes: 1000, bytesPerSecond: 100 },
    }) as unknown as Record<string, unknown>,
  });
  assert.equal(handledState, true);
  assert.equal(useHostUpdateStore.getState().byHost[hostId]?.state?.downloadProgress?.percent, 42.5);

  // 2. host.restarting event arms calm restarting tracker.
  const startTs = 100_000;
  useHostUpdateStore
    .getState()
    .armRestartTracker(hostId, { fromVersion: '0.1.24', targetVersion: '0.1.25', startedAt: startTs }, startTs);
  assert.equal(isHostUpdateRestarting(useHostUpdateStore.getState().byHost[hostId], startTs + 10_000), true);

  // 3. Reconnecting with advanced version resolves as succeeded and clears tracker.
  const okOutcome = useHostUpdateStore.getState().reconcileReconnectVersion(hostId, '0.1.25');
  assert.deepEqual(okOutcome, {
    outcome: 'succeeded',
    fromVersion: '0.1.24',
    newVersion: '0.1.25',
    targetVersion: '0.1.25',
  });
  assert.equal(useHostUpdateStore.getState().byHost[hostId]?.restartTracker, null);

  // 4. Reconnecting with unchanged version resolves as unchanged (update did not take effect).
  useHostUpdateStore
    .getState()
    .armRestartTracker(hostId, { fromVersion: '0.1.24', targetVersion: '0.1.25', startedAt: startTs }, startTs);
  const unchangedOutcome = useHostUpdateStore.getState().reconcileReconnectVersion(hostId, '0.1.24');
  assert.deepEqual(unchangedOutcome, {
    outcome: 'unchanged',
    fromVersion: '0.1.24',
    targetVersion: '0.1.25',
  });

  // 5. Exceeding 180s without reconnect transitions tracker to timed_out.
  useHostUpdateStore
    .getState()
    .armRestartTracker(hostId, { fromVersion: '0.1.24', targetVersion: '0.1.25', startedAt: startTs }, startTs);
  const timedOut = useHostUpdateStore.getState().checkTimeouts(startTs + HOST_UPDATE_RESTART_TIMEOUT_MS + 1);
  assert.deepEqual(timedOut, [hostId]);
  assert.equal(useHostUpdateStore.getState().byHost[hostId]?.restartTracker?.status, 'timed_out');
  assert.equal(
    isHostUpdateRestarting(useHostUpdateStore.getState().byHost[hostId], startTs + HOST_UPDATE_RESTART_TIMEOUT_MS + 1),
    false,
  );

  // 6. Wire parser rejects non-https URLs and unknown blocker reasons safely.
  const sanitized = parseRemoteHostUpdateState({
    currentVersion: '0.1.24',
    status: 'available',
    nativeSupported: true,
    availableRelease: {
      version: '0.1.25',
      releaseUrl: 'javascript:alert(1)',
    },
    readiness: {
      safeToRestart: false,
      reasons: ['active_runs', 'bogus_reason'],
      activeRunCount: 2,
    },
  });
  assert.ok(sanitized);
  assert.equal(sanitized?.availableRelease?.releaseUrl, undefined);
  assert.deepEqual(sanitized?.readiness.reasons, ['active_runs']);

  useHostUpdateStore.getState().resetAll();
});
