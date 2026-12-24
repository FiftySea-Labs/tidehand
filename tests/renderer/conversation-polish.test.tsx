import { render } from '@solidjs/web';
import { createSignal, flush } from 'solid-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Run } from '../../src/shared/host';
import { WorkspaceLayout } from '../../src/renderer/app/workspace/WorkspaceLayout';
import { JumpToBottomPill } from '../../src/renderer/features/bots/page/JumpToBottomPill';
import { PreferencesProvider } from '../../src/renderer/i18n/preferences';
import { CodeBlockHeader } from '../../src/renderer/shared/execution/CodeBlockHeader';
import { MessageSteps } from '../../src/renderer/shared/execution/MessageSteps';
import { AppearanceProvider } from '../../src/renderer/theme/context';
import { shortTime } from '../../src/renderer/ui/live';

let host: HTMLDivElement | null = null;
let dispose: (() => void) | null = null;

function mount(view: () => unknown) {
  host = document.createElement('div');
  document.body.appendChild(host);
  dispose = render(
    () => (
      <AppearanceProvider>
        <PreferencesProvider>{view() as never}</PreferencesProvider>
      </AppearanceProvider>
    ),
    host,
  );
  flush();
  return host;
}

afterEach(() => {
  dispose?.();
  dispose = null;
  host?.remove();
  host = null;
});

describe('Desktop conversation polish components', () => {
  it('JumpToBottomPill mounts live streaming pill and triggers jump callback on click', () => {
    const onJump = vi.fn();
    const container = mount(() => <JumpToBottomPill visible streaming onJump={onJump} />);

    const btn = container.querySelector<HTMLButtonElement>('.jump-bottom-pill');
    expect(btn).not.toBeNull();
    expect(container.querySelector('.jump-bottom-live-dot')).not.toBeNull();
    expect(btn?.classList.contains('is-compact')).toBe(false);

    btn?.click();
    expect(onJump).toHaveBeenCalledTimes(1);
  });

  it('JumpToBottomPill stays unmounted when hidden', () => {
    const container = mount(() => <JumpToBottomPill visible={false} streaming={false} onJump={() => {}} />);
    expect(container.querySelector('.jump-bottom-pill')).toBeNull();
  });

  it('CodeBlockHeader toggles soft-wrap button and triggers copy', () => {
    const onToggleWrap = vi.fn();
    const onCopy = vi.fn();
    const container = mount(() => (
      <CodeBlockHeader
        lang="typescript"
        lineCount={18}
        wrapped={true}
        copied={false}
        onToggleWrap={onToggleWrap}
        onCopy={onCopy}
      />
    ));

    const wrapBtn = container.querySelector<HTMLButtonElement>('.md-code-wrap-btn');
    expect(wrapBtn).not.toBeNull();
    expect(wrapBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(wrapBtn?.classList.contains('is-active')).toBe(true);
    wrapBtn?.click();
    expect(onToggleWrap).toHaveBeenCalledTimes(1);

    const copyBtn = container.querySelectorAll<HTMLButtonElement>('.md-code-copy')[1];
    copyBtn?.click();
    expect(onCopy).toHaveBeenCalledTimes(1);
  });

  it('shortTime formats compact HH:MM (including midnight 00:xx via h23) and handles undefined safely', () => {
    expect(shortTime(undefined, 'en')).toBe('—');
    expect(shortTime(Date.UTC(2026, 11, 24, 12, 34), 'en', 'UTC')).toBe('12:34');
    expect(shortTime(Date.UTC(2026, 11, 24, 0, 5), 'en', 'UTC')).toBe('00:05');
  });

  it('MessageSteps lazily hydrates full reasoning via runs.get when expanding a truncated settled run', async () => {
    const fullReasoning = 'Full thinking trace loaded on demand from runs.get';
    const invokeSpy = vi.fn(async (action: string) => {
      if (action === 'runs.get') {
        return { ok: true, value: { id: 'run-trunc-1', reasoning: fullReasoning } };
      }
      return { ok: true, value: undefined };
    });
    const prevBridge = window.tidehand;
    (window as unknown as { tidehand?: unknown }).tidehand = {
      invoke: invokeSpy,
      subscribe: () => () => {},
      setPresentation: () => {},
      getAppearanceBootstrap: () => undefined,
    };
    try {
      const run: Run = {
        id: 'run-trunc-1',
        version: 1,
        status: 'succeeded',
        lastSeq: 5,
        createdAt: 1_700_000_000_000,
        startedAt: 1_700_000_000_100,
        endedAt: 1_700_000_004_100,
        text: 'Done',
        reasoning: 'Short prefix...',
        reasoningTruncated: true,
        request: {
          requestId: 'req-1',
          trigger: 'bot_message',
          executor: { kind: 'bot', id: 'bot-1' },
          target: { sessionId: 'sess-1' },
          input: {},
        },
      };
      const container = mount(() => <MessageSteps run={run} active={false} />);
      // Collapsed by default -> does not call runs.get prematurely
      expect(invokeSpy).not.toHaveBeenCalledWith('runs.get', expect.anything());

      const toggleBtn = container.querySelector<HTMLButtonElement>('.message-steps-toggle');
      expect(toggleBtn).not.toBeNull();
      toggleBtn?.click();
      flush();
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
        flush();
      }

      expect(invokeSpy).toHaveBeenCalledWith('runs.get', { runId: 'run-trunc-1' });
      expect(container.querySelector('.reasoning-rail')?.textContent).toContain(fullReasoning);
    } finally {
      (window as unknown as { tidehand?: unknown }).tidehand = prevBridge;
    }
  });

  it('WorkspaceLayout transitions centeredEmptyStage without remounting the footer node', () => {
    const [centered, setCentered] = createSignal(true);
    const container = mount(() => (
      <WorkspaceLayout
        panel={{ open: false, overlay: false, toggle: () => {} }}
        name="Test BOT"
        inspectorLabel="Details"
        mark={<span />}
        inspector={<div />}
        footer={<input data-testid="composer-input" />}
        centeredEmptyStage={centered()}
        emptyTail={<div class="empty-stage-starters" />}
      >
        <div class="transcript" />
      </WorkspaceLayout>
    ));

    const inputBefore = container.querySelector('[data-testid="composer-input"]');
    expect(inputBefore).not.toBeNull();
    expect(container.querySelector('.entity-main')?.classList.contains('is-centered-empty-stage')).toBe(true);

    setCentered(false);
    flush();

    const inputAfter = container.querySelector('[data-testid="composer-input"]');
    expect(inputAfter).toBe(inputBefore);
    expect(container.querySelector('.entity-main')?.classList.contains('is-centered-empty-stage')).toBe(false);
  });
});
