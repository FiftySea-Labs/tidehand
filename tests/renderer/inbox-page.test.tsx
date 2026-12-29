import { resolveInboxNavBadge, type UnifiedInboxItem, type UnifiedInboxSnapshot } from '@tidehand/remote-protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { ActivityRail } from '../../src/renderer/app/ActivityRail';
import { DEFAULT_VISIBLE_RAIL_DOMAINS } from '../../src/renderer/app/activity-rail-config';
import { InboxPage } from '../../src/renderer/features/operations/inbox/InboxPage';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

function makeSnapshot(): UnifiedInboxSnapshot {
  const now = Date.now();
  const suggestItem: UnifiedInboxItem = {
    id: 'inbox-suggest-1',
    kind: 'proactive_feedback',
    group: 'suggest',
    ref: 'sug-1',
    title: 'Weekly digest optimization',
    summary: 'Consider summarizing recurring build alerts into one morning digest.',
    createdAt: now - 10_000,
    updatedAt: now - 10_000,
    fingerprint: 'fp-suggest-1',
    availability: 'all',
    blocking: false,
    entity: { kind: 'bot', id: 'bot-1', name: 'Ops BOT' },
    batchActions: ['dismiss'],
    payload: {
      suggestionId: 'sug-1',
      botId: 'bot-1',
      kind: 'proactive_feedback',
      body: 'Summarize recurring build alerts.',
    },
  };
  const decideItem: UnifiedInboxItem = {
    id: 'inbox-decide-1',
    kind: 'attention_approval',
    group: 'decide',
    ref: 'att-inbox-1',
    title: 'Approve shell execution',
    summary: 'Run database migration script',
    createdAt: now - 5_000,
    updatedAt: now - 5_000,
    fingerprint: 'fp-decide-1',
    availability: 'all',
    blocking: true,
    entity: { kind: 'bot', id: 'bot-1', name: 'Ops BOT' },
    batchActions: [],
    payload: {
      attention: {
        id: 'att-inbox-1',
        version: 1,
        runId: 'run-9',
        kind: 'approval',
        status: 'pending',
        createdAt: now - 5_000,
        details: { toolName: 'exec_command' },
      },
    },
  };
  const fixItem: UnifiedInboxItem = {
    id: 'inbox-fix-1',
    kind: 'model_auth_issue',
    group: 'fix',
    ref: 'conn-1',
    title: 'OpenAI API key expired',
    summary: 'Re-authenticate the primary model connection.',
    createdAt: now - 8_000,
    updatedAt: now - 8_000,
    fingerprint: 'fp-fix-1',
    availability: 'all',
    blocking: false,
    entity: { kind: 'system', id: 'system', name: 'System' },
    batchActions: ['dismiss'],
    payload: {
      connectionId: 'conn-1',
      connectionName: 'OpenAI',
      code: 'MODEL_AUTH_FAILED',
    },
  };

  return {
    schemaVersion: 1,
    revision: 1,
    generatedAt: now,
    // Intentionally out-of-order to verify deterministic decide > fix > suggest grouping.
    items: [suggestItem, fixItem, decideItem],
    unreadConversations: [
      {
        id: 'unread-1',
        entityKind: 'bot',
        entityId: 'bot-1',
        entityName: 'Ops BOT',
        sessionId: 'sess-unread-1',
        sessionTitle: 'Release checks',
        unreadCount: 2,
        lastMessageAt: now - 2_000,
        preview: 'All staging checks passed.',
      },
    ],
    resolved: [
      {
        id: 'resolved-1',
        kind: 'attention_approval',
        ref: 'att-prev-1',
        title: 'Previous deploy check',
        status: 'allowed',
        resolvedAt: now - 60_000,
        restorable: false,
        entity: { kind: 'bot', id: 'bot-1', name: 'Ops BOT' },
      },
    ],
    counts: {
      decide: 1,
      fix: 1,
      suggest: 1,
      actionable: 2,
      totalPending: 3,
      unread: 1,
    },
  };
}

