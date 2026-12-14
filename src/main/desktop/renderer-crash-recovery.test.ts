import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import type { MessageBoxOptions, MessageBoxReturnValue } from 'electron';
import {
  attachRendererCrashRecovery,
  type CrashRecoveryWindowLike,
  createRendererCrashRecoveryTracker,
  extractRouteFromRendererUrl,
} from './renderer-crash-recovery';

function createFakeWindow(options?: { visible?: boolean }) {
  const winEmitter = new EventEmitter();
  const wcEmitter = new EventEmitter();
  let destroyed = false;
  let visible = options?.visible ?? true;
  let closedCount = 0;

  const win = {
    isDestroyed: () => destroyed,
    isVisible: () => visible,
    close: () => {
      closedCount += 1;
      destroyed = true;
      winEmitter.emit('closed');
    },
    on: (event: string, listener: (...args: unknown[]) => void) => {
      winEmitter.on(event, listener);
      return win;
    },
    webContents: {
      on: (event: string, listener: (...args: unknown[]) => void) => {
        wcEmitter.on(event, listener);
        return win.webContents;
      },
    },
  } as unknown as CrashRecoveryWindowLike;

  return {
    win,
    setVisible: (next: boolean) => {
      visible = next;
    },
    emitWindow: (event: string, ...args: unknown[]) => winEmitter.emit(event, ...args),
    emitWebContents: (event: string, ...args: unknown[]) => wcEmitter.emit(event, ...args),
    getClosedCount: () => closedCount,
  };
}

function sanitizeRoute(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.trim().replace(/^#\/?/, '').replace(/^\/+/, '');
  if (!cleaned || cleaned.length > 160 || cleaned.includes('..')) return undefined;
  return /^[a-zA-Z0-9/_.:-]+$/.test(cleaned) ? cleaned : undefined;
}

test('extractRouteFromRendererUrl extracts sanitized hash route paths', () => {
  assert.equal(extractRouteFromRendererUrl('file:///app/index.html#/bots/b1/s1'), 'bots/b1/s1');
  assert.equal(extractRouteFromRendererUrl('http://localhost:5173/#groups/g1'), 'groups/g1');
  assert.equal(extractRouteFromRendererUrl('file:///app/index.html'), undefined);
  assert.equal(extractRouteFromRendererUrl('file:///app/index.html#/'), undefined);
  assert.equal(extractRouteFromRendererUrl('not-a-url'), undefined);
});

test('createRendererCrashRecoveryTracker ignores clean-exit, quitting, and destroyed windows', () => {
  const tracker = createRendererCrashRecoveryTracker();
  assert.equal(
    tracker.record({ reason: 'clean-exit', quitting: false, destroyed: false, now: 1_000 }).action,
    'ignore',
  );
  assert.equal(tracker.record({ reason: 'crashed', quitting: true, destroyed: false, now: 2_000 }).action, 'ignore');
  assert.equal(tracker.record({ reason: 'crashed', quitting: false, destroyed: true, now: 3_000 }).action, 'ignore');
});

test('createRendererCrashRecoveryTracker auto-reloads up to limit within window, then prompts', () => {
  const tracker = createRendererCrashRecoveryTracker({ windowMs: 60_000, maxAutoReloads: 2 });

  const first = tracker.record({ reason: 'crashed', quitting: false, destroyed: false, now: 10_000 });
  assert.deepEqual(first, { action: 'auto_reload', recentCount: 1, maxAutoReloads: 2 });

  const second = tracker.record({ reason: 'oom', quitting: false, destroyed: false, now: 25_000 });
  assert.deepEqual(second, { action: 'auto_reload', recentCount: 2, maxAutoReloads: 2 });

  const third = tracker.record({ reason: 'crashed', quitting: false, destroyed: false, now: 40_000 });
  assert.deepEqual(third, { action: 'prompt', recentCount: 3, maxAutoReloads: 2 });

  // Once timestamps expire outside the sliding window, auto-reload resumes cleanly.
  const afterWindow = tracker.record({ reason: 'crashed', quitting: false, destroyed: false, now: 120_000 });
  assert.deepEqual(afterWindow, { action: 'auto_reload', recentCount: 1, maxAutoReloads: 2 });

  // Explicit reset clears history immediately.
  tracker.reset();
  const afterReset = tracker.record({ reason: 'crashed', quitting: false, destroyed: false, now: 121_000 });
  assert.deepEqual(afterReset, { action: 'auto_reload', recentCount: 1, maxAutoReloads: 2 });
});

test('attachRendererCrashRecovery tracks routes, clears home hash, cancels timers, and guards crash loops', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fake = createFakeWindow({ visible: true });
  const loadedRoutes: Array<string | undefined> = [];
  const autoReloads: Array<{ reason: string; attempt: number; maxAttempts: number }> = [];
  const promptCalls: Array<{ hasParent: boolean; title: string }> = [];
  let nextPromptResolver: ((val: MessageBoxReturnValue) => void) | undefined;

  attachRendererCrashRecovery({
    window: fake.win,
    initialRoute: 'bots/b1',
    sanitizeRoute,
    loadRoute: (route) => loadedRoutes.push(route),
    isQuitting: () => false,
    getLanguage: () => 'zh-CN',
    onFatal: () => {},
    onAutoReload: (info) => autoReloads.push(info),
    showMessageBox: (parent, boxOptions: MessageBoxOptions) => {
      promptCalls.push({ hasParent: Boolean(parent), title: boxOptions.title ?? '' });
      return new Promise<MessageBoxReturnValue>((resolve) => {
        nextPromptResolver = resolve;
      });
    },
  });

  // Query string is stripped and entity/library routes with ':' and '.' are preserved.
  fake.emitWebContents('did-navigate-in-page', {}, 'file:///app/index.html#/settings/mcp?open=import-local');
  fake.emitWebContents('render-process-gone', {}, { reason: 'crashed', exitCode: 5 });
  t.mock.timers.tick(150);
  assert.deepEqual(loadedRoutes, ['settings/mcp']);
  assert.equal(autoReloads.length, 1);

  // Returning to home (#/) clears lastRoute instead of sticking to the previous route.
  fake.emitWebContents('did-navigate-in-page', {}, 'file:///app/index.html#/library/doc:123.pdf');
  fake.emitWebContents('did-navigate-in-page', {}, 'file:///app/index.html#/');
  fake.emitWebContents('render-process-gone', {}, { reason: 'crashed', exitCode: 5 });
  // Manual navigation / load cancels the pending auto-reload timer cleanly.
  fake.emitWebContents('did-start-loading');
  t.mock.timers.tick(150);
  assert.deepEqual(loadedRoutes, ['settings/mcp']);

  // Third crash within window opens localized prompt and prevents overlapping dialogs.
  fake.emitWebContents('render-process-gone', {}, { reason: 'crashed', exitCode: 5 });
  fake.emitWebContents('render-process-gone', {}, { reason: 'crashed', exitCode: 5 });
  assert.equal(promptCalls.length, 1);
  assert.equal(promptCalls[0]?.hasParent, true);
  assert.equal(promptCalls[0]?.title, '窗口异常中断');

  // Choosing "Reload Window" (0) resets tracker and reloads home (undefined).
  nextPromptResolver?.({ response: 0, checkboxChecked: false });
  await Promise.resolve();
  assert.deepEqual(loadedRoutes, ['settings/mcp', undefined]);

  // After reset, next crash auto-reloads with preserved library route.
  fake.emitWebContents('did-navigate-in-page', {}, 'file:///app/index.html#/library/doc:123.pdf');
  fake.emitWebContents('render-process-gone', {}, { reason: 'crashed', exitCode: 5 });
  t.mock.timers.tick(150);
  assert.deepEqual(loadedRoutes, ['settings/mcp', undefined, 'library/doc:123.pdf']);
});

