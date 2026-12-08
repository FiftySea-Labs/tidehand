import { afterEach, describe, expect, it } from 'vitest';
import type { Bot } from '../../src/renderer/features/bots/live-types';
import { ScheduleEditor } from '../../src/renderer/features/operations/ScheduleEditor';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

function makeBot(id: string, name: string): Bot {
  return {
    id,
    version: 1,
    name,
    role: 'Helper',
    archived: false,
  } as unknown as Bot;
}

describe('ScheduleEditor target BOT switching & auto-create conversation', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
  });

  async function selectByLabel(container: HTMLElement, optionText: string, fieldIndex = 0) {
    const triggers = container.querySelectorAll<HTMLButtonElement>('button[aria-haspopup="listbox"]');
    const trigger = triggers[fieldIndex];
    expect(trigger).toBeTruthy();
    trigger!.click();
    await flushUi(2);
    const options = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="option"]'));
    const match = options.find((btn) => btn.textContent?.includes(optionText));
    expect(match, `Expected option containing "${optionText}"`).toBeTruthy();
    match!.click();
  }

  it('switches cleanly between a BOT with sessions and a BOT with 0 sessions without sticking on stale sessionId', async () => {
    const savedPayloads: Array<Record<string, unknown>> = [];
    const bots = [makeBot('bot-a', 'Alpha Bot'), makeBot('bot-b', 'Beta Bot')];

    view = renderWithProviders(
      () => <ScheduleEditor bots={bots} flows={[]} owner={{ kind: 'bot', id: 'bot-a' }} onSave={() => {}} />,
      {
        handlers: {
          'models.list': () => ({ connections: [], modelRoutes: [], providerRoutes: [], defaultSelection: null }),
          'conversations.list': (input) => {
            if (input?.botId === 'bot-a') {
              return [{ id: 'sess-a', botId: 'bot-a', title: 'Alpha Chat', purpose: 'chat', archived: false }];
            }
            if (input?.botId === 'bot-b') {
              return [];
            }
            return [];
          },
          'schedules.save': (input) => {
            savedPayloads.push((input ?? {}) as Record<string, unknown>);
            return { id: 'sched-1', version: 1, ...(input ?? {}) };
          },
        },
      },
    );

    await flushUi(5);

    // Fill required name & instructions.
    const nameInput = view.container.querySelector<HTMLInputElement>(
      'input:not([type="checkbox"]):not([type="time"]):not([type="date"])',
    )!;
    nameInput.value = 'Daily Reading';
    nameInput.dispatchEvent(new Event('input', { bubbles: true }));

    const instructionInput = view.container.querySelector<HTMLTextAreaElement>('textarea')!;
    instructionInput.value = 'Share a short essay.';
    instructionInput.dispatchEvent(new Event('input', { bubbles: true }));

    // Switch Result delivery to "Send to conversation".
    const sendToConvBtn = Array.from(view.container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('Send to conversation'),
    );
    expect(sendToConvBtn).toBeTruthy();
    sendToConvBtn!.click();
    await flushUi(4);

    // Scenario A: bot-a (has sess-a) -> bot-b (0 active chats).
    await selectByLabel(view.container, 'Beta Bot', 0);
    await flushUi(6);

    const submitBtn = view.container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(submitBtn.disabled).toBe(false);

    // Submit while on bot-b: must send autoCreateSession: true and NO stale sess-a!
    submitBtn.click();
    await flushUi(4);
    expect(savedPayloads.length).toBe(1);
    expect(savedPayloads[0]?.targetId).toBe('bot-b');
    expect(savedPayloads[0]?.sessionId).toBeUndefined();
    expect(savedPayloads[0]?.autoCreateSession).toBe(true);

    // Scenario B: bot-b (0 active chats, auto-create selected) -> bot-a (has sess-a).
    await selectByLabel(view.container, 'Alpha Bot', 0);
    await flushUi(6);

    expect(submitBtn.disabled).toBe(false);
    submitBtn.click();
    await flushUi(4);
    expect(savedPayloads.length).toBe(2);
    expect(savedPayloads[1]?.targetId).toBe('bot-a');
    expect(savedPayloads[1]?.sessionId).toBe('sess-a');
    expect(savedPayloads[1]?.autoCreateSession).toBeUndefined();
  });
});
