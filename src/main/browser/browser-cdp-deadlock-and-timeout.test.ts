import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { BrowserContext, Locator, Page } from 'playwright-core';
import WebSocket from 'ws';
import { HostError } from '../../shared/host';
import { describeBrowserActionError, waitTwoAnimationFrames } from './background-input';
import { probeElement, probeVisibleSensitiveForms } from './driver/chromium-detect';
import {
  executeBrowserExportPdf,
  executeBrowserInteraction,
  executeBrowserRead,
  executeBrowserScreenshot,
  executeBrowserSnapshot,
  type BrowserPageToolsDeps,
} from './driver/page-tools';
import { executeBrowserEvaluate, type BrowserSecureToolsDeps } from './driver/secure-tools';
import type { ProfileRuntimeSession } from './driver/session-types';
import { createElectronBrowserController } from './electron-views';
import { BrowserLaneManager } from './lanes';
import { createPlaywrightBrowserDriver } from './playwright-driver';
import { ScriptedDocumentGuard, SecretTaintTracker } from './safety';
import type { BrowserWindowController, ResolvedBrowserProfile } from './types';

function makeProfile(key = 'default'): ResolvedBrowserProfile {
  return {
    key,
    name: 'Default',
    color: 'coral',
    partition: `persist:tidehand-bp-${key}`,
    persistent: true,
    allowedDomains: [],
  };
}

class MockCdpWebContents extends EventEmitter {
  url = 'https://example.com';
  title = 'Example';
  destroyed = false;
  throttlingChanges: boolean[] = [];
  capturePageImpl: () => Promise<{ isEmpty: () => boolean; toPNG: () => Buffer; toJPEG: (q: number) => Buffer }> =
    async () => ({
      isEmpty: () => true,
      toPNG: () => Buffer.alloc(0),
      toJPEG: () => Buffer.alloc(0),
    });
  sendCommandImpl: (method: string, params?: Record<string, unknown>, sessionId?: string) => Promise<unknown> =
    async () => ({});

  debugger = Object.assign(new EventEmitter(), {
    attached: false,
    isAttached() {
      return this.attached;
    },
    attach() {
      this.attached = true;
    },
    detach() {
      this.attached = false;
    },
    sendCommand: (method: string, params?: Record<string, unknown>, sessionId?: string) =>
      this.sendCommandImpl(method, params, sessionId),
  });

  isDestroyed() {
    return this.destroyed;
  }
  getURL() {
    return this.url;
  }
  getTitle() {
    return this.title;
  }
  isLoading() {
    return false;
  }
  canGoBack() {
    return false;
  }
  canGoForward() {
    return false;
  }
  setAudioMuted() {
    // No-op.
  }
  setBackgroundThrottling(allowed: boolean) {
    this.throttlingChanges.push(allowed);
  }
  setWindowOpenHandler() {
    // No-op.
  }
  async loadURL(target: string) {
    this.url = target;
  }
  async executeJavaScript() {
    return undefined;
  }
  capturePage() {
    return this.capturePageImpl();
  }
  close() {
    this.destroyed = true;
    this.emit('destroyed');
  }
}

class MockWebContentsView {
  readonly webContents = new MockCdpWebContents();
  visible = false;
  visibilityHistory: boolean[] = [];
  throwOnNextSetVisibleTrue = false;
  setBounds() {
    // No-op.
  }
  setVisible(next: boolean) {
    if (next && this.throwOnNextSetVisibleTrue) {
      this.throwOnNextSetVisibleTrue = false;
      throw new Error('native view rejected setVisible');
    }
    this.visible = next;
    this.visibilityHistory.push(next);
  }
}

class MockBrowserWindow extends EventEmitter {
  readonly webContents = new MockCdpWebContents();
  readonly children: MockWebContentsView[] = [];
  readonly contentView = {
    addChildView: (view: MockWebContentsView) => {
      if (!this.children.includes(view)) this.children.push(view);
    },
    removeChildView: (view: MockWebContentsView) => {
      const idx = this.children.indexOf(view);
      if (idx >= 0) this.children.splice(idx, 1);
    },
  };
  shown = false;
  destroyed = false;
  isDestroyed() {
    return this.destroyed;
  }
  show() {
    this.shown = true;
  }
  destroy() {
    this.destroyed = true;
    this.emit('closed');
  }
}

