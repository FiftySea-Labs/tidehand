import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ToolRuntimeSnapshot } from '../../../shared/model-runtimes';
import { resolveFailedActionToolName, resolveRuntimeStatusKey } from './model-runtimes-helpers';

function makeSnapshot(overrides: Partial<ToolRuntimeSnapshot> = {}): ToolRuntimeSnapshot {
  return {
    id: 'antigravity',
    group: 'harness',
    displayName: 'Antigravity CLI',
    source: 'missing',
    latestVersion: '1.5.28',
    updateAvailable: false,
    checkStatus: 'checked',
    phase: 'idle',
    releaseUrl: 'https://github.com/google-antigravity/antigravity-cli/releases',
    canManage: true,
    canSwitchSource: true,
    canRestorePinned: true,
    ...overrides,
  };
}

describe('model-runtimes-helpers', () => {
  it('surfaces install_failed or update_failed in danger tone when effective phase is failed', () => {
    const missingFailed = resolveRuntimeStatusKey(makeSnapshot({ source: 'missing', phase: 'failed' }), {
      checkingAll: false,
    });
    assert.deepEqual(missingFailed, { kind: 'install_failed', tone: 'danger' });

    const managedFailed = resolveRuntimeStatusKey(
      makeSnapshot({ source: 'managed', installedVersion: '1.5.18', updateAvailable: true, phase: 'idle' }),
      {
        checkingAll: false,
        liveStatus: { kind: 'antigravity', phase: 'failed', error: 'MODEL_RUNTIME_VERIFICATION_FAILED' },
      },
    );
    assert.deepEqual(managedFailed, { kind: 'update_failed', tone: 'danger' });
  });

  it('clears stale failed snapshot status immediately once a live retry starts downloading', () => {
    const retrying = resolveRuntimeStatusKey(makeSnapshot({ source: 'missing', phase: 'failed' }), {
      checkingAll: false,
      liveStatus: { kind: 'antigravity', phase: 'downloading', received: 1024, total: 4096 },
    });
    assert.deepEqual(retrying, { kind: 'update_available', version: '1.5.28', tone: 'muted' });
  });

  it('preserves pending_apply over stale ready/failed liveStatus and hides managed failure when switched to local or override', () => {
    const pendingOverFailed = resolveRuntimeStatusKey(
      makeSnapshot({ source: 'managed', installedVersion: '1.5.18', updateAvailable: true, phase: 'pending_apply' }),
      {
        checkingAll: false,
        liveStatus: { kind: 'antigravity', phase: 'failed', error: 'MODEL_RUNTIME_VERIFICATION_FAILED' },
      },
    );
    assert.deepEqual(pendingOverFailed, { kind: 'pending_apply', tone: 'accent' });

    const pendingOverReady = resolveRuntimeStatusKey(
      makeSnapshot({ source: 'managed', installedVersion: '1.5.18', updateAvailable: true, phase: 'pending_apply' }),
      {
        checkingAll: false,
        liveStatus: { kind: 'antigravity', phase: 'ready', source: 'managed', version: '1.5.18' },
      },
    );
    assert.deepEqual(pendingOverReady, { kind: 'pending_apply', tone: 'accent' });

    const localSourceWithStaleFailure = resolveRuntimeStatusKey(
      makeSnapshot({ source: 'local', installedVersion: '1.5.28', updateAvailable: false, phase: 'idle' }),
      {
        checkingAll: false,
        liveStatus: { kind: 'antigravity', phase: 'failed', error: 'MODEL_RUNTIME_VERIFICATION_FAILED' },
      },
    );
    assert.deepEqual(localSourceWithStaleFailure, { kind: 'up_to_date', tone: 'muted' });

    const overrideSourceWithStaleFailure = resolveRuntimeStatusKey(
      makeSnapshot({ source: 'override', installedVersion: '1.5.28', updateAvailable: false, phase: 'failed' }),
      {
        checkingAll: false,
      },
    );
    assert.deepEqual(overrideSourceWithStaleFailure, { kind: 'up_to_date', tone: 'muted' });
  });

  it('attributes action errors to the failing runtime name without affecting query errors', () => {
    const failed = {
      kind: 'update' as const,
      id: 'antigravity' as const,
      mode: 'latest' as const,
      displayName: 'Antigravity CLI',
    };
    assert.equal(resolveFailedActionToolName(undefined, new Error('fail'), failed), 'Antigravity CLI');
    assert.equal(resolveFailedActionToolName(new Error('query fail'), new Error('fail'), failed), undefined);
    assert.equal(resolveFailedActionToolName(undefined, undefined, failed), undefined);
    assert.equal(resolveFailedActionToolName(undefined, new Error('fail'), { kind: 'updateAll' }), undefined);
  });
});
