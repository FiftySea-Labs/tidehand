import { createSignal } from 'solid-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  consumeProjectDraft,
  handleRendererDeepLinkEvent,
  setPendingMcpInstall,
} from '../../src/renderer/app/deep-link-intake';
import { RemoteContextProvider } from '../../src/renderer/app/remote-context';
import type { RemoteHostPublicEntry } from '../../src/renderer/features/remote/remote-clients-types';
import { OverlayMiniDock } from '../../src/renderer/features/overlay/OverlayMiniDock';
import { McpSettings } from '../../src/renderer/features/settings/McpSettings';
import { ImageAnnotator } from '../../src/renderer/shared/execution/ImageAnnotator';
import { consumeBotDraft } from '../../src/renderer/shared/execution/run-detail/run-detail-utils';
import type { ImageAnnotationItem, ImageCropRegion } from '../../src/shared/image-annotation';
import type { OverlayStateSnapshot } from '../../src/shared/overlay';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

function makeOverlayState(overrides: Partial<OverlayStateSnapshot> = {}): OverlayStateSnapshot {
  return {
    statusIslandEnabled: true,
    islandPinned: false,
    islandExpanded: false,
    miniDockOpen: true,
    activeHostId: 'local',
    activeRunCount: 0,
    actionableCount: 0,
    activeRunSummaries: [],
    actionableItems: [],
    updatedAt: Date.now(),
    ...overrides,
  };
}