function createMockElectronRuntime() {
  const createdViews: MockWebContentsView[] = [];
  const createdWindows: MockBrowserWindow[] = [];
  const fakeSession = {
    getUserAgent: () => 'Mozilla/5.0 Chrome/136.0.0.0 Safari/537.36',
    setUserAgent: () => {},
    setPermissionRequestHandler: () => {},
    setPermissionCheckHandler: () => {},
    webRequest: {
      onBeforeSendHeaders: () => {},
      onHeadersReceived: () => {},
    },
    setProxy: async () => {},
    clearStorageData: async () => {},
    clearCache: async () => {},
  };

  class TrackedView extends MockWebContentsView {
    constructor() {
      super();
      createdViews.push(this);
    }
  }
  class TrackedWindow extends MockBrowserWindow {
    constructor() {
      super();
      createdWindows.push(this);
    }
  }

  const runtime = {
    app: {
      userAgentFallback: '',
      getPreferredSystemLanguages: () => ['en-US'],
      getLocale: () => 'en-US',
    },
    BrowserWindow: TrackedWindow,
    WebContentsView: TrackedView,
    session: {
      fromPartition: () => fakeSession,
    },
  } as unknown as typeof import('electron');

  return { runtime, createdViews, createdWindows };
}

function openWs(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

function createWsRpc(ws: WebSocket) {
  const pending = new Map<number, (msg: Record<string, unknown>) => void>();
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
    if (typeof msg.id === 'number') {
      const resolver = pending.get(msg.id);
      if (resolver) {
        pending.delete(msg.id);
        resolver(msg);
      }
    }
  });
  let nextId = 1;
  return {
    send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> {
      const id = nextId++;
      return new Promise((resolve) => {
        pending.set(id, resolve);
        ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      });
    },
  };
}

test('AC-1: hung Page.captureScreenshot does not head-of-line block subsequent Runtime.evaluate and times out cleanly', async () => {
  const { runtime, createdViews } = createMockElectronRuntime();
  const controller = createElectronBrowserController({
    electronRuntime: runtime,
    cdpCommandTimeoutMs: 200,
    cdpCaptureTimeoutMs: 120,
    cdpCaptureFallbackTimeoutMs: 40,
  });
  assert.ok(controller);

  const profile = makeProfile();
  let ws: WebSocket | undefined;
  try {
    const wsUrl = await controller.getCdpEndpoint(profile);
    assert.equal(createdViews.length, 1);
    const view = createdViews[0]!;
    view.webContents.sendCommandImpl = (method) => {
      if (method === 'Page.captureScreenshot') {
        return new Promise(() => {});
      }
      if (method === 'Runtime.evaluate') {
        return Promise.resolve({ result: { type: 'string', value: 'hello-from-eval' } });
      }
      return Promise.resolve({});
    };

    ws = await openWs(wsUrl);
    const rpc = createWsRpc(ws);
    const targetsRes = await rpc.send('Target.getTargets');
    const targetId = (targetsRes.result as { targetInfos: Array<{ targetId: string }> }).targetInfos[0]!.targetId;
    const attachRes = await rpc.send('Target.attachToTarget', { targetId });
    const sessionId = (attachRes.result as { sessionId: string }).sessionId;

    const order: string[] = [];
    const screenshotPromise = rpc
      .send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true }, sessionId)
      .then((res) => {
        order.push('screenshot');
        return res;
      });
    const evalPromise = rpc.send('Runtime.evaluate', { expression: '"hello-from-eval"' }, sessionId).then((res) => {
      order.push('evaluate');
      return res;
    });

    const evalRes = await evalPromise;
    assert.deepEqual(evalRes.result, { result: { type: 'string', value: 'hello-from-eval' } });

    const screenshotRes = await screenshotPromise;
    assert.ok(screenshotRes.error, 'hung Page.captureScreenshot must return a CDP error after timeout');
    assert.match(String((screenshotRes.error as { message?: string }).message), /timed out/i);
    assert.deepEqual(
      order,
      ['evaluate', 'screenshot'],
      'Runtime.evaluate must complete before hung Page.captureScreenshot times out (zero head-of-line blocking)',
    );
  } finally {
    ws?.close();
    await controller.close();
  }
});

