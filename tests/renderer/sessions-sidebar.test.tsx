import type { SessionHubStatusFilter } from '@tidehand/composer-kit';
import type { SessionsOverviewResponseDto } from '@tidehand/remote-protocol';
import { createSignal } from 'solid-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerActiveChatJumpHandler } from '../../src/renderer/shared/execution/chat-virtual-jump';
import { historyAccess, scheduleHistoryJump, useHistoryJump } from '../../src/renderer/features/sessions/history-jump';
import { SessionsSidebar } from '../../src/renderer/features/sessions/SessionsSidebar';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

const SAMPLE_OVERVIEW: SessionsOverviewResponseDto = {
  schemaVersion: 1,
  generatedAt: 1_767_000_000_000,
  items: [
    {
      sessionId: 'sess-proj-1',
      kind: 'bot',
      entityId: 'bot-dev',
      entityName: 'Dev BOT',
      projectId: 'proj-th',
      projectName: 'TideHand',
      title: 'Desktop Rail Redesign',
      purpose: 'chat',
      pinned: true,
      archived: false,
      createdAt: 1_767_000_000_000 - 30_000,
      updatedAt: 1_767_000_000_000 - 10_000,
      lastMessagePreview: 'All quality gates passed.',
      lastMessageRole: 'assistant',
      turnCount: 8,
      version: 3,
      modelLabel: 'Gemini 4 Neon',
      reasoningEffort: 'high',
      runtimeSummary: {
        state: 'awaiting',
        queuedCount: 0,
        pendingAttentionCount: 1,
        unreadDone: false,
      },
    },
    {
      sessionId: 'sess-recent-1',
      kind: 'bot',
      entityId: 'bot-dev',
      entityName: 'Dev BOT',
      title: 'Quick Release Check',
      purpose: 'chat',
      pinned: false,
      archived: false,
      createdAt: 1_767_000_000_000 - 60_000,
      updatedAt: 1_767_000_000_000 - 20_000,
      lastMessagePreview: 'Ready to tag v0.1.41.',
      lastMessageRole: 'assistant',
      turnCount: 3,
      version: 2,
      modelLabel: 'Claude Sonnet 4',
      runtimeSummary: {
        state: 'idle',
        queuedCount: 0,
        pendingAttentionCount: 0,
        unreadDone: false,
      },
    },
  ],
  workspaces: [
    { id: 'unscoped_bots', kind: 'unscoped_bots', name: '', sessionCount: 1 },
    {
      id: 'proj-th',
      kind: 'project',
      name: 'TideHand',
      sessionCount: 1,
      defaultEntityKind: 'bot',
      defaultEntityId: 'bot-dev',
    },
  ],
  counts: {
    needsAttention: 1,
    pinned: 1,
    activeTotal: 2,
    archivedTotal: 0,
  },
};

