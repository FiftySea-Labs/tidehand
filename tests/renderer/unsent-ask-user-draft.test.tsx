import { afterEach, describe, expect, it } from 'vitest';
import type { Run } from '../../src/shared/host';
import type { AttentionItem } from '../../src/renderer/features/operations/live-types';
import { AttentionStructuredInput } from '../../src/renderer/shared/execution/AttentionStructuredInput';
import { InlineAttentionCard } from '../../src/renderer/shared/execution/InlineAttentionCard';
import { unsentFormDraftStore } from '../../src/renderer/shared/execution/unsent-form-draft-store';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

function makeAskUserItem(overrides: Partial<AttentionItem> = {}): AttentionItem {
  return {
    id: 'att-ask-1',
    version: 1,
    runId: 'run-ask-1',
    kind: 'input',
    status: 'pending',
    createdAt: Date.now(),
    details: {
      type: 'ask_user',
      sessionId: 'sess-ask-1',
      questions: [
        {
          id: 'q-single',
          question: 'Preferred deploy target?',
          type: 'single_select',
          required: true,
          allowOther: true,
          options: [
            { value: 'staging', label: 'Staging' },
            { value: 'prod', label: 'Production' },
          ],
        },
        {
          id: 'q-multi',
          question: 'Additional checks?',
          type: 'multi_select',
          required: false,
          allowOther: true,
          options: [{ value: 'lint', label: 'Lint' }],
        },
      ],
    },
    ...overrides,
  };
}

function makeRun(id: string, status: Run['status']): Run {
  return {
    id,
    status,
    lastSeq: 1,
    createdAt: Date.now(),
    text: '',
    request: {
      requestId: `req-${id}`,
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-ask-1' },
      input: { text: 'Help me deploy' },
    },
  };
}

describe('[P1-5] Unsent ask_user drafts in AttentionStructuredInput and InlineAttentionCard', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
    unsentFormDraftStore.clearAll();
  });

  it('restores __other__ selection and custom text on mount for allowOther single_select and multi_select drafts', async () => {
    const item = makeAskUserItem();
    unsentFormDraftStore.save({
      kind: 'ask_user',
      sessionId: 'sess-ask-1',
      turnId: item.runId,
      requestId: item.id,
      entries: [
        {
          fieldId: 'q-single',
          label: 'Preferred deploy target?',
          value: 'canary-eu-central',
          inputKind: 'other',
        },
        {
          fieldId: 'q-multi',
          label: 'Additional checks?',
          value: 'smoke-suite',
          inputKind: 'other',
        },
      ],
    });

    let latestPayload: { answer: string; canSubmit: boolean } | undefined;
    view = renderWithProviders(() => (
      <AttentionStructuredInput
        item={item}
        sessionId="sess-ask-1"
        onChange={(payload) => {
          latestPayload = payload;
        }}
      />
    ));
    await flushUi(3);

    const inputs = [...view.container.querySelectorAll<HTMLInputElement>('input.attention-text-input')];
    expect(inputs.length).toBe(2);
    expect(inputs[0]?.value).toBe('canary-eu-central');
    expect(inputs[1]?.value).toBe('smoke-suite');
    expect(latestPayload?.canSubmit).toBe(true);
    expect(JSON.parse(latestPayload?.answer ?? '{}')).toEqual({
      answers: {
        'q-single': 'canary-eu-central',
        'q-multi': ['smoke-suite'],
      },
    });
  });

  it('hides and clears stale ask_user drafts when resolved remotely or scrolled out of a succeeded run, while keeping cancelled run drafts', async () => {
    // 1. Draft for an ask_user answered remotely (status='resolved') -> hidden & purged!
    unsentFormDraftStore.save({
      kind: 'ask_user',
      sessionId: 'sess-ask-1',
      turnId: 'run-remote-resolved',
      requestId: 'att-remote-resolved',
      entries: [{ fieldId: 'q1', label: 'Env', value: 'answered-remotely', inputKind: 'text' }],
    });
    // 2. Draft for an ask_user scrolled out of attention.list whose run succeeded -> hidden & purged!
    unsentFormDraftStore.save({
      kind: 'ask_user',
      sessionId: 'sess-ask-1',
      turnId: 'run-scrolled-succeeded',
      requestId: 'att-scrolled-succeeded',
      entries: [{ fieldId: 'q1', label: 'Env', value: 'scrolled-out-stale', inputKind: 'text' }],
    });
    // 3. Draft for a genuinely cancelled run -> retained and rendered read-only!
    unsentFormDraftStore.save({
      kind: 'ask_user',
      sessionId: 'sess-ask-1',
      turnId: 'run-cancelled',
      requestId: 'att-cancelled',
      entries: [{ fieldId: 'q1', label: 'Env', value: 'kept-from-cancelled-run', inputKind: 'text' }],
    });

    const runs: Run[] = [
      makeRun('run-remote-resolved', 'succeeded'),
      makeRun('run-scrolled-succeeded', 'succeeded'),
      makeRun('run-cancelled', 'cancelled'),
    ];

    view = renderWithProviders(
      () => (
        <InlineAttentionCard
          runs={runs}
          executorKind="bot"
          lineageScope={{ sessionId: 'sess-ask-1', botId: 'bot-1' }}
        />
      ),
      {
        handlers: {
          'attention.list': () => [
            makeAskUserItem({
              id: 'att-remote-resolved',
              runId: 'run-remote-resolved',
              status: 'resolved',
            }),
            makeAskUserItem({
              id: 'att-cancelled',
              runId: 'run-cancelled',
              status: 'cancelled',
            }),
          ],
        },
      },
    );
    await flushUi(5);

    expect(view.container.textContent).toContain('kept-from-cancelled-run');
    expect(view.container.textContent).not.toContain('answered-remotely');
    expect(view.container.textContent).not.toContain('scrolled-out-stale');

    // Purged from store so they never reappear later.
    expect(
      unsentFormDraftStore.peek({
        sessionId: 'sess-ask-1',
        turnId: 'run-remote-resolved',
        requestId: 'att-remote-resolved',
      }),
    ).toBeUndefined();
    expect(
      unsentFormDraftStore.peek({
        sessionId: 'sess-ask-1',
        turnId: 'run-scrolled-succeeded',
        requestId: 'att-scrolled-succeeded',
      }),
    ).toBeUndefined();
    expect(
      unsentFormDraftStore.peek({
        sessionId: 'sess-ask-1',
        turnId: 'run-cancelled',
        requestId: 'att-cancelled',
      }),
    ).toBeDefined();
  });
});
