import { createSignal } from 'solid-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MessageItem } from '../../src/renderer/features/bots/MessageItem';
import type { Bot, ConversationMessage } from '../../src/renderer/features/bots/live-types';
import { MessageSharePopoverButton } from '../../src/renderer/shared/execution/ConversationShareOverlay';
import { AnchoredMenuPortal } from '../../src/renderer/ui/AnchoredMenuPortal';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

const sampleBot: Bot = {
  id: 'bot-share-1',
  version: 1,
  name: 'Adou',
  role: 'Assistant',
  archived: false,
  updatedAt: Date.now(),
};

function makeMessage(overrides: Partial<ConversationMessage> = {}): ConversationMessage {
  return {
    id: 'msg-share-1',
    seq: 2,
    role: 'assistant',
    text: 'First paragraph of the reply.\n\nSecond paragraph to click after opening Share.',
    runId: 'run-share-1',
    createdAt: Date.now(),
    ...overrides,
  };
}

function dispatchPointerDown(target: Element): void {
  // jsdom may not define PointerEvent; fall back to MouseEvent with pointerdown type.
  const EventCtor = typeof PointerEvent === 'function' ? PointerEvent : MouseEvent;
  target.dispatchEvent(new EventCtor('pointerdown', { bubbles: true, cancelable: true }));
}

