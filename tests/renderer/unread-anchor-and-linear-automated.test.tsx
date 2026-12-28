import { afterEach, describe, expect, it } from 'vitest';
import { clearAllQueryCache } from '../../src/renderer/app/query-cache';
import { BotPage } from '../../src/renderer/features/bots/BotPage';
import { BotTranscriptBody } from '../../src/renderer/features/bots/page/BotTranscriptBody';
import type { Bot, ConversationMessage } from '../../src/renderer/features/bots/live-types';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

const sampleBot: Bot = {
  id: 'bot-sched',
  version: 1,
  name: 'Screening Analyst',
  role: 'Daily screening',
  archived: false,
  updatedAt: 1_760_000_000_000,
};

function makeScheduledReport(seq: number, createdAt: number): ConversationMessage {
  return {
    id: `msg-${seq}`,
    seq,
    role: 'assistant',
    text: `Daily report #${seq}: full screening summary.`,
    runId: `run-${seq}`,
    createdAt,
    trigger: { kind: 'schedule', label: 'Daily screening', sourceId: 'sched-1' },
  };
}

describe('Linear automated reports & unread-start anchor divider', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
    clearAllQueryCache();
    sessionStorage.clear();
  });

  it('renders consecutive scheduled assistant messages linearly without auto-collapse or empty virtual rows', () => {
    const transcript = Array.from({ length: 12 }, (_, idx) =>
      makeScheduledReport(idx + 1, 1_760_000_000_000 + idx * 86_400_000),
    );
    view = renderWithProviders(() => (
      <BotTranscriptBody
        bot={sampleBot}
        botsById={new Map([[sampleBot.id, sampleBot]])}
        sessionId="sess-1"
        splitActive={false}
        queryError={undefined}
        loading={false}
        hasOlder={false}
        loadOlderPending={false}
        loadOlderError={undefined}
        onRetryQueries={() => {}}
        onLoadOlder={() => {}}
        transcript={transcript}
        runsById={new Map()}
        changeSetsByRunId={new Map()}
        controlActionsByRunId={new Map()}
        inProgress={false}
        interim=""
        dismissedFailedRunId={null}
        botLiveState="idle"
        isStepCommittedConnection={false}
        starterSending={false}
        actionPending={false}
        findMatchSet={new Set()}
        unreadDividerMessageId="msg-9"
        onSendStarterPrompt={() => {}}
        onReply={() => {}}
        onFork={() => {}}
        onRewind={() => {}}
        onRetryRun={() => {}}
        onEditResend={() => {}}
        onEditFailedUserDraft={() => {}}
        onDelete={() => {}}
        onPreviewAttachment={() => {}}
        onInspectDiff={() => {}}
        onSideQuestion={() => {}}
        onA2uiAction={async () => {}}
        onSendMessage={() => {}}
        onInsertDraft={() => {}}
        onDismissFailedRun={() => {}}
        onNotice={() => {}}
      />
    ));

    // Must never render legacy automated collapse rail button.
    expect(view.container.querySelector('.automated-group-rail')).toBeNull();
    // Every scheduled report renders linearly as a real assistant message article.
    expect(view.container.querySelectorAll('article.message-bot').length).toBe(12);
    // Quiet L1 unread divider renders above the target first unread message only.
    const dividers = view.container.querySelectorAll('[data-unread-anchor]');
    expect(dividers.length).toBe(1);
    expect(dividers[0]?.getAttribute('data-unread-anchor')).toBe('msg-9');
  });

  it('virtualizes >36 consecutive scheduled messages linearly with zero auto-collapse rail and zero empty rows', () => {
    const transcript = Array.from({ length: 42 }, (_, idx) =>
      makeScheduledReport(idx + 1, 1_760_000_000_000 + idx * 86_400_000),
    );
    const scroller = document.createElement('div');
    view = renderWithProviders(() => (
      <BotTranscriptBody
        bot={sampleBot}
        botsById={new Map([[sampleBot.id, sampleBot]])}
        sessionId="sess-virt"
        splitActive={false}
        queryError={undefined}
        loading={false}
        hasOlder={false}
        loadOlderPending={false}
        loadOlderError={undefined}
        onRetryQueries={() => {}}
        onLoadOlder={() => {}}
        transcript={transcript}
        runsById={new Map()}
        changeSetsByRunId={new Map()}
        controlActionsByRunId={new Map()}
        inProgress={false}
        interim=""
        dismissedFailedRunId={null}
        botLiveState="idle"
        isStepCommittedConnection={false}
        starterSending={false}
        actionPending={false}
        findMatchSet={new Set()}
        unreadDividerMessageId="msg-35"
        getScrollElement={() => scroller}
        onSendStarterPrompt={() => {}}
        onReply={() => {}}
        onFork={() => {}}
        onRewind={() => {}}
        onRetryRun={() => {}}
        onEditResend={() => {}}
        onEditFailedUserDraft={() => {}}
        onDelete={() => {}}
        onPreviewAttachment={() => {}}
        onInspectDiff={() => {}}
        onSideQuestion={() => {}}
        onA2uiAction={async () => {}}
        onSendMessage={() => {}}
        onInsertDraft={() => {}}
        onDismissFailedRun={() => {}}
        onNotice={() => {}}
      />
    ));

    expect(view.container.querySelector('.transcript.is-virtualized')).not.toBeNull();
    expect(view.container.querySelector('.automated-group-rail')).toBeNull();
    // Every mounted virtual row MUST render a real message article (zero empty 0px hidden rows).
    const virtualRows = view.container.querySelectorAll('.transcript-virtual-row');
    expect(virtualRows.length).toBeGreaterThan(0);
    for (const row of virtualRows) {
      expect(row.querySelector('article.message-bot')).not.toBeNull();
    }
    // Pinned unread divider row stays mounted inside keptIndexes even when virtualized.
    const divider = view.container.querySelector('[data-unread-anchor="msg-35"]');
    expect(divider).not.toBeNull();
  });

  it('BotPage latches entry read cursor before markRead and renders unread divider above first unread reply', async () => {
    const t0 = 1_760_000_000_000;
    let markedReadAt = t0 + 1_000;
    let hasUnread = true;
    const msgs: ConversationMessage[] = [
      { id: 'u1', seq: 1, role: 'user', text: 'Run daily check', createdAt: t0 },
      makeScheduledReport(2, t0 + 1_000),
      makeScheduledReport(3, t0 + 2_000),
      makeScheduledReport(4, t0 + 3_000),
    ];

    const handlers = {
      'conversations.list': () => [
        {
          id: 'sess-unread',
          version: 1,
          botId: sampleBot.id,
          title: 'Daily Screening',
          purpose: 'schedule',
          lastReadAt: markedReadAt,
          lastAssistantMessageAt: t0 + 3_000,
          runtimeSummary: {
            state: hasUnread ? 'unread_done' : 'idle',
            hasUnreadMessage: hasUnread,
            unreadDone: hasUnread,
          },
          archived: false,
          updatedAt: t0 + 3_000,
        },
      ],
      'conversations.page': () => ({ items: msgs, hasMore: false }),
      'conversations.markRead': () => {
        markedReadAt = t0 + 9_999;
        hasUnread = false;
        return { lastReadAt: markedReadAt };
      },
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
      'bots.list': () => [sampleBot],
      'botGroups.list': () => [],
      'schedules.list': () => ({ rules: [], occurrences: [] }),
      'terminal.list': () => [],
      'attention.sessionApprovals': () => ({ scopes: [] }),
      'workspaceFiles.listDir': () => ({ entries: [], rootLabel: 'workspace' }),
      'followUps.list': () => [],
    };

    view = renderWithProviders(
      () => (
        <BotPage
          bot={sampleBot}
          sessionId="sess-unread"
          allBots={[sampleBot]}
          botGroups={[]}
          panel={{ open: false, overlay: false, toggle: () => {} }}
        />
      ),
      { handlers },
    );
    await flushUi(4);

    // Even after foreground auto-markRead fires, the latched entry divider stays pinned above msg-3 (first > t0 + 1000).
    const divider = view.container.querySelector('[data-unread-anchor]');
    expect(divider).not.toBeNull();
    expect(divider?.getAttribute('data-unread-anchor')).toBe('msg-3');
    expect(view.container.querySelector('.automated-group-rail')).toBeNull();

    // Unmounting and reopening the now-read session must not render an unread divider.
    view.unmount();
    clearAllQueryCache();
    view = renderWithProviders(
      () => (
        <BotPage
          bot={sampleBot}
          sessionId="sess-unread"
          allBots={[sampleBot]}
          botGroups={[]}
          panel={{ open: false, overlay: false, toggle: () => {} }}
        />
      ),
      { handlers },
    );
    await flushUi(4);
    expect(view.container.querySelector('[data-unread-anchor]')).toBeNull();
  });
});