describe('Desktop SessionsSidebar unified conversation hub', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
    localStorage.clear();
  });

  it('renders four zones (Needs you, Pinned, Recent, Workspaces), filters inline with IME guard, and hands off Enter to global search', async () => {
    const [statusFilter, setStatusFilter] = createSignal<SessionHubStatusFilter>('active');
    const [includeAuto, setIncludeAuto] = createSignal(false);
    const onSearch = vi.fn();

    view = renderWithProviders(
      () => (
        <SessionsSidebar
          overview={SAMPLE_OVERVIEW}
          loading={false}
          selectedSessionId="sess-proj-1"
          selectedKind="bot"
          bots={[]}
          groupChats={[]}
          projects={[]}
          activeHostId="local"
          remoteHosts={[]}
          canWrite
          statusFilter={statusFilter()}
          includeAutomation={includeAuto()}
          onStatusFilterChange={setStatusFilter}
          onIncludeAutomationChange={setIncludeAuto}
          onRefresh={() => {}}
          onSearch={onSearch}
          onNavigate={() => {}}
        />
      ),
      { language: 'en' },
    );
    await flushUi();

    // All 4 confirmed sections appear: Needs you, Pinned, Recent, Workspaces
    const headings = Array.from(view.container.querySelectorAll('.sessions-zone-head')).map((el) =>
      el.textContent?.trim(),
    );
    expect(headings.some((h) => h?.includes('Needs you'))).toBe(true);
    expect(headings.some((h) => h?.includes('Pinned'))).toBe(true);
    expect(headings.some((h) => h?.includes('Recent'))).toBe(true);
    expect(headings.some((h) => h?.includes('Workspaces'))).toBe(true);

    // Inline search filters cards live
    const searchInput = view.container.querySelector<HTMLInputElement>('#workspace-search')!;
    searchInput.value = 'Release';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    expect(view.container.textContent).toContain('Quick Release Check');
    expect(view.container.textContent).not.toContain('Desktop Rail Redesign');

    // IME composing Enter does not trigger global search
    const imeEvent = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    Object.defineProperty(imeEvent, 'isComposing', { value: true });
    searchInput.dispatchEvent(imeEvent);
    expect(onSearch).not.toHaveBeenCalled();

    // Plain Enter hands off query to global search
    searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(onSearch).toHaveBeenCalledWith('Release');
  });

  it('keeps the unfiltered empty conversation and attention collapse while searching', async () => {
    const overview = {
      ...SAMPLE_OVERVIEW,
      items: [SAMPLE_OVERVIEW.items[0]!, { ...SAMPLE_OVERVIEW.items[1]!, turnCount: 0 }],
    };
    const navigate = vi.fn();
    localStorage.setItem('tidehand.sessionsCollapsed:local', JSON.stringify(['sec:attention']));
    view = renderWithProviders(
      () => (
        <SessionsSidebar
          overview={overview}
          loading={false}
          bots={[{ id: 'bot-dev', name: 'Dev' } as never]}
          groupChats={[]}
          projects={[]}
          activeHostId="local"
          remoteHosts={[]}
          canWrite
          statusFilter="active"
          includeAutomation={false}
          onStatusFilterChange={() => {}}
          onIncludeAutomationChange={() => {}}
          onRefresh={() => {}}
          onSearch={() => {}}
          onNavigate={navigate}
        />
      ),
      {
        handlers: {
          'sessions.overview': (input) => (input?.query ? { ...overview, items: [] } : overview),
          'conversations.create': () => ({ id: 'duplicate' }),
        },
      },
    );
    await flushUi();
    const input = view.container.querySelector<HTMLInputElement>('#workspace-search')!;
    input.value = 'no-match';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.waitFor(() =>
      expect(view!.bridge.calls.some((c) => c.action === 'sessions.overview' && c.input?.query === 'no-match')).toBe(
        true,
      ),
    );
    await flushUi();
    view.container.querySelectorAll<HTMLButtonElement>('.sessions-head-btn')[1]!.click();
    await flushUi();
    document.querySelector<HTMLButtonElement>('.sessions-new-picker button')!.click();
    await flushUi();
    expect(navigate).toHaveBeenCalledOnce();
    expect(view.bridge.calls.some((c) => c.action === 'conversations.create')).toBe(false);
    input.value = '';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();
    expect(localStorage.getItem('tidehand.sessionsCollapsed:local')).toContain('sec:attention');
  });

  it('collapses Recent with persistence, keeps Show less visible for 6..20 items, and preserves BOT names inside unscoped BOTs group', async () => {
    const now = 1_767_000_000_000;
    const manyRecent: SessionsOverviewResponseDto = {
      schemaVersion: 1,
      generatedAt: now,
      items: Array.from({ length: 8 }, (_, idx) => ({
        sessionId: `sess-r-${idx + 1}`,
        kind: 'bot' as const,
        entityId: 'bot-maker',
        entityName: 'Hardware Maker',
        title: idx === 0 ? 'Turret clip snapped off #2' : `Recent Topic ${idx + 1}`,
        purpose: idx === 1 ? ('schedule' as const) : ('chat' as const),
        pinned: false,
        archived: false,
        createdAt: now - (idx + 1) * 60_000,
        updatedAt: now - (idx + 1) * 60_000,
        lastMessagePreview: idx === 0 ? 'Turret clip snapped off' : `Summary ${idx + 1}`,
        lastMessageRole: idx === 0 ? ('user' as const) : ('assistant' as const),
        turnCount: idx + 1,
        modelLabel: 'GPT-6.3-Astra',
        reasoningEffort: 'max',
        runtimeSummary: {
          state: 'idle' as const,
          queuedCount: 0,
          pendingAttentionCount: 0,
          unreadDone: false,
        },
      })),
      workspaces: [{ id: 'unscoped_bots', kind: 'unscoped_bots', name: '', sessionCount: 8 }],
      counts: { needsAttention: 0, pinned: 0, activeTotal: 8, archivedTotal: 0 },
    };

    view = renderWithProviders(
      () => (
        <SessionsSidebar
          overview={manyRecent}
          loading={false}
          bots={[]}
          groupChats={[]}
          projects={[]}
          activeHostId="local"
          remoteHosts={[]}
          canWrite
          statusFilter="active"
          includeAutomation
          onStatusFilterChange={() => {}}
          onIncludeAutomationChange={() => {}}
          onRefresh={() => {}}
          onSearch={() => {}}
          onNavigate={() => {}}
        />
      ),
      { language: 'en' },
    );
    await flushUi();

    const recentSection = view.container.querySelector<HTMLElement>('section[aria-label="Recent"]')!;
    // Defaults to 5 visible rows out of 8 total
    expect(recentSection.querySelectorAll('.session-hub-row').length).toBe(5);
    // Verbatim user title echo is replaced by status hint
    expect(recentSection.textContent).toContain('Sent · No reply yet');

    // Expanding 8 items still renders Show less (regression fix for 6..30 total items)
    const showMoreBtn = recentSection.querySelector<HTMLButtonElement>('.sessions-show-more-btn')!;
    expect(showMoreBtn.textContent).toContain('Show 3 more');
    showMoreBtn.click();
    await flushUi();
    expect(recentSection.querySelectorAll('.session-hub-row').length).toBe(8);
    const showLessBtn = recentSection.querySelector<HTMLButtonElement>('.sessions-show-more-btn')!;
    expect(showLessBtn.textContent).toContain('Show less');
    showLessBtn.click();
    await flushUi();
    expect(recentSection.querySelectorAll('.session-hub-row').length).toBe(5);

    // Clicking Recent header collapses the section and persists sec:recent
    const recentToggle = recentSection.querySelector<HTMLButtonElement>('.sessions-zone-toggle')!;
    recentToggle.click();
    await flushUi();
    expect(recentSection.querySelectorAll('.session-hub-row').length).toBe(0);
    expect(localStorage.getItem('tidehand.sessionsCollapsed:local')).toContain('sec:recent');

    // Unscoped BOTs group inside Workspaces MUST preserve entityName even when modelLabel is present
    const workspacesSection = view.container.querySelector<HTMLElement>('section[aria-label="Workspaces"]')!;
    expect(workspacesSection.textContent).toContain('Hardware Maker');
  });

  it('preserves saved Needs you collapse on initial hydration and auto-re-expands only when a new attention session arrives', async () => {
    localStorage.setItem('tidehand.sessionsCollapsed:local', JSON.stringify(['sec:attention']));
    const [overview, setOverview] = createSignal<SessionsOverviewResponseDto | undefined>(undefined);

    view = renderWithProviders(
      () => (
        <SessionsSidebar
          overview={overview()}
          loading={false}
          bots={[]}
          groupChats={[]}
          projects={[]}
          activeHostId="local"
          remoteHosts={[]}
          canWrite
          statusFilter="active"
          includeAutomation={false}
          onStatusFilterChange={() => {}}
          onIncludeAutomationChange={() => {}}
          onRefresh={() => {}}
          onSearch={() => {}}
          onNavigate={() => {}}
        />
      ),
      { language: 'en' },
    );
    await flushUi();

    // First hydration with pre-existing attention item keeps sec:attention collapsed
    setOverview(SAMPLE_OVERVIEW);
    await flushUi();
    const attentionSection = view.container.querySelector<HTMLElement>('section[aria-label="Needs you"]')!;
    expect(attentionSection.querySelectorAll('.session-hub-row').length).toBe(0);

    // Arrival of a brand-new attention session auto-re-expands sec:attention
    setOverview({
      ...SAMPLE_OVERVIEW,
      generatedAt: SAMPLE_OVERVIEW.generatedAt + 5_000,
      items: [
        ...SAMPLE_OVERVIEW.items,
        {
          ...SAMPLE_OVERVIEW.items[1]!,
          sessionId: 'sess-new-alert',
          title: 'Urgent Approval Needed',
          runtimeSummary: {
            state: 'awaiting',
            queuedCount: 0,
            pendingAttentionCount: 1,
            unreadDone: false,
          },
        },
      ],
    });
    await flushUi();
    expect(attentionSection.querySelectorAll('.session-hub-row').length).toBe(2);
    expect(attentionSection.textContent).toContain('Urgent Approval Needed');
  });
});

