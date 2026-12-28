import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ChatLocalFilePreviewHost,
  createChatLocalFilePreview,
} from '../../src/renderer/features/bots/files/ChatLocalFilePreviewHost';
import { MarkdownContent } from '../../src/renderer/shared/execution/MarkdownContent';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

describe('Chat local file click-to-preview (Desktop)', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
    vi.restoreAllMocks();
  });

  it('opens WorkspaceFilePreviewModal when clicking a local file chip instead of falling back to copy', async () => {
    const invoked: Array<{ action: string; input: unknown }> = [];
    const writeTextSpy = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: writeTextSpy },
    });

    function Harness() {
      const controller = createChatLocalFilePreview({
        botId: () => 'bot-1',
        sessionId: () => 'sess-1',
      });
      return (
        <>
          <MarkdownContent
            text="Report archived: [2026-12-28.md](2026-12-28.md)"
            onOpenLocalPath={(rawPath) => controller.openLocalPath(rawPath)}
          />
          <ChatLocalFilePreviewHost controller={controller} />
        </>
      );
    }

    view = renderWithProviders(() => <Harness />, {
      handlers: {
        'workspace.resolveFile': (input) => {
          invoked.push({ action: 'workspace.resolveFile', input });
          return {
            found: true,
            entryKind: 'file',
            path: '/tmp/ws/reports/2026-12-28.md',
            relativePath: 'reports/2026-12-28.md',
            displayPath: 'reports/2026-12-28.md',
            name: '2026-12-28.md',
            bytes: 28,
            mtimeMs: 1700000000000,
            previewKind: 'markdown',
          };
        },
        'workspace.previewFile': (input) => {
          invoked.push({ action: 'workspace.previewFile', input });
          return {
            path: '/tmp/ws/reports/2026-12-28.md',
            relativePath: 'reports/2026-12-28.md',
            displayPath: 'reports/2026-12-28.md',
            name: '2026-12-28.md',
            mimeType: 'text/markdown',
            bytes: 28,
            mtimeMs: 1700000000000,
            writable: true,
            editable: true,
            previewKind: 'markdown',
            text: '# Daily Briefing\nAll clear.',
          };
        },
      },
    });

    const chip = view.container.querySelector<HTMLElement>('[data-copy-path="2026-12-28.md"]');
    expect(chip).not.toBeNull();
    chip!.click();

    await flushUi();
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain('Daily Briefing');
    });

    expect(invoked.some((c) => c.action === 'workspace.resolveFile')).toBe(true);
    expect(invoked.some((c) => c.action === 'workspace.previewFile')).toBe(true);
    expect(writeTextSpy).not.toHaveBeenCalled();
  });
});