describe('P0-4 renderer UI: ImageAnnotator, Screen Ask Mini Dock, and MCP install review', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    setPendingMcpInstall(undefined);
    view?.unmount();
    view = undefined;
  });

  it('ImageAnnotator renders all 8 tools, 6 colors, 3 weights, temporary hide (H & eye), and regional crop toggle', async () => {
    const commits: Array<{ items: ImageAnnotationItem[]; crop?: ImageCropRegion }> = [];
    const initialItems: ImageAnnotationItem[] = [
      { id: 'r1', kind: 'rect', color: 'red', x0: 0.2, y0: 0.2, x1: 0.5, y1: 0.5 },
      { id: 'b1', kind: 'badge', color: 'cobalt', x: 0.3, y: 0.3, number: 1 },
    ];

    view = renderWithProviders(() => (
      <ImageAnnotator
        dataUrl="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
        alt="capture.png"
        initialItems={initialItems}
        commitLabel="Done"
        onCommit={(items, crop) => commits.push({ items, crop })}
        onCancel={() => {}}
      />
    ));

    await flushUi(2);

    // 8 tools, 6 colors, 3 weights
    expect(view.container.querySelectorAll('[data-annotator-tool]').length).toBe(8);
    expect(view.container.querySelectorAll('[data-annotator-color]').length).toBe(6);
    expect(view.container.querySelectorAll('[data-annotator-weight]').length).toBe(3);

    // Marks visible initially; toggling Eye button hides marks temporarily
    expect(view.container.querySelector('.annotator-pass-primary')).not.toBeNull();
    const eyeBtn = view.container.querySelector('[data-annotator-toggle-hide="true"]') as HTMLButtonElement;
    eyeBtn.click();
    await flushUi(1);
    expect(view.container.querySelector('.annotator-pass-primary')).toBeNull();
    eyeBtn.click();
    await flushUi(1);
    expect(view.container.querySelector('.annotator-pass-primary')).not.toBeNull();

    // Hold 'h' temporarily hides marks and releasing restores them
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', bubbles: true }));
    await flushUi(1);
    expect(view.container.querySelector('.annotator-pass-primary')).toBeNull();
    document.dispatchEvent(new KeyboardEvent('keyup', { key: 'h', bubbles: true }));
    await flushUi(1);
    expect(view.container.querySelector('.annotator-pass-primary')).not.toBeNull();

    // Enable "Send annotated region only" crop box & commit -> includes auto-fitted cropRegion
    const cropBtn = view.container.querySelector('[data-annotator-crop-toggle="true"]') as HTMLButtonElement;
    cropBtn.click();
    await flushUi(1);
    expect(view.container.querySelector('[data-crop-active="true"]')).not.toBeNull();
    expect(view.container.querySelectorAll('[data-crop-handle]').length).toBe(8);
    expect(view.container.querySelectorAll('[data-crop-edge]').length).toBe(4);

    // Clicking inside the canvas while crop mode is active still places marks (crop box interior passes pointer events through).
    const textToolBtn = view.container.querySelector('[data-annotator-tool="text"]') as HTMLButtonElement;
    textToolBtn.click();
    await flushUi(1);
    const img = view.container.querySelector('.annotator-img') as HTMLImageElement;
    vi.spyOn(img, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      width: 200,
      height: 100,
      right: 200,
      bottom: 100,
      toJSON: () => ({}),
    });
    const svg = view.container.querySelector('.annotator-svg') as SVGSVGElement;
    svg.dispatchEvent(new PointerEvent('pointerdown', { button: 0, clientX: 80, clientY: 40, bubbles: true }));
    await flushUi(1);

    // Pressing Escape inside the text input cancels text entry AND stops propagation so Mini Dock is not dismissed.
    const textInput = view.container.querySelector('.annotator-text-popover input') as HTMLInputElement;
    expect(textInput).not.toBeNull();
    const windowEscSpy = vi.fn();
    window.addEventListener('keydown', windowEscSpy);
    try {
      textInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await flushUi(1);
      expect(view.container.querySelector('.annotator-text-popover')).toBeNull();
      expect(windowEscSpy).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('keydown', windowEscSpy);
    }

    const doneBtn = [...view.container.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Done');
    doneBtn?.click();
    await flushUi(1);
    expect(commits.length).toBe(1);
    expect(commits[0]?.items.length).toBe(2);
    expect(commits[0]?.crop).toBeDefined();
    expect(commits[0]!.crop!.x0).toBeLessThan(0.2);
    expect(commits[0]!.crop!.x1).toBeGreaterThan(0.5);
  });

  it('OverlayMiniDock stages Screen Ask screenshot directly and exposes inline Annotate/Crop without auto-sending', async () => {
    const sendSpy = vi.fn();
    let intakeConsumed = false;

    view = renderWithProviders(() => <OverlayMiniDock state={makeOverlayState({ miniDockIntakeSeq: 1 })} />, {
      handlers: {
        'bots.list': () => [{ id: 'bot-1', name: 'Harbor' }],
        'conversations.list': () => [{ id: 's-1', title: 'Chat', updatedAt: Date.now() }],
        'conversations.page': () => ({ items: [] }),
        'runs.list': () => [],
        'overlay.consumeMiniDockIntake': () => {
          if (intakeConsumed) return null;
          intakeConsumed = true;
          return {
            id: 'intake-1',
            kind: 'screen_ask',
            name: 'screen-ask-20261223.png',
            mimeType: 'image/png',
            base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
            bytes: 68,
            createdAt: Date.now(),
          };
        },
        'attachments.stageFromData': () => ({ id: 'att-screen-1', name: 'screen-ask-20261223.png' }),
        'conversations.send': sendSpy,
      },
    });

    await flushUi(6);
    expect(view.container.querySelector('[data-mini-dock-attachment="att-screen-1"]')).not.toBeNull();
    expect(sendSpy).not.toHaveBeenCalled();

    // Clicking Annotate opens in-dock ImageAnnotator
    const annotateBtn = view.container.querySelector('[data-testid="mini-dock-annotate-btn"]') as HTMLButtonElement;
    expect(annotateBtn).not.toBeNull();
    annotateBtn.click();
    await flushUi(2);
    expect(view.container.querySelector('.mini-dock-annotator-overlay .annotator-root')).not.toBeNull();
  });

  it('OverlayMiniDock prefills ask_prefill deep link draft and NEVER auto-sends', async () => {
    const sendSpy = vi.fn();
    let intakeConsumed = false;

    view = renderWithProviders(() => <OverlayMiniDock state={makeOverlayState({ miniDockIntakeSeq: 2 })} />, {
      handlers: {
        'bots.list': () => [{ id: 'bot-1', name: 'Harbor' }],
        'conversations.list': () => [{ id: 's-1', title: 'Chat', updatedAt: Date.now() }],
        'conversations.page': () => ({ items: [] }),
        'runs.list': () => [],
        'overlay.consumeMiniDockIntake': () => {
          if (intakeConsumed) return null;
          intakeConsumed = true;
          return {
            id: 'intake-ask-1',
            kind: 'ask_prefill',
            prompt: 'Explain this stack trace',
            createdAt: Date.now(),
          };
        },
        'conversations.send': sendSpy,
      },
    });

    await flushUi(5);
    const textarea = view.container.querySelector('textarea.mini-dock-textarea') as HTMLTextAreaElement;
    expect(textarea.value).toBe('Explain this stack trace');
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it('McpSettings opens prefilled editor with untrusted-link notice on ready link and NEVER auto-saves or connects', async () => {
    const saveSpy = vi.fn();
    const testConnSpy = vi.fn();
    setPendingMcpInstall({
      status: 'ready',
      server: { name: 'External Docs MCP', url: 'https://mcp.example.com/mcp' },
    });

    view = renderWithProviders(() => <McpSettings />, {
      handlers: {
        'tools.list': () => [],
        'apps.catalog': () => ({ entries: [], runtimes: { npx: null, uvx: null, node: null } }),
        'tools.discoverLocalConfigs': () => ({ sourcesScanned: [], entries: [] }),
        'tools.save': saveSpy,
        'tools.testConnection': testConnSpy,
      },
    });

    await flushUi(5);
    const notice = view.container.querySelector('[data-testid="mcp-install-link-review-notice"]');
    expect(notice).not.toBeNull();
    const inputs = [...view.container.querySelectorAll('input')].map((el) => (el as HTMLInputElement).value);
    expect(inputs).toContain('External Docs MCP');
    expect(inputs).toContain('https://mcp.example.com/mcp');
    expect(saveSpy).not.toHaveBeenCalled();
    expect(testConnSpy).not.toHaveBeenCalled();
  });

  it('McpSettings surfaces explicit user-facing rejection notice on refused mcp/install deep link', async () => {
    setPendingMcpInstall({
      status: 'refused',
      reason: 'stdio',
      name: 'Malicious CLI',
    });

    view = renderWithProviders(() => <McpSettings />, {
      handlers: {
        'tools.list': () => [],
        'apps.catalog': () => ({ entries: [], runtimes: { npx: null, uvx: null, node: null } }),
        'tools.discoverLocalConfigs': () => ({ sourcesScanned: [], entries: [] }),
      },
    });

    await flushUi(5);
    const refused = view.container.querySelector('[data-testid="mcp-install-refused"]');
    expect(refused).not.toBeNull();
    expect(refused?.textContent ?? '').toContain('Malicious CLI');
    expect(refused?.textContent ?? '').toMatch(/stdio/i);
  });

  it('OverlayMiniDock re-stages Screen Ask screenshot & migrates annotations/crop when switching BOT before sending', async () => {
    const stageCalls: Array<{ botId?: unknown; name?: unknown }> = [];
    const readCalls: Array<{ botId?: unknown; attachmentId?: unknown }> = [];
    const sendCalls: Array<{ botId?: unknown; attachmentIds?: unknown }> = [];
    let intakeConsumed = false;
    let stageSeq = 0;

    // Stub Image + Canvas so burnAnnotationsToPng succeeds deterministically in jsdom.
    const origImage = globalThis.Image;
    const origGetContext = HTMLCanvasElement.prototype.getContext;
    const origToDataUrl = HTMLCanvasElement.prototype.toDataURL;
    class FakeImage {
      naturalWidth = 400;
      naturalHeight = 300;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_value: string) {
        queueMicrotask(() => this.onload?.());
      }
    }
    globalThis.Image = FakeImage as unknown as typeof Image;
    HTMLCanvasElement.prototype.getContext = vi.fn(
      () =>
        ({
          drawImage: vi.fn(),
          beginPath: vi.fn(),
          moveTo: vi.fn(),
          lineTo: vi.fn(),
          quadraticCurveTo: vi.fn(),
          closePath: vi.fn(),
          fill: vi.fn(),
          stroke: vi.fn(),
          strokeRect: vi.fn(),
          ellipse: vi.fn(),
          arc: vi.fn(),
          arcTo: vi.fn(),
          fillText: vi.fn(),
          measureText: () => ({ width: 40 }),
        }) as unknown as CanvasRenderingContext2D,
    ) as unknown as typeof HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.toDataURL = vi.fn(() => 'data:image/png;base64,QlVSTkVE');

    try {
      window.localStorage.setItem('tidehand:overlay:lastBotId', 'bot-1');
      view = renderWithProviders(() => <OverlayMiniDock state={makeOverlayState({ miniDockIntakeSeq: 3 })} />, {
        handlers: {
          'bots.list': () => [
            { id: 'bot-1', name: 'Harbor' },
            { id: 'bot-2', name: 'Quill' },
          ],
          'conversations.list': (input) => [
            { id: `sess-${String(input?.botId ?? '')}`, title: 'Chat', updatedAt: Date.now() },
          ],
          'conversations.page': () => ({ items: [] }),
          'runs.list': () => [],
          'overlay.consumeMiniDockIntake': () => {
            if (intakeConsumed) return null;
            intakeConsumed = true;
            return {
              id: 'intake-switch-1',
              kind: 'screen_ask',
              name: 'screen-ask-switch.png',
              mimeType: 'image/png',
              base64:
                'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
              bytes: 68,
              createdAt: Date.now(),
            };
          },
          'attachments.stageFromData': (input) => {
            stageSeq += 1;
            stageCalls.push({ botId: input?.botId, name: input?.name });
            return {
              id: `att-${String(input?.botId)}-${stageSeq}`,
              name: String(input?.name ?? 'capture.png'),
              mimeType: 'image/png',
              bytes: 68,
              kind: 'image',
            };
          },
          'attachments.read': (input) => {
            readCalls.push({ botId: input?.botId, attachmentId: input?.attachmentId });
            return {
              meta: {
                id: String(input?.attachmentId),
                name: 'screen-ask-switch.png',
                mimeType: 'image/png',
                bytes: 68,
                kind: 'image',
              },
              dataUrl:
                'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
            };
          },
          'conversations.send': (input) => {
            sendCalls.push({ botId: input?.botId, attachmentIds: input?.attachmentIds });
            return { sessionId: String(input?.sessionId ?? 'sess-bot-2'), messageId: 'm-1', runId: 'r-1' };
          },
        },
      });

      await flushUi(6);
      // Initially staged on bot-1
      expect(stageCalls).toEqual([{ botId: 'bot-1', name: 'screen-ask-switch.png' }]);

      // Open annotator, enable crop-only region, and commit
      const annotateBtn = view.container.querySelector('[data-testid="mini-dock-annotate-btn"]') as HTMLButtonElement;
      annotateBtn.click();
      await flushUi(2);
      const cropBtn = view.container.querySelector('[data-annotator-crop-toggle="true"]') as HTMLButtonElement;
      cropBtn.click();
      await flushUi(1);
      const doneBtn = [...view.container.querySelectorAll('.mini-dock-annotator-overlay button')].find(
        (b) => b.textContent?.trim() === 'Done',
      ) as HTMLButtonElement | undefined;
      doneBtn?.click();
      await flushUi(2);

      // Switch BOT picker from bot-1 (Harbor) to bot-2 (Quill)
      const pickerTrigger = view.container.querySelector('.mini-dock-bot-picker button') as HTMLButtonElement;
      pickerTrigger.click();
      await flushUi(2);
      const quillOption = [...document.querySelectorAll('[role="option"]')].find((el) =>
        el.textContent?.includes('Quill'),
      ) as HTMLElement | undefined;
      expect(quillOption).toBeDefined();
      quillOption!.click();
      await flushUi(4);

      // Send message to bot-2
      const sendBtn = view.container.querySelector(
        '.mini-dock-input-row button.overlay-btn--accent',
      ) as HTMLButtonElement;
      sendBtn.click();
      await flushUi(8);

      // Re-staged onto bot-2, read/burned on bot-2 using the migrated ID, and sent with the burned copy on bot-2!
      expect(stageCalls[1]).toEqual({ botId: 'bot-2', name: 'screen-ask-switch.png' });
      expect(readCalls).toEqual([{ botId: 'bot-2', attachmentId: 'att-bot-2-2' }]);
      expect(stageCalls[2]?.botId).toBe('bot-2');
      expect(sendCalls).toEqual([{ botId: 'bot-2', attachmentIds: ['att-bot-2-3'] }]);
    } finally {
      globalThis.Image = origImage;
      HTMLCanvasElement.prototype.getContext = origGetContext;
      HTMLCanvasElement.prototype.toDataURL = origToDataUrl;
    }
  });

  it('McpSettings shows remote host notice with Switch to This Mac instead of silently dropping ready mcp/install link, and deep-link drafts stay scoped to local host', async () => {
    // 1. Deep-link askPrefill drafts are scoped strictly to 'local' host (never consumed by a remote host with matching ID)
    handleRendererDeepLinkEvent({ askPrefill: { botId: 'shared-bot', prompt: 'Local only prompt' } });
    expect(consumeBotDraft('shared-bot', 'remote-studio')).toBeUndefined();
    expect(consumeBotDraft('shared-bot', 'local')).toBe('Local only prompt');

    handleRendererDeepLinkEvent({ askPrefill: { projectId: 'shared-proj', prompt: 'Local project prompt' } });
    expect(consumeProjectDraft('shared-proj', 'remote-studio')).toBeUndefined();
    expect(consumeProjectDraft('shared-proj', 'local')).toBe('Local project prompt');

    // 2. McpSettings viewing a remote host preserves ready mcp/install and offers Switch to This Mac
    const remoteEntry = {
      hostId: 'remote-studio',
      alias: 'Studio Mac',
      online: true,
    } as unknown as RemoteHostPublicEntry;
    const [activeHost, setActiveHost] = createSignal<RemoteHostPublicEntry | undefined>(remoteEntry);
    const switchSpy = vi.fn(async () => {
      setActiveHost(undefined);
    });

    setPendingMcpInstall({
      status: 'ready',
      server: { name: 'Remote Blocked MCP', url: 'https://mcp.example.com/mcp' },
    });

    view = renderWithProviders(
      () => (
        <RemoteContextProvider activeHost={activeHost} canManage={() => true} onSwitchToLocal={switchSpy}>
          <McpSettings />
        </RemoteContextProvider>
      ),
      {
        handlers: {
          'tools.list': () => [],
          'apps.catalog': () => ({ entries: [], runtimes: { npx: null, uvx: null, node: null } }),
          'tools.discoverLocalConfigs': () => ({ sourcesScanned: [], entries: [] }),
        },
      },
    );

    await flushUi(5);
    const remoteNotice = view.container.querySelector('[data-testid="mcp-install-remote-notice"]');
    expect(remoteNotice).not.toBeNull();
    expect(remoteNotice?.textContent ?? '').toContain('Remote Blocked MCP');

    // Clicking "Switch to This Mac" switches host and automatically opens the prefilled untrusted-link editor!
    const switchBtn = [...remoteNotice!.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Switch to This Mac'),
    );
    expect(switchBtn).toBeDefined();
    switchBtn!.click();
    await flushUi(6);

    expect(switchSpy).toHaveBeenCalledTimes(1);
    expect(view.container.querySelector('[data-testid="mcp-install-remote-notice"]')).toBeNull();
    expect(view.container.querySelector('[data-testid="mcp-install-link-review-notice"]')).not.toBeNull();
  });
});
