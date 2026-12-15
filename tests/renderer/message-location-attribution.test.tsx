import { afterEach, describe, expect, it, vi } from 'vitest';
import { MessageItem } from '../../src/renderer/features/bots/MessageItem';
import type { Bot, ConversationMessage } from '../../src/renderer/features/bots/live-types';
import { renderWithProviders, type RenderedView } from './render-helper';

const sampleBot: Bot = {
  id: 'bot-geo',
  version: 1,
  name: 'Local Guide',
  role: 'Finds places nearby',
  archived: false,
  updatedAt: Date.now(),
};

function makeUserMessage(overrides: Partial<ConversationMessage> = {}): ConversationMessage {
  return {
    id: 'msg-u1',
    seq: 1,
    role: 'user',
    text: 'Any good coffee nearby?',
    createdAt: Date.now(),
    ...overrides,
  };
}

describe('Desktop user message location attribution and Maps navigation', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
    vi.restoreAllMocks();
  });

  it('renders a bubble-adjacent clickable location row for precise locations and opens exact Maps URL', () => {
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(null);
    view = renderWithProviders(() => (
      <MessageItem
        bot={sampleBot}
        message={makeUserMessage({
          location: {
            precision: 'precise',
            label: 'Shanghai Xuhui',
            latitude: 31.1882,
            longitude: 121.4368,
            accuracyMeters: 12,
            capturedAt: '2026-12-15T09:00:00.000Z',
          },
        })}
        onReply={() => {}}
        onFork={() => {}}
        onRetry={() => {}}
        onEditResend={() => {}}
        onDelete={() => {}}
        onPreviewAttachment={() => {}}
      />
    ));

    const bubble = view.container.querySelector('.message-user');
    const row = view.container.querySelector<HTMLButtonElement>('[data-testid="message-location-row"]');
    expect(bubble).not.toBeNull();
    expect(row).not.toBeNull();
    expect(bubble?.contains(row!)).toBe(false);
    expect(row?.textContent).toContain('Precise · Shanghai Xuhui');

    row!.click();
    expect(openSpy).toHaveBeenCalledWith(
      'https://maps.apple.com/?q=Shanghai%20Xuhui&ll=31.1882,121.4368',
      '_blank',
      'noopener,noreferrer',
    );
  });

  it('opens query-only Maps URL for city locations and hides attribution during long-image share selection', () => {
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(null);
    const cityMsg = makeUserMessage({
      id: 'msg-u-city',
      location: {
        precision: 'city',
        label: 'Hangzhou Xihu',
        capturedAt: '2026-12-15T09:01:00.000Z',
      },
    });

    view = renderWithProviders(() => (
      <MessageItem
        bot={sampleBot}
        message={cityMsg}
        onReply={() => {}}
        onFork={() => {}}
        onRetry={() => {}}
        onEditResend={() => {}}
        onDelete={() => {}}
        onPreviewAttachment={() => {}}
      />
    ));

    const row = view.container.querySelector<HTMLButtonElement>('[data-testid="message-location-row"]');
    expect(row?.textContent).toContain('City · Hangzhou Xihu');
    row!.click();
    expect(openSpy).toHaveBeenCalledWith('https://maps.apple.com/?q=Hangzhou%20Xihu', '_blank', 'noopener,noreferrer');

    view.unmount();
    view = renderWithProviders(() => (
      <MessageItem
        bot={sampleBot}
        message={cityMsg}
        shareSelectMode
        onReply={() => {}}
        onFork={() => {}}
        onRetry={() => {}}
        onEditResend={() => {}}
        onDelete={() => {}}
        onPreviewAttachment={() => {}}
      />
    ));
    expect(view.container.querySelector('[data-testid="message-location-row"]')).toBeNull();
  });

  it('renders a compact clickable user pill for location-only messages with empty text', () => {
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(null);
    view = renderWithProviders(() => (
      <MessageItem
        bot={sampleBot}
        message={makeUserMessage({
          id: 'msg-u-only',
          text: '',
          location: {
            precision: 'precise',
            label: 'Shanghai JingAn',
            latitude: 31.2288,
            longitude: 121.4472,
            capturedAt: '2026-12-15T09:05:00.000Z',
          },
        })}
        onReply={() => {}}
        onFork={() => {}}
        onRetry={() => {}}
        onEditResend={() => {}}
        onDelete={() => {}}
        onPreviewAttachment={() => {}}
      />
    ));

    const pill = view.container.querySelector<HTMLButtonElement>('[data-testid="message-location-only"]');
    expect(pill).not.toBeNull();
    expect(view.container.querySelector('[data-testid="message-location-row"]')).toBeNull();
    expect(pill?.textContent).toContain('Precise · Shanghai JingAn');

    pill!.click();
    expect(openSpy).toHaveBeenCalledWith(
      'https://maps.apple.com/?q=Shanghai%20JingAn&ll=31.2288,121.4472',
      '_blank',
      'noopener,noreferrer',
    );
  });

  it('falls back to the shared location label when opening a side question on a location-only message', async () => {
    const sideCalls: string[] = [];
    view = renderWithProviders(() => (
      <MessageItem
        bot={sampleBot}
        message={makeUserMessage({
          id: 'msg-loc-side',
          seq: 4,
          text: '',
          location: {
            precision: 'city',
            label: 'Hangzhou Xihu',
            capturedAt: '2026-12-15T09:05:00.000Z',
          },
        })}
        onReply={() => {}}
        onFork={() => {}}
        onRetry={() => {}}
        onEditResend={() => {}}
        onSideQuestion={(snippet) => sideCalls.push(snippet)}
        onDelete={() => {}}
        onPreviewAttachment={() => {}}
      />
    ));

    const moreBtn = view.container.querySelector<HTMLButtonElement>('.msg-action-more-btn');
    expect(moreBtn).not.toBeNull();
    moreBtn!.click();
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));

    const menuItems = Array.from(document.body.querySelectorAll<HTMLButtonElement>('.msg-more-menu [role="menuitem"]'));
    const sideBtn = menuItems.find((el) => /side/i.test(el.textContent ?? ''));
    expect(sideBtn).toBeDefined();
    sideBtn!.click();
    expect(sideCalls).toEqual(['Hangzhou Xihu']);
  });
});
