import { createSignal } from 'solid-js';
import { afterEach, describe, expect, it } from 'vitest';
import { refreshHostViews } from '../../src/renderer/app/host';
import type { Run } from '../../src/shared/host';
import { BotComposer } from '../../src/renderer/features/bots/BotComposer';
import { BotPage } from '../../src/renderer/features/bots/BotPage';
import type { Bot, Conversation } from '../../src/renderer/features/bots/live-types';
import { toast } from '../../src/renderer/ui/toast';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

function makeBot(): Bot {
  return {
    id: 'bot-steer-1',
    version: 1,
    name: 'SteerBot',
    role: 'Assistant',
    archived: false,
  } as unknown as Bot;
}

function makeSession(): Conversation {
  return {
    id: 'sess-steer-1',
    botId: 'bot-steer-1',
    title: 'Active chat',
    purpose: 'chat',
    archived: false,
    updatedAt: 100,
  } as unknown as Conversation;
}

function makeRunningRun(): Run {
  return {
    id: 'run-live-1',
    status: 'running',
    lastSeq: 1,
    createdAt: Date.now() - 1_000,
    text: 'Working...',
    request: {
      requestId: 'req-live-1',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-steer-1' },
      target: { sessionId: 'sess-steer-1' },
      input: { text: 'Initial request' },
    },
  };
}

