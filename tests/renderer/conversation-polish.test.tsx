import { render } from '@solidjs/web';
import { flush } from 'solid-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { JumpToBottomPill } from '../../src/renderer/features/bots/page/JumpToBottomPill';
import { PreferencesProvider } from '../../src/renderer/i18n/preferences';
import { CodeBlockHeader } from '../../src/renderer/shared/execution/CodeBlockHeader';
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
});
