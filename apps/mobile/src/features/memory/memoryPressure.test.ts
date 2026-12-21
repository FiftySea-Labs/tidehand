import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createWebViewLifetimeGuard } from '../../components/rich-content/webViewBudget';
import {
  createMobileMemoryPressureController,
  MEMORY_PRESSURE_COOLDOWN_MS,
  MEMORY_PRESSURE_TRIM_TTL_MS,
  pruneIdleSessionMessages,
} from './memoryPressure';

describe('mobile memory pressure & WebView lifetime guard', () => {
  it('evicts on iOS memoryWarning and enforces 5-minute cooldown', () => {
    let nowMs = 1_000_000;
    let evictCount = 0;
    const ctrl = createMobileMemoryPressureController({
      now: () => nowMs,
      getAppState: () => 'active',
      onEvict: () => {
        evictCount += 1;
      },
    });

    assert.equal(ctrl.onMemoryWarning(), true);
    assert.equal(evictCount, 1);

    // Within cooldown: ignored.
    nowMs += MEMORY_PRESSURE_COOLDOWN_MS - 1;
    assert.equal(ctrl.onMemoryWarning(), false);
    assert.equal(evictCount, 1);

    // After cooldown: allowed again.
    nowMs += 1;
    assert.equal(ctrl.onMemoryWarning(), true);
    assert.equal(evictCount, 2);
  });

  it('buffers Android trim signal arriving before background and drops stale signals on foreground resume or TTL expiry', () => {
    let nowMs = 10_000;
    let appState: 'active' | 'inactive' | 'background' = 'inactive';
    let evictCount = 0;
    const consumed: number[] = [];

    const ctrl = createMobileMemoryPressureController({
      now: () => nowMs,
      getAppState: () => appState,
      nativeBridge: {
        consumeTrim: (id) => {
          consumed.push(id);
          return id !== 99;
        },
      },
      onEvict: () => {
        evictCount += 1;
      },
    });

    // Signal arrives while still inactive -> buffered.
    assert.equal(ctrl.onBackgroundTrimSignal(1), false);
    assert.equal(evictCount, 0);

    // Transitions to background within TTL -> consumes and evicts.
    appState = 'background';
    nowMs += 2_000;
    assert.equal(ctrl.onAppStateChange('background'), true);
    assert.deepEqual(consumed, [1]);
    assert.equal(evictCount, 1);

    // Advance past cooldown; signal arrives while inactive, then user returns to foreground -> dropped!
    nowMs += MEMORY_PRESSURE_COOLDOWN_MS + 100;
    appState = 'inactive';
    assert.equal(ctrl.onBackgroundTrimSignal(2), false);
    appState = 'active';
    assert.equal(ctrl.onAppStateChange('active'), false);
    appState = 'background';
    assert.equal(ctrl.onAppStateChange('background'), false);
    assert.equal(evictCount, 1);

    // Signal expires past TTL before background transition -> dropped.
    appState = 'inactive';
    assert.equal(ctrl.onBackgroundTrimSignal(3), false);
    nowMs += MEMORY_PRESSURE_TRIM_TTL_MS + 1;
    appState = 'background';
    assert.equal(ctrl.onAppStateChange('background'), false);
    assert.equal(evictCount, 1);

    // Native bridge rejects stale trim id 99 -> skipped cleanly.
    assert.equal(ctrl.onBackgroundTrimSignal(99), false);
    assert.equal(evictCount, 1);
  });

  it('prunes only idle sessions while preserving protected active/outbox sessions', () => {
    const input = {
      'sess-active': [{ id: 'm1' }],
      'sess-idle-1': [{ id: 'm2' }],
      'sess-outbox': [{ id: 'm3' }],
      'sess-idle-2': [{ id: 'm4' }],
    };
    const { next, evictedCount } = pruneIdleSessionMessages(input, new Set(['sess-active', 'sess-outbox']));
    assert.equal(evictedCount, 2);
    assert.deepEqual(Object.keys(next).sort(), ['sess-active', 'sess-outbox']);
  });

  it('prevents stale or duplicate WebView termination callbacks via createWebViewLifetimeGuard', () => {
    const { guard, activate } = createWebViewLifetimeGuard();
    assert.equal(guard.isCurrent(), false);
    assert.equal(guard.finish(), false);

    activate();
    assert.equal(guard.isCurrent(), true);
    assert.equal(guard.finish(), true);
    // Second termination callback from the same dying WebView is ignored.
    assert.equal(guard.finish(), false);
    assert.equal(guard.isCurrent(), false);

    // Deactivated instance ignores late callbacks.
    const second = createWebViewLifetimeGuard();
    second.activate();
    second.deactivate();
    assert.equal(second.guard.isCurrent(), false);
    assert.equal(second.guard.finish(), false);
  });
});
