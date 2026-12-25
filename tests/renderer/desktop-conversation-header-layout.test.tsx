import { afterEach, describe, expect, it } from 'vitest';
import { clearAllQueryCache } from '../../src/renderer/app/query-cache';
import { BotPage } from '../../src/renderer/features/bots/BotPage';
import type { Bot } from '../../src/renderer/features/bots/live-types';
import { GroupChatPage } from '../../src/renderer/features/groups/GroupChatPage';
import type { GroupChat } from '../../src/renderer/features/groups/live-types';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

const sampleBot: Bot = {
  id: 'bot-header-1',
  version: 1,
  name: 'Harbor',
  role: 'Assistant',
  archived: false,
  updatedAt: 1_000,
};

const sampleGroup: GroupChat = {
  id: 'gc-header-1',
  version: 1,
  name: 'Relay Crew',
  memberBotIds: ['bot-header-1'],
  leadBotId: 'bot-header-1',
  defaultResponder: 'lead',
  allowHandoff: false,
  archived: false,
  createdAt: 1_000,
  updatedAt: 1_000,
  lastActivityAt: 1_000,
};

describe('Desktop conversation top header layout (no exposed New conversation button)', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
    clearAllQueryCache();
  });

  it('BotPage renders only the centered SessionPopover pill in headerCenter while keeping New inside the popover', async () => {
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
          'bots.list': () => [sampleBot],
          'botGroups.list': () => [],
          'conversations.list': () => [
            {
              id: 'sess-1',
              version: 1,
              botId: sampleBot.id,
              title: 'Alpha chat',
              purpose: 'chat',
              archived: false,
              updatedAt: 1_000,
            },
          ],
          'conversations.page': () => ({ items: [], hasMore: false }),
          'runs.list': () => [],
          'attention.list': () => [],
          'models.list': () => ({ connections: [], models: [], routes: [] }),
        },
      },
    );

    await flushUi(6);

    const header = view.container.querySelector('.entity-header');
    expect(header).toBeTruthy();
    const titlePill = header?.querySelector('.session-title-pill') as HTMLButtonElement | null;
    expect(titlePill).toBeTruthy();
    expect(header?.querySelector('[data-testid="bot-header-new-conversation"]')).toBeNull();
    expect(header?.querySelector('.session-quick-new-btn')).toBeNull();
    expect(header?.querySelector('.header-session-cluster')).toBeNull();

    // Clicking the centered title pill still exposes the built-in New button inside the popover.
    titlePill?.click();
    await flushUi(3);
    const popoverNewBtn = document.body.querySelector('.session-popover .session-new-btn') as HTMLButtonElement | null;
    expect(popoverNewBtn).toBeTruthy();
    expect(popoverNewBtn?.disabled).toBe(false);
  });

  it('GroupChatPage renders only the centered GroupSessionPopover pill in headerCenter while keeping New inside the popover', async () => {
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
            {
              id: 'gs-1',
              version: 1,
              groupChatId: sampleGroup.id,
              title: 'Main thread',
              archived: false,
              updatedAt: 1_000,
            },
          ],
          'groupChats.messages.page': () => ({ items: [], hasMore: false }),
          'runs.list': () => [],
          'attention.list': () => [],
          'groupChats.sessions.markRead': () => ({ ok: true }),
        },
      },
    );

    await flushUi(6);

    const header = view.container.querySelector('.entity-header');
    expect(header).toBeTruthy();
    const titlePill = header?.querySelector('.session-title-pill') as HTMLButtonElement | null;
    expect(titlePill).toBeTruthy();
    expect(header?.querySelector('[data-testid="group-header-new-conversation"]')).toBeNull();
    expect(header?.querySelector('.session-quick-new-btn')).toBeNull();
    expect(header?.querySelector('.header-session-cluster')).toBeNull();

    // Clicking the centered title pill still exposes the built-in New button inside the popover.
    titlePill?.click();
    await flushUi(3);
    const popoverNewBtn = document.body.querySelector('.session-popover .session-new-btn') as HTMLButtonElement | null;
    expect(popoverNewBtn).toBeTruthy();
    expect(popoverNewBtn?.disabled).toBe(false);
  });
});
