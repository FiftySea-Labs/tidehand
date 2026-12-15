import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { createElectronBrowserController } from './electron-views';
import {
  normalizeDockNavigationUrl,
  parseDockBoundsInput,
  scaleDomBoundsForWebContentsView,
} from './electron-dock-math';
import type { ResolvedBrowserProfile } from './types';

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

class FakeWebContents extends EventEmitter {
  url = 'about:blank';
  title = 'New Tab';
  destroyed = false;
  focused = false;
  zoomFactor = 1;
  invalidatedCount = 0;
  focusCount = 0;
  loadCalls: string[] = [];
  audioMuted = false;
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
    async sendCommand() {
      return {};
    },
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
    return true;
  }
  canGoForward() {
    return false;
  }
  goBack() {
    this.url = 'https://example.com/back';
  }
  goForward() {
    this.url = 'https://example.com/forward';
  }
  reload() {
    this.loadCalls.push(`reload:${this.url}`);
  }
  setAudioMuted(muted: boolean) {
    this.audioMuted = muted;
  }
  setBackgroundThrottling() {
    // No-op for fake webContents.
  }
  setWindowOpenHandler() {
    // No-op for fake webContents.
  }
  async loadURL(target: string) {
    this.url = target;
    this.loadCalls.push(target);
    this.emit('did-navigate');
  }
  async executeJavaScript() {
    return undefined;
  }
  isFocused() {
    return this.focused;
  }
  focus() {
    this.focusCount += 1;
    this.focused = true;
  }
  getZoomFactor() {
    return this.zoomFactor;
  }
  invalidate() {
    this.invalidatedCount += 1;
  }
  async capturePage() {
    return {
      isEmpty: () => false,
      toJPEG: () => Buffer.from('fake-jpeg-bytes'),
    };
  }
  close() {
    this.destroyed = true;
    this.emit('destroyed');
  }
}

class FakeWebContentsView {
  readonly webContents = new FakeWebContents();
  bounds = { x: 0, y: 0, width: 0, height: 0 };
  visible = false;

  setBounds(next: { x: number; y: number; width: number; height: number }) {
    this.bounds = { ...next };
  }
  setVisible(next: boolean) {
    this.visible = next;
  }
}

class FakeBrowserWindow extends EventEmitter {
  readonly webContents = new FakeWebContents();
  readonly children: FakeWebContentsView[] = [];
  readonly contentView = {
    addChildView: (view: FakeWebContentsView) => {
      if (!this.children.includes(view)) this.children.push(view);
    },
    removeChildView: (view: FakeWebContentsView) => {
      const idx = this.children.indexOf(view);
      if (idx >= 0) this.children.splice(idx, 1);
    },
  };
  destroyed = false;
  shown = false;
  title = '';

  isDestroyed() {
    return this.destroyed;
  }
  getContentSize(): [number, number] {
    return [1200, 820];
  }
  isMinimized() {
    return false;
  }
  restore() {
    // No-op.
  }
  show() {
    this.shown = true;
  }
  focus() {
    this.webContents.focus();
  }
  setTitle(next: string) {
    this.title = next;
  }
  async loadURL(url: string) {
    await this.webContents.loadURL(url);
  }
  close() {
    this.emit('close');
    this.destroy();
  }
  destroy() {
    this.destroyed = true;
    this.emit('closed');
  }
}

function createFakeElectronRuntime() {
  const createdWindows: FakeBrowserWindow[] = [];
  const createdViews: FakeWebContentsView[] = [];

  class TrackedWindow extends FakeBrowserWindow {
    constructor() {
      super();
      createdWindows.push(this);
    }
  }
  class TrackedView extends FakeWebContentsView {
    constructor() {
      super();
      createdViews.push(this);
    }
  }

  const fakeSession = {
    getUserAgent: () => 'Mozilla/5.0 Chrome/136.0.0.0',
    setUserAgent: () => {},
    setPermissionRequestHandler: () => {},
    setPermissionCheckHandler: () => {},
    webRequest: {
      onBeforeSendHeaders: () => {},
      onHeadersReceived: () => {},
    },
    cookies: {
      set: async () => {},
      flushStore: async () => {},
    },
    clearStorageData: async () => {},
    clearCache: async () => {},
  };

  return {
    createdWindows,
    createdViews,
    runtime: {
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
    } as unknown as typeof import('electron'),
  };
}

