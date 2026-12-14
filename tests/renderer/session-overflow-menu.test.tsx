import { afterEach, describe, expect, it } from 'vitest';
import { SessionPopover } from '../../src/renderer/features/bots/SessionPopover';
import type { Bot, Conversation } from '../../src/renderer/features/bots/live-types';
import { GroupSessionPopover } from '../../src/renderer/features/groups/GroupSessionPopover';
import type { GroupChat, GroupSession } from '../../src/renderer/features/groups/live-types';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

function makeBot(): Bot {
  return {
    id: 'bot-1',
    version: 1,
    name: 'Assistant',
    role: '',
    summary: '',
    model: 'gpt-5',
    archived: false,
    createdAt: 1,
    updatedAt: 1,
  } as unknown as Bot;
}

function makeConversation(overrides?: Partial<Conversation>): Conversation {
  return {
    id: 'sess-main',
    version: 1,
    botId: 'bot-1',
    title: 'main',
    archived: false,
    pinned: false,
    createdAt: Date.now() - 60_000,
    updatedAt: Date.now(),
    ...overrides,
  } as unknown as Conversation;
}

function makeGroupChat(): GroupChat {
  return {
    id: 'grp-1',
    version: 1,
    name: 'Research Squad',
    memberBotIds: ['bot-1', 'bot-2'],
    archived: false,
    createdAt: 1,
    updatedAt: 1,
  } as unknown as GroupChat;
}

function makeGroupSession(overrides?: Partial<GroupSession>): GroupSession {
  return {
    id: 'gs-1',
    version: 1,
    groupChatId: 'grp-1',
    title: 'main',
    archived: false,
    pinned: false,
    createdAt: Date.now() - 60_000,
    updatedAt: Date.now(),
    ...overrides,
  } as unknown as GroupSession;
}

function assertUniformSmMenuIcons(menu: HTMLElement, expectedMinCount: number) {
  const items = Array.from(menu.querySelectorAll<HTMLElement>('[role="menuitem"]'));
  expect(items.length).toBeGreaterThanOrEqual(expectedMinCount);
  for (const item of items) {
    const icon = item.querySelector<HTMLElement>(':scope > .icon');
    expect(icon, `Missing leading .icon in menu item "${item.textContent?.trim()}"`).not.toBeNull();
    expect(
      icon?.classList.contains('icon--sm'),
      `Expected icon--sm on menu item "${item.textContent?.trim()}", got "${icon?.className}"`,
    ).toBe(true);
    const svg = icon?.querySelector('svg');
    expect(svg, `Missing SVG in menu item "${item.textContent?.trim()}"`).not.toBeNull();
    expect(svg?.getAttribute('width')).toBe('14');
    expect(svg?.getAttribute('height')).toBe('14');
    expect(svg?.getAttribute('viewBox')).toBe('0 0 24 24');
  }
}

describe('Desktop session overflow menu icon alignment', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
  });

  it('renders every SessionPopover row overflow menu item with a uniform 16px sm icon slot and 14px SVG', async () => {
    const session = makeConversation();
    view = renderWithProviders(
      () => (
        <SessionPopover
          bot={makeBot()}
          sessions={[session]}
          selected={session.id}
          canSplit
          triggerVariant="titlePill"
          titleLabel="Assistant"
          sessionTitle="main"
          onSelect={() => {}}
          onOpenSplit={() => {}}
          onCompactSession={() => {}}
          onExport={() => {}}
          onPromoteToFlow={() => {}}
        />
      ),
      { language: 'zh-CN' },
    );
    await flushUi();

    const trigger = view.container.querySelector<HTMLButtonElement>('.session-title-pill');
    expect(trigger).not.toBeNull();
    trigger?.click();
    await flushUi();

    const moreBtn = document.querySelector<HTMLButtonElement>(
      '.session-row-actions .mini-icon-btn[aria-haspopup="menu"]',
    );
    expect(moreBtn).not.toBeNull();
    moreBtn?.click();
    await flushUi();

    const menu = document.querySelector<HTMLElement>('.session-row-more-menu');
    expect(menu).not.toBeNull();
    // Selected session hides Split: Pin, Rename, Compact, Export Markdown, Save as Flow, Archive, Delete = 7 items
    assertUniformSmMenuIcons(menu!, 7);
  });

  it('renders archived SessionPopover row overflow menu with uniform sm icons for restore and delete', async () => {
    const archivedSession = makeConversation({ id: 'sess-archived', title: 'archived-chat', archived: true });
    view = renderWithProviders(
      () => (
        <SessionPopover
          bot={makeBot()}
          sessions={[archivedSession]}
          selected={undefined}
          triggerVariant="titlePill"
          titleLabel="Assistant"
          sessionTitle="archived-chat"
          onSelect={() => {}}
          onExport={() => {}}
        />
      ),
      { language: 'zh-CN' },
    );
    await flushUi();

    const trigger = view.container.querySelector<HTMLButtonElement>('.session-title-pill');
    trigger?.click();
    await flushUi();

    // Switch to the Archived filter tab (4th tab).
    const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>('.session-filter-tab'));
    tabs[3]?.click();
    await flushUi();

    const moreBtn = document.querySelector<HTMLButtonElement>(
      '.session-row-actions .mini-icon-btn[aria-haspopup="menu"]',
    );
    expect(moreBtn).not.toBeNull();
    moreBtn?.click();
    await flushUi();

    const menu = document.querySelector<HTMLElement>('.session-row-more-menu');
    expect(menu).not.toBeNull();
    // Export Markdown, Restore, Delete = 3 items
    assertUniformSmMenuIcons(menu!, 3);
  });

  it('renders every GroupSessionPopover row overflow menu item with a uniform 16px sm icon slot and 14px SVG', async () => {
    const session = makeGroupSession();
    view = renderWithProviders(
      () => (
        <GroupSessionPopover
          groupChat={makeGroupChat()}
          sessions={[session]}
          selected={session.id}
          triggerVariant="titlePill"
          titleLabel="Research Squad"
          sessionTitle="main"
          onSelect={() => {}}
          onCreate={() => {}}
        />
      ),
      { language: 'zh-CN' },
    );
    await flushUi();

    const trigger = view.container.querySelector<HTMLButtonElement>('.session-title-pill');
    expect(trigger).not.toBeNull();
    trigger?.click();
    await flushUi();

    const moreBtn = document.querySelector<HTMLButtonElement>(
      '.session-row-actions .mini-icon-btn[aria-haspopup="menu"]',
    );
    expect(moreBtn).not.toBeNull();
    moreBtn?.click();
    await flushUi();

    const menu = document.querySelector<HTMLElement>('.session-row-more-menu');
    expect(menu).not.toBeNull();
    // Pin, Rename, Archive, Delete = 4 items
    assertUniformSmMenuIcons(menu!, 4);
  });
});
