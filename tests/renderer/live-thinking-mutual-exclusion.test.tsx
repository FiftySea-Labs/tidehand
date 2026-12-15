import { createSignal } from 'solid-js';
import { afterEach, describe, expect, it } from 'vitest';
import type { Bot, ConversationMessage } from '../../src/renderer/features/bots/live-types';
import { MessageItem } from '../../src/renderer/features/bots/MessageItem';
import type { Run } from '../../src/shared/host';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

const sampleBot: Bot = {
  id: 'bot-gpt',
  version: 1,
  name: 'MiniGame',
  role: 'Assistant',
  archived: false,
  updatedAt: Date.now(),
};

function makeRun(patch: Partial<Run> = {}): Run {
  return {
    id: 'run-gpt-1',
    version: 1,
    status: 'running',
    lastSeq: 1,
    text: '',
    createdAt: Date.now(),
    startedAt: Date.now(),
    request: {
      requestId: 'req-gpt-1',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: sampleBot.id },
      target: { sessionId: 'sess-gpt-1' },
    },
    ...patch,
  };
}

function makeMessage(text = ''): ConversationMessage {
  return {
    id: 'run:run-gpt-1',
    seq: 2,
    role: 'assistant',
    text,
    runId: 'run-gpt-1',
    createdAt: Date.now(),
  };
}

const NOOP = () => {};

describe('Desktop live thinking indicator mutual exclusion', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
  });

  it('never renders two Thinking indicators across preparing -> GPT stepNotes-only -> reasoning -> text -> settled', async () => {
    const [run, setRun] = createSignal<Run | undefined>(makeRun());
    const [message, setMessage] = createSignal<ConversationMessage>(makeMessage(''));
    const [streaming, setStreaming] = createSignal(true);

    view = renderWithProviders(() => (
      <MessageItem
        bot={sampleBot}
        sessionId="sess-gpt-1"
        message={message()}
        run={run()}
        streaming={streaming()}
        settledFromStream
        isLatestAssistant
        onReply={NOOP}
        onFork={NOOP}
        onRewind={NOOP}
        onRetry={NOOP}
        onEditResend={NOOP}
        onDelete={NOOP}
        onPreviewAttachment={NOOP}
        onNotice={NOOP}
      />
    ));

    await flushUi();

    // Stage 1: Preparing / no activity yet -> only body streaming wait indicator renders.
    expect(view.container.querySelectorAll('.message-steps').length).toBe(0);
    expect(view.container.querySelectorAll('.message-streaming-wait').length).toBe(1);
    expect(view.container.querySelectorAll('.streaming-indicator').length).toBe(1);

    // Stage 2: GPT/Codex native tool archived pre-tool narration into stepNotes while reasoning & steps are empty.
    // MessageSteps renders once (with the archived note ticker) and body wait MUST stay hidden.
    setRun(
      makeRun({
        stepNotes: [
          {
            id: 'note-1',
            text: 'Checking the project layout first.',
            createdAt: Date.now(),
            afterStepCount: 0,
          },
        ],
      }),
    );
    await flushUi();

    expect(view.container.querySelectorAll('.message-steps').length).toBe(1);
    expect(view.container.querySelectorAll('.message-streaming-wait').length).toBe(0);
    expect(view.container.querySelectorAll('.streaming-indicator').length).toBe(1);
    expect(view.container.querySelector('.message-steps-ticker-line')?.textContent).toContain(
      'Checking the project layout first.',
    );

    // Stage 3: Reasoning delta arrives -> still strictly 1 StreamingIndicator (inside MessageSteps).
    setRun(
      makeRun({
        reasoning: 'Comparing test fixtures before writing the final response.',
        stepNotes: [
          {
            id: 'note-1',
            text: 'Checking the project layout first.',
            createdAt: Date.now(),
            afterStepCount: 0,
          },
        ],
      }),
    );
    await flushUi();

    expect(view.container.querySelectorAll('.message-steps').length).toBe(1);
    expect(view.container.querySelectorAll('.message-streaming-wait').length).toBe(0);
    expect(view.container.querySelectorAll('.streaming-indicator').length).toBe(1);

    // Stage 4: Final response prose streams -> body renders Markdown and wait indicator remains hidden.
    setMessage(makeMessage('Here is the final answer.'));
    await flushUi();

    expect(view.container.querySelectorAll('.message-steps').length).toBe(1);
    expect(view.container.querySelectorAll('.message-streaming-wait').length).toBe(0);
    expect(view.container.querySelector('.message-bubble')?.textContent).toContain('Here is the final answer.');

    // Stage 5: Settled -> zero streaming indicators remain.
    setStreaming(false);
    setRun(
      makeRun({
        status: 'succeeded',
        endedAt: Date.now(),
        reasoning: 'Comparing test fixtures before writing the final response.',
      }),
    );
    await flushUi();

    expect(view.container.querySelectorAll('.message-streaming-wait').length).toBe(0);
    expect(view.container.querySelectorAll('.streaming-indicator').length).toBe(0);
  });

  it('keeps body wait visible for whitespace-only reasoning/stepNotes and suppresses it during waiting_approval', async () => {
    const [run, setRun] = createSignal<Run | undefined>(
      makeRun({
        reasoning: '   \n\t ',
        stepNotes: [{ id: 'n-blank', text: '   ', createdAt: Date.now(), afterStepCount: 0 }],
      }),
    );

    view = renderWithProviders(() => (
      <MessageItem
        bot={sampleBot}
        sessionId="sess-gpt-1"
        message={makeMessage('   ')}
        run={run()}
        streaming
        settledFromStream
        isLatestAssistant
        onReply={NOOP}
        onFork={NOOP}
        onRewind={NOOP}
        onRetry={NOOP}
        onEditResend={NOOP}
        onDelete={NOOP}
        onPreviewAttachment={NOOP}
        onNotice={NOOP}
      />
    ));

    await flushUi();

    // Whitespace-only reasoning, stepNotes, and message text -> MessageSteps stays hidden, body wait renders once.
    expect(view.container.querySelectorAll('.message-steps').length).toBe(0);
    expect(view.container.querySelectorAll('.message-streaming-wait').length).toBe(1);
    expect(view.container.querySelectorAll('.streaming-indicator').length).toBe(1);

    // When paused waiting for approval, body wait is suppressed so it does not compete with InlineAttentionCard.
    setRun(makeRun({ status: 'waiting_approval' }));
    await flushUi();

    expect(view.container.querySelectorAll('.message-streaming-wait').length).toBe(0);
  });
});
