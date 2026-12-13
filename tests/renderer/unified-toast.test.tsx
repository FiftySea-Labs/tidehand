import { afterEach, describe, expect, it, vi } from 'vitest';
import { render } from '@solidjs/web';
import { AppearanceProvider } from '../../src/renderer/theme/context';
import { PreferencesProvider } from '../../src/renderer/i18n/preferences';
import { clearToastAnchor, setToastAnchor, ToastHost, toast } from '../../src/renderer/ui/toast';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

describe('Unified Desktop Toast System', () => {
  let view: RenderedView | undefined;
  let portalDispose: (() => void) | undefined;

  afterEach(() => {
    vi.useRealTimers();
    view?.unmount();
    view = undefined;
    portalDispose?.();
    portalDispose = undefined;
    toast.reset();
    document.documentElement.removeAttribute('data-motion');
  });

  it('renders semantic tones with proper ARIA roles, icons, and dismiss controls', async () => {
    view = renderWithProviders(() => <div />);
    toast.neutral('Dismissed');
    toast.success('Copied to clipboard');
    toast.error('Invalid Flow JSON');
    await flushUi();

    const pills = Array.from(view.container.querySelectorAll('.th-toast-pill'));
    expect(pills).toHaveLength(3);

    expect(pills[0]?.getAttribute('data-tone')).toBe('neutral');
    expect(pills[0]?.getAttribute('role')).toBe('status');
    expect(pills[0]?.getAttribute('aria-live')).toBe('polite');
    expect(pills[0]?.querySelector('.th-toast-close-btn')).toBeNull();

    expect(pills[1]?.getAttribute('data-tone')).toBe('success');
    expect(pills[1]?.querySelector('.th-toast-icon svg')).not.toBeNull();

    expect(pills[2]?.getAttribute('data-tone')).toBe('error');
    expect(pills[2]?.getAttribute('role')).toBe('alert');
    expect(pills[2]?.getAttribute('aria-live')).toBe('assertive');
    expect(pills[2]?.querySelector('.th-toast-close-btn')).not.toBeNull();
  });

  it('supports inline actions, secondary actions, and shortcut hints', async () => {
    const onUndo = vi.fn();
    const onRun = vi.fn();
    view = renderWithProviders(() => <div />);
    document.documentElement.dataset.motion = 'reduce';

    toast.success('Applied update', {
      secondaryAction: { label: 'Run now', onClick: onRun },
      action: { label: 'Undo', icon: 'undo', accent: true, shortcut: '⌘Z', onClick: onUndo },
    });
    await flushUi();

    const buttons = Array.from(view.container.querySelectorAll('.th-toast-action-btn')) as HTMLButtonElement[];
    expect(buttons).toHaveLength(2);
    expect(buttons[0]?.textContent).toContain('Run now');
    expect(buttons[1]?.textContent).toContain('Undo');
    expect(buttons[1]?.querySelector('.th-toast-shortcut')?.textContent).toBe('⌘Z');
    expect(buttons[1]?.classList.contains('is-accent')).toBe(true);

    buttons[1]?.click();
    await flushUi();
    expect(onUndo).toHaveBeenCalledTimes(1);
    expect(view.container.querySelectorAll('.th-toast-pill')).toHaveLength(0);
  });

  it('deduplicates passive toasts and replaces stable ids in-place', async () => {
    view = renderWithProviders(() => <div />);
    const first = toast.neutral('Dismissed');
    const second = toast.neutral('Dismissed');
    expect(second).toBe(first);

    toast.warning('First warning', { id: 'remote-locked', testId: 'remote-locked-toast' });
    toast.warning('Updated warning', { id: 'remote-locked', testId: 'remote-locked-toast' });
    await flushUi();

    const pills = Array.from(view.container.querySelectorAll('.th-toast-pill'));
    expect(pills).toHaveLength(2);
    const locked = view.container.querySelector('[data-testid="remote-locked-toast"]');
    expect(locked?.textContent).toContain('Updated warning');
  });

  it('caps active stack to 3 and admits queued items on dismiss', async () => {
    document.documentElement.dataset.motion = 'reduce';
    view = renderWithProviders(() => <div />);

    const id1 = toast.neutral('One');
    toast.neutral('Two');
    toast.neutral('Three');
    toast.neutral('Four');
    await flushUi();

    let messages = Array.from(view.container.querySelectorAll('.th-toast-message')).map((el) => el.textContent);
    expect(messages).toEqual(['One', 'Two', 'Three']);

    toast.dismiss(id1);
    await flushUi();

    messages = Array.from(view.container.querySelectorAll('.th-toast-message')).map((el) => el.textContent);
    expect(messages).toEqual(['Two', 'Three', 'Four']);
  });

  it('pauses auto-dismiss while hovered and resumes after pointer leaves', async () => {
    vi.useFakeTimers();
    document.documentElement.dataset.motion = 'reduce';
    view = renderWithProviders(() => <div />);

    toast.neutral('Hover me', { duration: 2000 });
    await Promise.resolve();

    const pill = view.container.querySelector('.th-toast-pill') as HTMLElement;
    expect(pill).not.toBeNull();

    vi.advanceTimersByTime(1500);
    pill.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    pill.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false }));
    vi.advanceTimersByTime(5000);
    await Promise.resolve();
    expect(view.container.querySelector('.th-toast-pill')).not.toBeNull();

    pill.dispatchEvent(new MouseEvent('mouseleave', { bubbles: false }));
    vi.advanceTimersByTime(999);
    await Promise.resolve();
    expect(view.container.querySelector('.th-toast-pill')).not.toBeNull();

    vi.advanceTimersByTime(10);
    await Promise.resolve();
    expect(view.container.querySelector('.th-toast-pill')).toBeNull();
  });

  it('applies dynamic bottom clearance and horizontal center from registered bottom anchors', async () => {
    view = renderWithProviders(() => <div />);
    toast.neutral('Dismissed');
    setToastAnchor('bot-composer', { clearancePx: 96, centerX: 612 });
    await flushUi();

    const region = view.container.querySelector('.th-toast-region') as HTMLElement;
    expect(region.style.getPropertyValue('--toast-bottom-offset')).toBe('108px');
    expect(region.style.getPropertyValue('--toast-center-x')).toBe('612px');

    clearToastAnchor('bot-composer');
    await flushUi();
    expect(region.style.getPropertyValue('--toast-bottom-offset')).toBe('24px');
    expect(region.style.getPropertyValue('--toast-center-x')).toBe('50%');
  });

  it('mounts outside local stacking contexts via a top-level document.body portal by default', async () => {
    const localHost = document.createElement('div');
    document.body.appendChild(localHost);
    portalDispose = render(
      () => (
        <AppearanceProvider>
          <PreferencesProvider>
            <ToastHost />
          </PreferencesProvider>
        </AppearanceProvider>
      ),
      localHost,
    );

    toast.neutral('Dismissed');
    await flushUi();

    const region = document.body.querySelector(':scope > div > .th-toast-region, :scope > .th-toast-region');
    expect(region).not.toBeNull();
    expect(region?.getAttribute('popover')).toBe('manual');
    expect(localHost.querySelector('.th-toast-region')).toBeNull();
    localHost.remove();
  });

  it('preserves the same DOM node across same-id replacement and exiting transition (keyed For)', async () => {
    vi.useFakeTimers();
    view = renderWithProviders(() => <div />);
    toast.warning('Initial', { id: 'stable-1', duration: 0 });
    await Promise.resolve();

    const firstNode = view.container.querySelector('[data-toast-id="stable-1"]');
    expect(firstNode).not.toBeNull();

    toast.warning('Updated copy', { id: 'stable-1', duration: 0 });
    await Promise.resolve();
    const updatedNode = view.container.querySelector('[data-toast-id="stable-1"]');
    expect(updatedNode).toBe(firstNode);
    expect(updatedNode?.textContent).toContain('Updated copy');

    toast.dismiss('stable-1');
    await Promise.resolve();
    const exitingNode = view.container.querySelector('[data-toast-id="stable-1"]');
    expect(exitingNode).toBe(firstNode);
    expect(exitingNode?.getAttribute('data-state')).toBe('exiting');

    vi.advanceTimersByTime(150);
    await Promise.resolve();
    expect(view.container.querySelector('[data-toast-id="stable-1"]')).toBeNull();
  });

  it('does not prematurely expire queued passive duplicates before admission', async () => {
    vi.useFakeTimers();
    document.documentElement.dataset.motion = 'reduce';
    view = renderWithProviders(() => <div />);

    const idA = toast.neutral('A', { duration: 0 });
    toast.neutral('B', { duration: 0 });
    toast.neutral('C', { duration: 0 });
    toast.neutral('D', { duration: 1000 });
    // Duplicate while still queued must NOT start D's timer prematurely.
    toast.neutral('D', { duration: 1000 });
    await Promise.resolve();

    vi.advanceTimersByTime(5000);
    await Promise.resolve();

    toast.dismiss(idA);
    await Promise.resolve();
    const messages = Array.from(view.container.querySelectorAll('.th-toast-message')).map((el) => el.textContent);
    expect(messages).toEqual(['B', 'C', 'D']);
  });

  it('keeps hovered toast paused when document visibility changes back to visible', async () => {
    vi.useFakeTimers();
    document.documentElement.dataset.motion = 'reduce';
    view = renderWithProviders(() => <div />);

    toast.neutral('Hovered undo', { duration: 2000 });
    await Promise.resolve();

    const pill = view.container.querySelector('.th-toast-pill') as HTMLElement;
    vi.advanceTimersByTime(1200);
    pill.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false }));

    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));

    vi.advanceTimersByTime(3000);
    await Promise.resolve();
    expect(view.container.querySelector('.th-toast-pill')).not.toBeNull();

    pill.dispatchEvent(new MouseEvent('mouseleave', { bubbles: false }));
    vi.advanceTimersByTime(1050);
    await Promise.resolve();
    expect(view.container.querySelector('.th-toast-pill')).toBeNull();
  });
});
