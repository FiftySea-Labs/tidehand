import type { UnifiedInboxItem, UnifiedInboxSnapshot } from '@tidehand/remote-protocol';
import { afterEach, describe, expect, it } from 'vitest';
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
      unread: 2,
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

  it('switches cleanly between Pending, Unread, and Handled tabs', async () => {
    view = renderWithProviders(() => <InboxPage />, {
      handlers: {
        'inbox.snapshot': () => makeSnapshot(),
        'bots.list': () => [{ id: 'bot-1', name: 'Ops BOT', archived: false }],
      },
    });
    await flushUi(5);

    const tabButtons = Array.from(view.container.querySelectorAll('.uinbox-title-group button')) as HTMLButtonElement[];
    expect(tabButtons).toHaveLength(3);

    tabButtons[1]!.click();
    await flushUi();
    expect(view.container.textContent).toContain('All staging checks passed.');

    tabButtons[2]!.click();
    await flushUi();
    expect(view.container.textContent).toContain('Previous deploy check');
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
});