test('attachRendererCrashRecovery detaches prompt parent when hidden and closes window on cancel', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fake = createFakeWindow({ visible: false });
  const promptParents: boolean[] = [];

  attachRendererCrashRecovery({
    window: fake.win,
    sanitizeRoute,
    loadRoute: () => {},
    isQuitting: () => false,
    getLanguage: () => 'en',
    onFatal: () => {},
    onAutoReload: () => {},
    maxAutoReloads: 0,
    showMessageBox: async (parent) => {
      promptParents.push(Boolean(parent));
      return { response: 1, checkboxChecked: false };
    },
  });

  fake.emitWebContents('render-process-gone', {}, { reason: 'crashed', exitCode: 5 });
  await Promise.resolve();
  assert.deepEqual(promptParents, [false]);
  assert.equal(fake.getClosedCount(), 1);
});

test('attachRendererCrashRecovery clears pending reload timer when window closes before delay', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fake = createFakeWindow({ visible: true });
  const loadedRoutes: Array<string | undefined> = [];

  attachRendererCrashRecovery({
    window: fake.win,
    initialRoute: 'bots/b1',
    sanitizeRoute,
    loadRoute: (route) => loadedRoutes.push(route),
    isQuitting: () => false,
    getLanguage: () => 'en',
    onFatal: () => {},
    onAutoReload: () => {},
  });

  fake.emitWebContents('render-process-gone', {}, { reason: 'crashed', exitCode: 5 });
  fake.win.close();
  t.mock.timers.tick(200);
  assert.deepEqual(loadedRoutes, []);
});
