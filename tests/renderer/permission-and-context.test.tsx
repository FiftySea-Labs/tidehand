import { afterEach, describe, expect, it, vi } from 'vitest';
import { ContextGauge } from '../../src/renderer/features/bots/ContextGauge';
import { PermissionPolicyPill } from '../../src/renderer/features/bots/PermissionPolicyPill';
import type { Bot, ContextBreakdown } from '../../src/renderer/features/bots/live-types';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

function makeBot(overrides: Partial<Bot> = {}): Bot {
  return {
    id: 'bot-policy-1',
    version: 3,
    name: 'Reviewer',
    role: 'Code review assistant',
    permissionPolicy: 'workspace_auto',
    archived: false,
    updatedAt: Date.now(),
    ...overrides,
  };
}

describe('PermissionPolicyPill and ContextGauge', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
  });

  it('requires explicit modal confirmation before switching a BOT to trusted mode', async () => {
    view = renderWithProviders(() => <PermissionPolicyPill bot={makeBot()} sessionId="sess-1" />, {
      handlers: {
        'attention.sessionApprovals': () => ({
          scopes: [{ key: 'fs:write', label: 'Workspace write' }],
        }),
        'bots.save': () => ({ ok: true }),
        'attention.clearSessionApprovals': () => ({ ok: true }),
      },
    });
    await flushUi();

    const pill = view.container.querySelector('button.composer-policy-pill') as HTMLButtonElement;
    expect(pill.textContent).toContain('+1');

    pill.click();
    await flushUi();

    const menuItems = Array.from(view.container.querySelectorAll('[role="menuitemradio"]')) as HTMLButtonElement[];
    const trustedItem = menuItems.find((el) => el.textContent?.includes('Trusted'));
    expect(trustedItem).toBeDefined();

    // Selecting Trusted opens the confirmation modal rather than saving immediately.
    trustedItem?.click();
    await flushUi();
    expect(view.bridge.calls.some((call) => call.action === 'bots.save')).toBe(false);

    const dialogConfirm = Array.from(view.container.querySelectorAll('.dialog-footer-actions button')).at(
      -1,
    ) as HTMLButtonElement;
    expect(dialogConfirm).toBeDefined();
    dialogConfirm.click();
    await flushUi();

    const saveCall = view.bridge.calls.find((call) => call.action === 'bots.save');
    expect(saveCall?.input).toMatchObject({
      id: 'bot-policy-1',
      expectedVersion: 3,
      permissionPolicy: 'trusted',
    });
  });

  it('blocks trusted policy upgrade over remote relay sessions and shows read-only toast', async () => {
    const now = Date.now();
    view = renderWithProviders(() => <PermissionPolicyPill bot={makeBot()} sessionId="sess-1" />, {
      remoteHost: {
        hostId: 'host-remote-1',
        alias: 'Office Mac',
        hostName: 'Office Mac',
        fingerprint: 'a9f4c2e8b10d',
        relayUrl: 'https://relay.tidehand.app',
        pairedAt: now - 60_000,
        connectionState: { kind: 'online', route: 'relay', connectedAt: now - 10_000 },
        route: 'relay',
        subscriptionMode: 'full',
        pendingAttentionCount: 0,
      },
    });
    await flushUi();

    const pill = view.container.querySelector('button.composer-policy-pill') as HTMLButtonElement;
    pill.click();
    await flushUi();

    const trustedItem = Array.from(view.container.querySelectorAll('[role="menuitemradio"]')).find((el) =>
      el.textContent?.includes('Trusted'),
    ) as HTMLButtonElement;
    trustedItem.click();
    await flushUi();

    expect(view.bridge.calls.some((call) => call.action === 'bots.save')).toBe(false);
    expect(view.container.querySelector('[data-testid="remote-locked-toast"]')).not.toBeNull();
  });

  it('renders context breakdown popover and triggers compaction and new chat actions', async () => {
    const onNewConversation = vi.fn();
    const contextData: ContextBreakdown = {
      usedTokens: 72_000,
      windowTokens: 100_000,
      estimated: false,
      messageCount: 8,
      compactedCount: 0,
      categories: {
        system: 8_000,
        memory: 4_000,
        tools: 6_000,
        skills: 2_000,
        messages: 52_000,
      },
    };

    view = renderWithProviders(
      () => <ContextGauge botId="bot-1" sessionId="sess-1" onNewConversation={onNewConversation} />,
      {
        handlers: {
          'conversations.context': () => contextData,
          'conversations.compact': () => ({ beforeTokens: 72_000, afterTokens: 28_000 }),
        },
      },
    );
    await flushUi();

    const trigger = view.container.querySelector('button.context-gauge-trigger') as HTMLButtonElement;
    expect(trigger.classList.contains('tone-warning')).toBe(true);

    trigger.click();
    await flushUi();

    const dialog = view.container.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog).not.toBeNull();
    expect(dialog.textContent).toContain('72%');
    expect(dialog.textContent).toContain('72.0K / 100K');

    const buttons = Array.from(dialog.querySelectorAll('.context-popover-actions button')) as HTMLButtonElement[];
    const compactBtn = buttons[0]!;
    const newChatBtn = buttons[1]!;

    compactBtn.click();
    await flushUi();

    expect(view.bridge.calls.some((call) => call.action === 'conversations.compact')).toBe(true);
    expect(dialog.textContent).toContain('72.0K → 28.0K');

    newChatBtn.click();
    await flushUi();
    expect(onNewConversation).toHaveBeenCalledTimes(1);
    expect(view.container.querySelector('[role="dialog"]')).toBeNull();
  });
});
