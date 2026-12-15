import { createSignal } from 'solid-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrowserDockState } from '../../src/shared/browser';
import type { BackgroundTerminalSummary, BackgroundTerminalTail, PtyPushEvent } from '../../src/shared/terminals';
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

  it('T1-CR2-P2-5: hides local WebContentsView dock when activeHostId is not local without firing remote browser RPCs', async () => {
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
    expect(useBrowserDockOpen()()).toBe(false);
    expect(renderedView.bridge.calls.some((c) => c.action === 'browser.setDockVisible')).toBe(false);
    expect(renderedView.bridge.calls.some((c) => c.action === 'browser.closeDock')).toBe(false);
    expect(renderedView.bridge.calls.some((c) => c.action === 'browser.attachDock')).toBe(false);
  });

  it('T1-P1-1: occlusion flip drives browser.setDockVisible without re-calling browser.attachDock', async () => {
    openBrowserDock({ url: 'http://localhost:5173' });
    renderedView = renderWithProviders(() => <BrowserDockPane activeHostId="local" />, {
      handlers: {
        'browser.attachDock': () => makeDockState(),
        'browser.getDockState': () => makeDockState(),
        'browser.setDockVisible': (input) => makeDockState({ visible: Boolean(input?.visible) }),
        'browser.updateDockBounds': () => makeDockState(),
        'browser.captureDockSnapshot': () => ({ dataUrl: 'data:image/jpeg;base64,SNAP' }),
        'browser.closeDock': () => makeDockState({ open: false, visible: false, hostMode: 'parked' }),
      },
    });
    await flushUi(5);

    const attachCallsBefore = renderedView.bridge.calls.filter((c) => c.action === 'browser.attachDock').length;
    expect(attachCallsBefore).toBe(1);

    // Mount and remove an occluding dialog -> should toggle setDockVisible, NEVER re-call attachDock.
    const dlg = document.createElement('dialog');
    dlg.setAttribute('open', '');
    dlg.getBoundingClientRect = () => ({
      left: 0,
      top: 0,
      right: 800,
      bottom: 600,
      width: 800,
      height: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    document.body.appendChild(dlg);
    await flushUi(6);

    dlg.remove();
    await flushUi(6);

    const attachCallsAfter = renderedView.bridge.calls.filter((c) => c.action === 'browser.attachDock').length;
    expect(attachCallsAfter).toBe(1);
    const visCalls = renderedView.bridge.calls
      .filter((c) => c.action === 'browser.setDockVisible')
      .map((c) => c.input?.visible);
    expect(visCalls).toContain(false);
    expect(visCalls).toContain(true);
  });

  it('T1-P1-2: detectBrowserOcclusion matches .th-toast-region, .th-toast, .sidebar-context-popover, [role="menu"], and [role="listbox"]', () => {
    const surfaceRect = { left: 500, top: 40, right: 1000, bottom: 700, width: 500, height: 660 };
    const overlappingRect = {
      left: 520,
      top: 100,
      right: 760,
      bottom: 180,
      width: 240,
      height: 80,
      x: 520,
      y: 100,
      toJSON: () => ({}),
    };

    const cases: Array<{ tag: string; className?: string; role?: string }> = [
      { tag: 'div', className: 'th-toast-region' },
      { tag: 'div', className: 'th-toast' },
      { tag: 'div', className: 'sidebar-context-popover' },
      { tag: 'div', role: 'menu' },
      { tag: 'div', role: 'listbox' },
    ];

    for (const c of cases) {
      const el = document.createElement(c.tag);
      if (c.className) el.className = c.className;
      if (c.role) el.setAttribute('role', c.role);
      el.getBoundingClientRect = () => overlappingRect;
      document.body.appendChild(el);
      expect(detectBrowserOcclusion(document, surfaceRect)).toBe(true);
      el.remove();
      expect(detectBrowserOcclusion(document, surfaceRect)).toBe(false);
    }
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

  it('T1-P1-6: keeps xterm hostEl mounted as overlay when pty.open fails so Reset recovers cleanly', async () => {
    let failOpen = true;
    const resetSpy = vi.fn(() => ({
      terminalId: 'pty-recovered',
      cwd: '/workspace/app',
      seq: 1,
      scrollback: 'recovered-shell$ ',
    }));
    const { WorkspaceTerminalPane } = await import('../../src/renderer/features/terminal/WorkspaceTerminalPane');
    renderedView = renderWithProviders(() => <WorkspaceTerminalPane botId="bot-1" open={true} onClose={() => {}} />, {
      handlers: {
        'pty.open': () => {
          if (failOpen) throw new Error('PTY_SPAWN_FAILED');
          return { terminalId: 'pty-1', cwd: '/workspace/app', seq: 0, scrollback: '' };
        },
        'pty.reset': resetSpy,
        'pty.resize': () => ({ ok: true }),
      },
    });
    await flushUi(5);

    // Error overlay is shown, AND the xterm hostEl stage remains mounted in the DOM.
    expect(renderedView.container.querySelector('.workspace-terminal-error-overlay')).not.toBeNull();
    const stageBefore = renderedView.container.querySelector('[data-testid="workspace-terminal-stage"]');
    expect(stageBefore).not.toBeNull();

    // Clicking Restart shell invokes pty.reset and clears error overlay while reusing the same mounted hostEl.
    failOpen = false;
    const resetBtn = renderedView.container.querySelector('button[aria-label="Restart shell"]') as HTMLButtonElement;
    expect(resetBtn).not.toBeNull();
    resetBtn.click();
    await flushUi(5);

    expect(resetSpy).toHaveBeenCalledTimes(1);
    expect(renderedView.container.querySelector('.workspace-terminal-error-overlay')).toBeNull();
    expect(renderedView.container.querySelector('[data-testid="workspace-terminal-stage"]')).toBe(stageBefore);
  });

  it('T1-CR2-P1-6: discards stale bot-A pty.open response after switching to bot-B and resets lastSeq so bot-B output is never dropped', async () => {
    const [activeBotId, setActiveBotId] = createSignal('bot-A');
    const [drawerOpen, setDrawerOpen] = createSignal(false);
    let resolveSlowA!: (val: { terminalId: string; cwd: string; seq: number; scrollback: string }) => void;
    const ptyListeners = new Set<(ev: PtyPushEvent) => void>();
    const emitPty = (ev: PtyPushEvent) => {
      for (const listener of ptyListeners) listener(ev);
    };

    const { Terminal } = await import('@xterm/xterm');
    const writeSpy = vi.spyOn(Terminal.prototype, 'write');

    try {
      const { WorkspaceTerminalPane } = await import('../../src/renderer/features/terminal/WorkspaceTerminalPane');
      renderedView = renderWithProviders(
        () => <WorkspaceTerminalPane botId={activeBotId()} open={drawerOpen()} onClose={() => {}} />,
        {
          handlers: {
            'pty.open': (input) => {
              if (input?.botId === 'bot-A') {
                return new Promise((resolve) => {
                  resolveSlowA = resolve;
                });
              }
              return {
                terminalId: 'pty-B',
                cwd: '/workspace/project-b',
                seq: 0,
                scrollback: 'B-ready$ ',
              };
            },
            'pty.resize': () => ({ ok: true }),
          },
        },
      );

      // Attach subscribePty mock onto the active desktop bridge BEFORE opening the terminal drawer.
      renderedView.bridge.bridge.subscribePty = (listener) => {
        ptyListeners.add(listener);
        return () => {
          ptyListeners.delete(listener);
        };
      };

      // Open drawer on bot-A (slow pty.open stays pending) and advance lastSeq via high-seq output frame.
      setDrawerOpen(true);
      await flushUi(4);
      emitPty({ kind: 'data', terminalId: 'pty-A', botId: 'bot-A', seq: 5, data: 'A-data' });
      expect(writeSpy.mock.calls.some((args) => args[0] === 'A-data')).toBe(true);

      // Switch to bot-B while bot-A pty.open is still pending.
      setActiveBotId('bot-B');
      await flushUi(5);

      // bot-B is now active with cwd '/workspace/project-b'.
      expect(renderedView.container.querySelector('.workspace-terminal-cwd')?.textContent).toBe('project-b');

      // Slow bot-A pty.open finally resolves -> MUST be discarded by openEpoch guard!
      resolveSlowA({
        terminalId: 'pty-A',
        cwd: '/workspace/project-a',
        seq: 10,
        scrollback: 'STALE-A',
      });
      await flushUi(4);

      expect(renderedView.container.querySelector('.workspace-terminal-cwd')?.textContent).toBe('project-b');
      expect(writeSpy.mock.calls.some((args) => args[0] === 'STALE-A')).toBe(false);

      // Emit seq: 1 for bot-B -> MUST NOT be dropped by bot-A's earlier seq=5 or stale seq=10!
      writeSpy.mockClear();
      emitPty({ kind: 'data', terminalId: 'pty-B', botId: 'bot-B', seq: 1, data: 'hello-from-B' });
      await flushUi(2);
      expect(writeSpy.mock.calls.some((args) => args[0] === 'hello-from-B')).toBe(true);
    } finally {
      writeSpy.mockRestore();
    }
  });
});
