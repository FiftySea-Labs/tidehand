import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Page } from 'playwright-core';
import WebSocket from 'ws';
import { HostError } from '../../shared/host';
import { probeVisibleSensitiveForms } from './driver/chromium-detect';
import { executeBrowserRead, executeBrowserScreenshot, type BrowserPageToolsDeps } from './driver/page-tools';
import type { ProfileRuntimeSession } from './driver/session-types';
import { createElectronBrowserController } from './electron-views';
import { BrowserLaneManager } from './lanes';
import { createPlaywrightBrowserDriver } from './playwright-driver';
import { SecretTaintTracker } from './safety';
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
  setBounds() {
    // No-op.
  }
  setVisible(next: boolean) {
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
        // Simulate a hidden Chromium compositor that never replies to captureScreenshot.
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

test('AC-2: parked WebContentsView screenshot toggles view visibility without showing parkingWindow and falls back to capturePage', async () => {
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
  } finally {
    ws?.close();
    await controller.close();
  }
});

test('AC-3: executeBrowserRead, executeBrowserScreenshot fallback, and probeVisibleSensitiveForms honor bounded timeouts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-browser-timeout-'));
  try {
    const hangingPage = {
      url: () => 'https://example.com/hung',
      title: async () => 'Hung Page',
      evaluate: () => new Promise(() => {}),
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
      (err: unknown) => {
        assert.ok(err instanceof HostError);
        assert.equal(err.code, 'BROWSER_ACTION_FAILED');
        assert.equal(err.details?.timedOut, true);
        return true;
      },
    );

    const probed = await probeVisibleSensitiveForms(hangingPage, 30);
    assert.deepEqual(probed, { hasVisiblePasswordInput: false, hasVisiblePaymentInput: false });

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

  // Next task in the same lane must execute immediately.
  const afterTimeout = await lanes.runInLane('default', async () => 'recovered-after-timeout');
  assert.equal(afterTimeout, 'recovered-after-timeout');

  // Now verify AbortSignal cancellation releases the lane cleanly too.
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

test('AC-5: createPlaywrightBrowserDriver detaches debuggers and frees lane when a tool times out', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-driver-recover-'));
  try {
    const lanes = new BrowserLaneManager();
    const detachedProfiles: string[] = [];
    let endpointCalls = 0;

    const fakeController: BrowserWindowController = {
      kind: 'electron',
      getCdpEndpoint: async () => {
        endpointCalls += 1;
        // Hang indefinitely on first call to simulate a wedged CDP relay.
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
    });

    await assert.rejects(
      () => driver.executeTool('browser_read', { tabId: 't_1' }, { profile: makeProfile() }),
      (err: unknown) =>
        err instanceof HostError && err.code === 'BROWSER_ACTION_FAILED' && err.details?.timedOut === true,
    );

    assert.deepEqual(detachedProfiles, ['default'], 'timed-out browser tool must detach Electron debuggers');
    assert.equal(lanes.isBusy('default'), false, 'profile lane must be free after self-healing timeout');
    assert.equal(endpointCalls, 1);

    // Second invocation must attempt a fresh connection instead of reusing a stuck `opening` promise.
    await assert.rejects(
      () => driver.executeTool('browser_read', { tabId: 't_1' }, { profile: makeProfile() }),
      (err: unknown) =>
        err instanceof HostError && err.code === 'BROWSER_ACTION_FAILED' && err.details?.timedOut === true,
    );
    assert.equal(endpointCalls, 2, 'subsequent call must start a fresh session after timeout eviction');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