test('AC-2: parked screenshot ref-counts visibility safely, survives setVisible(true) errors, and falls back to capturePage', async () => {
  const { runtime, createdViews, createdWindows } = createMockElectronRuntime();
  const controller = createElectronBrowserController({
    electronRuntime: runtime,
    cdpCaptureTimeoutMs: 60,
    cdpCaptureFallbackTimeoutMs: 100,
  });
  assert.ok(controller);

  const profile = makeProfile();
  let ws: WebSocket | undefined;
  try {
    const wsUrl = await controller.getCdpEndpoint(profile);
    const view = createdViews[0]!;
    const parkingWindow = createdWindows[0]!;
    assert.equal(view.visible, false);
    assert.equal(parkingWindow.shown, false);

    let visibleDuringSendCommand: boolean | undefined;
    view.webContents.sendCommandImpl = (method) => {
      if (method === 'Page.captureScreenshot') {
        visibleDuringSendCommand = view.visible;
        return new Promise(() => {});
      }
      return Promise.resolve({});
    };
    const fakePng = Buffer.from('fake-png-bytes');
    view.webContents.capturePageImpl = async () => ({
      isEmpty: () => false,
      toPNG: () => fakePng,
      toJPEG: () => Buffer.alloc(0),
    });

    ws = await openWs(wsUrl);
    const rpc = createWsRpc(ws);
    const targetsRes = await rpc.send('Target.getTargets');
    const targetId = (targetsRes.result as { targetInfos: Array<{ targetId: string }> }).targetInfos[0]!.targetId;
    const attachRes = await rpc.send('Target.attachToTarget', { targetId });
    const sessionId = (attachRes.result as { sessionId: string }).sessionId;

    const shotRes = await rpc.send('Page.captureScreenshot', { format: 'png' }, sessionId);
    assert.equal(visibleDuringSendCommand, true, 'parked view must temporarily become visible during capture');
    assert.equal(parkingWindow.shown, false, 'parkingWindow must remain hidden (zero visual flash)');
    assert.equal(view.visible, false, 'parked view visibility must be restored after capture settles');
    assert.deepEqual(shotRes.result, { data: fakePng.toString('base64') });

    // Regression: throwing inside setVisible(true) must NOT leak parkedCaptureCount.
    view.throwOnNextSetVisibleTrue = true;
    view.webContents.sendCommandImpl = (method) =>
      method === 'Page.captureScreenshot' ? Promise.resolve({ data: 'ok1' }) : Promise.resolve({});
    const afterThrow = await rpc.send('Page.captureScreenshot', { format: 'png' }, sessionId);
    assert.deepEqual(afterThrow.result, { data: 'ok1' });
    assert.equal(view.visible, false);

    // Concurrent overlapping captures keep view visible until BOTH settle, then restore to false.
    let resolveFirst!: (val: unknown) => void;
    let resolveSecond!: (val: unknown) => void;
    let captureCalls = 0;
    view.webContents.sendCommandImpl = (method) => {
      if (method !== 'Page.captureScreenshot') return Promise.resolve({});
      captureCalls += 1;
      return new Promise((resolve) => {
        if (captureCalls === 1) resolveFirst = resolve;
        else resolveSecond = resolve;
      });
    };
    const p1 = rpc.send('Page.captureScreenshot', { format: 'png' }, sessionId);
    const p2 = rpc.send('Page.captureScreenshot', { format: 'png' }, sessionId);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(view.visible, true);
    resolveFirst({ data: 'c1' });
    await p1;
    assert.equal(view.visible, true, 'view must remain visible while second overlapping capture is still in flight');
    resolveSecond({ data: 'c2' });
    await p2;
    assert.equal(view.visible, false, 'view must return to hidden once all overlapping captures complete');
  } finally {
    ws?.close();
    await controller.close();
  }
});

