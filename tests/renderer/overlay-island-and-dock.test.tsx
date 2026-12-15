import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSignal } from 'solid-js';
import type { OverlayStateSnapshot } from '../../src/shared/overlay';
import { OverlayMiniDock } from '../../src/renderer/features/overlay/OverlayMiniDock';
import { OverlayStatusIsland } from '../../src/renderer/features/overlay/OverlayStatusIsland';
import { ShortcutsSettings } from '../../src/renderer/features/settings/ShortcutsSettings';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

function makeOverlayState(overrides: Partial<OverlayStateSnapshot> = {}): OverlayStateSnapshot {
  return {
    statusIslandEnabled: true,
    islandPinned: false,
    islandExpanded: false,
    miniDockOpen: false,
    activeHostId: 'local',
    activeRunCount: 1,
    actionableCount: 0,
    activeRunSummaries: [
      {
        runId: 'run-1',
        executorKind: 'bot',
        executorId: 'bot-1',
        executorName: 'Researcher',
        sessionId: 'sess-1',
        stepSummary: 'Searching docs',
        startedAt: 1_700_000_000_000,
      },
    ],
    actionableItems: [],
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

let mounted: RenderedView | undefined;

afterEach(() => {
  mounted?.unmount();
  mounted = undefined;
  vi.useRealTimers();
  delete document.documentElement.dataset.reduceMotion;
});

describe('OverlayStatusIsland', () => {
  it('renders collapsed pill, expands on click, supports L2 quick approve, and routes high-risk items to main window', async () => {
    const state = makeOverlayState({
      activeRunCount: 1,
      actionableCount: 2,
      actionableItems: [
        {
          id: 'att:low-1',
          kind: 'attention_approval',
          title: 'Run read-only search',
          subtitle: 'workspace/docs',
          riskLevel: 'low',
          botId: 'bot-1',
          sessionId: 'sess-1',
          approvalId: 'low-1',
          expectedVersion: 1,
          route: 'bots/bot-1/sess-1',
        },
        {
          id: 'att:high-1',
          kind: 'attention_approval',
          title: 'Delete production files',
          subtitle: 'rm -rf /tmp/prod',
          riskLevel: 'high',
          botId: 'bot-1',
          sessionId: 'sess-1',
          approvalId: 'high-1',
          expectedVersion: 2,
          route: 'bots/bot-1/sess-1',
        },
      ],
    });

    mounted = renderWithProviders(() => <OverlayStatusIsland state={state} />, {
      handlers: {
        'overlay.setInteractive': () => ({ ok: true }),
        'overlay.quickDecide': () => ({ ok: true }),
        'overlay.focusMain': () => ({ ok: true }),
      },
    });
    await flushUi();

    const shell = mounted.container.querySelector('.island-shell') as HTMLElement;
    expect(shell.dataset.islandVisible).toBe('true');
    expect(shell.dataset.islandExpanded).toBe('false');
    // Collapsed Warm Glass pill shows the high-risk item directly with compact count badge `2` (no verbose prefix).
    expect(mounted.container.textContent).toContain('Delete production files');
    expect(mounted.container.querySelector('.island-count-badge')?.textContent).toBe('2');
    expect(mounted.container.querySelector('.island-extra-count')?.textContent).toBe('+1');

    // Accidental mouseenter MUST NOT pop open the expanded panel.
    shell.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
    await flushUi();
    expect(shell.dataset.islandExpanded).toBe('false');

    const trigger = mounted.container.querySelector('.island-pill-trigger') as HTMLButtonElement;
    trigger.click();
    await flushUi();

    expect(shell.dataset.islandExpanded).toBe('true');
    expect(
      mounted.bridge.calls.some(
        (c) => c.action === 'overlay.setInteractive' && c.input?.kind === 'island' && c.input?.interactive === true,
      ),
    ).toBe(true);

    // Low-risk row has inline Approve / Deny buttons.
    const lowRow = mounted.container.querySelector('[data-island-actionable-id="att:low-1"]') as HTMLElement;
    expect(lowRow).toBeTruthy();
    const approveBtn = Array.from(lowRow.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Approve'),
    ) as HTMLButtonElement;
    expect(approveBtn).toBeTruthy();
    approveBtn.click();
    await flushUi();

    expect(
      mounted.bridge.calls.some(
        (c) => c.action === 'overlay.quickDecide' && c.input?.approvalId === 'low-1' && c.input?.decision === 'allow',
      ),
    ).toBe(true);

    // High-risk row MUST NOT expose inline Approve; only Review in TideHand.
    const highRow = mounted.container.querySelector('[data-island-actionable-id="att:high-1"]') as HTMLElement;
    expect(highRow).toBeTruthy();
    expect(highRow.textContent).not.toContain('Approve');
    const reviewBtn = Array.from(highRow.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Review in TideHand'),
    ) as HTMLButtonElement;
    expect(reviewBtn).toBeTruthy();
    reviewBtn.click();
    await flushUi();

    expect(
      mounted.bridge.calls.some((c) => c.action === 'overlay.focusMain' && c.input?.route === 'bots/bot-1/sess-1'),
    ).toBe(true);
  });

  it('auto-hides 3 seconds after returning idle and respects Reduce Motion attribute', async () => {
    vi.useFakeTimers();
    document.documentElement.dataset.reduceMotion = 'true';
    const [state, setState] = createSignal(makeOverlayState({ activeRunCount: 1 }));

    mounted = renderWithProviders(() => <OverlayStatusIsland state={state()} idleHideDelayMs={3_000} />, {
      handlers: { 'overlay.setInteractive': () => ({ ok: true }) },
    });
    await vi.advanceTimersByTimeAsync(10);

    const shell = mounted.container.querySelector('.island-shell') as HTMLElement;
    expect(shell.dataset.islandVisible).toBe('true');

    setState(makeOverlayState({ activeRunCount: 0, actionableCount: 0, activeRunSummaries: [] }));
    await vi.advanceTimersByTimeAsync(10);
    // Still visible before 3s elapses.
    expect(shell.dataset.islandVisible).toBe('true');

    await vi.advanceTimersByTimeAsync(3_050);
    expect(shell.dataset.islandVisible).toBe('false');
  });

  it('T1-CR2-P1-1: syncs expanded state from props.state.islandExpanded and window blur so click-to-expand never gets stuck', async () => {
    const [state, setState] = createSignal(
      makeOverlayState({ activeRunCount: 1, islandExpanded: false, updatedAt: 100 }),
    );
    const interactiveCalls: boolean[] = [];

    mounted = renderWithProviders(() => <OverlayStatusIsland state={state()} />, {
      handlers: {
        'overlay.setInteractive': (input) => {
          interactiveCalls.push(Boolean(input?.interactive));
          return { ok: true };
        },
        'overlay.stopRun': () => ({ ok: true }),
      },
    });
    await flushUi(3);

    const shell = mounted.container.querySelector('.island-shell') as HTMLElement;
    expect(shell.dataset.islandExpanded).toBe('false');

    // Hovering does NOT auto-expand; clicking expands and invokes overlay.setInteractive(true).
    shell.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
    await flushUi(2);
    expect(shell.dataset.islandExpanded).toBe('false');
    expect(interactiveCalls).toEqual([]);

    const clickPill = () => (mounted!.container.querySelector('.island-pill-trigger') as HTMLButtonElement).click();
    clickPill();
    await flushUi(3);
    expect(shell.dataset.islandExpanded).toBe('true');
    expect(interactiveCalls).toEqual([true]);

    // Main process echoes islandExpanded: true, then later collapses on main-window blur (islandExpanded: false).
    setState(makeOverlayState({ activeRunCount: 1, islandExpanded: true, updatedAt: 101 }));
    await flushUi(2);
    expect(shell.dataset.islandExpanded).toBe('true');

    setState(makeOverlayState({ activeRunCount: 1, islandExpanded: false, updatedAt: 102 }));
    await flushUi(2);
    expect(shell.dataset.islandExpanded).toBe('false');

    // Clicking again MUST call overlay.setInteractive(true) (not skipped by stale expanded=true).
    clickPill();
    await flushUi(3);
    expect(shell.dataset.islandExpanded).toBe('true');
    expect(interactiveCalls).toEqual([true, true]);

    // Renderer window blur also collapses local expanded state so subsequent click re-triggers setInteractive(true).
    window.dispatchEvent(new Event('blur'));
    await flushUi(3);
    expect(shell.dataset.islandExpanded).toBe('false');
    expect(interactiveCalls).toEqual([true, true, false]);

    clickPill();
    await flushUi(3);
    expect(shell.dataset.islandExpanded).toBe('true');
    expect(interactiveCalls).toEqual([true, true, false, true]);
  });

  it('supports completion receipt click-through to main window and Smart Quiet Mode suppression', async () => {
    const [state, setState] = createSignal(
      makeOverlayState({
        activeRunCount: 0,
        activeRunSummaries: [],
        recentCompletion: {
          runId: 'run-done-1',
          status: 'completed',
          identity: { kind: 'bot', id: 'bot-1', name: 'Researcher' },
          detail: 'Reply ready',
          route: 'bots/bot-1/sess-1',
          endedAt: 1_700_000_005_000,
        },
      }),
    );

    mounted = renderWithProviders(() => <OverlayStatusIsland state={state()} />, {
      handlers: {
        'overlay.focusMain': () => ({ ok: true }),
        'overlay.setReceiptHover': () => ({ ok: true }),
      },
    });
    await flushUi(2);

    const shell = mounted.container.querySelector('.island-shell') as HTMLElement;
    expect(shell.dataset.islandVisible).toBe('true');
    expect(shell.dataset.islandMode).toBe('completion');
    expect(mounted.container.textContent).toContain('Reply ready');

    // Clicking completion receipt jumps directly to that conversation.
    (mounted.container.querySelector('.island-pill-trigger') as HTMLButtonElement).click();
    await flushUi(2);
    expect(
      mounted.bridge.calls.some((c) => c.action === 'overlay.focusMain' && c.input?.route === 'bots/bot-1/sess-1'),
    ).toBe(true);

    // Smart Quiet Mode hides immediately when quietSuppressed is true.
    setState(makeOverlayState({ activeRunCount: 1, quietSuppressed: true }));
    await flushUi(2);
    expect(shell.dataset.islandVisible).toBe('false');

    // When a completion receipt expires back to idle, hide immediately without flashing gray Idle for 3s.
    setState(
      makeOverlayState({
        activeRunCount: 0,
        activeRunSummaries: [],
        recentCompletion: {
          runId: 'run-done-2',
          status: 'completed',
          identity: { kind: 'bot', id: 'bot-1', name: 'Researcher' },
          detail: 'Reply ready',
          route: 'bots/bot-1/sess-1',
          endedAt: 1_700_000_009_000,
        },
        updatedAt: 201,
      }),
    );
    await flushUi(2);
    expect(shell.dataset.islandVisible).toBe('true');
    expect(shell.dataset.islandMode).toBe('completion');

    setState(
      makeOverlayState({
        activeRunCount: 0,
        activeRunSummaries: [],
        recentCompletion: undefined,
        updatedAt: 202,
      }),
    );
    await flushUi(2);
    expect(shell.dataset.islandVisible).toBe('false');
    expect(shell.dataset.islandMode).toBe('completion');
  });
});

describe('OverlayMiniDock', () => {
  it('switches BOTs, displays latest 20 messages, sends prompts with requestId, opens main window, and dismisses on Esc', async () => {
    const sentMessages: Array<{ botId: string; sessionId: string; text: string; requestId: string }> = [];
    const twentyFiveMessages = Array.from({ length: 25 }, (_, i) => ({
      id: `m-${i + 1}`,
      role: i % 2 === 0 ? 'user' : 'assistant',
      text: `Message ${i + 1}`,
    }));

    mounted = renderWithProviders(() => <OverlayMiniDock state={makeOverlayState({ miniDockOpen: true })} />, {
      handlers: {
        'bots.list': () => [
          { id: 'bot-a', name: 'Alpha BOT' },
          { id: 'bot-b', name: 'Beta BOT' },
        ],
        'conversations.list': (input) => [
          { id: `sess-${String(input?.botId ?? 'a')}`, title: 'Main chat', updatedAt: 100 },
        ],
        'conversations.page': (input) => ({
          items:
            input?.botId === 'bot-a' ? twentyFiveMessages : [{ id: 'mb-1', role: 'assistant', text: 'Hi from Beta' }],
        }),
        'runs.list': () => [],
        'conversations.send': (input) => {
          sentMessages.push({
            botId: String(input?.botId),
            sessionId: String(input?.sessionId),
            text: String(input?.text),
            requestId: String(input?.requestId ?? ''),
          });
          return { ok: true };
        },
        'overlay.focusMain': () => ({ ok: true }),
        'overlay.dismiss': () => ({ ok: true }),
      },
    });
    await flushUi();

    // Displays at most the last 20 messages.
    const msgNodes = mounted.container.querySelectorAll('[data-mini-dock-message-id]');
    expect(msgNodes.length).toBe(20);
    expect(msgNodes[0]?.textContent).toBe('Message 6');
    expect(msgNodes[19]?.textContent).toBe('Message 25');

    // Switch BOT to Beta BOT via SelectMenu.
    const pickerTrigger = mounted.container.querySelector('.mini-dock-bot-select') as HTMLButtonElement;
    pickerTrigger.click();
    await flushUi();
    const betaOption = Array.from(document.querySelectorAll('[role="option"]')).find((el) =>
      el.textContent?.includes('Beta BOT'),
    ) as HTMLButtonElement;
    expect(betaOption).toBeTruthy();
    betaOption.click();
    await flushUi();

    expect(mounted.container.textContent).toContain('Hi from Beta');

    // Send a prompt via Enter key and verify idempotent requestId is sent (T1-P0-1).
    const textarea = mounted.container.querySelector('.mini-dock-textarea') as HTMLTextAreaElement;
    textarea.value = 'Summarize today';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();
    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await flushUi();

    expect(sentMessages.length).toBe(1);
    expect(sentMessages[0]).toMatchObject({
      botId: 'bot-b',
      sessionId: 'sess-bot-b',
      text: 'Summarize today',
    });
    expect(sentMessages[0]!.requestId).toMatch(/^mini-dock-/);

    // Click "Open in main window".
    const openBtn = Array.from(mounted.container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Open in main window'),
    ) as HTMLButtonElement;
    expect(openBtn).toBeTruthy();
    openBtn.click();
    await flushUi();
    expect(
      mounted.bridge.calls.some((c) => c.action === 'overlay.focusMain' && c.input?.route === 'bots/bot-b/sess-bot-b'),
    ).toBe(true);

    // Press Esc to dismiss.
    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flushUi();
    expect(mounted.bridge.calls.some((c) => c.action === 'overlay.dismiss' && c.input?.kind === 'mini-dock')).toBe(
      true,
    );
  });

  it('T1-P0-2 & T1-P0-3: stages pasted images with base64 field, reacts to activeHostId switch, and merges live streaming runs', async () => {
    const [dockState, setDockState] = createSignal(makeOverlayState({ miniDockOpen: true, activeHostId: 'local' }));
    let currentHost = 'local';
    const stagePayloads: Array<Record<string, unknown>> = [];

    mounted = renderWithProviders(() => <OverlayMiniDock state={dockState()} />, {
      handlers: {
        'bots.list': () =>
          currentHost === 'local'
            ? [{ id: 'bot-local', name: 'Local BOT' }]
            : [{ id: 'bot-remote', name: 'Remote BOT' }],
        'conversations.list': (input) => [{ id: `sess-${String(input?.botId)}`, title: 'Main', updatedAt: 10 }],
        'conversations.page': (input) => ({
          items: [{ id: `m-${String(input?.botId)}`, role: 'user', text: `Prompt for ${String(input?.botId)}` }],
        }),
        'runs.list': (input) =>
          input?.botId === 'bot-remote'
            ? [
                {
                  id: 'run-live-1',
                  status: 'running',
                  text: 'Streaming live reply from remote...',
                  createdAt: 20,
                  request: {
                    executor: { kind: 'bot', id: 'bot-remote' },
                    target: { sessionId: 'sess-bot-remote' },
                  },
                },
              ]
            : [],
        'attachments.stageFromData': (input) => {
          stagePayloads.push(input ?? {});
          return { id: 'att-pasted-1', name: String(input?.name ?? 'pasted.png') };
        },
      },
    });
    await flushUi(4);

    // T1-P0-2: Paste an image -> must pass `base64` (NOT `dataBase64`) to attachments.stageFromData.
    const textarea = mounted.container.querySelector('.mini-dock-textarea') as HTMLTextAreaElement;
    const pngFile = new File([new Uint8Array([137, 80, 78, 71])], 'clip.png', { type: 'image/png' });
    const pasteEvent = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(pasteEvent, 'clipboardData', {
      value: {
        items: [{ kind: 'file', type: 'image/png', getAsFile: () => pngFile }],
      },
    });
    textarea.dispatchEvent(pasteEvent);
    await vi.waitFor(() => expect(stagePayloads.length).toBe(1));
    expect(typeof stagePayloads[0]!.base64).toBe('string');
    expect((stagePayloads[0]!.base64 as string).length).toBeGreaterThan(0);
    expect('dataBase64' in stagePayloads[0]!).toBe(false);
    expect(mounted.container.textContent).toContain('clip.png');

    // T1-P0-3: Switch activeHostId -> reloads BOTs and merges live streaming run output.
    currentHost = 'remote-mac-1';
    setDockState(makeOverlayState({ miniDockOpen: true, activeHostId: 'remote-mac-1', activeHostName: 'Studio Mac' }));
    await flushUi(6);

    expect(mounted.container.textContent).toContain('Remote BOT');
    expect(mounted.container.textContent).toContain('Prompt for bot-remote');
    expect(mounted.container.textContent).toContain('Streaming live reply from remote...');
  });

  it('T1-CR2-P2-2 & T1-CR2-P2-3: deduplicates active runs by persisted assistant message.runId and refocuses textarea on window focus', async () => {
    mounted = renderWithProviders(() => <OverlayMiniDock state={makeOverlayState({ miniDockOpen: true })} />, {
      handlers: {
        'bots.list': () => [{ id: 'bot-a', name: 'Alpha BOT' }],
        'conversations.list': () => [{ id: 'sess-a', title: 'Main', updatedAt: 100 }],
        'conversations.page': () => ({
          items: [
            { id: 'm-user-1', role: 'user', text: 'First question', runId: 'run-persisted' },
            { id: 'm-asst-1', role: 'assistant', text: 'Persisted final reply', runId: 'run-persisted' },
            { id: 'm-user-2', role: 'user', text: 'Second question', runId: 'run-live' },
          ],
        }),
        'runs.list': () => [
          {
            id: 'run-persisted',
            status: 'running',
            text: 'Persisted final reply',
            createdAt: 10,
            request: {
              executor: { kind: 'bot', id: 'bot-a' },
              target: { sessionId: 'sess-a' },
            },
          },
          {
            id: 'run-live',
            status: 'running',
            text: 'Still streaming second answer...',
            createdAt: 20,
            request: {
              executor: { kind: 'bot', id: 'bot-a' },
              target: { sessionId: 'sess-a' },
            },
          },
        ],
      },
    });
    await flushUi(4);

    // run-persisted is deduplicated because m-asst-1 already has role==='assistant' && runId==='run-persisted'.
    expect(mounted.container.querySelector('[data-mini-dock-message-id="run:run-persisted"]')).toBeNull();
    // run-live is NOT deduplicated even though user message m-user-2 shares runId==='run-live'.
    const liveNode = mounted.container.querySelector('[data-mini-dock-message-id="run:run-live"]');
    expect(liveNode).not.toBeNull();
    expect(liveNode?.textContent).toBe('Still streaming second answer...');

    // T1-CR2-P2-3: Blur textarea, then fire window focus (re-summon) -> textarea regains focus.
    const textarea = mounted.container.querySelector('.mini-dock-textarea') as HTMLTextAreaElement;
    textarea.blur();
    expect(document.activeElement).not.toBe(textarea);
    window.dispatchEvent(new Event('focus'));
    expect(document.activeElement).toBe(textarea);
  });
});

describe('ShortcutsSettings global shortcuts & recording suspension', () => {
  it('calls shortcuts.setRecording around capture and displays OS-occupied conflict badge', async () => {
    mounted = renderWithProviders(() => <ShortcutsSettings desktop />, {
      handlers: {
        'settings.get': () => ({
          version: 1,
          dataPath: '/tmp/th',
          notifications: { approval: true, completion: false, failure: true },
          shortcuts: {},
          scheduleRunning: true,
        }),
        'shortcuts.getGlobalStatus': () => ({
          registered: [],
          failed: ['summonQuickDock'],
          platformSupported: true,
          recording: false,
        }),
        'shortcuts.setRecording': () => ({
          registered: [],
          failed: ['summonQuickDock'],
          platformSupported: true,
          recording: true,
        }),
        'settings.updateShortcuts': (input) => ({
          version: 2,
          dataPath: '/tmp/th',
          notifications: { approval: true, completion: false, failure: true },
          shortcuts: input?.shortcuts ?? {},
          scheduleRunning: true,
        }),
      },
    });
    await flushUi();

    // Displays OS conflict notice for failed global shortcut.
    const failureBadge = mounted.container.querySelector(
      '[data-shortcut-global-failure="summonQuickDock"]',
    ) as HTMLElement;
    expect(failureBadge).toBeTruthy();
    expect(failureBadge.textContent).toContain('Already in use by another app');

    // Click Record on Summon Quick Mini Dock row -> invokes shortcuts.setRecording(true).
    const row = mounted.container.querySelector(
      '[data-setting-target="shortcuts.item.summonQuickDock"]',
    ) as HTMLElement;
    const recordBtn = Array.from(row.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Record'),
    ) as HTMLButtonElement;
    recordBtn.click();
    await flushUi();

    expect(mounted.bridge.calls.some((c) => c.action === 'shortcuts.setRecording' && c.input?.active === true)).toBe(
      true,
    );

    // Pressing Escape stops recording -> invokes shortcuts.setRecording(false).
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flushUi();

    expect(mounted.bridge.calls.some((c) => c.action === 'shortcuts.setRecording' && c.input?.active === false)).toBe(
      true,
    );
  });
});