describe('BotComposer submission rollback and BotPage steer requestId / fallback toast accuracy', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    toast.reset();
    view?.unmount();
    view = undefined;
  });

  it('preserves collapsed pastes in BotComposer when onSend or onSteer fails and clears only on success', async () => {
    const [draft, setDraft] = createSignal('Inspect this paste');
    const [stagedAttachments, setStagedAttachments] = createSignal([]);
    let sendShouldSucceed = false;
    let steerShouldSucceed = false;
    const sentPayloads: string[] = [];
    const steeredPayloads: string[] = [];

    view = renderWithProviders(
      () => (
        <BotComposer
          bot={makeBot()}
          session={makeSession()}
          activeRun={makeRunningRun()}
          queuedRuns={[]}
          userHistory={[]}
          draft={draft()}
          setDraft={setDraft}
          stagedAttachments={stagedAttachments()}
          setStagedAttachments={setStagedAttachments}
          onClearReply={() => {}}
          onSend={async (text) => {
            sentPayloads.push(text);
            return sendShouldSucceed;
          }}
          onSteer={async (text) => {
            steeredPayloads.push(text);
            return steerShouldSucceed;
          }}
          onStop={() => {}}
          onNewConversation={() => {}}
          onPreviewAttachment={() => {}}
          inputRef={() => {}}
          pending={false}
        />
      ),
      {
        handlers: {
          'runs.steerCapability': () => ({ mode: 'native', supported: true }),
          'bots.list': () => [makeBot()],
          'skills.listForExecutor': () => ({ items: [] }),
        },
      },
    );
    await flushUi(4);

    // Paste a 5,000-character block so BotComposer collapses it into a paste chip.
    const editor = view.container.querySelector<HTMLElement>('[role="textbox"]');
    expect(editor).toBeTruthy();
    const longPaste = Array.from({ length: 30 }, (_, idx) => `line-${idx} ${'a'.repeat(180)}`).join('\n');
    const pasteEvent = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(pasteEvent, 'clipboardData', {
      value: {
        files: [],
        items: [],
        getData: (type: string) => (type === 'text/plain' ? longPaste : ''),
      },
    });
    editor!.dispatchEvent(pasteEvent);
    await flushUi(3);
    expect(view.container.querySelectorAll('.staged-chip').length).toBe(1);

    // 1. Failed onSteer MUST keep the collapsed paste chip intact.
    const steerBtn = view.container.querySelector<HTMLButtonElement>('.steer-button');
    expect(steerBtn).toBeTruthy();
    steerBtn!.click();
    await flushUi(4);
    expect(steeredPayloads.length).toBe(1);
    expect(steeredPayloads[0]).toContain('line-0');
    expect(view.container.querySelectorAll('.staged-chip').length).toBe(1);

    // 2. Failed onSend MUST also keep the collapsed paste chip intact.
    const form = view.container.querySelector<HTMLFormElement>('form.composer');
    expect(form).toBeTruthy();
    form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushUi(4);
    expect(sentPayloads.length).toBe(1);
    expect(view.container.querySelectorAll('.staged-chip').length).toBe(1);

    // 3. Succeeding onSteer clears the collapsed paste chip.
    steerShouldSucceed = true;
    steerBtn!.click();
    await flushUi(4);
    expect(steeredPayloads.length).toBe(2);
    expect(view.container.querySelectorAll('.staged-chip').length).toBe(0);

    // 4. Re-paste and verify succeeding onSend clears the collapsed paste chip.
    editor!.dispatchEvent(pasteEvent);
    await flushUi(3);
    expect(view.container.querySelectorAll('.staged-chip').length).toBe(1);
    sendShouldSucceed = true;
    form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushUi(4);
    expect(sentPayloads.length).toBe(2);
    expect(view.container.querySelectorAll('.staged-chip').length).toBe(0);
  });

  it('passes requestId to runs.steerActive in BotPage and maps queued fallback reasons accurately', async () => {
    const bot = makeBot();
    const session = makeSession();
    const activeRun = makeRunningRun();
    let steerReason: 'NO_ACTIVE_TURN' | 'STEER_UNSUPPORTED' = 'NO_ACTIVE_TURN';

    view = renderWithProviders(
      () => <BotPage bot={bot} sessionId={session.id} panel={{ open: false, overlay: false, toggle: () => {} }} />,
      {
        language: 'en',
        handlers: {
          'conversations.list': () => [session],
          'conversations.messagesPage': () => ({
            items: [
              {
                id: 'm-1',
                botId: bot.id,
                sessionId: session.id,
                seq: 1,
                role: 'user',
                text: 'Initial request',
                createdAt: 90,
              },
            ],
            hasMore: false,
          }),
          'runs.list': () => [activeRun],
          'runs.steerCapability': () => ({ mode: 'native', supported: true }),
          'models.directory': () => ({ connections: [], routes: [], defaults: {} }),
          'bots.list': () => [bot],
          'botGroups.list': () => [],
          'skills.listForExecutor': () => ({ items: [] }),
          'conversations.context': () => ({}),
          'turnChanges.listForSession': () => [],
          'controlActions.listForSession': () => [],
          'attention.list': () => [],
          'delegations.listForSession': () => [],
          'runs.steerActive': () => ({
            delivery: 'queued',
            runId: 'run-queued-fallback-1',
            messageId: 'msg-queued-fallback-1',
            reason: steerReason,
          }),
        },
      },
    );
    await flushUi(6);

    const triggerSteerWithText = async (text: string) => {
      const editor = view!.container.querySelector<HTMLElement>('[role="textbox"]');
      expect(editor).toBeTruthy();
      editor!.textContent = text;
      editor!.dispatchEvent(new Event('input', { bubbles: true }));
      await flushUi(3);
      const steerBtn = view!.container.querySelector<HTMLButtonElement>('.steer-button');
      expect(steerBtn).toBeTruthy();
      steerBtn!.click();
      await flushUi(6);
    };

    // 1. NO_ACTIVE_TURN must include a non-empty requestId and show the neutral queued notice (not engine unsupported).
    steerReason = 'NO_ACTIVE_TURN';
    await triggerSteerWithText('Pivot while settling');
    const firstSteerCall = view.bridge.calls.find((c) => c.action === 'runs.steerActive');
    expect(firstSteerCall).toBeTruthy();
    expect(typeof firstSteerCall?.input?.requestId).toBe('string');
    expect(String(firstSteerCall?.input?.requestId ?? '').length).toBeGreaterThan(0);

    const toastTextAfterNoActive = document.body.textContent ?? '';
    expect(toastTextAfterNoActive).toContain('Queued first for next turn');
    expect(toastTextAfterNoActive).not.toContain('Engine does not support mid-turn steer');

    // 2. STEER_UNSUPPORTED shows the engine-unsupported warning notice.
    toast.reset();
    steerReason = 'STEER_UNSUPPORTED';
    await triggerSteerWithText('Pivot on unsupported engine');
    const toastTextAfterUnsupported = document.body.textContent ?? '';
    expect(toastTextAfterUnsupported).toContain('Engine does not support mid-turn steer');
  });

  it('reuses steer requestId across transient transport failures, clears after success, and resets on deterministic host errors', async () => {
    const bot = makeBot();
    const session = makeSession();
    const activeRun = makeRunningRun();
    let nextSteerError: string | undefined;

    view = renderWithProviders(
      () => <BotPage bot={bot} sessionId={session.id} panel={{ open: false, overlay: false, toggle: () => {} }} />,
      {
        language: 'en',
        handlers: {
          'conversations.list': () => [session],
          'conversations.messagesPage': () => ({
            items: [
              {
                id: 'm-1',
                botId: bot.id,
                sessionId: session.id,
                seq: 1,
                role: 'user',
                text: 'Initial request',
                createdAt: 90,
              },
            ],
            hasMore: false,
          }),
          'runs.list': () => [activeRun],
          'runs.steerCapability': () => ({ mode: 'native', supported: true }),
          'models.directory': () => ({ connections: [], routes: [], defaults: {} }),
          'bots.list': () => [bot],
          'botGroups.list': () => [],
          'skills.listForExecutor': () => ({ items: [] }),
          'conversations.context': () => ({}),
          'turnChanges.listForSession': () => [],
          'controlActions.listForSession': () => [],
          'attention.list': () => [],
          'delegations.listForSession': () => [],
          'runs.steerActive': () => {
            if (nextSteerError) {
              const code = nextSteerError;
              nextSteerError = undefined;
              throw new Error(code);
            }
            return {
              delivery: 'steered',
              runId: activeRun.id,
              messageId: 'msg-steered-ok',
            };
          },
        },
      },
    );
    await flushUi(6);

    const submitSteer = async (text: string) => {
      const editor = view!.container.querySelector<HTMLElement>('[role="textbox"]');
      expect(editor).toBeTruthy();
      editor!.textContent = text;
      editor!.dispatchEvent(new Event('input', { bubbles: true }));
      await flushUi(3);
      const steerBtn = view!.container.querySelector<HTMLButtonElement>('.steer-button');
      expect(steerBtn).toBeTruthy();
      steerBtn!.click();
      await flushUi(6);
    };

    const getSteerIdsForText = (text: string) =>
      view!.bridge.calls
        .filter((c) => c.action === 'runs.steerActive' && c.input?.text === text)
        .map((c) => String(c.input?.requestId ?? ''));

    // 1. Transient TRANSPORT_CLOSED and RPC_TIMEOUT preserve requestId on retry, then clear on success.
    nextSteerError = 'TRANSPORT_CLOSED';
    await submitSteer('Retry transient steer');
    nextSteerError = 'RPC_TIMEOUT';
    await submitSteer('Retry transient steer');
    await submitSteer('Retry transient steer');
    await submitSteer('Retry transient steer');
    const transientIds = getSteerIdsForText('Retry transient steer');
    expect(transientIds.length).toBe(4);
    expect(transientIds[0]).toBeTruthy();
    expect(transientIds[1]).toBe(transientIds[0]);
    expect(transientIds[2]).toBe(transientIds[0]);
    expect(transientIds[3]).not.toBe(transientIds[2]);

    // 2. Deterministic INVALID_FIELD and ACL_FORBIDDEN clear cached requestId immediately so retry gets a fresh ID.
    for (const code of ['INVALID_FIELD', 'ACL_FORBIDDEN'] as const) {
      const text = `Rejected steer ${code}`;
      nextSteerError = code;
      await submitSteer(text);
      await submitSteer(text);
      const ids = getSteerIdsForText(text);
      expect(ids.length).toBe(2);
      expect(ids[0]).toBeTruthy();
      expect(ids[1]).not.toBe(ids[0]);
    }
  });

  it('shows Steer button for reported steer capability (Antigravity) and renders L1 live-steer rail during streaming only', async () => {
    const bot = makeBot();
    const session = makeSession();
    let settled = false;
    const baseRun: Run = {
      ...makeRunningRun(),
      text: 'Long streaming reply in progress...',
      steeredInputs: [{ id: 'steer-live-1', text: 'Focus on the second option', createdAt: Date.now() }],
    };

    view = renderWithProviders(
      () => <BotPage bot={bot} sessionId={session.id} panel={{ open: false, overlay: false, toggle: () => {} }} />,
      {
        language: 'en',
        handlers: {
          'conversations.list': () => [session],
          'conversations.page': () => ({
            items: [
              {
                id: 'm-1',
                botId: bot.id,
                sessionId: session.id,
                seq: 1,
                role: 'user',
                text: 'Initial request',
                runId: baseRun.id,
                createdAt: 90,
              },
              {
                id: 'steer-live-1',
                botId: bot.id,
                sessionId: session.id,
                seq: 2,
                role: 'user',
                text: 'Focus on the second option',
                runId: baseRun.id,
                steered: true,
                createdAt: 95,
              },
              ...(settled
                ? [
                    {
                      id: `run:${baseRun.id}`,
                      botId: bot.id,
                      sessionId: session.id,
                      seq: 3,
                      role: 'assistant',
                      text: 'Final settled reply.',
                      runId: baseRun.id,
                      userMessageId: 'm-1',
                      createdAt: 100,
                    },
                  ]
                : []),
            ],
            hasMore: false,
          }),
          'runs.list': () => [
            settled ? { ...baseRun, status: 'succeeded', text: 'Final settled reply.', endedAt: Date.now() } : baseRun,
          ],
          'runs.steerCapability': () => ({ mode: 'reported', supported: true }),
          'models.list': () => ({ connections: [], routes: [], defaults: {} }),
          'bots.list': () => [bot],
          'botGroups.list': () => [],
          'skills.listForExecutor': () => ({ items: [] }),
          'conversations.context': () => ({}),
          'turnChanges.list': () => [],
          'controlActions.list': () => [],
          'attention.list': () => [],
          'botTasks.list': () => [],
        },
      },
    );
    await flushUi(6);

    // 1. Composer shows 'Steer' (not 'Next') for reported steer capability when user types mid-turn.
    const editor = view.container.querySelector<HTMLElement>('[role="textbox"]');
    expect(editor).toBeTruthy();
    editor!.textContent = 'Another quick steer';
    editor!.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi(3);
    const steerBtn = view.container.querySelector<HTMLButtonElement>('.steer-button');
    expect(steerBtn).toBeTruthy();
    expect(steerBtn!.textContent).toContain('Steer');

    // 2. Live streaming assistant row renders the frameless L1 live-steer rail at the bottom.
    const liveRail = view.container.querySelector<HTMLElement>('[data-testid="live-steer-rail"]');
    expect(liveRail).toBeTruthy();
    expect(liveRail!.textContent).toContain('Focus on the second option');

    // 3. Once the run settles, the L1 live-steer rail retires cleanly while the persisted steered user bubble stays.
    settled = true;
    refreshHostViews();
    await flushUi(10);
    expect(view.container.querySelector('[data-testid="live-steer-rail"]')).toBeNull();
    expect(view.container.querySelector('.message-steered-tag')).toBeTruthy();
  });
});
