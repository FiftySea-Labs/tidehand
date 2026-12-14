import assert from 'node:assert/strict';
import test from 'node:test';

test('appForegroundState reconciles stuck background state on user interaction while respecting 500ms background grace window', async () => {
  const mod = await import('./appForegroundState');
  let nowMs = 10_000;
  const emitOs = { current: null as ((state: string) => void) | null };

  const ctrl = mod.createAppForegroundStateController({
    initialState: 'background',
    graceMs: 500,
    now: () => nowMs,
    subscribeOs: (listener) => {
      emitOs.current = listener;
      return () => {
        emitOs.current = null;
      };
    },
  });

  const observed: string[] = [];
  const off = ctrl.subscribe((state) => observed.push(state));

  // Initial state launched in background (simulating iOS UIScene cold background launch).
  assert.equal(ctrl.getState(), 'background');

  // OS explicitly enters background at t=10_000; immediate swipe-home touch within 500ms must NOT flip active.
  emitOs.current?.('background');
  nowMs = 10_250;
  assert.equal(ctrl.notifyForegroundInteraction(), false);
  assert.equal(ctrl.getState(), 'background');
  assert.deepEqual(observed, []);

  // Once >= 500ms after backgrounding, a real foreground user tap reconciles stuck background -> active!
  nowMs = 10_600;
  assert.equal(ctrl.notifyForegroundInteraction(), true);
  assert.equal(ctrl.getState(), 'active');
  assert.deepEqual(observed, ['active']);

  // Subsequent real OS 'active' notification is deduplicated (no double notification).
  emitOs.current?.('active');
  assert.deepEqual(observed, ['active']);

  // Transitioning back to background notifies subscribers and re-arms the 500ms grace window.
  nowMs = 12_000;
  emitOs.current?.('background');
  assert.equal(ctrl.getState(), 'background');
  assert.deepEqual(observed, ['active', 'background']);

  nowMs = 12_300;
  assert.equal(ctrl.notifyForegroundInteraction(), false);
  assert.equal(ctrl.getState(), 'background');

  nowMs = 12_550;
  assert.equal(ctrl.notifyForegroundInteraction(), true);
  assert.equal(ctrl.getState(), 'active');
  assert.deepEqual(observed, ['active', 'background', 'active']);

  off();
  ctrl.dispose();
});
