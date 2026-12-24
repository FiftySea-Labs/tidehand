import { createSignal } from 'solid-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Run } from '../../src/shared/host';
import { clearAllQueryCache } from '../../src/renderer/app/query-cache';
import { BotPage } from '../../src/renderer/features/bots/BotPage';
import type { Bot } from '../../src/renderer/features/bots/live-types';
import { stashComposerHandoff } from '../../src/renderer/features/library/library-helpers';
import { MessageSteps } from '../../src/renderer/shared/execution/MessageSteps';
import { stageBotDraft } from '../../src/renderer/shared/execution/run-detail/run-detail-utils';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

function makeBot(id: string, name: string, workspacePath?: string): Bot {
  return {
    id,
    version: 1,
    name,
    role: 'Assistant',
    archived: false,
    ...(workspacePath ? { workspacePath, hasWorkspace: true } : {}),
  } as unknown as Bot;
}

function makeHandlers() {
  return {
    'conversations.list': (input: Record<string, unknown> | undefined) => {
      const botId = String(input?.botId ?? 'bot-a');
      return [
        {
          id: `sess-${botId}`,
          version: 1,
          botId,
          title: `Session ${botId}`,
          purpose: 'chat',
          archived: false,
          updatedAt: 1_760_000_000_000,
        },
      ];
    },
    'conversations.page': () => ({ items: [], hasMore: false }),
    'runs.list': () => [],
    'turnChanges.list': () => [],
    'controlActions.list': () => [],
    'botTasks.list': () => [],
    'models.list': () => ({ connections: [], routes: [], defaultRouteId: undefined }),
    'attention.list': () => [],
    'runs.steerCapability': () => ({ mode: 'queue' }),
    'conversations.context': () => ({
      usedTokens: 0,
      maxTokens: 128_000,
      categories: { system: 0, memory: 0, messages: 0, tools: 0 },
    }),
    'dictation.getState': () => ({ config: { enabled: false }, status: 'idle' }),
    'skills.listForExecutor': () => ({ skills: [] }),
    'skills.list': () => [],
    'skills.listOptOuts': () => [],
    'tools.list': () => [],
    'tools.listOptOuts': () => [],
    'grants.list': () => [],
    'browser.settings': () => ({ enabled: false, profiles: [] }),
    'computer.settings': () => ({ enabled: false }),
    'computer.listOptOuts': () => [],
    'channels.list': () => [],
    'webhooks.list': () => [],
    'watchers.list': () => [],
    'waits.list': () => [],
    'flows.list': () => [],
    'worktrees.list': () => [],
    'proactive.getConfig': () => ({ enabled: false }),
    'memory.list': () => [],
    'bots.list': () => [],
    'botGroups.list': () => [],
    'schedules.list': () => ({ rules: [], occurrences: [] }),
    'terminal.list': () => [],
    'attention.sessionApprovals': () => ({ scopes: [] }),
    'workspaceFiles.listDir': () => ({ entries: [], rootLabel: 'workspace' }),
    'followUps.list': () => [],
  };
}

