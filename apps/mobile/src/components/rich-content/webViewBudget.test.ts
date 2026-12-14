import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';

test('webViewBudget enforces max 3 concurrent Android slots, releases on background, and supports promote', async () => {
  const { createWebViewSlotPool, DEFAULT_ANDROID_WEBVIEW_SLOTS } = await import('./webViewBudget');
  assert.equal(DEFAULT_ANDROID_WEBVIEW_SLOTS, 3);

  const pool = createWebViewSlotPool({ maxActiveSlots: 3, isEnforced: true });

  assert.equal(pool.acquire('wv-1'), true);
  assert.equal(pool.acquire('wv-2'), true);
  assert.equal(pool.acquire('wv-3'), true);
  // 4th concurrent WebView is denied a slot and renders a tap-to-render placeholder instead.
  assert.equal(pool.acquire('wv-4'), false);
  assert.equal(pool.getActiveCount(), 3);

  // Promoting wv-4 (user tapped placeholder) evicts the oldest inline slot (wv-1).
  assert.equal(pool.promote('wv-4'), true);
  assert.equal(pool.hasSlot('wv-1'), false);
  assert.equal(pool.hasSlot('wv-4'), true);
  assert.equal(pool.getActiveCount(), 3);

  // App entering background pauses and releases all active Android WebView slots.
  pool.setBackgrounded(true);
  assert.equal(pool.getActiveCount(), 0);
  assert.equal(pool.acquire('wv-5'), false);

  // Returning to foreground allows slots to be acquired again cleanly.
  pool.setBackgrounded(false);
  assert.equal(pool.acquire('wv-5'), true);
  pool.release('wv-5');
  assert.equal(pool.getActiveCount(), 0);
});

test('webViewBudget centrally schedules foreground resume with strict modal > inline priority and backfills on release', async () => {
  const { createWebViewSlotPool } = await import('./webViewBudget');
  const pool = createWebViewSlotPool({ maxActiveSlots: 3, isEnforced: true });

  // Mount 4 inline cards first, then a foreground modal (PDF/image lightbox).
  const unreg1 = pool.register('inline-1', { priority: 'inline' });
  const unreg2 = pool.register('inline-2', { priority: 'inline' });
  const unreg3 = pool.register('inline-3', { priority: 'inline' });
  const unreg4 = pool.register('inline-4', { priority: 'inline' });
  const unregModal = pool.register('modal-pdf', { priority: 'modal' });

  // Modal preempts an inline slot immediately.
  assert.equal(pool.hasSlot('modal-pdf'), true);
  assert.equal(pool.getActiveCount(), 3);

  // App enters background -> all slots released.
  pool.setBackgrounded(true);
  assert.equal(pool.getActiveCount(), 0);
  assert.equal(pool.hasSlot('modal-pdf'), false);

  // App returns to foreground -> modal strictly beats earlier-mounted inline cards.
  pool.setBackgrounded(false);
  assert.equal(pool.getActiveCount(), 3);
  assert.equal(pool.hasSlot('modal-pdf'), true, 'Foreground modal must never be starved by inline cards');
  assert.equal(pool.hasSlot('inline-1'), true);
  assert.equal(pool.hasSlot('inline-2'), true);
  assert.equal(pool.hasSlot('inline-3'), false);
  assert.equal(pool.hasSlot('inline-4'), false);

  // Closing the modal frees its slot and centrally backfills the next waiting inline card.
  unregModal();
  assert.equal(pool.hasSlot('modal-pdf'), false);
  assert.equal(pool.hasSlot('inline-3'), true);
  assert.equal(pool.getActiveCount(), 3);

  unreg1();
  unreg2();
  unreg3();
  unreg4();
  assert.equal(pool.getActiveCount(), 0);
});

test('webViewRecoveryMachine auto-remounts once on render process crash then falls back cleanly', async () => {
  const { createWebViewRecoveryMachine } = await import('./webViewBudget');
  const machine = createWebViewRecoveryMachine({ maxAutoRemounts: 1 });

  // First render process termination triggers one automatic remount instead of crashing the host app.
  const first = machine.onProcessTerminated();
  assert.equal(first.action, 'remount');
  assert.equal(first.remountKey, 1);

  // Second consecutive termination transitions to calm retryable fallback card instead of crash-looping.
  const second = machine.onProcessTerminated();
  assert.equal(second.action, 'fallback');
  assert.equal(second.status, 'crashed');

  // Explicit user retry resets auto-remount budget and increments remountKey.
  const retried = machine.retry();
  assert.equal(retried.status, 'active');
  assert.equal(retried.remountKey, 2);

  const third = machine.onProcessTerminated();
  assert.equal(third.action, 'remount');
  assert.equal(third.remountKey, 3);
});

test('WEBVIEW_MEMORY_STORAGE_SHIM_JS polyfills localStorage/sessionStorage in memory only when SecurityError is thrown', async () => {
  const { WEBVIEW_MEMORY_STORAGE_SHIM_JS } = await import('./webViewBudget');
  assert.ok(WEBVIEW_MEMORY_STORAGE_SHIM_JS.length > 0);

  // Simulate a sandboxed WebView with domStorageEnabled={false} where touching window.localStorage throws SecurityError.
  const sandboxWindow: Record<string, unknown> = {};
  Object.defineProperty(sandboxWindow, 'localStorage', {
    configurable: true,
    get() {
      const err = new Error('Access is denied for this document.');
      err.name = 'SecurityError';
      throw err;
    },
  });
  Object.defineProperty(sandboxWindow, 'sessionStorage', {
    configurable: true,
    get() {
      const err = new Error('Access is denied for this document.');
      err.name = 'SecurityError';
      throw err;
    },
  });

  const context = vm.createContext({ window: sandboxWindow, self: sandboxWindow });
  vm.runInContext(WEBVIEW_MEMORY_STORAGE_SHIM_JS, context);

  const ls = sandboxWindow.localStorage as Storage;
  const ss = sandboxWindow.sessionStorage as Storage;
  assert.equal(typeof ls.setItem, 'function');
  assert.equal(typeof ls.getItem, 'function');
  ls.setItem('theme', 'dark');
  assert.equal(ls.getItem('theme'), 'dark');
  assert.equal(ls.length, 1);
  assert.equal(ls.key(0), 'theme');
  ls.removeItem('theme');
  assert.equal(ls.getItem('theme'), null);
  assert.equal(ls.length, 0);

  ss.setItem('tab', '2');
  assert.equal(ss.getItem('tab'), '2');
  ss.clear();
  assert.equal(ss.length, 0);
});
