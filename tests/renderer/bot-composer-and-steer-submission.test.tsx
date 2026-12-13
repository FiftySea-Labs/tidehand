import { createSignal } from 'solid-js';
import { afterEach, describe, expect, it } from 'vitest';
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
});
