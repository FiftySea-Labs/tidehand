import { createSignal } from 'solid-js';
import { afterEach, describe, expect, it } from 'vitest';
import { BotComposer } from '../../src/renderer/features/bots/BotComposer';
import type { Bot } from '../../src/renderer/features/bots/live-types';
import { GroupComposer } from '../../src/renderer/features/groups/GroupComposer';
import type { GroupChat } from '../../src/renderer/features/groups/live-types';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

function makeBot(overrides: Partial<Bot> = {}): Bot {
  return {
    id: 'bot-1',
    version: 1,
    name: 'Partner',
    role: 'General assistant',
    summary: 'Helpful assistant',
    archived: false,
    hasWorkspace: true,
    workspacePath: '/tmp/ws',
    updatedAt: 1,
    ...overrides,
  };
}

function makeGroupChat(): GroupChat {
  return {
    id: 'grp-1',
    version: 1,
    name: 'Release Room',
    memberBotIds: ['bot-1', 'bot-2'],
    leadBotId: 'bot-1',
    defaultResponder: 'lead',
    allowHandoff: true,
    archived: false,
    createdAt: 1,
    updatedAt: 1,
    lastActivityAt: 1,
  };
}

const baseHandlers = {
  'runs.steerCapability': () => ({ mode: 'queue' }),
  'bots.list': () => [makeBot(), makeBot({ id: 'bot-2', name: 'Reviewer' })],
  'skills.listForExecutor': () => ({
    workspaceSkills: [
      { id: 'ws:review', slug: 'review-code', name: 'Review Code', description: 'Review diff', active: true },
    ],
    globalSkills: [],
  }),
  'dictation.getState': () => ({ config: { enabled: false }, recording: false }),
  'composer.mentionCatalog': () => ({
    hasWorkspace: true,
    truncatedFiles: false,
    items: [
      { kind: 'file', id: 'src/app.ts', label: 'app.ts', relPath: 'src/app.ts' },
      { kind: 'bot', id: 'bot-2', label: 'Reviewer', subtitle: 'Code reviewer' },
    ],
  }),
  'conversations.contextUsage': () => ({
    usedTokens: 1200,
    contextWindow: 128000,
    percent: 1,
    segments: [],
  }),
};