it('hands archived message searches to the scoped host and clears obsolete results after a host change', async () => {
  const [host, setHost] = createSignal('local');
  const search = vi.fn(() => ({
    indexState: 'ready',
    items: [
      {
        botId: 'bot-dev',
        sessionId: 'sess-proj-1',
        projectId: 'proj-th',
        messageId: 'old',
        title: 'Archived thread',
        snippet: 'Older text',
      },
    ],
  }));
  const view = renderWithProviders(
    () => (
      <SessionsSidebar
        overview={SAMPLE_OVERVIEW}
        loading={false}
        selectedSessionId="sess-proj-1"
        selectedKind="bot"
        bots={[]}
        groupChats={[]}
        projects={[]}
        activeHostId={host()}
        remoteHosts={[]}
        canWrite
        statusFilter="archived"
        includeAutomation={false}
        onStatusFilterChange={vi.fn()}
        onIncludeAutomationChange={vi.fn()}
        onRefresh={vi.fn()}
        onSearch={vi.fn()}
        onNavigate={vi.fn()}
      />
    ),
    { handlers: { 'search.global': search, 'sessions.overview': () => SAMPLE_OVERVIEW } },
  );
  try {
    await flushUi();
    const input = view.container.querySelector<HTMLInputElement>('#workspace-search')!;
    input.value = 'Older';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();
    view.container.querySelector<HTMLButtonElement>('.sessions-history-trigger')!.click();
    await vi.waitFor(() =>
      expect(view.container.querySelector('.sessions-history-hit')?.textContent).toContain('Older text'),
    );
    expect(search).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: 'message_history',
        archiveFilter: 'archived',
        query: 'Older',
        projectId: 'proj-th',
        entityKind: 'bot',
        entityId: 'bot-dev',
      }),
    );
    setHost('earlier-host');
    await vi.waitFor(() => expect(view.container.querySelector('.sessions-history-hit')).toBeNull());
    view.container.querySelector<HTMLButtonElement>('.sessions-history-trigger')!.click();
    await vi.waitFor(() => expect(view.container.textContent).toContain('recent summaries only'));
    expect(search).toHaveBeenCalledOnce();
  } finally {
    view.unmount();
  }
});