test('AC-3: evaluate, screenshot fallback, exportPdf fail-fast, probes, and timeout diagnostics are bounded', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-browser-timeout-'));
  try {
    const hangingPage = {
      url: () => 'https://example.com/hung',
      title: async () => 'Hung Page',
      evaluate: () => new Promise(() => {}),
      locator: () => ({ ariaSnapshot: async () => '' }),
    } as unknown as Page;

    const fakeDeps: BrowserPageToolsDeps = {
      profileRoot: dir,
      focusEmulatedPages: new WeakMap(),
      taint: new SecretTaintTracker(),
      effectiveAllowlist: () => [],
      trackPage: () => 't_1',
      resolvePage: async () => ({ tabId: 't_1', page: hangingPage }),
      resolveLocator: async () => {
        throw new Error('unused');
      },
      advanceSessionRevision: () => 1,
    };
    const fakeSess = {} as ProfileRuntimeSession;

    await assert.rejects(
      () => executeBrowserRead(fakeDeps, fakeSess, { tabId: 't_1' }, { evalTimeoutMs: 40 }),
      (err: unknown) =>
        err instanceof HostError && err.code === 'BROWSER_ACTION_FAILED' && err.details?.timedOut === true,
    );

    const probedForms = await probeVisibleSensitiveForms(hangingPage, 30);
    assert.deepEqual(probedForms, { hasVisiblePasswordInput: false, hasVisiblePaymentInput: false });

    const hangingLocator = {
      evaluate: () => new Promise(() => {}),
    } as unknown as Locator;
    const probedElem = await probeElement(hangingLocator, 'https://example.com/login', 30);
    assert.deepEqual(probedElem, { pageUrl: 'https://example.com/login' });

    // describeBrowserActionError matches "timed out" wording from BrowserTimeoutError.
    const friendly = describeBrowserActionError(
      'read',
      new Error('Browser operation "browser_read" timed out after 15000ms'),
    );
    assert.match(friendly, /timed out/i);

    // Screenshot fullPage timeout falls back once to viewport screenshot.
    const fallbackPng = Buffer.from([137, 80, 78, 71]);
    const fallbackPage = {
      url: () => 'https://example.com/image.jpg',
      title: async () => 'Image',
      screenshot: async (opts: { fullPage?: boolean }) => {
        if (opts.fullPage) {
          const e = new Error('page.screenshot: Timeout 10000ms exceeded.');
          e.name = 'TimeoutError';
          throw e;
        }
        return fallbackPng;
      },
    } as unknown as Page;

    const shotResult = await executeBrowserScreenshot(
      { ...fakeDeps, resolvePage: async () => ({ tabId: 't_1', page: fallbackPage }) },
      fakeSess,
      { tabId: 't_1', fullPage: true },
      { profile: makeProfile() },
    );
    assert.equal(shotResult.fullPageFallback, true);
    assert.equal(shotResult.bytes, fallbackPng.byteLength);

    // executeBrowserExportPdf fails fast when CDP times out (never invokes page.pdf fallback).
    let pagePdfFallbackCalled = false;
    let cdpDetachCalled = false;
    const pdfPage = {
      url: () => 'https://example.com/doc',
      title: async () => 'Doc',
      pdf: async () => {
        pagePdfFallbackCalled = true;
        return Buffer.from('%PDF');
      },
    } as unknown as Page;
    const pdfSess = {
      context: {
        newCDPSession: async () => ({
          send: async () => {
            throw new (await import('./driver/timeout')).BrowserTimeoutError('Page.printToPDF', 25_000);
          },
          detach: async () => {
            cdpDetachCalled = true;
          },
        }),
      } as unknown as BrowserContext,
    } as ProfileRuntimeSession;
    await assert.rejects(
      () =>
        executeBrowserExportPdf(
          { ...fakeDeps, resolvePage: async () => ({ tabId: 't_1', page: pdfPage }) },
          pdfSess,
          { tabId: 't_1' },
          { profile: makeProfile() },
        ),
      (err: unknown) =>
        err instanceof HostError &&
        err.code === 'BROWSER_ACTION_FAILED' &&
        err.details?.action === 'export_pdf' &&
        err.details?.timedOut === true,
    );
    assert.equal(pagePdfFallbackCalled, false, 'export_pdf must not spend a second timeout window on page.pdf');
    assert.equal(cdpDetachCalled, true);

    // Snapshot, evaluate, scroll, and waitTwoAnimationFrames still execute cleanly when page responds.
    const fastPage = {
      url: () => 'https://example.com/ok',
      title: async () => 'OK',
      evaluate: async (_fn: unknown, arg?: unknown) => {
        if (arg === 1) {
          return { url: 'https://example.com/ok', title: 'OK', text: 'hello', elements: [], pwdValues: [] };
        }
        if (arg && typeof arg === 'object' && 'd' in arg) {
          return undefined;
        }
        if (typeof arg === 'string') {
          return 42;
        }
        return { scrollX: 0, scrollY: 120 };
      },
      locator: () => ({ ariaSnapshot: async () => '' }),
      context: () => ({}),
    } as unknown as Page;
    const snap = await executeBrowserSnapshot(
      { ...fakeDeps, resolvePage: async () => ({ tabId: 't_1', page: fastPage }) },
      fakeSess,
      { tabId: 't_1' },
      { profile: makeProfile() },
    );
    assert.equal(snap.url, 'https://example.com/ok');
    const scrollRes = await executeBrowserInteraction(
      { ...fakeDeps, resolvePage: async () => ({ tabId: 't_1', page: fastPage }) },
      fakeSess,
      'browser_act',
      { action: 'scroll', direction: 'down', amount: 120 },
    );
    assert.equal(scrollRes.ok, true);
    const framesPos = await waitTwoAnimationFrames(fastPage, 100);
    assert.deepEqual(framesPos, { scrollX: 0, scrollY: 120 });

    const secureDeps: BrowserSecureToolsDeps = {
      sessions: new Map(),
      lanes: new BrowserLaneManager(),
      electronController: null,
      taint: new SecretTaintTracker(),
      scriptedGuard: new ScriptedDocumentGuard(),
      effectiveAllowlist: () => [],
      currentNavGeneration: () => 0,
      bumpRevision: () => 1,
      advanceSessionRevision: () => 1,
      trackPage: () => 't_1',
      resolvePage: async () => ({ tabId: 't_1', page: fastPage }),
      resolveLocator: async () => {
        throw new Error('unused');
      },
    };
    const evalOut = await executeBrowserEvaluate(secureDeps, fakeSess, { expression: '40 + 2' });
    assert.equal(evalOut.result, 42);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-4: BrowserLaneManager releases lane on execution timeout and signal abort without permanent deadlock', async () => {
  const lanes = new BrowserLaneManager();

  let timeoutCallbackCount = 0;
  await assert.rejects(
    () =>
      lanes.runInLane('default', () => new Promise(() => {}), undefined, {
        executionTimeoutMs: 40,
        onExecutionTimeout: () => {
          timeoutCallbackCount += 1;
        },
      }),
    (err: unknown) => {
      assert.ok(err instanceof HostError);
      assert.equal(err.code, 'BROWSER_ACTION_FAILED');
      assert.equal(err.details?.timedOut, true);
      return true;
    },
  );
  assert.equal(timeoutCallbackCount, 1);
  assert.equal(lanes.isBusy('default'), false, 'lane must be released after execution timeout');

  const afterTimeout = await lanes.runInLane('default', async () => 'recovered-after-timeout');
  assert.equal(afterTimeout, 'recovered-after-timeout');

  const ac = new AbortController();
  let abortCallbackCount = 0;
  setTimeout(() => ac.abort(), 25);
  await assert.rejects(
    () =>
      lanes.runInLane('default', () => new Promise(() => {}), ac.signal, {
        executionTimeoutMs: 5_000,
        onAbort: () => {
          abortCallbackCount += 1;
        },
      }),
    (err: unknown) => err instanceof HostError && err.code === 'RUN_CANCELLED',
  );
  assert.equal(abortCallbackCount, 1);
  assert.equal(lanes.isBusy('default'), false, 'lane must be released after abort');

  const afterAbort = await lanes.runInLane('default', async () => 'recovered-after-abort');
  assert.equal(afterAbort, 'recovered-after-abort');
});

