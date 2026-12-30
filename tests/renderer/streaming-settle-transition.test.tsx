import { createSignal } from 'solid-js';
import { afterEach, describe, expect, it } from 'vitest';
import type { Bot, ConversationMessage } from '../../src/renderer/features/bots/live-types';
import { BotTranscriptBody } from '../../src/renderer/features/bots/page/BotTranscriptBody';
import type { Run } from '../../src/shared/host';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

const sampleBot: Bot = {
  id: 'bot-1',
  version: 1,
  name: 'Builder',
  role: 'Engineering assistant',
  archived: false,
  updatedAt: Date.now(),
};

describe('Desktop seamless streaming-to-settled transition', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
  });

  it('preserves exact DOM identity, suppresses is-fresh replay, retains MessageSteps expansion, and holds across query gap', async () => {
    const longCode = Array.from({ length: 42 }, (_, idx) => `const line_${idx} = ${idx};`).join('\n');
    const streamedMarkdown = `Here is the implementation:\n\n\`\`\`ts\n${longCode}\n\`\`\`\n\nAll checks passed.`;

    const userMsg: ConversationMessage = {
      id: 'msg-user-1',
      seq: 1,
      role: 'user',
      text: 'Write the module',
      createdAt: Date.now() - 10_000,
    };

    const liveRun: Run = {
      id: 'run-smooth-1',
      version: 1,
      status: 'running',
      lastSeq: 5,
      text: streamedMarkdown,
      reasoning: 'Checking module structure before generating output.',
      steps: [
        {
          id: 's-1',
          kind: 'tool',
          name: 'read_file',
          label: 'Read file',
          status: 'confirmed',
          startedAt: Date.now() - 1_000,
        },
      ],
      createdAt: Date.now(),
      startedAt: Date.now(),
      request: {
        requestId: 'req-smooth-1',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-1' },
      },
    };

    const [transcript, setTranscript] = createSignal<ConversationMessage[]>([userMsg]);
    const [activeRun, setActiveRun] = createSignal<Run | undefined>(liveRun);
    const [runsById, setRunsById] = createSignal<Map<string, Run>>(new Map([[liveRun.id, liveRun]]));
    const [inProgress, setInProgress] = createSignal(true);
    const [interim, setInterim] = createSignal(liveRun.text);

    view = renderWithProviders(() => (
      <BotTranscriptBody
        bot={sampleBot}
        botsById={new Map([[sampleBot.id, sampleBot]])}
        sessionId="sess-1"
        splitActive={false}
        queryError={undefined}
        loading={false}
        hasOlder={false}
        loadOlderPending={false}
        loadOlderError={undefined}
        onRetryQueries={() => {}}
        onLoadOlder={() => {}}
        transcript={transcript()}
        runsById={runsById()}
        changeSetsByRunId={new Map()}
        controlActionsByRunId={new Map()}
        lastUserMessageId={userMsg.id}
        lastAssistantMessageId={undefined}
        inProgress={inProgress()}
        interim={interim()}
        activeRun={activeRun()}
        latestRun={activeRun()}
        dismissedFailedRunId={null}
        botLiveState="working"
        isStepCommittedConnection={false}
        starterSending={false}
        actionPending={false}
        findMatchSet={new Set()}
        onSendStarterPrompt={() => {}}
        onReply={() => {}}
        onFork={() => {}}
        onRewind={() => {}}
        onRetryRun={() => {}}
        onEditResend={() => {}}
        onEditFailedUserDraft={() => {}}
        onDelete={() => {}}
        onPreviewAttachment={() => {}}
        onInspectDiff={() => {}}
        onSideQuestion={() => {}}
        onA2uiAction={async () => {}}
        onSendMessage={() => {}}
        onInsertDraft={() => {}}
        onDismissFailedRun={() => {}}
        onNotice={() => {}}
      />
    ));

    await flushUi();

    // 1. Streaming state: capture DOM identities and manually expand MessageSteps.
    const articleStreaming = view.container.querySelector<HTMLElement>('article[data-message-id="run:run-smooth-1"]');
    const mdStreaming = articleStreaming?.querySelector<HTMLElement>('.md-content');
    const codeBlockStreaming = articleStreaming?.querySelector<HTMLElement>('.md-code-block');
    expect(articleStreaming).not.toBeNull();
    expect(mdStreaming).not.toBeNull();
    expect(codeBlockStreaming).not.toBeNull();
    expect(articleStreaming?.classList.contains('is-streaming')).toBe(true);
    expect(articleStreaming?.classList.contains('is-fresh')).toBe(false);

    const stepsToggle = articleStreaming?.querySelector<HTMLButtonElement>('.message-steps-toggle');
    expect(stepsToggle).not.toBeNull();
    stepsToggle!.click();
    await flushUi();
    expect(stepsToggle!.getAttribute('aria-expanded')).toBe('true');

    // 2. Async race window: runs.list marks run succeeded BEFORE conversations.page returns persisted row.
    const settledRun: Run = { ...liveRun, status: 'succeeded', endedAt: Date.now() };
    setRunsById(new Map([[settledRun.id, settledRun]]));
    setActiveRun(undefined);
    setInProgress(false);
    setInterim('');
    await flushUi();

    const articleHeld = view.container.querySelector<HTMLElement>('article[data-message-id="run:run-smooth-1"]');
    expect(articleHeld).toBe(articleStreaming);
    expect(view.bridge.calls.some((call) => call.action === 'runs.list')).toBe(false);
    expect(articleHeld?.classList.contains('is-streaming')).toBe(false);
    expect(articleHeld?.classList.contains('is-fresh')).toBe(false);

    // 3. Persisted conversations.page arrives with deterministic id run:run-smooth-1.
    const persistedAssistant: ConversationMessage = {
      id: 'run:run-smooth-1',
      seq: 2,
      role: 'assistant',
      runId: 'run-smooth-1',
      text: streamedMarkdown,
      createdAt: Date.now(),
    };
    setTranscript([userMsg, persistedAssistant]);
    await flushUi();

    const articleSettled = view.container.querySelector<HTMLElement>('article[data-message-id="run:run-smooth-1"]');
    const mdSettled = articleSettled?.querySelector<HTMLElement>('.md-content');
    const codeBlockSettled = articleSettled?.querySelector<HTMLElement>('.md-code-block');
    expect(articleSettled).toBe(articleStreaming);
    expect(mdSettled).toBe(mdStreaming);
    expect(codeBlockSettled).toBe(codeBlockStreaming);
    expect(articleSettled?.classList.contains('is-fresh')).toBe(false);
    expect(articleSettled?.classList.contains('is-latest-assistant')).toBe(true);
    // Streamed long code block stays expanded rather than snapping shut on settle.
    expect(codeBlockSettled?.classList.contains('is-collapsed')).toBe(false);
    // MessageSteps keeps user's manual expansion across streaming -> settled.
    expect(
      articleSettled?.querySelector<HTMLButtonElement>('.message-steps-toggle')?.getAttribute('aria-expanded'),
    ).toBe('true');
    // Hover actions mount once settled.
    expect(articleSettled?.querySelector('.message-actions-bot')).not.toBeNull();
  });

  it('keeps run-1 DOM node mounted without flicker when queued run-2 immediately starts before conversations.page catches up', async () => {
    const userMsg: ConversationMessage = {
      id: 'msg-user-q1',
      seq: 1,
      role: 'user',
      text: 'First queued turn',
      createdAt: Date.now() - 10_000,
    };

    const run1Live: Run = {
      id: 'run-q-1',
      version: 1,
      status: 'running',
      lastSeq: 3,
      text: 'First answer streamed cleanly.',
      createdAt: Date.now(),
      startedAt: Date.now(),
      request: {
        requestId: 'req-q-1',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-q' },
      },
    };
    const run2Live: Run = {
      id: 'run-q-2',
      version: 1,
      status: 'running',
      lastSeq: 1,
      text: 'Second queued answer streaming...',
      createdAt: Date.now() + 10,
      startedAt: Date.now() + 10,
      request: {
        requestId: 'req-q-2',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-q' },
      },
    };

    const [transcript, setTranscript] = createSignal<ConversationMessage[]>([userMsg]);
    const [activeRun, setActiveRun] = createSignal<Run | undefined>(run1Live);
    const [runsById, setRunsById] = createSignal<Map<string, Run>>(new Map([[run1Live.id, run1Live]]));
    const [inProgress] = createSignal(true);
    const [interim, setInterim] = createSignal(run1Live.text);

    view = renderWithProviders(() => (
      <BotTranscriptBody
        bot={sampleBot}
        botsById={new Map([[sampleBot.id, sampleBot]])}
        sessionId="sess-q"
        splitActive={false}
        queryError={undefined}
        loading={false}
        hasOlder={false}
        loadOlderPending={false}
        loadOlderError={undefined}
        onRetryQueries={() => {}}
        onLoadOlder={() => {}}
        transcript={transcript()}
        runsById={runsById()}
        changeSetsByRunId={new Map()}
        controlActionsByRunId={new Map()}
        lastUserMessageId={userMsg.id}
        lastAssistantMessageId={undefined}
        inProgress={inProgress()}
        interim={interim()}
        activeRun={activeRun()}
        latestRun={activeRun()}
        dismissedFailedRunId={null}
        botLiveState="working"
        isStepCommittedConnection={false}
        starterSending={false}
        actionPending={false}
        findMatchSet={new Set()}
        onSendStarterPrompt={() => {}}
        onReply={() => {}}
        onFork={() => {}}
        onRewind={() => {}}
        onRetryRun={() => {}}
        onEditResend={() => {}}
        onEditFailedUserDraft={() => {}}
        onDelete={() => {}}
        onPreviewAttachment={() => {}}
        onInspectDiff={() => {}}
        onSideQuestion={() => {}}
        onA2uiAction={async () => {}}
        onSendMessage={() => {}}
        onInsertDraft={() => {}}
        onDismissFailedRun={() => {}}
        onNotice={() => {}}
      />
    ));

    await flushUi();
    const run1StreamingEl = view.container.querySelector<HTMLElement>('article[data-message-id="run:run-q-1"]');
    expect(run1StreamingEl).not.toBeNull();

    // run-1 settles and queued run-2 immediately starts BEFORE conversations.page returns run:run-q-1.
    const run1Settled: Run = { ...run1Live, status: 'succeeded', endedAt: Date.now() };
    setRunsById(
      new Map([
        [run1Settled.id, run1Settled],
        [run2Live.id, run2Live],
      ]),
    );
    setActiveRun(run2Live);
    setInterim(run2Live.text);
    await flushUi();

    const run1HeldEl = view.container.querySelector<HTMLElement>('article[data-message-id="run:run-q-1"]');
    const run2StreamingEl = view.container.querySelector<HTMLElement>('article[data-message-id="run:run-q-2"]');
    expect(run1HeldEl).toBe(run1StreamingEl);
    expect(run1HeldEl?.classList.contains('is-streaming')).toBe(false);
    expect(run2StreamingEl).not.toBeNull();
    expect(run2StreamingEl?.classList.contains('is-streaming')).toBe(true);

    // Persisted conversations.page arrives for run-1 while run-2 continues streaming.
    setTranscript([
      userMsg,
      {
        id: 'run:run-q-1',
        seq: 2,
        role: 'assistant',
        runId: 'run-q-1',
        text: run1Live.text,
        createdAt: Date.now(),
      },
    ]);
    await flushUi();
    expect(view.container.querySelector<HTMLElement>('article[data-message-id="run:run-q-1"]')).toBe(run1StreamingEl);
    expect(view.container.querySelector<HTMLElement>('article[data-message-id="run:run-q-2"]')).toBe(run2StreamingEl);
  });
});