describe('Non-keyed BotPage reuse across BOT switches (PR #534 CR regressions)', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
    clearAllQueryCache();
    sessionStorage.clear();
  });

  it('reuses mounted BotPage DOM and preserves stageBotDraft & stashComposerHandoff across BOT switches', async () => {
    const botA = makeBot('bot-a', 'Alpha', '/tmp/ws-a');
    const botB = makeBot('bot-b', 'Beta');
    const [activeBot, setActiveBot] = createSignal<Bot>(botA);

    view = renderWithProviders(
      () => (
        <BotPage
          bot={activeBot()}
          allBots={[botA, botB]}
          botGroups={[]}
          panel={{ open: false, overlay: false, toggle: () => {} }}
        />
      ),
      { handlers: makeHandlers() },
    );
    await flushUi(4);

    const mainBefore = view.container.querySelector('#main-content');
    const composerBefore = view.container.querySelector('.composer');
    expect(mainBefore).not.toBeNull();
    expect(composerBefore).not.toBeNull();

    // Stage both a diagnostic draft and a library attachment handoff targeting BOT B.
    stageBotDraft('bot-b', 'DIAGNOSE_RUN_B');
    stashComposerHandoff({
      botId: 'bot-b',
      attachment: {
        id: 'att-spec-1',
        botId: 'bot-b',
        kind: 'file',
        sha256: 'sha-spec-1',
        createdAt: 1_760_000_000_000,
        name: 'spec.pdf',
        mimeType: 'application/pdf',
        bytes: 4096,
      },
      note: 'Review spec.pdf',
    });

    setActiveBot(botB);
    await flushUi(6);

    // Same DOM nodes reused without teardown/remount.
    expect(view.container.querySelector('#main-content')).toBe(mainBefore);
    expect(view.container.querySelector('.composer')).toBe(composerBefore);

    // Prefilled draft and library handoff survived `quickNew.syncActiveSession` and `resolveDefaultSession`.
    const editor = view.container.querySelector<HTMLElement>('.rich-composer-editor, textarea');
    expect(editor?.textContent ?? '').toContain('DIAGNOSE_RUN_B');
    expect(view.container.textContent ?? '').toContain('spec.pdf');

    // Also verify library handoff note populates when switching to a BOT with no competing staged draft.
    stashComposerHandoff({
      botId: 'bot-a',
      attachment: {
        id: 'att-note-2',
        botId: 'bot-a',
        kind: 'file',
        sha256: 'sha-brief-2',
        createdAt: 1_760_000_000_000,
        name: 'brief.pdf',
        mimeType: 'application/pdf',
        bytes: 2048,
      },
      note: 'Review brief.pdf',
    });
    setActiveBot(botA);
    await flushUi(6);
    expect(editor?.textContent ?? '').toContain('Review brief.pdf');
    expect(view.container.textContent ?? '').toContain('brief.pdf');
  });

  it('falls back inspector tab from Files to Overview when switching from a workspace BOT to a non-workspace BOT', async () => {
    const botWs = makeBot('bot-ws', 'Workspace Bot', '/tmp/ws-a');
    const botNoWs = makeBot('bot-nows', 'No Workspace Bot');
    const [activeBot, setActiveBot] = createSignal<Bot>(botWs);

    view = renderWithProviders(
      () => (
        <BotPage
          bot={activeBot()}
          allBots={[botWs, botNoWs]}
          botGroups={[]}
          panel={{ open: true, overlay: false, toggle: () => {} }}
        />
      ),
      { handlers: makeHandlers() },
    );
    await flushUi(4);

    const tabs = [...view.container.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    const filesTab = tabs.find((btn) => /files|文件/i.test(btn.textContent ?? ''));
    expect(filesTab).toBeDefined();
    filesTab!.click();
    await flushUi(3);
    expect(filesTab!.getAttribute('aria-selected')).toBe('true');

    // Switch to non-workspace BOT -> Inspector must fall back to Overview (never white screen).
    setActiveBot(botNoWs);
    await flushUi(5);

    const activeTabs = [...view.container.querySelectorAll<HTMLButtonElement>('[role="tab"][aria-selected="true"]')];
    expect(activeTabs.length).toBe(1);
    expect(view.container.querySelector('.workspace-inspector .detail-section')).not.toBeNull();
  });

  it('closes SessionPopover and clears its search query when switching BOTs', async () => {
    const botA = makeBot('bot-a', 'Alpha');
    const botB = makeBot('bot-b', 'Beta');
    const [activeBot, setActiveBot] = createSignal<Bot>(botA);

    view = renderWithProviders(
      () => (
        <BotPage
          bot={activeBot()}
          allBots={[botA, botB]}
          botGroups={[]}
          panel={{ open: false, overlay: false, toggle: () => {} }}
        />
      ),
      { handlers: makeHandlers() },
    );
    await flushUi(4);

    const pillBtn = view.container.querySelector<HTMLButtonElement>('.session-title-pill, .entity-title');
    expect(pillBtn).not.toBeNull();
    pillBtn!.click();
    await flushUi(3);

    const searchInput = document.body.querySelector<HTMLInputElement>('.session-popover-search input');
    if (searchInput) {
      searchInput.value = 'secret-query-A';
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
      await flushUi(2);
    }

    setActiveBot(botB);
    await flushUi(4);

    expect(document.body.querySelector('.session-popover-search input')).toBeNull();
  });

  it('MessageSteps does not loop runs.get retries across runs.list refreshes after a hydration failure', async () => {
    const runsGetSpy = vi.fn(async () => {
      throw new Error('TEMPORARY_ERROR');
    });
    const makeRun = (seq: number): Run => ({
      id: 'run-retry-guard',
      version: seq,
      status: 'succeeded',
      lastSeq: seq,
      createdAt: 1_700_000_000_000,
      startedAt: 1_700_000_000_100,
      endedAt: 1_700_000_002_000,
      text: 'Done',
      reasoning: 'Prefix...',
      reasoningTruncated: true,
      request: {
        requestId: 'req-1',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-1' },
        input: {},
      },
    });
    const [runSig, setRunSig] = createSignal<Run>(makeRun(1));

    view = renderWithProviders(() => <MessageSteps run={runSig()} active={false} />, {
      handlers: {
        'runs.get': runsGetSpy,
      },
    });
    await flushUi(2);

    view.container.querySelector<HTMLButtonElement>('.message-steps-toggle')?.click();
    await flushUi(6);
    expect(runsGetSpy).toHaveBeenCalledTimes(1);

    // Simulate 3 subsequent `runs.list` refreshes emitting fresh object references for the same run.
    setRunSig(makeRun(2));
    await flushUi(4);
    setRunSig(makeRun(3));
    await flushUi(4);
    setRunSig(makeRun(4));
    await flushUi(4);

    expect(runsGetSpy).toHaveBeenCalledTimes(1);
  });
});
