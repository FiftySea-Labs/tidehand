import { afterEach, describe, expect, it } from 'vitest';
import { createHostQuery, refreshHostScopes, refreshHostViews } from '../../src/renderer/app/host';
import { clearAllQueryCache } from '../../src/renderer/app/query-cache';
import { BotPage } from '../../src/renderer/features/bots/BotPage';
import { GroupChatPage } from '../../src/renderer/features/groups/GroupChatPage';
import type { Bot } from '../../src/renderer/features/bots/live-types';
import type { GroupChat } from '../../src/renderer/features/groups/live-types';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const sampleBot: Bot = {
  id: 'bot-relay-1',
  version: 1,
  name: 'Harbor',
  role: 'Assistant',
  archived: false,
  updatedAt: 1_000,
};

const sampleGroup: GroupChat = {
  id: 'gc-relay-1',
  version: 1,
  name: 'Relay Crew',
  memberBotIds: ['bot-relay-1'],
  leadBotId: 'bot-relay-1',
  defaultResponder: 'lead',
  allowHandoff: false,
  archived: false,
  createdAt: 1_000,
  updatedAt: 1_000,
  lastActivityAt: 1_000,
};

describe('Desktop scoped refreshHostViews and optimistic message delivery', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
    clearAllQueryCache();
  });

  it('refreshHostViews(scopes) only refreshes queries matching those scopes while unscoped refreshes all', async () => {
    const counts: Record<string, number> = {};
    view = renderWithProviders(
      () => {
        const page = createHostQuery('conversations.page', () => ({ botId: 'b1', sessionId: 's1' }), false);
        const flows = createHostQuery('flows.list', () => ({}), false);
        const models = createHostQuery('models.list', () => ({}), false);
        return <div data-counts={`${Boolean(page.data())}:${Boolean(flows.data())}:${Boolean(models.data())}`} />;
      },
      {
        handlers: {
          'conversations.page': () => {
            counts['conversations.page'] = (counts['conversations.page'] ?? 0) + 1;
            return { items: [], hasMore: false };
          },
          'flows.list': () => {
            counts['flows.list'] = (counts['flows.list'] ?? 0) + 1;
            return [];
          },
          'models.list': () => {
            counts['models.list'] = (counts['models.list'] ?? 0) + 1;
            return { connections: [], models: [], routes: [] };
          },
        },
      },
    );

    await flushUi(4);
    expect(counts['conversations.page']).toBe(1);
    expect(counts['flows.list']).toBe(1);
    expect(counts['models.list']).toBe(1);

    // Scoped refresh must only re-query `conversations.page`, skipping `flows.list` and `models.list`.
    refreshHostScopes(['messages', 'bot_sessions', 'runs']);
    await flushUi(4);
    expect(counts['conversations.page']).toBe(2);
    expect(counts['flows.list']).toBe(1);
    expect(counts['models.list']).toBe(1);

    // Unscoped refresh preserves backward-compatible full refresh.
    refreshHostViews();
    await flushUi(4);
    expect(counts['conversations.page']).toBe(3);
    expect(counts['flows.list']).toBe(2);
    expect(counts['models.list']).toBe(2);
  });

  it('BotPage renders optimistic user message immediately before conversations.send resolves, reconciles cleanly, and rolls back on failure', async () => {
    const send1 = createDeferred<{ sessionId: string; messageId: string; runId: string }>();
    const send2 = createDeferred<{ sessionId: string; messageId: string; runId: string }>();
    let sendCall = 0;
    let flowsFetchCount = 0;
    const serverMessages: Array<{
      id: string;
      seq: number;
      role: 'user' | 'assistant';
      text: string;
      runId?: string;
      createdAt: number;
    }> = [{ id: 'msg-0', seq: 1, role: 'assistant', text: 'Ready to help', createdAt: 1_000 }];

    view = renderWithProviders(
      () => {
        // Mount an unrelated sidebar-style query to verify send uses scoped refresh.
        createHostQuery('flows.list', () => ({}), false);
        return (
          <BotPage
            bot={sampleBot}
            sessionId="sess-1"
            panel={{ open: false, overlay: false, toggle: () => {}, width: 320, setWidth: () => {} }}
          />
        );
      },
      {
        handlers: {
          'flows.list': () => {
            flowsFetchCount += 1;
            return [];
          },
          'conversations.list': () => [
            {
              id: 'sess-1',
              version: 1,
              botId: sampleBot.id,
              title: 'Chat',
              purpose: 'chat',
              archived: false,
              updatedAt: 1_000,
            },
          ],
          'conversations.page': () => ({ items: [...serverMessages], hasMore: false }),
          'runs.list': () => [],
          'botTasks.list': () => [],
          'models.list': () => ({
            connections: [{ id: 'c1', name: 'Demo', provider: 'openai', enabled: true }],
            models: [],
            routes: [],
          }),
          'bots.list': () => [sampleBot],
          'botGroups.list': () => [],
          'attention.list': () => [],
          'turnChanges.list': () => [],
          'controlActions.list': () => [],
          'runs.steerCapability': () => ({ mode: 'unsupported' }),
          'skills.listForExecutor': () => ({ items: [] }),
          'dictation.getState': () => ({ config: { enabled: false } }),
          'conversations.context': () => ({ usedTokens: 0, maxTokens: 128000 }),
          'conversations.markRead': () => ({ ok: true }),
          'terminals.listBackground': () => [],
          'conversations.send': () => {
            sendCall += 1;
            return sendCall === 1 ? send1.promise : send2.promise;
          },
        },
      },
    );

    await flushUi(6);
    const baselineFlows = flowsFetchCount;

    const editor = view.container.querySelector('[role="textbox"]') as HTMLElement;
    expect(editor).toBeTruthy();
    editor.textContent = 'Instant optimistic hello';
    editor.dispatchEvent(
      new InputEvent('input', { bubbles: true, inputType: 'insertText', data: 'Instant optimistic hello' }),
    );
    await flushUi(2);

    const form = view.container.querySelector('form.composer') as HTMLFormElement;
    expect(form).toBeTruthy();
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushUi(2);

    // 1. Before `conversations.send` resolves, the user bubble is ALREADY visible and composer is cleared.
    expect(sendCall).toBe(1);
    const optimisticBubbles = [...view.container.querySelectorAll('.message-user-row')];
    expect(optimisticBubbles.length).toBe(1);
    expect(optimisticBubbles[0]?.textContent).toContain('Instant optimistic hello');
    expect(editor.textContent?.trim() ?? '').toBe('');

    // 2. Resolve RPC and push authoritative server message -> deduplicated to exactly 1 bubble, zero `flows.list` storm.
    serverMessages.push({
      id: 'msg-server-1',
      seq: 2,
      role: 'user',
      text: 'Instant optimistic hello',
      runId: 'run-server-1',
      createdAt: Date.now(),
    });
    send1.resolve({ sessionId: 'sess-1', messageId: 'msg-server-1', runId: 'run-server-1' });
    await flushUi(6);

    const reconciledBubbles = [...view.container.querySelectorAll('.message-user-row')];
    expect(reconciledBubbles.length).toBe(1);
    expect(reconciledBubbles[0]?.getAttribute('data-message-id')).toBe('msg-server-1');
    expect(flowsFetchCount).toBe(baselineFlows);

    // 3. Second send that fails -> optimistic bubble appears immediately, then removes and restores draft on error.
    editor.textContent = 'Message that fails';
    editor.dispatchEvent(
      new InputEvent('input', { bubbles: true, inputType: 'insertText', data: 'Message that fails' }),
    );
    await flushUi(2);
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushUi(2);

    expect(view.container.querySelectorAll('.message-user-row').length).toBe(2);
    send2.reject(new Error('HOST_OFFLINE'));
    await flushUi(6);

    expect(view.container.querySelectorAll('.message-user-row').length).toBe(1);
    expect(editor.textContent).toContain('Message that fails');
  });

  it('GroupChatPage renders optimistic user message before groupChats.send resolves and rolls back on failure', async () => {
    const send1 = createDeferred<{ groupSessionId: string; messageId: string; runIds: string[] }>();
    const send2 = createDeferred<{ groupSessionId: string; messageId: string; runIds: string[] }>();
    let sendCall = 0;
    const serverMessages: Array<{
      id: string;
      groupChatId: string;
      groupSessionId: string;
      seq: number;
      sender: { kind: 'user' | 'bot'; displayName: string; botId?: string };
      text: string;
      createdAt: number;
    }> = [];

    view = renderWithProviders(
      () => (
        <GroupChatPage
          groupChat={sampleGroup}
          sessionId="gs-1"
          allBots={[sampleBot]}
          botGroups={[]}
          canManage={true}
          panel={{ open: false, overlay: false, toggle: () => {}, width: 320, setWidth: () => {} }}
        />
      ),
      {
        handlers: {
          'groupChats.sessions.list': () => [
            { id: 'gs-1', version: 1, groupChatId: sampleGroup.id, title: 'Main', archived: false, updatedAt: 1_000 },
          ],
          'groupChats.messages.page': () => ({ items: [...serverMessages], hasMore: false }),
          'runs.list': () => [],
          'attention.list': () => [],
          'groupChats.sessions.markRead': () => ({ ok: true }),
          'groupChats.send': () => {
            sendCall += 1;
            return sendCall === 1 ? send1.promise : send2.promise;
          },
        },
      },
    );

    await flushUi(6);
    const editor = view.container.querySelector('[role="textbox"]') as HTMLElement;
    expect(editor).toBeTruthy();
    editor.textContent = 'Hello group optimistically';
    editor.dispatchEvent(
      new InputEvent('input', { bubbles: true, inputType: 'insertText', data: 'Hello group optimistically' }),
    );
    await flushUi(2);

    editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await flushUi(2);

    // Appears immediately before `groupChats.send` settles.
    expect(sendCall).toBe(1);
    expect(view.container.querySelectorAll('.message-user-row').length).toBe(1);
    expect(view.container.querySelector('.message-user-row')?.textContent).toContain('Hello group optimistically');

    // Authoritative server message reconciles with zero duplicates.
    serverMessages.push({
      id: 'gmsg-server-1',
      groupChatId: sampleGroup.id,
      groupSessionId: 'gs-1',
      seq: 1,
      sender: { kind: 'user', displayName: 'You' },
      text: 'Hello group optimistically',
      createdAt: Date.now(),
    });
    send1.resolve({ groupSessionId: 'gs-1', messageId: 'gmsg-server-1', runIds: [] });
    await flushUi(6);
    expect(view.container.querySelectorAll('.message-user-row').length).toBe(1);
    expect(view.container.querySelector('.message-user-row')?.getAttribute('data-message-id')).toBe('gmsg-server-1');

    // Second failed group send removes optimistic bubble and restores draft.
    editor.textContent = 'Group send fail draft';
    editor.dispatchEvent(
      new InputEvent('input', { bubbles: true, inputType: 'insertText', data: 'Group send fail draft' }),
    );
    await flushUi(2);
    editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await flushUi(2);
    expect(view.container.querySelectorAll('.message-user-row').length).toBe(2);

    send2.reject(new Error('HOST_OFFLINE'));
    await flushUi(6);
    expect(view.container.querySelectorAll('.message-user-row').length).toBe(1);
    expect(editor.textContent).toContain('Group send fail draft');
  });
});