it.each(['bot', 'group'] as const)('loads the older %s page before highlighting a history match', async (kind) => {
  const jump = vi.fn(() => true);
  const stop = registerActiveChatJumpHandler(jump);
  const prepend = vi.fn();
  const page = vi.fn(() => ({ items: [{ id: 'earlier', seq: 2 }] }));
  const view = renderWithProviders(
    () => {
      useHistoryJump({
        kind,
        sessionId: () => 's1',
        entityId: () => 'entity',
        loading: () => false,
        items: () => [{ id: 'newer', seq: 5 }],
        cursor: () => 5,
        prepend,
      });
      return <div />;
    },
    { handlers: { 'conversations.page': page, 'groupChats.messages.page': page } },
  );
  try {
    await flushUi();
    scheduleHistoryJump({
      access: historyAccess('local', undefined),
      kind,
      sessionId: 's1',
      entityId: 'entity',
      messageId: 'earlier',
    });
    await vi.waitFor(() => expect(jump).toHaveBeenCalledWith('earlier', { highlight: true }));
    expect(prepend).toHaveBeenCalledWith([{ id: 'earlier', seq: 2 }], undefined);
    expect(page).toHaveBeenCalledWith(expect.objectContaining({ beforeSeq: 5 }));
  } finally {
    stop();
    view.unmount();
  }
});