describe('InboxPage', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
  });

  it('orders groups deterministically (decide > fix > suggest) and forbids batch checkboxes on decide items', async () => {
    view = renderWithProviders(() => <InboxPage />, {
      handlers: {
        'inbox.snapshot': () => makeSnapshot(),
        'bots.list': () => [{ id: 'bot-1', name: 'Ops BOT', archived: false }],
      },
    });
    await flushUi(5);

    const cards = Array.from(view.container.querySelectorAll('article.uinbox-card')) as HTMLElement[];
    expect(cards.map((el) => el.dataset.itemId)).toEqual(['inbox-decide-1', 'inbox-fix-1', 'inbox-suggest-1']);

    // Safety invariant: `Your call` (decide) items must never render a batch checkbox.
    const decideCard = cards[0]!;
    const fixCard = cards[1]!;
    const suggestCard = cards[2]!;
    expect(decideCard.querySelector('input.uinbox-checkbox')).toBeNull();
    expect(fixCard.querySelector('input.uinbox-checkbox')).not.toBeNull();
    expect(suggestCard.querySelector('input.uinbox-checkbox')).not.toBeNull();

    // Selecting a batch-eligible suggest item reveals the contextual batch bar.
    const suggestCheckbox = suggestCard.querySelector('input.uinbox-checkbox') as HTMLInputElement;
    suggestCheckbox.click();
    await flushUi();

    expect(suggestCard.dataset.selected).toBe('true');
    expect(view.container.querySelector('.uinbox-batch-bar')).not.toBeNull();
  });

  it('renders two tabs (Pending with combined count, Handled), merges unread replies as the 4th section, and supports mixed selection + filtered mark-all-read', async () => {
    const calls: Array<{ action: string; payload: unknown }> = [];
    view = renderWithProviders(() => <InboxPage />, {
      handlers: {
        'inbox.snapshot': () => makeSnapshot(),
        'bots.list': () => [{ id: 'bot-1', name: 'Ops BOT', archived: false }],
        'inbox.batchAction': (payload) => {
          calls.push({ action: 'inbox.batchAction', payload });
          return { action: 'mark_read', results: [], appliedCount: 1, failedCount: 0, undoToken: 'undo-1' };
        },
        'inbox.markAllRead': (payload) => {
          calls.push({ action: 'inbox.markAllRead', payload });
          return { markedCount: 1, undoToken: 'undo-all' };
        },
      },
    });
    await flushUi(5);

    // Two top-level tabs: Pending (3 triage + 1 unread = 4) and Handled.
    const tabButtons = Array.from(view.container.querySelectorAll('.uinbox-title-group button')) as HTMLButtonElement[];
    expect(tabButtons).toHaveLength(2);
    expect(tabButtons[0]!.textContent).toContain('4');

    // Unread replies render directly in Pending after decide > fix > suggest.
    const sectionHeads = Array.from(view.container.querySelectorAll('section.uinbox-section h2.uinbox-section-head'));
    expect(sectionHeads).toHaveLength(4);
    expect(view.container.textContent).toContain('All staging checks passed.');

    // Mixed selection: select a suggest card AND an unread row simultaneously.
    const suggestCheckbox = view.container.querySelector(
      'article.uinbox-card[data-item-id="inbox-suggest-1"] input.uinbox-checkbox',
    ) as HTMLInputElement;
    const unreadCheckbox = view.container.querySelector(
      '.uinbox-unread-row[data-item-id="unread-1"] input.uinbox-checkbox',
    ) as HTMLInputElement;
    suggestCheckbox.click();
    unreadCheckbox.click();
    await flushUi();

    const batchBar = view.container.querySelector('.uinbox-batch-bar');
    expect(batchBar?.textContent).toContain('Dismiss (1)');
    expect(batchBar?.textContent).toContain('Mark read (1)');

    // Clicking Mark all read in the Unread section header dispatches inbox.markAllRead when unfiltered.
    const unreadSection = view.container.querySelector('section.uinbox-section[data-section-group="unread"]');
    const markAllBtn = unreadSection?.querySelector('.uinbox-section-head-split button') as HTMLButtonElement | null;
    expect(markAllBtn?.textContent).toContain('Mark all read');
    markAllBtn!.click();
    await flushUi();
    expect(calls.some((c) => c.action === 'inbox.markAllRead')).toBe(true);

    // Switching to Handled tab shows resolved items.
    const liveTabButtons = Array.from(
      view.container.querySelectorAll('.uinbox-title-group button'),
    ) as HTMLButtonElement[];
    liveTabButtons[1]!.click();
    await flushUi();
    expect(view.container.textContent).toContain('Previous deploy check');
  });

  it('scopes Unread section Mark all read to visible filtered rows when a source filter is active', async () => {
    const now = Date.now();
    const calls: Array<{ action: string; payload: unknown }> = [];
    const snapshot: UnifiedInboxSnapshot = {
      schemaVersion: 1,
      revision: 1,
      generatedAt: now,
      items: [],
      unreadConversations: [
        {
          id: 'unread:bot:bot-1:sess-1',
          entityKind: 'bot',
          entityId: 'bot-1',
          entityName: 'Alpha BOT',
          sessionId: 'sess-1',
          sessionTitle: 'Morning brief',
          unreadCount: 1,
          lastMessageAt: now - 1_000,
          preview: 'Alpha reply',
        },
        {
          id: 'unread:bot:bot-2:sess-2',
          entityKind: 'bot',
          entityId: 'bot-2',
          entityName: 'Beta BOT',
          sessionId: 'sess-2',
          sessionTitle: 'Nightly check',
          unreadCount: 1,
          lastMessageAt: now - 2_000,
          preview: 'Beta reply',
        },
      ],
      resolved: [],
      counts: { decide: 0, fix: 0, suggest: 0, actionable: 0, totalPending: 0, unread: 2 },
    };

    view = renderWithProviders(() => <InboxPage />, {
      handlers: {
        'inbox.snapshot': () => snapshot,
        'bots.list': () => [
          { id: 'bot-1', name: 'Alpha BOT', archived: false },
          { id: 'bot-2', name: 'Beta BOT', archived: false },
        ],
        'inbox.batchAction': (payload) => {
          calls.push({ action: 'inbox.batchAction', payload });
          return { action: 'mark_read', results: [], appliedCount: 1, failedCount: 0, undoToken: 'undo-filtered' };
        },
        'inbox.markAllRead': (payload) => {
          calls.push({ action: 'inbox.markAllRead', payload });
          return { markedCount: 2, undoToken: 'undo-all' };
        },
      },
    });
    await flushUi(5);

    const filterBtns = Array.from(view.container.querySelectorAll('.uinbox-filter-pill')) as HTMLButtonElement[];
    const alphaFilter = filterBtns.find((btn) => btn.textContent?.includes('Alpha BOT'));
    expect(alphaFilter).toBeDefined();
    alphaFilter!.click();
    await flushUi();

    expect(view.container.textContent).toContain('Alpha reply');
    expect(view.container.textContent).not.toContain('Beta reply');

    const markAllBtn = view.container.querySelector(
      'section.uinbox-section[data-section-group="unread"] .uinbox-section-head-split button',
    ) as HTMLButtonElement | null;
    markAllBtn!.click();
    await flushUi();

    expect(calls).toEqual([
      {
        action: 'inbox.batchAction',
        payload: {
          action: 'mark_read',
          targets: [{ itemId: 'unread:bot:bot-1:sess-1' }],
        },
      },
    ]);
  });

  it('routes remote_privilege_elevated Open settings action to settings/remote', async () => {
    const now = Date.now();
    const rpeItem: UnifiedInboxItem = {
      id: 'inbox-rpe-1',
      kind: 'remote_privilege_elevated',
      group: 'fix',
      ref: 'alert-1',
      title: 'Remote privilege elevated',
      summary: 'Owner iPhone enabled Trusted mode on Ops BOT.',
      createdAt: now - 1_000,
      updatedAt: now - 1_000,
      fingerprint: 'rpe:alert-1',
      availability: 'host_local_only',
      blocking: false,
      entity: { kind: 'bot', id: 'bot-1', name: 'Ops BOT' },
      batchActions: ['dismiss'],
      payload: {
        alertId: 'alert-1',
        settingsRoute: 'settings/remote',
      },
    };
    const snapshot: UnifiedInboxSnapshot = {
      schemaVersion: 1,
      revision: 2,
      generatedAt: now,
      items: [rpeItem],
      unreadConversations: [],
      resolved: [],
      counts: { decide: 0, fix: 1, suggest: 0, actionable: 1, totalPending: 1, unread: 0 },
    };
    window.location.hash = '#/inbox';
    view = renderWithProviders(() => <InboxPage />, {
      handlers: {
        'inbox.snapshot': () => snapshot,
        'bots.list': () => [{ id: 'bot-1', name: 'Ops BOT', archived: false }],
      },
    });
    await flushUi(5);

    const card = view.container.querySelector('article.uinbox-card[data-item-id="inbox-rpe-1"]') as HTMLElement | null;
    expect(card).not.toBeNull();
    const buttons = Array.from(card!.querySelectorAll('.uinbox-inline-actions button')) as HTMLButtonElement[];
    const openSettingsBtn = buttons.find((btn) => btn.textContent?.includes('Open settings'));
    expect(openSettingsBtn).toBeDefined();
    openSettingsBtn!.click();
    await flushUi();
    expect(window.location.hash).toBe('#/settings/remote');
  });

  it('localizes failed_bot_turn card headlines from payload.error and keeps raw protocolMessage inside Diagnostic details', async () => {
    const now = Date.now();
    const loopItem: UnifiedInboxItem = {
      id: 'failed_bot_turn:sess-loop',
      kind: 'failed_bot_turn',
      group: 'fix',
      ref: 'sess-loop',
      // Simulate legacy host sending raw enum string in title.
      title: 'MODEL_TOOL_LOOP_DETECTED',
      summary: 'MODEL_TOOL_LOOP_DETECTED',
      createdAt: now - 2_000,
      updatedAt: now - 2_000,
      fingerprint: 'run:run-loop:failed',
      availability: 'all',
      blocking: false,
      entity: { kind: 'bot', id: 'bot-1', name: 'Reading BOT', sessionId: 'sess-loop', runId: 'run-loop' },
      batchActions: ['dismiss'],
      payload: {
        runId: 'run-loop',
        botId: 'bot-1',
        sessionId: 'sess-loop',
        status: 'failed',
        error: 'MODEL_TOOL_LOOP_DETECTED',
        errorDetail: {
          errRef: 'runtime/MODEL_TOOL_LOOP_DETECTED',
          toolLoop: { kind: 'contract', count: 3, toolName: 'http_request' },
        },
      },
    };
    const streamItem: UnifiedInboxItem = {
      id: 'failed_bot_turn:sess-stream',
      kind: 'failed_bot_turn',
      group: 'fix',
      ref: 'sess-stream',
      // Simulate legacy host sending raw English protocolMessage in title.
      title: 'Upstream stream interrupted before completion (43307 bytes forwarded): Stream idle timeout',
      summary: 'Upstream stream interrupted before completion (43307 bytes forwarded): Stream idle timeout',
      createdAt: now - 1_000,
      updatedAt: now - 1_000,
      fingerprint: 'run:run-stream:failed',
      availability: 'all',
      blocking: false,
      entity: { kind: 'bot', id: 'bot-1', name: 'Minecraft BOT', sessionId: 'sess-stream', runId: 'run-stream' },
      batchActions: ['dismiss'],
      payload: {
        runId: 'run-stream',
        botId: 'bot-1',
        sessionId: 'sess-stream',
        status: 'failed',
        error: 'MODEL_STREAM_INTERRUPTED',
        errorDetail: {
          errRef: 'runtime/MODEL_STREAM_INTERRUPTED',
          reason: 'UPSTREAM_STREAM_INTERRUPTED (TimeoutError)',
          protocolMessage: 'Upstream stream interrupted before completion (43307 bytes forwarded): Stream idle timeout',
        },
      },
    };
    const snapshot: UnifiedInboxSnapshot = {
      schemaVersion: 1,
      revision: 3,
      generatedAt: now,
      items: [loopItem, streamItem],
      unreadConversations: [],
      resolved: [],
      counts: { decide: 0, fix: 2, suggest: 0, actionable: 2, totalPending: 2, unread: 0 },
    };
    view = renderWithProviders(() => <InboxPage />, {
      handlers: {
        'inbox.snapshot': () => snapshot,
        'bots.list': () => [{ id: 'bot-1', name: 'Reading BOT', archived: false }],
      },
    });
    await flushUi(5);

    const loopCard = view.container.querySelector(
      'article.uinbox-card[data-item-id="failed_bot_turn:sess-loop"]',
    ) as HTMLElement | null;
    const loopTitle = loopCard?.querySelector('.uinbox-inline-title')?.textContent;
    expect(loopTitle).not.toContain('MODEL_TOOL_LOOP_DETECTED');
    expect(loopTitle).toMatch(/3 times|invalid tool arguments/iu);
    const loopCheckboxLabel = loopCard?.querySelector('input.uinbox-checkbox')?.getAttribute('aria-label') ?? '';
    expect(loopCheckboxLabel).not.toContain('MODEL_TOOL_LOOP_DETECTED');
    expect(loopCheckboxLabel).toMatch(/3 times|invalid tool arguments/iu);

    const streamCard = view.container.querySelector(
      'article.uinbox-card[data-item-id="failed_bot_turn:sess-stream"]',
    ) as HTMLElement | null;
    const streamTitle = streamCard?.querySelector('.uinbox-inline-title')?.textContent;
    expect(streamTitle).not.toContain('43307 bytes forwarded');
    expect(streamTitle).toMatch(/stream was interrupted/iu);

    // Expanding Diagnostic details reveals raw protocolMessage for power users.
    const toggle = streamCard?.querySelector('button.uinbox-tech-toggle') as HTMLButtonElement | null;
    expect(toggle).not.toBeNull();
    toggle!.click();
    await flushUi();
    expect(streamCard?.querySelector('pre.uinbox-tech-pre')?.textContent).toContain('43307 bytes forwarded');
  });

  it('displays Browser sign-in kind label and Open browser action for BOT turns with browserAuthRequired', async () => {
    const now = Date.now();
    const openedProfiles: string[] = [];
    const botAuthItem: UnifiedInboxItem = {
      id: 'failed_bot_turn:sess-browser-auth',
      kind: 'failed_bot_turn',
      group: 'fix',
      ref: 'sess-browser-auth',
      title: 'www.example.com requires sign-in (Default)',
      summary: 'www.example.com requires sign-in (Default)',
      createdAt: now - 1_000,
      updatedAt: now - 1_000,
      fingerprint: 'run:run-auth:succeeded:auth',
      availability: 'all',
      blocking: false,
      entity: {
        kind: 'bot',
        id: 'bot-1',
        name: 'Reading BOT',
        sessionId: 'sess-browser-auth',
        runId: 'run-auth',
      },
      batchActions: ['dismiss'],
      payload: {
        runId: 'run-auth',
        botId: 'bot-1',
        sessionId: 'sess-browser-auth',
        status: 'succeeded',
        browserAuthRequired: {
          profileKey: 'default',
          profileName: 'Default',
          domain: 'www.example.com',
        },
      },
    };
    const snapshot: UnifiedInboxSnapshot = {
      schemaVersion: 1,
      revision: 4,
      generatedAt: now,
      items: [botAuthItem],
      unreadConversations: [],
      resolved: [],
      counts: { decide: 0, fix: 1, suggest: 0, actionable: 1, totalPending: 1, unread: 0 },
    };
    view = renderWithProviders(() => <InboxPage />, {
      handlers: {
        'inbox.snapshot': () => snapshot,
        'bots.list': () => [{ id: 'bot-1', name: 'Reading BOT', archived: false }],
        'browser.openWindow': (input) => {
          openedProfiles.push(String((input as { profileKey?: string }).profileKey ?? ''));
          return { ok: true };
        },
      },
    });
    await flushUi(5);

    const card = view.container.querySelector(
      'article.uinbox-card[data-item-id="failed_bot_turn:sess-browser-auth"]',
    ) as HTMLElement | null;
    expect(card).not.toBeNull();
    expect(card!.querySelector('.uinbox-kind-tag')?.textContent).toBe('Browser sign-in');
    const buttons = Array.from(card!.querySelectorAll('.uinbox-inline-actions button')) as HTMLButtonElement[];
    const openBrowserBtn = buttons.find((btn) => btn.textContent?.includes('Open browser'));
    expect(openBrowserBtn).toBeDefined();
    expect(openBrowserBtn!.classList.contains('primary')).toBe(true);
    openBrowserBtn!.click();
    await flushUi();
    expect(openedProfiles).toEqual(['default']);
  });

  it('handles guardrail labels, single-primary action hierarchy, remoteActive suppression, and Handled tab labels', async () => {
    const now = Date.now();
    const flowAuthWithRetry: UnifiedInboxItem = {
      id: 'failed_flow_run:flow-auth',
      kind: 'failed_flow_run',
      group: 'fix',
      ref: 'flow-auth',
      title: 'x.com requires sign-in (Default)',
      summary: 'x.com requires sign-in (Default)',
      createdAt: now - 3_000,
      updatedAt: now - 3_000,
      fingerprint: 'flowrun:run-f1:succeeded:auth',
      availability: 'all',
      blocking: false,
      entity: { kind: 'flow', id: 'flow-auth', name: 'X Digest', runId: 'run-f1' },
      batchActions: ['dismiss', 'retry_run'],
      payload: {
        runId: 'run-f1',
        flowId: 'flow-auth',
        status: 'succeeded',
        browserAuthRequired: { profileKey: 'default', profileName: 'Default', domain: 'x.com' },
      },
    };
    const botBlocked: UnifiedInboxItem = {
      id: 'failed_bot_turn:sess-blocked',
      kind: 'failed_bot_turn',
      group: 'fix',
      ref: 'sess-blocked',
      title: 'Blocked unattended action (run_shell)',
      summary: 'Blocked unattended action (run_shell)',
      createdAt: now - 2_000,
      updatedAt: now - 2_000,
      fingerprint: 'run:run-b1:succeeded:block',
      availability: 'all',
      blocking: false,
      entity: { kind: 'bot', id: 'bot-1', name: 'Ops BOT', sessionId: 'sess-blocked', runId: 'run-b1' },
      batchActions: ['dismiss'],
      payload: {
        runId: 'run-b1',
        botId: 'bot-1',
        sessionId: 'sess-blocked',
        status: 'succeeded',
        unattendedBlocked: { toolName: 'run_shell', reason: 'UNATTENDED_APPROVAL_REQUIRED' },
      },
    };
    const snapshot: UnifiedInboxSnapshot = {
      schemaVersion: 1,
      revision: 5,
      generatedAt: now,
      items: [flowAuthWithRetry, botBlocked],
      unreadConversations: [],
      resolved: [
        {
          id: 'failed_bot_turn:sess-handled-auth',
          kind: 'failed_bot_turn',
          kindLabelKey: 'inbox.kind.browser_auth_required',
          ref: 'sess-handled-auth',
          status: 'dismissed',
          title: 'www.example.com requires sign-in (Default)',
          entity: { kind: 'bot', id: 'bot-1', name: 'Reading BOT', sessionId: 'sess-handled-auth' },
          resolvedAt: now - 1_000,
          restorable: true,
        },
      ],
      counts: { decide: 0, fix: 2, suggest: 0, actionable: 2, totalPending: 2, unread: 0 },
    };

    // 1. Local host: flow item with both retry_run and browserAuthRequired has exactly one primary button (Rerun),
    //    unattendedBlocked renders Action blocked, and Handled tab preserves Browser sign-in label.
    view = renderWithProviders(() => <InboxPage />, {
      handlers: {
        'inbox.snapshot': () => snapshot,
        'bots.list': () => [{ id: 'bot-1', name: 'Ops BOT', archived: false }],
      },
    });
    await flushUi(5);

    const flowCard = view.container.querySelector(
      'article.uinbox-card[data-item-id="failed_flow_run:flow-auth"]',
    ) as HTMLElement | null;
    expect(flowCard?.querySelector('.uinbox-kind-tag')?.textContent).toBe('Browser sign-in');
    const flowBtns = Array.from(
      flowCard?.querySelectorAll('.uinbox-inline-actions button') ?? [],
    ) as HTMLButtonElement[];
    const flowPrimaryBtns = flowBtns.filter((b) => b.classList.contains('primary'));
    expect(flowPrimaryBtns.length).toBe(1);
    expect(flowPrimaryBtns[0]?.textContent).toContain('Rerun');
    const flowOpenBrowser = flowBtns.find((b) => b.textContent?.includes('Open browser'));
    expect(flowOpenBrowser).toBeDefined();
    expect(flowOpenBrowser?.classList.contains('primary')).toBe(false);

    const blockedCard = view.container.querySelector(
      'article.uinbox-card[data-item-id="failed_bot_turn:sess-blocked"]',
    ) as HTMLElement | null;
    expect(blockedCard?.querySelector('.uinbox-kind-tag')?.textContent).toBe('Action blocked');

    const tabs = Array.from(view.container.querySelectorAll('.uinbox-title-group button')) as HTMLButtonElement[];
    const handledTab = tabs.find((b) => b.textContent?.includes('Handled'));
    expect(handledTab).toBeDefined();
    handledTab!.click();
    await flushUi();
    const handledMeta = view.container.querySelector('.uinbox-handled-meta')?.textContent ?? '';
    expect(handledMeta).toContain('Browser sign-in');
    expect(handledMeta).not.toContain('Failed turn');

    // 2. Remote host active: Open browser button is hidden.
    view.unmount();
    view = renderWithProviders(() => <InboxPage remoteActive />, {
      handlers: {
        'inbox.snapshot': () => snapshot,
        'bots.list': () => [{ id: 'bot-1', name: 'Ops BOT', archived: false }],
      },
    });
    await flushUi(5);

    const remoteFlowCard = view.container.querySelector(
      'article.uinbox-card[data-item-id="failed_flow_run:flow-auth"]',
    ) as HTMLElement | null;
    const remoteFlowBtns = Array.from(
      remoteFlowCard?.querySelectorAll('.uinbox-inline-actions button') ?? [],
    ) as HTMLButtonElement[];
    expect(remoteFlowBtns.some((b) => b.textContent?.includes('Open browser'))).toBe(false);
  });

  it('renders full deferred briefing text beyond 260-char clip and toggles inline Show full text / Show less', async () => {
    const now = Date.now();
    const fullBriefingSummary = `${'Overnight investment routine failed without delivering a report.\n'.repeat(6)}End of full briefing details.`;
    const snapshot: UnifiedInboxSnapshot = {
      schemaVersion: 1,
      revision: 1,
      generatedAt: now,
      items: [
        {
          id: 'proactive_feedback:briefing:br-long-1',
          kind: 'proactive_feedback',
          group: 'suggest',
          ref: 'briefing:br-long-1',
          createdAt: now - 5_000,
          updatedAt: now - 5_000,
          fingerprint: 'briefing:br-long-1',
          availability: 'all',
          blocking: false,
          batchActions: ['dismiss'],
          entity: { kind: 'bot', id: 'bot-1', name: 'Ops BOT', sessionId: 'sess-1' },
          title: 'Initiative',
          summary: `${fullBriefingSummary.replace(/\s+/g, ' ').slice(0, 120)}…`,
          payload: {
            subkind: 'briefing',
            briefing: {
              id: 'br-long-1',
              title: 'Initiative',
              summary: fullBriefingSummary,
            },
          },
        },
      ],
      unreadConversations: [],
      resolved: [],
      counts: { decide: 0, fix: 0, suggest: 1, actionable: 0, totalPending: 1, unread: 0 },
    };

    view = renderWithProviders(() => <InboxPage />, {
      handlers: {
        'inbox.snapshot': () => snapshot,
        'bots.list': () => [{ id: 'bot-1', name: 'Ops BOT', archived: false }],
      },
    });
    await flushUi(5);

    const card = view.container.querySelector(
      'article.uinbox-card[data-item-id="proactive_feedback:briefing:br-long-1"]',
    ) as HTMLElement | null;
    expect(card).not.toBeNull();
    const sub = card?.querySelector('.uinbox-inline-sub') as HTMLElement | null;
    expect(sub?.textContent).toContain('End of full briefing details.');
    expect(sub?.classList.contains('is-clamped')).toBe(true);
    expect(card?.querySelector('.uinbox-deferred-note')?.textContent).toContain('Pending briefing');

    const toggleBtn = card?.querySelector('button.uinbox-tech-toggle') as HTMLButtonElement | null;
    expect(toggleBtn?.textContent).toContain('Show full text');
    toggleBtn!.click();
    await flushUi();
    expect(sub?.classList.contains('is-clamped')).toBe(false);
    expect(toggleBtn?.textContent).toContain('Show less');
  });

  it('renders ActivityRail two-tier inbox badge: numeric pill for actionable, quiet dot for unread-only, hidden when clear', async () => {
    const baseProps = {
      page: 'bots',
      activeKind: 'bots' as const,
      desktop: true,
      examples: false,
      activeHostId: 'local' as const,
      remoteHosts: [],
      botsHasSignal: false,
      visibleDomains: DEFAULT_VISIBLE_RAIL_DOMAINS,
      listOpen: true,
      listSupported: true,
      sidebarToggleLabel: 'Collapse sidebar',
      onSelectEntityDomain: () => {},
      onToggleInbox: () => {},
      onReorderDomain: () => {},
      onMoveDomainToOverflow: () => {},
      onMoveDomainToVisible: () => {},
      onResetRailLayout: () => {},
      onToggleList: () => {},
      onToggleExamples: () => {},
      onNavigate: () => {},
    };

    view = renderWithProviders(() => (
      <ActivityRail
        {...baseProps}
        inboxBadge={resolveInboxNavBadge({ actionable: 3, unread: 5 })}
        inboxAriaLabel="Inbox, 3 items need your attention"
      />
    ));
    await flushUi();
    expect(view.container.querySelector('.sidebar-inbox-badge')?.textContent).toBe('3');
    expect(view.container.querySelector('.sidebar-inbox-dot')).toBeNull();
    view.unmount();

    view = renderWithProviders(() => (
      <ActivityRail
        {...baseProps}
        inboxBadge={resolveInboxNavBadge({ actionable: 0, unread: 4 })}
        inboxAriaLabel="Inbox, 4 unread replies"
      />
    ));
    await flushUi();
    expect(view.container.querySelector('.sidebar-inbox-badge')).toBeNull();
    expect(view.container.querySelector('.sidebar-inbox-dot')).not.toBeNull();
    expect(view.container.querySelector('#workspace-inbox')?.getAttribute('aria-label')).toContain('4');
    view.unmount();

    view = renderWithProviders(() => (
      <ActivityRail
        {...baseProps}
        inboxBadge={resolveInboxNavBadge({ actionable: 0, unread: 0 })}
        inboxAriaLabel="Inbox"
      />
    ));
    await flushUi();
    expect(view.container.querySelector('.sidebar-inbox-badge')).toBeNull();
    expect(view.container.querySelector('.sidebar-inbox-dot')).toBeNull();
  });

  it('guards keyboard Enter on buttons, ignores hidden filtered focus on E, and preserves in-place order during 900ms leaving settle', async () => {
    const now = Date.now();
    const calls: Array<{ action: string; payload: unknown }> = [];
    let currentUnread = [
      {
        id: 'unread:bot:bot-1:sess-1',
        entityKind: 'bot' as const,
        entityId: 'bot-1',
        entityName: 'Alpha BOT',
        sessionId: 'sess-1',
        sessionTitle: 'First chat',
        unreadCount: 1,
        lastMessageAt: now - 1_000,
        preview: 'Alpha reply',
      },
      {
        id: 'unread:bot:bot-2:sess-2',
        entityKind: 'bot' as const,
        entityId: 'bot-2',
        entityName: 'Beta BOT',
        sessionId: 'sess-2',
        sessionTitle: 'Second chat',
        unreadCount: 1,
        lastMessageAt: now - 2_000,
        preview: 'Beta reply',
      },
    ];

    window.location.hash = '#/inbox';
    view = renderWithProviders(() => <InboxPage />, {
      handlers: {
        'inbox.snapshot': () => ({
          schemaVersion: 1,
          revision: 1,
          generatedAt: now,
          items: [],
          unreadConversations: currentUnread,
          resolved: [],
          counts: { decide: 0, fix: 0, suggest: 0, actionable: 0, totalPending: 0, unread: currentUnread.length },
        }),
        'bots.list': () => [
          { id: 'bot-1', name: 'Alpha BOT', archived: false },
          { id: 'bot-2', name: 'Beta BOT', archived: false },
        ],
        'inbox.batchAction': (payload) => {
          calls.push({ action: 'inbox.batchAction', payload });
          const targets = (payload?.targets as Array<{ itemId: string }> | undefined) ?? [];
          const removed = new Set(targets.map((t) => t.itemId));
          currentUnread = currentUnread.filter((u) => !removed.has(u.id));
          return { action: 'mark_read', results: [], appliedCount: removed.size, failedCount: 0, undoToken: 'undo-1' };
        },
      },
    });
    await flushUi(5);

    // 1. Focus first unread row, then press Enter while target is a button (e.g., Handled tab): must NOT hijack navigation.
    const firstRow = view.container.querySelector(
      '.uinbox-unread-row[data-item-id="unread:bot:bot-1:sess-1"]',
    ) as HTMLElement;
    firstRow.focus();
    await flushUi();
    const handledTabBtn = Array.from(
      view.container.querySelectorAll('.uinbox-title-group button'),
    )[1] as HTMLButtonElement;
    handledTabBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await flushUi();
    expect(window.location.hash).toBe('#/inbox');

    // 2. Filter to Beta BOT while Alpha row was last focused, then press E: must NOT mark hidden Alpha row read.
    const betaFilter = Array.from(view.container.querySelectorAll('.uinbox-filter-pill')).find((el) =>
      el.textContent?.includes('Beta BOT'),
    ) as HTMLButtonElement;
    betaFilter.click();
    await flushUi();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', bubbles: true, cancelable: true }));
    await flushUi();
    expect(calls).toHaveLength(0);

    // 3. Clear filter and mark the first row read: row 1 must stay in place at index 0 as `leaving` above row 2.
    betaFilter.click();
    await flushUi();
    const markReadBtn = view.container.querySelector(
      '.uinbox-unread-row[data-item-id="unread:bot:bot-1:sess-1"] .uinbox-unread-hover-btn button',
    ) as HTMLButtonElement;
    markReadBtn.click();
    await flushUi(5);

    const orderedRows = Array.from(view.container.querySelectorAll('.uinbox-unread-row')) as HTMLElement[];
    expect(orderedRows.map((r) => r.dataset.itemId)).toEqual(['unread:bot:bot-1:sess-1', 'unread:bot:bot-2:sess-2']);
    expect(orderedRows[0]!.dataset.leaving).toBe('true');
    expect(orderedRows[1]!.dataset.leaving).toBeUndefined();
  });
});
