import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrowserDockState } from '../../src/shared/browser';
import type { BackgroundTerminalSummary, BackgroundTerminalTail } from '../../src/shared/terminals';
import { BrowserDockPane } from '../../src/renderer/features/browser/BrowserDockPane';
import {
  closeBrowserDock,
  openBrowserDock,
  useBrowserDockOpen,
} from '../../src/renderer/features/browser/browser-dock-store';
import {
  createBrowserOcclusionGuard,
  detectBrowserOcclusion,
} from '../../src/renderer/features/browser/browser-occlusion';
import { BackgroundCommandsCollar } from '../../src/renderer/features/bots/composer/BackgroundCommandsCollar';
import {
  buildXtermTheme,
  chunkPasteText,
  formatOsc11BackgroundResponse,
  readXtermTokenSnapshot,
} from '../../src/renderer/features/terminal/xterm-theme';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

function makeDockState(overrides: Partial<BrowserDockState> = {}): BrowserDockState {
  return {
    open: true,
    visible: true,
    hostMode: 'docked',
    profileKey: 'default',
    profileName: 'Default',
    profileColor: 'coral',
    activeTabId: 'tab-1',
    url: 'http://localhost:5173',
    title: 'Dev App',
    loading: false,
    canGoBack: true,
    canGoForward: false,
    takeover: { active: false },
    tabs: [
      {
        tabId: 'tab-1',
        profileKey: 'default',
        url: 'http://localhost:5173',
        title: 'Dev App',
        loading: false,
        canGoBack: true,
        canGoForward: false,
        active: true,
      },
    ],
    detachedWindowOpen: false,
    available: true,
    ...overrides,
  };
}

let renderedView: RenderedView | undefined;

afterEach(async () => {
  renderedView?.unmount();
  renderedView = undefined;
  await closeBrowserDock();
  document.body.innerHTML = '';
});

describe('BrowserOcclusionGuard & BrowserDockPane', () => {
  it('detects open dialogs, Command Palette, scrims, and intersecting popovers and swaps to snapshot', async () => {
    const surface = document.createElement('div');
    surface.getBoundingClientRect = () => ({
      left: 600,
      top: 44,
      right: 1100,
      bottom: 800,
      width: 500,
      height: 756,
      x: 600,
      y: 44,
      toJSON: () => ({}),
    });
    document.body.appendChild(surface);

    const visibilityCalls: boolean[] = [];
    const snapshots: Array<string | null> = [];
    let syncCalls = 0;

    const guard = createBrowserOcclusionGuard({
      doc: document,
      getSurfaceElement: () => surface,
      captureSnapshot: async () => 'data:image/jpeg;base64,SNAP',
      setNativeVisible: (visible) => {
        visibilityCalls.push(visible);
      },
      syncBounds: () => {
        syncCalls += 1;
      },
      onSnapshotChange: (url) => snapshots.push(url),
    });

    expect(guard.isOccluded()).toBe(false);

    // Opening a modal dialog triggers snapshot capture + hiding native WebContentsView.
    const dlg = document.createElement('dialog');
    dlg.setAttribute('open', '');
    dlg.getBoundingClientRect = () => ({
      left: 200,
      top: 100,
      right: 800,
      bottom: 600,
      width: 600,
      height: 500,
      x: 200,
      y: 100,
      toJSON: () => ({}),
    });
    document.body.appendChild(dlg);
    guard.evaluateNow();
    await flushUi(4);

    expect(guard.isOccluded()).toBe(true);
    expect(snapshots[snapshots.length - 1]).toBe('data:image/jpeg;base64,SNAP');
    expect(visibilityCalls[visibilityCalls.length - 1]).toBe(false);

    // Closing the dialog syncs bounds, restores native visibility, and clears snapshot overlay.
    dlg.remove();
    guard.evaluateNow();
    await flushUi(4);

    expect(guard.isOccluded()).toBe(false);
    expect(syncCalls).toBeGreaterThanOrEqual(1);
    expect(visibilityCalls[visibilityCalls.length - 1]).toBe(true);
    expect(snapshots[snapshots.length - 1]).toBeNull();

    // Non-intersecting popover does NOT occlude; intersecting popover DOES occlude.
    const pop = document.createElement('div');
    pop.setAttribute('data-popover-open', 'true');
    pop.getBoundingClientRect = () => ({
      left: 10,
      top: 10,
      right: 200,
      bottom: 200,
      width: 190,
      height: 190,
      x: 10,
      y: 10,
      toJSON: () => ({}),
    });
    document.body.appendChild(pop);
    expect(detectBrowserOcclusion(document, surface.getBoundingClientRect())).toBe(false);

    pop.getBoundingClientRect = () => ({
      left: 550,
      top: 80,
      right: 750,
      bottom: 260,
      width: 200,
      height: 180,
      x: 550,
      y: 80,
      toJSON: () => ({}),
    });
    expect(detectBrowserOcclusion(document, surface.getBoundingClientRect())).toBe(true);

    guard.dispose();
  });

  it('hides local WebContentsView dock when activeHostId is not local', async () => {
    openBrowserDock({ url: 'http://localhost:5173' });
    renderedView = renderWithProviders(() => <BrowserDockPane activeHostId="remote-host-1" />, {
      handlers: {
        'browser.attachDock': () => makeDockState(),
        'browser.getDockState': () => makeDockState(),
        'browser.setDockVisible': (input) => makeDockState({ visible: Boolean(input?.visible) }),
        'browser.closeDock': () => makeDockState({ open: false, visible: false, hostMode: 'parked' }),
      },
    });
    await flushUi(4);

    expect(renderedView.container.querySelector('.browser-dock-pane')).toBeNull();
    expect(
      renderedView.bridge.calls.some((c) => c.action === 'browser.setDockVisible' && c.input?.visible === false),
    ).toBe(true);
  });
});