test('scaleDomBoundsForWebContentsView multiplies CSS pixels by zoomFactor safely', () => {
  assert.deepEqual(scaleDomBoundsForWebContentsView({ x: 100.4, y: 44.2, width: 500, height: 700 }, 1.5), {
    x: 151,
    y: 66,
    width: 750,
    height: 1050,
  });
  assert.deepEqual(scaleDomBoundsForWebContentsView({ x: -10, y: 20, width: 0, height: 300 }, Number.NaN), {
    x: 0,
    y: 20,
    width: 0,
    height: 300,
  });
  assert.equal(normalizeDockNavigationUrl('localhost:5173/app'), 'http://localhost:5173/app');
  assert.equal(normalizeDockNavigationUrl('example.com'), 'https://example.com');
  assert.deepEqual(parseDockBoundsInput({ x: 12, y: 44, width: 420, height: 600 }), {
    x: 12,
    y: 44,
    width: 420,
    height: 600,
  });
});

test('Electron browser controller migrates the same WebContentsView across parked <-> docked <-> detached with DPI zoom and focus restore', async () => {
  const fake = createFakeElectronRuntime();
  const ctrl = createElectronBrowserController({ electronRuntime: fake.runtime });
  assert.ok(ctrl);
  try {
    const mainWin = new FakeBrowserWindow();
    mainWin.webContents.zoomFactor = 1.25;
    ctrl.setDockHostWindow!(mainWin as unknown as Electron.BrowserWindow);

    const profile = makeProfile('default');

    // 1. Attach dock: creates 1 WebContentsView and mounts it into mainWin with zoom-scaled bounds.
    const docked = await ctrl.attachDock!(profile, {
      url: 'https://example.com',
      bounds: { x: 400, y: 44, width: 520, height: 700 },
    });
    assert.equal(docked.open, true);
    assert.equal(docked.visible, true);
    assert.equal(docked.hostMode, 'docked');
    assert.equal(fake.createdViews.length, 1);

    const view = fake.createdViews[0]!;
    assert.ok(mainWin.children.includes(view));
    assert.deepEqual(view.bounds, { x: 500, y: 55, width: 650, height: 875 });
    assert.equal(view.visible, true);
    assert.ok(view.webContents.invalidatedCount >= 1);

    // 2. Capture snapshot returns JPEG data URL.
    const snap = await ctrl.captureDockSnapshot!();
    assert.ok(snap?.startsWith('data:image/jpeg;base64,'));

    // 3. Hiding a focused docked view restores focus to mainWindow.webContents.
    view.webContents.focused = true;
    const hidden = ctrl.setDockVisible!(false);
    assert.equal(hidden.open, true);
    assert.equal(hidden.visible, false);
    assert.equal(view.visible, false);
    assert.equal(mainWin.webContents.focusCount, 1);

    // 4. Detach migrates the EXACT SAME WebContentsView to standalone visibleWindow without reloading.
    const loadCountBeforeDetach = view.webContents.loadCalls.length;
    const detached = await ctrl.detachDock!(profile);
    assert.equal(detached.open, false);
    assert.equal(detached.hostMode, 'detached');
    assert.equal(detached.detachedWindowOpen, true);
    assert.equal(fake.createdViews.length, 1);
    assert.equal(view.webContents.loadCalls.length, loadCountBeforeDetach);
    assert.equal(mainWin.children.includes(view), false);

    // 5. Re-docking migrates the EXACT SAME view back into mainWindow without reloading.
    const reDocked = await ctrl.attachDock!(profile, {
      bounds: { x: 400, y: 44, width: 500, height: 680 },
    });
    assert.equal(reDocked.open, true);
    assert.equal(reDocked.hostMode, 'docked');
    assert.equal(fake.createdViews.length, 1);
    assert.equal(view.webContents.loadCalls.length, loadCountBeforeDetach);
    assert.ok(mainWin.children.includes(view));

    // 6. Main window navigation/reload/crash safely re-parks docked views without destroying tabs.
    mainWin.webContents.emit('did-start-navigation', {}, 'file:///reload', false, true);
    assert.equal(ctrl.getDockState!().open, false);
    assert.equal(ctrl.getDockState!().hostMode, 'parked');
    assert.equal(mainWin.children.includes(view), false);
    assert.equal(ctrl.countLiveTabs(profile.key), 1);
    assert.equal(view.webContents.destroyed, false);

    // 7. Re-attach then simulate render-process-gone -> re-parks cleanly.
    await ctrl.attachDock!(profile, { bounds: { x: 400, y: 44, width: 500, height: 680 } });
    assert.equal(ctrl.getDockState!().open, true);
    mainWin.webContents.emit('render-process-gone');
    assert.equal(ctrl.getDockState!().open, false);
    assert.equal(ctrl.countLiveTabs(profile.key), 1);
  } finally {
    await ctrl.close();
  }
});
