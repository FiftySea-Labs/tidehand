import type { SessionHubStatusFilter } from '@tidehand/composer-kit';
import type { SessionsOverviewResponseDto } from '@tidehand/remote-protocol';
import { createSignal } from 'solid-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
});