describe('Desktop message Share & More popovers (portalized outside content-visibility rows)', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
  });

  it('mounts Share popover in AnchoredMenuPortal and cleanly closes when clicking reply body', async () => {
    const onShareText = vi.fn();
    const onStartShareImage = vi.fn();

    view = renderWithProviders(() => (
      <MessageItem
        bot={sampleBot}
        message={makeMessage()}
        onReply={() => {}}
        onFork={() => {}}
        onRetry={() => {}}
        onEditResend={() => {}}
        onDelete={() => {}}
        onPreviewAttachment={() => {}}
        onShareText={onShareText}
        onStartShareImage={onStartShareImage}
      />
    ));
    await flushUi();

    const article = view.container.querySelector('article.message-bot') as HTMLElement;
    const shareBtn = article.querySelector('.msg-share-wrap > button.msg-action-btn') as HTMLButtonElement;
    const replyBody = article.querySelector('.message-bubble') as HTMLElement;

    expect(shareBtn).not.toBeNull();
    expect(replyBody).not.toBeNull();
    expect(article.classList.contains('is-menu-open')).toBe(false);

    // 1. Click Share -> popover opens inside top-level portal (not inside article.message-bot)
    shareBtn.click();
    await flushUi();

    const portalMenu = document.body.querySelector('.anchored-menu-portal.msg-share-menu');
    expect(portalMenu).not.toBeNull();
    expect(portalMenu?.getAttribute('data-anchored-menu-portal')).toBe('true');
    expect(article.contains(portalMenu)).toBe(false);
    expect(article.classList.contains('is-menu-open')).toBe(true);
    expect(shareBtn.getAttribute('aria-expanded')).toBe('true');

    // 2. Click reply body -> pointerdown dismisses Share popover cleanly with zero errors
    dispatchPointerDown(replyBody);
    replyBody.click();
    await flushUi();

    expect(document.body.querySelector('.anchored-menu-portal.msg-share-menu')).toBeNull();
    expect(article.classList.contains('is-menu-open')).toBe(false);
    expect(shareBtn.getAttribute('aria-expanded')).toBe('false');
    expect(onShareText).not.toHaveBeenCalled();
    expect(onStartShareImage).not.toHaveBeenCalled();
  });

  it('dispatches Share text and Share as long image actions and restores focus on Escape', async () => {
    const onShareText = vi.fn();
    const onStartShareImage = vi.fn();

    view = renderWithProviders(() => (
      <MessageItem
        bot={sampleBot}
        message={makeMessage()}
        onReply={() => {}}
        onFork={() => {}}
        onRetry={() => {}}
        onEditResend={() => {}}
        onDelete={() => {}}
        onPreviewAttachment={() => {}}
        onShareText={onShareText}
        onStartShareImage={onStartShareImage}
      />
    ));
    await flushUi();

    const shareBtn = view.container.querySelector('.msg-share-wrap > button.msg-action-btn') as HTMLButtonElement;

    // Trigger "Share text"
    shareBtn.click();
    await flushUi();
    const items1 = document.body.querySelectorAll<HTMLButtonElement>('.msg-share-menu .msg-share-item');
    expect(items1.length).toBe(2);
    items1[0]?.click();
    await flushUi();
    expect(onShareText).toHaveBeenCalledTimes(1);
    expect(document.body.querySelector('.msg-share-menu')).toBeNull();

    // Trigger "Share as long image"
    shareBtn.click();
    await flushUi();
    const items2 = document.body.querySelectorAll<HTMLButtonElement>('.msg-share-menu .msg-share-item');
    items2[1]?.click();
    await flushUi();
    expect(onStartShareImage).toHaveBeenCalledWith('msg-share-1');
    expect(document.body.querySelector('.msg-share-menu')).toBeNull();

    // Open and close with Escape -> focus returns to trigger button
    shareBtn.click();
    await flushUi();
    expect(document.body.querySelector('.msg-share-menu')).not.toBeNull();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await flushUi();
    expect(document.body.querySelector('.msg-share-menu')).toBeNull();
    expect(document.activeElement).toBe(shareBtn);
  });

  it('mounts assistant and user More overflow menus in AnchoredMenuPortal and closes cleanly on body click', async () => {
    view = renderWithProviders(() => (
      <>
        <MessageItem
          bot={sampleBot}
          message={makeMessage({ id: 'msg-user-1', role: 'user', text: 'User prompt text.' })}
          onReply={() => {}}
          onFork={() => {}}
          onRetry={() => {}}
          onEditResend={() => {}}
          onDelete={() => {}}
          onPreviewAttachment={() => {}}
          onShareText={() => {}}
          onStartShareImage={() => {}}
        />
        <MessageItem
          bot={sampleBot}
          message={makeMessage({ id: 'msg-bot-1', role: 'assistant' })}
          onReply={() => {}}
          onFork={() => {}}
          onRetry={() => {}}
          onEditResend={() => {}}
          onDelete={() => {}}
          onPreviewAttachment={() => {}}
          onShareText={() => {}}
          onStartShareImage={() => {}}
        />
      </>
    ));
    await flushUi();

    // Assistant More menu
    const botArticle = view.container.querySelector('article.message-bot') as HTMLElement;
    const botMoreBtn = botArticle.querySelector('.msg-action-more-btn') as HTMLButtonElement;
    const botBubble = botArticle.querySelector('.message-bubble') as HTMLElement;
    botMoreBtn.click();
    await flushUi();

    const botMenu = document.body.querySelector('.anchored-menu-portal.msg-more-menu');
    expect(botMenu).not.toBeNull();
    expect(botArticle.contains(botMenu)).toBe(false);
    expect(botArticle.classList.contains('is-menu-open')).toBe(true);

    dispatchPointerDown(botBubble);
    await flushUi();
    expect(document.body.querySelector('.anchored-menu-portal.msg-more-menu')).toBeNull();
    expect(botArticle.classList.contains('is-menu-open')).toBe(false);

    // User More menu
    const userRow = view.container.querySelector('.message-user-row') as HTMLElement;
    const userMoreBtn = userRow.querySelector('.msg-action-more-btn') as HTMLButtonElement;
    const userBubble = userRow.querySelector('.message-user') as HTMLElement;
    userMoreBtn.click();
    await flushUi();

    const userMenu = document.body.querySelector('.anchored-menu-portal.msg-more-menu');
    expect(userMenu).not.toBeNull();
    expect(userRow.contains(userMenu)).toBe(false);
    expect(userRow.classList.contains('is-menu-open')).toBe(true);

    dispatchPointerDown(userBubble);
    await flushUi();
    expect(document.body.querySelector('.anchored-menu-portal.msg-more-menu')).toBeNull();
    expect(userRow.classList.contains('is-menu-open')).toBe(false);
  });

  it('supports Share self-toggle, Share <-> More switching, outer scroll dismiss, and shareSelectMode reset', async () => {
    const [selectMode, setSelectMode] = createSignal(false);

    view = renderWithProviders(() => (
      <MessageItem
        bot={sampleBot}
        message={makeMessage()}
        shareSelectMode={selectMode()}
        onReply={() => {}}
        onFork={() => {}}
        onRetry={() => {}}
        onEditResend={() => {}}
        onDelete={() => {}}
        onPreviewAttachment={() => {}}
        onShareText={() => {}}
        onStartShareImage={() => {}}
      />
    ));
    await flushUi();

    const article = view.container.querySelector('article.message-bot') as HTMLElement;
    const shareBtn = article.querySelector('.msg-share-wrap > button.msg-action-btn') as HTMLButtonElement;
    const moreBtn = article.querySelector('.msg-action-more-btn') as HTMLButtonElement;

    // Clicking Share twice toggles closed cleanly
    shareBtn.click();
    await flushUi();
    expect(document.body.querySelector('.msg-share-menu')).not.toBeNull();
    shareBtn.click();
    await flushUi();
    expect(document.body.querySelector('.msg-share-menu')).toBeNull();

    // Opening Share then clicking More switches menus cleanly (Share closes on pointerdown, More opens)
    shareBtn.click();
    await flushUi();
    expect(document.body.querySelector('.msg-share-menu')).not.toBeNull();
    dispatchPointerDown(moreBtn);
    moreBtn.click();
    await flushUi();
    expect(document.body.querySelector('.msg-share-menu')).toBeNull();
    expect(document.body.querySelector('.msg-more-menu')).not.toBeNull();

    // Outer scroll dismisses the open portal menu
    window.dispatchEvent(new Event('scroll', { bubbles: true }));
    await flushUi();
    expect(document.body.querySelector('.msg-more-menu')).toBeNull();

    // Entering and exiting shareSelectMode resets moreOpen so it never reopens on a detached anchor
    moreBtn.click();
    await flushUi();
    expect(document.body.querySelector('.msg-more-menu')).not.toBeNull();
    setSelectMode(true);
    await flushUi();
    expect(document.body.querySelector('.msg-more-menu')).toBeNull();
    expect(article.classList.contains('is-menu-open')).toBe(false);
    setSelectMode(false);
    await flushUi();
    expect(document.body.querySelector('.msg-more-menu')).toBeNull();
  });

  it('preserves active message share state across multiple MessageSharePopoverButton instances', async () => {
    const [activeMsgId, setActiveMsgId] = createSignal<string | undefined>(undefined);
    const bindOpenChange = (id: string) => (open: boolean) =>
      setActiveMsgId((prev) => (open ? id : prev === id ? undefined : prev));

    view = renderWithProviders(() => (
      <div>
        <div data-row="m1">
          <MessageSharePopoverButton
            onOpenChange={bindOpenChange('m1')}
            onShareText={() => {}}
            onShareLongImage={() => {}}
          />
        </div>
        <div data-row="m2">
          <MessageSharePopoverButton
            onOpenChange={bindOpenChange('m2')}
            onShareText={() => {}}
            onShareLongImage={() => {}}
          />
        </div>
      </div>
    ));
    await flushUi();

    const btn1 = view.container.querySelector('[data-row="m1"] button') as HTMLButtonElement;
    const btn2 = view.container.querySelector('[data-row="m2"] button') as HTMLButtonElement;

    btn1.click();
    await flushUi();
    expect(activeMsgId()).toBe('m1');

    // Clicking btn2 fires pointerdown outside btn1 (closing m1) then click on btn2 (opening m2)
    dispatchPointerDown(btn2);
    btn2.click();
    await flushUi();
    expect(activeMsgId()).toBe('m2');
    expect(document.body.querySelectorAll('.msg-share-menu').length).toBe(1);
  });

  it('keeps role="dialog" AnchoredMenuPortal open during unrelated pane scroll and closes when anchor becomes inert or collapsed on resize', async () => {
    const [open, setOpen] = createSignal(false);
    let anchorBtn!: HTMLButtonElement;

    view = renderWithProviders(() => (
      <div class="workspace-shell">
        <div class="entity-scroll" data-testid="streaming-transcript">
          streaming output
        </div>
        <aside class="workspace-inspector" data-testid="inspector-pane">
          <button ref={anchorBtn} type="button" data-testid="avatar-trigger" onClick={() => setOpen((v) => !v)}>
            Avatar
          </button>
          <AnchoredMenuPortal
            open={open()}
            anchorEl={anchorBtn}
            role="dialog"
            class="avatar-popover-panel"
            onClose={() => setOpen(false)}
          >
            <div data-testid="avatar-picker-body">Picker</div>
          </AnchoredMenuPortal>
        </aside>
      </div>
    ));
    await flushUi();

    let anchorRect = { top: 20, bottom: 52, left: 900, right: 932, width: 32, height: 32 };
    vi.spyOn(anchorBtn, 'getBoundingClientRect').mockImplementation(
      () => ({ ...anchorRect, x: anchorRect.left, y: anchorRect.top, toJSON: () => ({}) }) as DOMRect,
    );

    anchorBtn.click();
    await flushUi();
    expect(document.body.querySelector('.avatar-popover-panel')).not.toBeNull();

    // Unrelated chat transcript auto-scroll during streaming must NOT close the dialog popover.
    const transcript = view.container.querySelector('[data-testid="streaming-transcript"]') as HTMLElement;
    transcript.dispatchEvent(new Event('scroll', { bubbles: false }));
    await flushUi();
    expect(document.body.querySelector('.avatar-popover-panel')).not.toBeNull();

    // Window resize while anchor remains visible keeps the dialog popover open.
    window.dispatchEvent(new Event('resize'));
    await flushUi();
    expect(document.body.querySelector('.avatar-popover-panel')).not.toBeNull();

    // Collapsing the inspector (zero-area rect) and resizing closes the dialog popover so it never floats orphaned.
    anchorRect = { top: 20, bottom: 52, left: 900, right: 900, width: 0, height: 32 };
    window.dispatchEvent(new Event('resize'));
    await flushUi();
    expect(document.body.querySelector('.avatar-popover-panel')).toBeNull();

    // Reopen with visible rect, then mark inspector inert -> resize closes cleanly.
    anchorRect = { top: 20, bottom: 52, left: 900, right: 932, width: 32, height: 32 };
    anchorBtn.click();
    await flushUi();
    expect(document.body.querySelector('.avatar-popover-panel')).not.toBeNull();
    const inspector = view.container.querySelector('[data-testid="inspector-pane"]') as HTMLElement;
    inspector.setAttribute('inert', '');
    window.dispatchEvent(new Event('resize'));
    await flushUi();
    expect(document.body.querySelector('.avatar-popover-panel')).toBeNull();
  });
});