it('offline Sessions filters cached titles locally, suppresses all mutations and never navigates a cached row', async () => {
  const onCached = vi.fn(async () => true);
  const search = vi.fn();
  const before = location.hash;
  const data = {
    ...SAMPLE_OVERVIEW,
    cachedAt: Date.now(),
    expiresAt: Date.now() + 100000,
    partial: false,
    items: SAMPLE_OVERVIEW.items.map((i) => ({
      ...i,
      lastMessagePreview: undefined,
      runtimeSummary: { state: 'idle' as const, pendingAttentionCount: 0, unreadDone: false, queuedCount: 0 },
    })),
  };
  const v = renderWithProviders(
    () => (
      <SessionsSidebar
        overview={data}
        readOnly
        offline
        onCached={onCached}
        loading={false}
        bots={[]}
        groupChats={[]}
        projects={[]}
        activeHostId="paired"
        remoteHosts={[]}
        canWrite
        statusFilter="active"
        includeAutomation={false}
        onStatusFilterChange={() => {}}
        onIncludeAutomationChange={() => {}}
        onRefresh={() => {}}
        onSearch={search}
        onNavigate={() => {}}
      />
    ),
    { language: 'en' },
  );
  try {
    await flushUi();
    expect(v.container.textContent).toContain('Offline');
    expect(v.container.querySelector('.session-hub-row-actions')).toBeNull();
    const field = v.container.querySelector<HTMLInputElement>('#workspace-search')!;
    field.value = 'Release';
    field.dispatchEvent(new Event('input', { bubbles: true }));
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await flushUi();
    expect(v.container.textContent).not.toContain('Desktop Rail Redesign');
    v.container.querySelector<HTMLElement>('[data-session-id="sess-recent-1"]')!.click();
    await flushUi();
    expect(onCached).toHaveBeenCalledTimes(1);
    expect(search).not.toHaveBeenCalled();
    expect(location.hash).toBe(before);
    expect(v.bridge.calls.filter((c) => c.action === 'sessions.overview')).toHaveLength(0);
  } finally {
    v.unmount();
  }
});

it('keeps late cached rows searchable immediately and finishes mounting all workspace rows', async () => {
  const items = Array.from({ length: 150 }, (_, index) => ({
    ...SAMPLE_OVERVIEW.items[1]!,
    title: 'Sample ' + index,
    sessionId: 'cached-' + index,
  }));
  const data = { ...SAMPLE_OVERVIEW, cachedAt: Date.now(), expiresAt: Date.now() + 86400000, partial: false, items };
  const view = renderWithProviders(
    () => (
      <SessionsSidebar
        overview={data}
        readOnly
        offline
        loading={false}
        bots={[]}
        groupChats={[]}
        projects={[]}
        activeHostId="restore"
        remoteHosts={[]}
        canWrite={false}
        statusFilter="active"
        includeAutomation={false}
        onStatusFilterChange={() => {}}
        onIncludeAutomationChange={() => {}}
        onRefresh={() => {}}
        onSearch={() => {}}
        onNavigate={() => {}}
      />
    ),
    { language: 'en' },
  );
  try {
    await flushUi();
    const field = view.container.querySelector<HTMLInputElement>('#workspace-search')!;
    field.value = 'Sample 149';
    field.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();
    expect(view.container.textContent).toContain('Sample 149');
    expect(view.container.textContent).not.toContain('Sample 148');
    field.value = '';
    field.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.waitFor(
      () =>
        expect(
          new Set(
            Array.from(view.container.querySelectorAll('[data-session-id]')).map((e) =>
              e.getAttribute('data-session-id'),
            ),
          ).size,
        ).toBe(150),
      { timeout: 6500 },
    );
  } finally {
    view.unmount();
  }
});