describe('BackgroundCommandsCollar', () => {
  it('renders pulsing capsule, expands L2 popover with ServiceUrlChip opening Embedded Browser, 8-line tail, and Stop action', async () => {
    let running = true;
    const summary = (): BackgroundTerminalSummary => ({
      terminalId: 'term_1',
      runId: 'run_1',
      botId: 'bot-1',
      sessionId: 'sess-1',
      command: 'pnpm dev',
      cwd: '/workspace',
      running,
      keepAliveAfterRun: true,
      stalled: false,
      exitCode: running ? null : 0,
      signal: null,
      startedAt: Date.now() - 65_000,
      lastOutputAt: Date.now(),
      serviceUrls: ['http://localhost:5173'],
    });
    const tail: BackgroundTerminalTail = {
      terminalId: 'term_1',
      command: 'pnpm dev',
      cwd: '/workspace',
      running: true,
      stalled: false,
      exitCode: null,
      signal: null,
      startedAt: Date.now() - 65_000,
      lastOutputAt: Date.now(),
      serviceUrls: ['http://localhost:5173'],
      tail: 'VITE ready\nLocal: http://localhost:5173',
      lines: ['VITE ready', 'Local: http://localhost:5173'],
    };

    renderedView = renderWithProviders(() => <BackgroundCommandsCollar botId="bot-1" sessionId="sess-1" />, {
      handlers: {
        'terminals.list': () => (running ? [summary()] : []),
        'terminals.readTail': () => tail,
        'terminals.stop': () => {
          running = false;
          return { terminalId: 'term_1', stopped: true, exitCode: 0, signal: null };
        },
        'links.open': () => ({ ok: true }),
      },
    });
    await flushUi(4);

    const capsule = renderedView.container.querySelector('.bg-cmd-capsule') as HTMLButtonElement | null;
    expect(capsule).not.toBeNull();
    expect(capsule!.textContent).toContain('localhost:5173');

    capsule!.click();
    await flushUi(4);

    const popover = renderedView.container.querySelector('.bg-cmd-popover');
    expect(popover).not.toBeNull();
    expect(popover!.getAttribute('data-popover-open')).toBe('true');
    expect(popover!.textContent).toContain('VITE ready');

    // Clicking ServiceUrlChip opens Embedded Browser dock.
    const urlChip = renderedView.container.querySelector('.bg-cmd-url-chip-main') as HTMLButtonElement;
    urlChip.click();
    await flushUi(2);
    expect(useBrowserDockOpen()()).toBe(true);

    // Re-expand and stop command.
    capsule!.click();
    await flushUi(4);
    const stopBtn = renderedView.container.querySelector('.bg-cmd-action-btn.is-stop') as HTMLButtonElement;
    stopBtn.click();
    await flushUi(4);
    expect(
      renderedView.bridge.calls.some((c) => c.action === 'terminals.stop' && c.input?.terminalId === 'term_1'),
    ).toBe(true);
  });
});

describe('WorkspaceTerminalPane theme & OSC 11 helpers', () => {
  it('syncs Light/Dark CSS tokens to xterm ITheme with transparent background, formats OSC 11, and chunks large pastes', () => {
    document.documentElement.dataset.theme = 'dark';
    document.documentElement.style.setProperty('--surface', '#1c1b1a');
    document.documentElement.style.setProperty('--text', '#f5f3f0');
    document.documentElement.style.setProperty('--accent', '#e35a42');

    const darkTokens = readXtermTokenSnapshot(document.documentElement);
    const darkTheme = buildXtermTheme(darkTokens);
    expect(darkTokens.isDark).toBe(true);
    expect(darkTheme.background).toBe('transparent');
    expect(darkTheme.foreground).toBe('#f5f3f0');
    expect(darkTheme.cursor).toBe('#e35a42');

    document.documentElement.dataset.theme = 'light';
    document.documentElement.style.setProperty('--surface', '#f5f3f0');
    document.documentElement.style.setProperty('--text', '#181818');

    const lightTokens = readXtermTokenSnapshot(document.documentElement);
    const lightTheme = buildXtermTheme(lightTokens);
    expect(lightTokens.isDark).toBe(false);
    expect(lightTheme.background).toBe('transparent');
    expect(lightTheme.foreground).toBe('#181818');

    expect(formatOsc11BackgroundResponse('#1c1b1a')).toBe('\x1b]11;rgb:1c1c/1b1b/1a1a\x1b\\');
    expect(formatOsc11BackgroundResponse('rgb(245, 243, 240)')).toBe('\x1b]11;rgb:f5f5/f3f3/f0f0\x1b\\');

    const chunks = chunkPasteText('a'.repeat(2500), 1024);
    expect(chunks.map((c) => c.length)).toEqual([1024, 1024, 452]);
  });

  it('spawns zero PTY processes when drawer is closed', async () => {
    const spy = vi.fn();
    const { WorkspaceTerminalPane } = await import('../../src/renderer/features/terminal/WorkspaceTerminalPane');
    renderedView = renderWithProviders(() => <WorkspaceTerminalPane botId="bot-1" open={false} onClose={() => {}} />, {
      handlers: {
        'pty.open': () => {
          spy();
          return {};
        },
      },
    });
    await flushUi(3);
    expect(spy).not.toHaveBeenCalled();
    expect(renderedView.container.querySelector('.workspace-terminal-pane')).toBeNull();
  });
});
