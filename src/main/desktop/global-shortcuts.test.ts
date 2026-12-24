import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import {
  hasGlobalShortcutModifier,
  isReservedGlobalShortcut,
  normalizeGlobalAccelerator,
  validateGlobalShortcutChord,
} from '../../shared/overlay';
import {
  detectGlobalShortcutPlatformSupport,
  type ElectronGlobalShortcutLike,
  GlobalShortcutManager,
  type RecordingSenderLike,
} from './global-shortcuts';

function createFakeGlobalShortcut(options?: { failAccelerators?: Set<string> }) {
  const registered = new Map<string, () => void>();
  const failSet = options?.failAccelerators ?? new Set<string>();
  const api: ElectronGlobalShortcutLike = {
    register(accelerator, callback) {
      if (failSet.has(accelerator)) return false;
      registered.set(accelerator, callback);
      return true;
    },
    unregister(accelerator) {
      registered.delete(accelerator);
    },
    unregisterAll() {
      registered.clear();
    },
  };
  return {
    api,
    registered,
    trigger(accelerator: string) {
      registered.get(accelerator)?.();
    },
  };
}

function createFakeSender(id = 42) {
  const emitter = new EventEmitter();
  let destroyed = false;
  const sender: RecordingSenderLike = {
    id,
    isDestroyed: () => destroyed,
    once(event, listener) {
      emitter.once(event, listener);
    },
    removeListener(event, listener) {
      emitter.removeListener(event, listener);
    },
  };
  return {
    sender,
    emitDestroyed() {
      destroyed = true;
      emitter.emit('destroyed');
    },
    emitRenderProcessGone() {
      destroyed = true;
      emitter.emit('render-process-gone');
    },
  };
}

test('global shortcut validation normalizes Mod and rejects modifier-less or OS-reserved chords', () => {
  assert.equal(normalizeGlobalAccelerator('Mod+Shift+Space'), 'CommandOrControl+Shift+Space');
  assert.equal(normalizeGlobalAccelerator('Alt+Shift+K'), 'Alt+Shift+K');
  assert.equal(hasGlobalShortcutModifier('Shift+K'), false);
  assert.equal(hasGlobalShortcutModifier('K'), false);
  assert.equal(hasGlobalShortcutModifier('Mod+K'), true);

  assert.equal(isReservedGlobalShortcut('Mod+Q'), true);
  assert.equal(isReservedGlobalShortcut('Cmd+Tab'), true);
  assert.equal(isReservedGlobalShortcut('Mod+Space'), true);
  assert.equal(isReservedGlobalShortcut('Alt+Tab'), true);
  assert.equal(isReservedGlobalShortcut('Alt+F4'), true);

  assert.deepEqual(validateGlobalShortcutChord('Mod+Q'), { valid: false, reason: 'os_reserved' });
  assert.deepEqual(validateGlobalShortcutChord('Shift+Space'), { valid: false, reason: 'missing_modifier' });
  assert.deepEqual(validateGlobalShortcutChord('Space'), { valid: false, reason: 'missing_modifier' });
  assert.deepEqual(validateGlobalShortcutChord(null), { valid: true });
});

test('GlobalShortcutManager reconciles defaults, reports OS failures, and fires triggers', () => {
  const fake = createFakeGlobalShortcut({ failAccelerators: new Set(['CommandOrControl+Alt+I']) });
  const triggered: string[] = [];
  const manager = new GlobalShortcutManager({
    globalShortcut: fake.api,
    onTrigger: (id) => triggered.push(id),
    platform: 'darwin',
  });

  const initial = manager.reconcile({});
  assert.equal(initial.platformSupported, true);
  assert.deepEqual(initial.registered, ['summonQuickDock', 'screenAsk']);
  assert.deepEqual(initial.failed, []);
  assert.ok(fake.registered.has('CommandOrControl+Shift+Space'));
  assert.ok(fake.registered.has('Alt+Shift+S'));

  fake.trigger('CommandOrControl+Shift+Space');
  fake.trigger('Alt+Shift+S');
  assert.deepEqual(triggered, ['summonQuickDock', 'screenAsk']);

  const afterFailure = manager.reconcile({ toggleStatusIsland: 'Mod+Alt+I' });
  assert.deepEqual(afterFailure.registered, ['summonQuickDock', 'screenAsk']);
  assert.deepEqual(afterFailure.failed, ['toggleStatusIsland']);

  // Disabling screenAsk explicitly unregisters Alt+Shift+S while preserving summonQuickDock.
  const disabledScreenAsk = manager.reconcile({ screenAsk: null });
  assert.deepEqual(disabledScreenAsk.registered, ['summonQuickDock']);
  assert.equal(fake.registered.has('Alt+Shift+S'), false);

  manager.dispose();
  assert.equal(fake.registered.size, 0);
});

test('GlobalShortcutManager suspends global shortcuts during recording and restores on stop or crash', () => {
  const fake = createFakeGlobalShortcut();
  const triggered: string[] = [];
  const manager = new GlobalShortcutManager({
    globalShortcut: fake.api,
    onTrigger: (id) => triggered.push(id),
    platform: 'darwin',
  });

  manager.reconcile({});
  assert.equal(fake.registered.size, 2);

  const sender1 = createFakeSender(10);
  const duringRecording = manager.setRecording(true, sender1.sender);
  assert.equal(duringRecording.recording, true);
  assert.equal(fake.registered.size, 0);

  // Stopping recording restores global shortcut registration.
  const restored = manager.setRecording(false);
  assert.equal(restored.recording, false);
  assert.equal(fake.registered.size, 2);
  assert.deepEqual(restored.registered, ['summonQuickDock', 'screenAsk']);

  // Crash (`render-process-gone`) during recording automatically restores global shortcuts.
  const sender2 = createFakeSender(11);
  manager.setRecording(true, sender2.sender);
  assert.equal(fake.registered.size, 0);
  sender2.emitRenderProcessGone();
  assert.equal(manager.getStatus().recording, false);
  assert.equal(fake.registered.size, 2);

  // Window close (`destroyed`) during recording also restores global shortcuts.
  const sender3 = createFakeSender(12);
  manager.setRecording(true, sender3.sender);
  assert.equal(fake.registered.size, 0);
  sender3.emitDestroyed();
  assert.equal(manager.getStatus().recording, false);
  assert.equal(fake.registered.size, 2);

  manager.dispose();
});

test('GlobalShortcutManager detects Linux Wayland sessions and degrades gracefully', () => {
  assert.deepEqual(detectGlobalShortcutPlatformSupport('linux', { XDG_SESSION_TYPE: 'wayland' }), {
    supported: false,
    unsupportedReason: 'wayland',
  });
  assert.deepEqual(detectGlobalShortcutPlatformSupport('linux', { WAYLAND_DISPLAY: 'wayland-0' }), {
    supported: false,
    unsupportedReason: 'wayland',
  });
  assert.deepEqual(detectGlobalShortcutPlatformSupport('linux', { XDG_SESSION_TYPE: 'x11', DISPLAY: ':0' }), {
    supported: true,
  });

  const fake = createFakeGlobalShortcut();
  const manager = new GlobalShortcutManager({
    globalShortcut: fake.api,
    onTrigger: () => {},
    platform: 'linux',
    env: { XDG_SESSION_TYPE: 'wayland' },
  });

  const status = manager.reconcile({});
  assert.equal(status.platformSupported, false);
  assert.equal(status.unsupportedReason, 'wayland');
  assert.deepEqual(status.registered, []);
  assert.equal(fake.registered.size, 0);
  manager.dispose();
});
