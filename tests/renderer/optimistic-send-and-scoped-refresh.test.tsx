import { createSignal, Show } from 'solid-js';
import { afterEach, describe, expect, it } from 'vitest';
import { createHostQuery, refreshHostScopes, refreshHostViews } from '../../src/renderer/app/host';
import { clearAllQueryCache } from '../../src/renderer/app/query-cache';
import { BotPage } from '../../src/renderer/features/bots/BotPage';
import { GroupChatPage } from '../../src/renderer/features/groups/GroupChatPage';
import { OverlayMiniDock } from '../../src/renderer/features/overlay/OverlayMiniDock';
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

describe('Desktop scoped refreshHostScopes and optimistic message delivery', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
    clearAllQueryCache();
  });

  it('refreshHostScopes(scopes) only refreshes queries matching those scopes while unscoped refreshes all', async () => {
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

  it('serializes rapid back-to-back sends in a brand-new session onto one sessionId and never hijacks route after unmount', async () => {
    const send1 = createDeferred<{ sessionId: string; messageId: string; runId: string }>();
    const send2 = createDeferred<{ sessionId: string; messageId: string; runId: string }>();
    const sentPayloads: Array<Record<string, unknown>> = [];
    const [mounted, setMounted] = createSignal(true);

    view = renderWithProviders(
      () => (
        <Show when={mounted()}>
          <BotPage
            bot={sampleBot}
            panel={{ open: false, overlay: false, toggle: () => {}, width: 320, setWidth: () => {} }}
          />
        </Show>
      ),
      {
        handlers: {
          'conversations.list': () => [],
          'conversations.page': () => ({ items: [], hasMore: false }),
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
          'conversations.send': (input) => {
            sentPayloads.push(input as Record<string, unknown>);
            return sentPayloads.length === 1 ? send1.promise : send2.promise;
          },
        },
      },
    );

    await flushUi(6);
    const editor = view.container.querySelector('[role="textbox"]') as HTMLElement;
    const form = view.container.querySelector('form.composer') as HTMLFormElement;

    // Fire two rapid messages while no session exists yet.
    editor.textContent = 'First new-session message';
    editor.dispatchEvent(
      new InputEvent('input', { bubbles: true, inputType: 'insertText', data: 'First new-session message' }),
    );
    await flushUi(2);
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushUi(2);

    editor.textContent = 'Second rapid message';
    editor.dispatchEvent(
      new InputEvent('input', { bubbles: true, inputType: 'insertText', data: 'Second rapid message' }),
    );
    await flushUi(2);
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushUi(2);

    // Both optimistic bubbles appear immediately, while only the 1st RPC has gone out awaiting session creation.
    expect(view.container.querySelectorAll('.message-user-row').length).toBe(2);
    expect(sentPayloads.length).toBe(1);
    expect(sentPayloads[0]?.sessionId).toBeUndefined();

    // Navigate away & unmount BotPage (keeping app bridge active) before RPC 1 settles -> route must NOT be hijacked!
    window.location.hash = '#/bots/bot-other/sess-other';
    setMounted(false);
    await flushUi(2);

    send1.resolve({ sessionId: 'sess-created-1', messageId: 'msg-1', runId: 'run-1' });
    await flushUi(6);

    // 2nd send reused `sess-created-1` instead of creating a duplicate session, and route stayed untouched.
    expect(sentPayloads.length).toBe(2);
    expect(sentPayloads[1]?.sessionId).toBe('sess-created-1');
    expect(window.location.hash).toBe('#/bots/bot-other/sess-other');
    send2.resolve({ sessionId: 'sess-created-1', messageId: 'msg-2', runId: 'run-2' });
    await flushUi(4);
    expect(window.location.hash).toBe('#/bots/bot-other/sess-other');
  });

  it('does not pollute a newly typed draft with collapsed paste chips when an earlier send fails', async () => {
    const send1 = createDeferred<{ sessionId: string; messageId: string; runId: string }>();
    view = renderWithProviders(
      () => (
        <BotPage
          bot={sampleBot}
          sessionId="sess-1"
          panel={{ open: false, overlay: false, toggle: () => {}, width: 320, setWidth: () => {} }}
        />
      ),
      {
        handlers: {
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
          'conversations.page': () => ({ items: [], hasMore: false }),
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
          'conversations.send': () => send1.promise,
        },
      },
    );

    await flushUi(6);
    const editor = view.container.querySelector('[role="textbox"]') as HTMLElement;
    const form = view.container.querySelector('form.composer') as HTMLFormElement;

    // Paste >4,000 chars to create a collapsed paste chip, then submit message #1.
    const longPaste = `${'line of pasted content\n'.repeat(200)}END`;
    const pasteEvent = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(pasteEvent, 'clipboardData', {
      value: {
        files: [],
        items: [],
        getData: (type: string) => (type === 'text/plain' ? longPaste : ''),
      },
    });
    editor.dispatchEvent(pasteEvent);
    await flushUi(2);
    expect(view.container.querySelectorAll('.staged-chip-main').length).toBeGreaterThan(0);

    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushUi(2);
    expect(view.container.querySelectorAll('.staged-chip-main').length).toBe(0);

    // User immediately starts typing an unrelated message #2 while message #1 is still in flight.
    editor.textContent = 'Completely unrelated message 2';
    editor.dispatchEvent(
      new InputEvent('input', { bubbles: true, inputType: 'insertText', data: 'Completely unrelated message 2' }),
    );
    await flushUi(2);

    // Message #1 fails -> MUST NOT inject old paste chip into message #2!
    send1.reject(new Error('NETWORK_TIMEOUT'));
    await flushUi(6);
    expect(editor.textContent).toBe('Completely unrelated message 2');
    expect(view.container.querySelectorAll('.staged-chip-main').length).toBe(0);
  });

  it('OverlayMiniDock preserves optimistic user bubble across conversations.create bot_sessions broadcasts', async () => {
    const createDeferredRpc = createDeferred<{ id: string }>();
    const sendDeferredRpc = createDeferred<{ sessionId: string; messageId: string; runId: string }>();
    let createdSession = false;
    const serverMessages: Array<{ id: string; role: string; text: string; createdAt: number }> = [];

    view = renderWithProviders(
      () => (
        <OverlayMiniDock
          state={{
            statusIslandEnabled: true,
            islandPinned: false,
            islandExpanded: false,
            miniDockOpen: true,
            activeHostId: 'local',
            activeHostName: 'This Mac',
            activeRunCount: 0,
            actionableCount: 0,
            activeRunSummaries: [],
            actionableItems: [],
            updatedAt: 1_000,
          }}
        />
      ),
      {
        handlers: {
          'bots.list': () => [{ id: 'bot-mini-1', name: 'Harbor', archived: false }],
          'conversations.list': () => (createdSession ? [{ id: 'sess-mini-1', title: 'New', updatedAt: 2_000 }] : []),
          'conversations.page': () => ({ items: [...serverMessages], hasMore: false }),
          'runs.list': () => [],
          'conversations.create': () => createDeferredRpc.promise,
          'conversations.send': () => sendDeferredRpc.promise,
        },
      },
    );

    await flushUi(6);
    const textarea = view.container.querySelector('textarea') as HTMLTextAreaElement;
    expect(textarea).toBeTruthy();
    textarea.value = 'Mini dock optimistic hello';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi(2);
    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await flushUi(2);

    // Optimistic bubble appears immediately.
    expect(view.container.textContent).toContain('Mini dock optimistic hello');

    // `conversations.create` resolves and Host immediately broadcasts `bot_sessions` while `conversations.send` is still in flight.
    createdSession = true;
    createDeferredRpc.resolve({ id: 'sess-mini-1' });
    await flushUi(2);
    view.bridge.emit({ scopes: ['bot_sessions'] });
    await flushUi(6);

    // Optimistic bubble MUST survive the empty `conversations.page` reload!
    expect(view.container.textContent).toContain('Mini dock optimistic hello');

    // Once `conversations.send` resolves with the authoritative message, it reconciles cleanly without duplicates.
    serverMessages.push({
      id: 'msg-mini-1',
      role: 'user',
      text: 'Mini dock optimistic hello',
      createdAt: Date.now(),
    });
    sendDeferredRpc.resolve({ sessionId: 'sess-mini-1', messageId: 'msg-mini-1', runId: 'run-mini-1' });
    await flushUi(6);
    const matches = view.container.textContent?.match(/Mini dock optimistic hello/g) ?? [];
    expect(matches.length).toBe(1);
  });

  it('BotPage projects follow-up sent while streaming into ComposerQueueCollar on frame 0 instead of inserting above active reply', async () => {
    const queuedSend = createDeferred<{ sessionId: string; messageId: string; runId: string; queued: boolean }>();
    const serverMessages = [
      { id: 'msg-u1', seq: 1, role: 'user' as const, text: 'First prompt', runId: 'run-1', createdAt: 1_000 },
    ];
    const serverRuns: Array<Record<string, unknown>> = [
      {
        id: 'run-1',
        status: 'running',
        text: 'Streaming answer to first prompt...',
        lastSeq: 3,
        createdAt: 1_050,
        startedAt: 1_060,
        request: {
          requestId: 'conversation:bot-relay-1:req-1',
          trigger: 'bot_message',
          executor: { kind: 'bot', id: sampleBot.id },
          target: { sessionId: 'sess-q' },
          input: { text: 'First prompt', messageId: 'msg-u1' },
        },
      },
    ];

    view = renderWithProviders(
      () => (
        <BotPage
          bot={sampleBot}
          sessionId="sess-q"
          panel={{ open: false, overlay: false, toggle: () => {}, width: 320, setWidth: () => {} }}
        />
      ),
      {
        handlers: {
          'conversations.list': () => [
            {
              id: 'sess-q',
              version: 1,
              botId: sampleBot.id,
              title: 'Queue test',
              purpose: 'chat',
              archived: false,
              updatedAt: 1_000,
            },
          ],
          'conversations.page': () => ({ items: [...serverMessages], hasMore: false }),
          'runs.list': () => [...serverRuns],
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
          'runs.steerCapability': () => ({ mode: 'queue-only' }),
          'skills.listForExecutor': () => ({ items: [] }),
          'dictation.getState': () => ({ config: { enabled: false } }),
          'conversations.context': () => ({ usedTokens: 0, maxTokens: 128000 }),
          'conversations.markRead': () => ({ ok: true }),
          'terminals.listBackground': () => [],
          'conversations.send': () => queuedSend.promise,
        },
      },
    );

    await flushUi(6);
    const editor = view.container.querySelector('[role="textbox"]') as HTMLElement;
    expect(editor).toBeTruthy();

    // Send a follow-up message while run-1 is actively streaming.
    editor.textContent = 'Queued follow-up text';
    editor.dispatchEvent(
      new InputEvent('input', { bubbles: true, inputType: 'insertText', data: 'Queued follow-up text' }),
    );
    await flushUi(2);
    const form = view.container.querySelector('form.composer') as HTMLFormElement;
    expect(form).toBeTruthy();
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushUi(2);

    // Frame 0: follow-up MUST appear in ComposerQueueCollar and NEVER inside the transcript above the streaming reply!
    const transcriptEl = view.container.querySelector('.transcript');
    const queueStripEl = view.container.querySelector('.queue-strip');
    expect(queueStripEl?.textContent).toContain('Queued follow-up text');
    expect(transcriptEl?.textContent).toContain('Streaming answer to first prompt...');
    expect(transcriptEl?.textContent).not.toContain('Queued follow-up text');

    // Resolve RPC with `{ queued: true }` and authoritative queued run in runs.list.
    serverRuns.push({
      id: 'run-2',
      status: 'queued',
      text: '',
      lastSeq: 1,
      createdAt: 1_200,
      request: {
        requestId: 'conversation:bot-relay-1:req-2',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: sampleBot.id },
        target: { sessionId: 'sess-q' },
        input: { text: 'Queued follow-up text', messageId: 'msg-u2', deferredUserMessage: true },
      },
    });
    queuedSend.resolve({ sessionId: 'sess-q', messageId: 'msg-u2', runId: 'run-2', queued: true });
    await flushUi(6);

    expect(view.container.querySelector('.queue-strip')?.textContent).toContain('Queued follow-up text');
    expect(view.container.querySelector('.transcript')?.textContent).not.toContain('Queued follow-up text');
  });

  it('BotPage keeps optimistic queued stub out of activeRun when R1 settles mid-RTT, rolls back failed queued sends, and keeps direct ask_user replies inline', async () => {
    const queuedSend1 = createDeferred<{ sessionId: string; messageId: string; runId: string; queued?: boolean }>();
    const queuedSend2 = createDeferred<{ sessionId: string; messageId: string; runId: string; queued?: boolean }>();
    const askReplySend = createDeferred<{
      sessionId: string;
      messageId: string;
      runId: string;
      resolvedAttentionId: string;
    }>();
    let sendCount = 0;

    const serverMessages: Array<Record<string, unknown>> = [
      { id: 'msg-u1', seq: 1, role: 'user', text: 'Turn 1', runId: 'run-1', createdAt: 1_000 },
    ];
    const serverRuns: Array<Record<string, unknown>> = [
      {
        id: 'run-1',
        status: 'running',
        text: 'Streaming turn 1...',
        lastSeq: 2,
        createdAt: 1_050,
        startedAt: 1_060,
        request: {
          requestId: 'conversation:bot-relay-1:req-1',
          trigger: 'bot_message',
          executor: { kind: 'bot', id: sampleBot.id },
          target: { sessionId: 'sess-race' },
          input: { text: 'Turn 1', messageId: 'msg-u1' },
        },
      },
    ];
    const serverAttentions: Array<Record<string, unknown>> = [];

    view = renderWithProviders(
      () => (
        <BotPage
          bot={sampleBot}
          sessionId="sess-race"
          panel={{ open: false, overlay: false, toggle: () => {}, width: 320, setWidth: () => {} }}
        />
      ),
      {
        handlers: {
          'conversations.list': () => [
            {
              id: 'sess-race',
              version: 1,
              botId: sampleBot.id,
              title: 'Race test',
              purpose: 'chat',
              archived: false,
              updatedAt: 1_000,
            },
          ],
          'conversations.page': () => ({ items: [...serverMessages], hasMore: false }),
          'runs.list': () => [...serverRuns],
          'botTasks.list': () => [],
          'models.list': () => ({
            connections: [{ id: 'c1', name: 'Demo', provider: 'openai', enabled: true }],
            models: [],
            routes: [],
          }),
          'bots.list': () => [sampleBot],
          'botGroups.list': () => [],
          'attention.list': () => [...serverAttentions],
          'turnChanges.list': () => [],
          'controlActions.list': () => [],
          'runs.steerCapability': () => ({ mode: 'queue-only' }),
          'skills.listForExecutor': () => ({ items: [] }),
          'dictation.getState': () => ({ config: { enabled: false } }),
          'conversations.context': () => ({ usedTokens: 0, maxTokens: 128000 }),
          'conversations.markRead': () => ({ ok: true }),
          'terminals.listBackground': () => [],
          'conversations.send': () => {
            sendCount += 1;
            if (sendCount === 1) return queuedSend1.promise;
            if (sendCount === 2) return queuedSend2.promise;
            return askReplySend.promise;
          },
        },
      },
    );

    await flushUi(6);
    const editor = view.container.querySelector('[role="textbox"]') as HTMLElement;
    const form = view.container.querySelector('form.composer') as HTMLFormElement;

    // 1) Send U2 while R1 is running -> lands in ComposerQueueCollar.
    editor.textContent = 'Follow-up during race';
    editor.dispatchEvent(
      new InputEvent('input', { bubbles: true, inputType: 'insertText', data: 'Follow-up during race' }),
    );
    await flushUi(2);
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushUi(2);
    expect(view.container.querySelector('.queue-strip')?.textContent).toContain('Follow-up during race');

    // R1 settles mid-RTT BEFORE U2's RPC returns -> optimistic stub must NOT become activeRun (no ghost empty assistant bubble).
    serverRuns[0] = { ...serverRuns[0], status: 'completed', text: 'Final answer 1', endedAt: 1_150 };
    serverMessages.push({
      id: 'msg-a1',
      seq: 2,
      role: 'assistant',
      text: 'Final answer 1',
      runId: 'run-1',
      userMessageId: 'msg-u1',
      createdAt: 1_150,
    });
    refreshHostScopes(['runs', 'messages']);
    await flushUi(8);
    expect(view.container.querySelectorAll('[data-message-id^="run:optimistic:"]').length).toBe(0);
    expect(view.container.querySelector('.queue-strip')?.textContent).toContain('Follow-up during race');

    // Now U2's RPC fails -> queue stub disappears and draft is restored.
    queuedSend1.reject(new Error('HOST_OFFLINE'));
    await flushUi(6);
    expect(view.container.querySelector('.queue-strip')).toBeFalsy();
    expect(editor.textContent).toContain('Follow-up during race');

    // 2) Start R2 with a pending ask_user attention -> direct reply goes into transcript immediately (not queue strip).
    serverRuns.push({
      id: 'run-2',
      status: 'waiting_input',
      text: 'Which environment?',
      lastSeq: 2,
      createdAt: 1_200,
      startedAt: 1_210,
      request: {
        requestId: 'conversation:bot-relay-1:req-2',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: sampleBot.id },
        target: { sessionId: 'sess-race' },
        input: { text: 'Deploy please', messageId: 'msg-u2' },
      },
    });
    serverMessages.push({
      id: 'msg-u2',
      seq: 3,
      role: 'user',
      text: 'Deploy please',
      runId: 'run-2',
      createdAt: 1_200,
    });
    serverAttentions.push({
      id: 'att-ask-1',
      version: 1,
      kind: 'input',
      status: 'pending',
      runId: 'run-2',
      botId: sampleBot.id,
      sessionId: 'sess-race',
      title: 'Choose environment',
      details: { type: 'ask_user', question: 'Which environment?' },
      createdAt: 1_220,
    });
    refreshHostScopes(['runs', 'messages', 'attention_requests']);
    await flushUi(8);

    editor.textContent = 'Staging please';
    editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: 'Staging please' }));
    await flushUi(2);
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushUi(2);

    // Direct ask_user reply stays inline in transcript (never pushed into queue-strip) and ahead of run-2's active stream.
    expect(view.container.querySelector('.queue-strip')).toBeFalsy();
    const transcriptText = view.container.querySelector('.transcript')?.textContent ?? '';
    expect(transcriptText).toContain('Staging please');
    expect(transcriptText.indexOf('Staging please')).toBeLessThan(transcriptText.indexOf('Which environment?'));

    // Resolve cleanly (queuedSend2 is the 2nd send call here).
    queuedSend2.resolve({ sessionId: 'sess-race', messageId: 'msg-ans-1', runId: 'run-2' });
    await flushUi(4);
    expect(askReplySend).toBeDefined();
  });

  it('OverlayMiniDock clears optimistic bubble immediately and shows queued notice when conversations.send returns queued: true', async () => {
    const queuedRpc = createDeferred<{ sessionId: string; messageId: string; runId: string; queued: boolean }>();
    view = renderWithProviders(
      () => (
        <OverlayMiniDock
          state={{
            statusIslandEnabled: true,
            islandPinned: false,
            islandExpanded: false,
            miniDockOpen: true,
            activeHostId: 'local',
            activeHostName: 'This Mac',
            activeRunCount: 0,
            actionableCount: 0,
            activeRunSummaries: [],
            actionableItems: [],
            updatedAt: 1_000,
          }}
        />
      ),
      {
        handlers: {
          'bots.list': () => [sampleBot],
          'conversations.list': () => [{ id: 'sess-mini-q', title: 'Mini Queue', updatedAt: 100 }],
          'conversations.page': () => ({
            items: [{ id: 'm1', role: 'user', text: 'Existing turn', createdAt: 100 }],
            hasMore: false,
          }),
          'runs.list': () => [],
          'conversations.send': () => queuedRpc.promise,
        },
      },
    );

    await flushUi(6);
    const textarea = view.container.querySelector('textarea') as HTMLTextAreaElement;
    textarea.value = 'Mini queued follow-up';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi(2);
    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await flushUi(2);
    expect(view.container.textContent).toContain('Mini queued follow-up');

    queuedRpc.resolve({ sessionId: 'sess-mini-q', messageId: 'm2', runId: 'r2', queued: true });
    await flushUi(6);
    expect(view.container.textContent).not.toContain('Mini queued follow-up');
    expect(view.container.querySelector('.mini-dock-notice')).toBeTruthy();
  });
});