test('AC-5: driver resets CDP session on timeout and abort, invalidates late launches by epoch, and bounds inspectSensitivity', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-driver-recover-'));
  try {
    const lanes = new BrowserLaneManager();
    const detachedProfiles: string[] = [];
    let endpointCalls = 0;
    let resolveLateEndpoint: ((url: string) => void) | undefined;

    const fakeController: BrowserWindowController = {
      kind: 'electron',
      getCdpEndpoint: async () => {
        endpointCalls += 1;
        if (endpointCalls === 1) {
          return new Promise<string>((resolve) => {
            resolveLateEndpoint = resolve;
          });
        }
        return new Promise<string>(() => {});
      },
      openWindow: async () => {},
      notifyTakeoverState: () => {},
      detachDebuggers: (profileKey: string) => {
        detachedProfiles.push(profileKey);
      },
      listTabs: () => [],
      countLiveTabs: () => 0,
      activeWindowProfileKey: () => null,
      clearProfileStorage: async () => {},
      destroyProfile: async () => {},
      close: async () => {},
    };

    const driver = createPlaywrightBrowserDriver({
      profileRoot: dir,
      lanes,
      electronController: fakeController,
      getSettings: () => ({ enabled: true, headless: true, allowLocalhost: false, allowedDomains: [] }),
      toolExecutionTimeoutMs: 50,
      probeTimeoutMs: 50,
    });

    // 1. Execution timeout detaches debuggers, bumps epoch, and clears opening.
    await assert.rejects(
      () => driver.executeTool('browser_read', { tabId: 't_1' }, { profile: makeProfile() }),
      (err: unknown) =>
        err instanceof HostError && err.code === 'BROWSER_ACTION_FAILED' && err.details?.timedOut === true,
    );
    assert.equal(detachedProfiles.length, 1);
    assert.equal(lanes.isBusy('default'), false);
    assert.equal(endpointCalls, 1);

    // Resolving the stale epoch-0 endpoint late must NOT resurrect a session.
    resolveLateEndpoint?.('ws://127.0.0.1:1/stale');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(driver.isProfileRunning('default'), false, 'stale epoch launch must not resurrect session');

    // 2. Abort mid-execution ALSO detaches debuggers and clears opening so next call starts fresh.
    const abortExec = new AbortController();
    setTimeout(() => abortExec.abort(), 20);
    await assert.rejects(
      () => driver.executeTool('browser_read', { tabId: 't_1' }, { profile: makeProfile(), signal: abortExec.signal }),
      (err: unknown) => err instanceof HostError && err.code === 'RUN_CANCELLED',
    );
    assert.equal(detachedProfiles.length, 2, 'mid-execution abort must also detach Electron debuggers');
    assert.equal(endpointCalls, 2);

    // 3. inspectSensitivity honors AbortSignal and resets hung opening instead of stalling indefinitely.
    const abortProbe = new AbortController();
    setTimeout(() => abortProbe.abort(), 20);
    await assert.rejects(
      () =>
        driver.inspectSensitivity(
          'browser_act',
          { action: 'click', selector: '#submit' },
          { profile: makeProfile(), signal: abortProbe.signal },
        ),
      (err: unknown) => err instanceof HostError && err.code === 'RUN_CANCELLED',
    );
    assert.equal(detachedProfiles.length, 3, 'aborted inspectSensitivity must reset wedged opening session');
    assert.equal(endpointCalls, 3, 'subsequent inspectSensitivity must not reuse poisoned opening promise');

    // 4. inspectSensitivity also respects bounded timeout when no signal is passed.
    const timedOutVerdict = await driver.inspectSensitivity(
      'browser_act',
      { action: 'click', selector: '#submit' },
      { profile: makeProfile() },
    );
    assert.deepEqual(timedOutVerdict, { sensitive: false });
    assert.equal(detachedProfiles.length, 4, 'timed-out inspectSensitivity must reset wedged opening session');
    assert.equal(endpointCalls, 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AC-5b: non-Electron late Chromium launch after abort closes cleanly without zombie resurrection and next call succeeds', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-driver-epoch-real-'));
  const lanes = new BrowserLaneManager();
  const driver = createPlaywrightBrowserDriver({
    profileRoot: dir,
    lanes,
    electronController: null,
    getSettings: () => ({ enabled: true, headless: true, allowLocalhost: false, allowedDomains: [] }),
  });

  try {
    const profile = makeProfile('ephemeral-epoch');
    // Abort 15ms into launch while Chromium is still starting; epoch bumps and invalidates the launch.
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 15);
    await assert.rejects(
      () => driver.executeTool('browser_tabs', { action: 'list' }, { profile, signal: ac.signal }),
      (err: unknown) => err instanceof HostError && err.code === 'RUN_CANCELLED',
    );

    // real-wait: allow aborted Chromium launch to settle and verify zero zombie session resurrection
    await new Promise((r) => setTimeout(r, 1_500));
    assert.equal(
      driver.isProfileRunning(profile.key),
      false,
      'late-arriving Chromium persistent context must self-close when epoch was bumped',
    );

    // Subsequent call on the same persistent profile must reconnect and succeed cleanly (no SingletonLock error).
    const tabsRes = await driver.executeTool('browser_tabs', { action: 'list' }, { profile });
    assert.ok(Array.isArray(tabsRes.tabs));
    assert.ok(tabsRes.tabs.length >= 1);
  } finally {
    await driver.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});
