import { afterEach, describe, expect, it } from 'vitest';
import { MessageItem } from '../../src/renderer/features/bots/MessageItem';
import { BotStreamingTurn } from '../../src/renderer/features/bots/page/BotStreamingTurn';
import type { Bot, ConversationMessage } from '../../src/renderer/features/bots/live-types';
import type { Run } from '../../src/shared/host';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

const sampleBot: Bot = {
  id: 'bot-1',
  version: 1,
  name: 'Portfolio Trader',
  role: 'Tracks daily positions',
  archived: false,
  updatedAt: Date.now(),
};

function makeAssistantMessage(overrides: Partial<ConversationMessage> = {}): ConversationMessage {
  return {
    id: 'msg-1',
    seq: 2,
    role: 'assistant',
    text: 'Daily sync completed with 0 discrepancies.',
    runId: 'run-sched-1',
    createdAt: Date.now(),
    ...overrides,
  };
}

describe('Desktop automated trigger attribution', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
  });

  it('renders trigger attribution link and boundary class for scheduled assistant messages', () => {
    view = renderWithProviders(() => (
      <MessageItem
        bot={sampleBot}
        message={makeAssistantMessage({
          trigger: { kind: 'schedule', label: 'Daily Holdings Sync', sourceId: 'sched-1' },
        })}
        onReply={() => {}}
        onFork={() => {}}
        onRetry={() => {}}
        onEditResend={() => {}}
        onDelete={() => {}}
        onPreviewAttachment={() => {}}
      />
    ));

    const article = view.container.querySelector('article.message-bot');
    expect(article?.classList.contains('has-trigger-boundary')).toBe(true);
    const link = view.container.querySelector('a.message-trigger-meta');
    expect(link).not.toBeNull();
    expect(link?.getAttribute('data-trigger-kind')).toBe('schedule');
    expect(link?.getAttribute('href')).toContain('runs/run-sched-1');
    expect(link?.textContent).toContain('Scheduled · Daily Holdings Sync');
  });

  it('omits trigger attribution and boundary class for regular interactive replies', () => {
    view = renderWithProviders(() => (
      <MessageItem
        bot={sampleBot}
        message={makeAssistantMessage({ runId: 'run-user-1', trigger: undefined })}
        onReply={() => {}}
        onFork={() => {}}
        onRetry={() => {}}
        onEditResend={() => {}}
        onDelete={() => {}}
        onPreviewAttachment={() => {}}
      />
    ));

    const article = view.container.querySelector('article.message-bot');
    expect(article?.classList.contains('has-trigger-boundary')).toBe(false);
    expect(view.container.querySelector('.message-trigger-meta')).toBeNull();
  });

  it('derives trigger attribution in BotStreamingTurn from activeRun.request', () => {
    const activeRun: Run = {
      id: 'run-live-sched',
      version: 1,
      status: 'running',
      lastSeq: 3,
      text: 'Checking latest positions…',
      createdAt: Date.now(),
      request: {
        requestId: 'schedule:s1:1',
        trigger: 'schedule',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-1' },
        origin: { scheduleId: 'sched-1', sourceLabel: 'Daily Holdings Sync' },
      },
    };

    view = renderWithProviders(() => (
      <BotStreamingTurn
        bot={sampleBot}
        sessionId="sess-1"
        activeRun={activeRun}
        interim={activeRun.text}
        botLiveState="working"
        isStepCommittedConnection={false}
        onSendMessage={() => {}}
        onInsertDraft={() => {}}
        onPreviewAttachment={() => {}}
        onNotice={() => {}}
      />
    ));

    const article = view.container.querySelector('article.message-bot.is-streaming');
    expect(article?.classList.contains('has-trigger-boundary')).toBe(true);
    const triggerEl = view.container.querySelector('.message-trigger-meta');
    expect(triggerEl?.getAttribute('data-trigger-kind')).toBe('schedule');
    expect(triggerEl?.textContent).toContain('Scheduled · Daily Holdings Sync');
  });

  it('keeps trigger attribution visible when a long automated reply is folded and ignores unknown future kinds', async () => {
    const longReply = Array.from({ length: 120 }, (_, i) => `Line ${i + 1}: portfolio check passed.`).join('\n');
    view = renderWithProviders(() => (
      <MessageItem
        bot={sampleBot}
        message={makeAssistantMessage({
          text: longReply,
          trigger: { kind: 'schedule', label: 'Daily Holdings Sync', sourceId: 'sched-1' },
        })}
        onReply={() => {}}
        onFork={() => {}}
        onRetry={() => {}}
        onEditResend={() => {}}
        onDelete={() => {}}
        onPreviewAttachment={() => {}}
      />
    ));

    const foldBtn = view.container.querySelector<HTMLButtonElement>('button.assistant-fold-pill');
    expect(foldBtn).not.toBeNull();
    foldBtn!.click();
    await flushUi();

    const foldedCard = view.container.querySelector('.assistant-folded-card');
    expect(foldedCard).not.toBeNull();
    const foldedTrigger = foldedCard?.querySelector<HTMLAnchorElement>('a.message-trigger-meta');
    expect(foldedTrigger).not.toBeNull();
    expect(foldedTrigger?.textContent).toContain('Scheduled · Daily Holdings Sync');

    // Clicking the trigger link inside the folded card must not expand the card.
    foldedTrigger!.click();
    await flushUi();
    expect(view.container.querySelector('.assistant-folded-card')).not.toBeNull();

    // Unknown future trigger kind degrades gracefully without rendering broken UI.
    view.unmount();
    view = renderWithProviders(() => (
      <MessageItem
        bot={sampleBot}
        message={makeAssistantMessage({
          trigger: { kind: 'future_unknown_kind' as never, label: 'Future Source' },
        })}
        onReply={() => {}}
        onFork={() => {}}
        onRetry={() => {}}
        onEditResend={() => {}}
        onDelete={() => {}}
        onPreviewAttachment={() => {}}
      />
    ));
    expect(view.container.querySelector('.message-trigger-meta')).toBeNull();
    expect(view.container.querySelector('article.message-bot')?.classList.contains('has-trigger-boundary')).toBe(false);
  });
});