describe('Composer clickable @ and / triggers on Desktop (1:1 BOT & Group Chat)', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
  });

  it('toggles @ mention palette idempotently and opens synthetic slash over non-empty draft without losing text', async () => {
    let togglePlanCalls = 0;
    const [draft, setDraft] = createSignal('Summarize the release diff');

    view = renderWithProviders(
      () => (
        <BotComposer
          bot={makeBot()}
          queuedRuns={[]}
          userHistory={[]}
          draft={draft()}
          setDraft={setDraft}
          stagedAttachments={[]}
          setStagedAttachments={() => {}}
          onClearReply={() => {}}
          onSend={() => {}}
          onStop={() => {}}
          onNewConversation={() => {}}
          onTogglePlanMode={() => {
            togglePlanCalls += 1;
          }}
          onPreviewAttachment={() => {}}
          inputRef={() => {}}
          pending={false}
        />
      ),
      { handlers: baseHandlers },
    );

    await flushUi(4);

    const mentionBtn = view.container.querySelector<HTMLButtonElement>('[data-testid="composer-mention-trigger"]');
    const slashBtn = view.container.querySelector<HTMLButtonElement>('[data-testid="composer-slash-trigger"]');
    expect(mentionBtn).toBeTruthy();
    expect(slashBtn).toBeTruthy();

    // 1. Clicking `/` over non-empty draft opens synthetic slash palette without clearing draft
    slashBtn!.click();
    await flushUi(3);
    expect(slashBtn!.getAttribute('aria-pressed')).toBe('true');
    expect(draft()).toBe('Summarize the release diff');
    expect(view.container.querySelector('.unified-palette')).toBeTruthy();
    expect(view.container.textContent).toContain('/plan');
    expect(view.container.textContent).toContain('/review-code');

    // 2. Picking `/plan` executes command while preserving the existing draft text
    const planRow = [...view.container.querySelectorAll<HTMLButtonElement>('.composer-palette-row')].find((el) =>
      el.textContent?.includes('/plan'),
    );
    expect(planRow).toBeTruthy();
    planRow!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    await flushUi(3);
    expect(togglePlanCalls).toBe(1);
    expect(draft()).toBe('Summarize the release diff');
    expect(view.container.querySelector('.unified-palette')).toBeNull();

    // 3. Clicking `@` inserts smart leading space + `@` and opens mention palette; clicking again reverts cleanly
    mentionBtn!.click();
    await flushUi(4);
    expect(draft()).toBe('Summarize the release diff @');
    expect(mentionBtn!.getAttribute('aria-pressed')).toBe('true');
    expect(view.container.querySelector('.unified-palette')).toBeTruthy();

    mentionBtn!.click();
    await flushUi(3);
    expect(draft()).toBe('Summarize the release diff');
    expect(mentionBtn!.getAttribute('aria-pressed')).toBe('false');
    expect(view.container.querySelector('.unified-palette')).toBeNull();
    // 4. `+` menu contains fallback `@` and `/` triggers that open the palettes cleanly
    const plusBtn = view.container.querySelector<HTMLButtonElement>('[data-testid="composer-plus-trigger"]');
    expect(plusBtn).toBeTruthy();
    plusBtn!.click();
    await flushUi(2);
    const plusSlash = view.container.querySelector<HTMLButtonElement>('[data-testid="composer-plus-slash"]');
    const plusMention = view.container.querySelector<HTMLButtonElement>('[data-testid="composer-plus-mention"]');
    expect(plusSlash).toBeTruthy();
    expect(plusMention).toBeTruthy();
    plusSlash!.click();
    await flushUi(3);
    expect(slashBtn!.getAttribute('aria-pressed')).toBe('true');
    expect(view.container.querySelector('.unified-palette')).toBeTruthy();
  });

  it('renders @ and / triggers inside GroupComposer and supports mode switching inside palette header', async () => {
    view = renderWithProviders(
      () => (
        <GroupComposer
          groupChat={makeGroupChat()}
          members={[makeBot(), makeBot({ id: 'bot-2', name: 'Reviewer' })]}
          activeRuns={[]}
          onClearReply={() => {}}
          onSend={() => {}}
          onCancelMemberRun={() => {}}
          onCancelRound={() => {}}
        />
      ),
      {
        handlers: {
          ...baseHandlers,
          'composer.mentionCatalog': () => ({
            hasWorkspace: true,
            truncatedFiles: false,
            items: [
              { kind: 'all', id: '__all__', label: 'all', subtitle: '2' },
              { kind: 'bot', id: 'bot-2', label: 'Reviewer', subtitle: 'Code reviewer', groupMember: true },
              { kind: 'file', id: 'src/app.ts', label: 'app.ts', relPath: 'src/app.ts' },
            ],
          }),
        },
      },
    );

    await flushUi(4);

    const mentionBtn = view.container.querySelector<HTMLButtonElement>(
      '[data-testid="group-composer-mention-trigger"]',
    );
    const slashBtn = view.container.querySelector<HTMLButtonElement>('[data-testid="group-composer-slash-trigger"]');
    expect(mentionBtn).toBeTruthy();
    expect(slashBtn).toBeTruthy();

    mentionBtn!.click();
    await flushUi(4);
    expect(mentionBtn!.getAttribute('aria-pressed')).toBe('true');
    expect(view.container.textContent).toContain('Reviewer');
    expect(view.container.textContent).toContain('all');

    // Mode switch button in palette header toggles cleanly to slash mode
    const switchButtons = view.container.querySelectorAll<HTMLButtonElement>('.palette-mode-btn');
    expect(switchButtons.length).toBe(2);
    switchButtons[1]!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    await flushUi(3);
    expect(slashBtn!.getAttribute('aria-pressed')).toBe('true');
    expect(view.container.textContent).toContain('/new');

    // Document-level Escape ignores IME composition and closes synthetic slash cleanly when not composing
    const imeEsc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    Object.defineProperty(imeEsc, 'isComposing', { value: true });
    document.dispatchEvent(imeEsc);
    await flushUi(2);
    expect(view.container.querySelector('.unified-palette')).toBeTruthy();
  });

  it('preserves inline @ mention chips on synthetic /to-flow and closes synthetic slash on send', async () => {
    const sentPayloads: Array<{ text: string; refs?: unknown[] }> = [];
    const [draft, setDraft] = createSignal('Review');

    view = renderWithProviders(
      () => (
        <BotComposer
          bot={makeBot()}
          queuedRuns={[]}
          userHistory={[]}
          draft={draft()}
          setDraft={setDraft}
          stagedAttachments={[]}
          setStagedAttachments={() => {}}
          onClearReply={() => {}}
          onSend={(text, _atts, refs) => {
            sentPayloads.push({ text, refs });
          }}
          onStop={() => {}}
          onNewConversation={() => {}}
          onPreviewAttachment={() => {}}
          inputRef={() => {}}
          pending={false}
        />
      ),
      { handlers: baseHandlers },
    );

    await flushUi(4);

    // Insert inline `@app.ts` mention via clickable `@` button
    const mentionBtn = view.container.querySelector<HTMLButtonElement>('[data-testid="composer-mention-trigger"]');
    const slashBtn = view.container.querySelector<HTMLButtonElement>('[data-testid="composer-slash-trigger"]');
    mentionBtn!.click();
    await flushUi(4);

    const fileRow = [...view.container.querySelectorAll<HTMLButtonElement>('.composer-palette-row')].find((el) =>
      el.textContent?.includes('app.ts'),
    );
    expect(fileRow).toBeTruthy();
    fileRow!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    await flushUi(3);

    // Open synthetic slash and pick `/to-flow` — inline wire token & contextRefs must be preserved
    slashBtn!.click();
    await flushUi(3);
    const toFlowRow = [...view.container.querySelectorAll<HTMLButtonElement>('.composer-palette-row')].find((el) =>
      el.textContent?.includes('/to-flow'),
    );
    expect(toFlowRow).toBeTruthy();
    toFlowRow!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    await flushUi(3);

    expect(sentPayloads.length).toBe(1);
    expect(sentPayloads[0]!.text).toContain('@[app.ts](file:src/app.ts)');
    expect(sentPayloads[0]!.refs?.length).toBeGreaterThan(0);
    expect(draft()).toBe('');
    expect(view.container.querySelector('.unified-palette')).toBeNull();
  });
});
