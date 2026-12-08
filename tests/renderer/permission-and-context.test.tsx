import { REMOTE_PRIVILEGE_ELEVATE_CAPABILITY } from '@tidehand/remote-protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BotInspector } from '../../src/renderer/features/bots/BotInspector';
import { ContextGauge, resolveContextGaugeMetrics } from '../../src/renderer/features/bots/ContextGauge';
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

  it('allows owner trusted policy upgrade over remote relay when host advertises remote-privilege-elevate-v1', async () => {
    const now = Date.now();
    view = renderWithProviders(() => <PermissionPolicyPill bot={makeBot()} sessionId="sess-1" />, {
      handlers: {
        'bots.save': () => ({ ok: true }),
      },
      remoteHost: {
        hostId: 'host-remote-2',
        alias: 'Studio Mac',
        hostName: 'Studio Mac',
        fingerprint: 'a9f4c2e8b10d',
        relayUrl: 'https://relay.tidehand.app',
        pairedAt: now - 60_000,
        connectionState: { kind: 'online', route: 'relay', connectedAt: now - 10_000 },
        route: 'relay',
        subscriptionMode: 'full',
        pendingAttentionCount: 0,
        capabilities: ['mobile-manage-v1', REMOTE_PRIVILEGE_ELEVATE_CAPABILITY],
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

    // Confirmation modal opens before committing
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
      confirmedHighRisk: true,
    });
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

  it('scales soft-capped 1M models to 200K, draws the auto-compact threshold mark, and toggles extended context in popover and inspector', async () => {
    const softCappedData: ContextBreakdown = {
      usedTokens: 152_000,
      windowTokens: 1_048_576,
      effectiveAutoCompactWindow: 200_000,
      autoCompactAtTokens: 160_000,
      allowExtendedContextWindow: false,
      estimated: false,
      messageCount: 12,
      compactedCount: 0,
      categories: {
        system: 8_000,
        memory: 4_000,
        tools: 20_000,
        skills: 2_000,
        messages: 118_000,
      },
    };
    const m = resolveContextGaugeMetrics(softCappedData);
    expect(m.meterWindowTokens).toBe(200_000);
    expect(m.percent).toBe(76);
    expect(m.tone).toBe('warning');
    expect(m.thresholdPct).toBe(80);
    expect(m.isSoftCapped).toBe(true);
    expect(m.supportsExtendedContext).toBe(true);

    const bot = makeBot({ id: 'bot-ext-1', version: 4, allowExtendedContextWindow: false });
    view = renderWithProviders(() => <ContextGauge botId={bot.id} sessionId="sess-1" onNewConversation={() => {}} />, {
      handlers: {
        'conversations.context': () => softCappedData,
        'bots.get': () => bot,
        'bots.save': (input) => ({ ...bot, ...(input as Partial<Bot>), version: 5 }),
      },
    });
    await flushUi();

    const trigger = view.container.querySelector('button.context-gauge-trigger') as HTMLButtonElement;
    expect(trigger.classList.contains('tone-warning')).toBe(true);
    trigger.click();
    await flushUi();

    const dialog = view.container.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog.textContent).toContain('76%');
    expect(dialog.textContent).toContain('152K / 200K');
    expect(dialog.textContent).toContain('Auto-compact 160K');

    const thresholdMark = dialog.querySelector('[data-testid="context-auto-compact-threshold"]') as HTMLElement;
    expect(thresholdMark).not.toBeNull();
    expect(Number.parseFloat(thresholdMark.style.left)).toBeCloseTo(80, 2);

    const popoverToggle = dialog.querySelector(
      '[data-testid="context-popover-extended-toggle"] button[role="switch"]',
    ) as HTMLButtonElement;
    expect(popoverToggle).not.toBeNull();
    expect(popoverToggle.getAttribute('aria-checked')).toBe('false');
    popoverToggle.click();
    await flushUi();

    const saveFromPopover = view.bridge.calls.find((call) => call.action === 'bots.save');
    expect(saveFromPopover?.input).toMatchObject({
      id: 'bot-ext-1',
      expectedVersion: 4,
      allowExtendedContextWindow: true,
    });
    view.unmount();

    // Standard 128K model hides the popover extended-context row while preserving the threshold mark.
    const standardData: ContextBreakdown = {
      usedTokens: 64_000,
      windowTokens: 128_000,
      effectiveAutoCompactWindow: 128_000,
      autoCompactAtTokens: 102_400,
      allowExtendedContextWindow: false,
      estimated: false,
      messageCount: 6,
      compactedCount: 0,
      categories: { system: 4_000, memory: 2_000, tools: 8_000, skills: 1_000, messages: 49_000 },
    };
    view = renderWithProviders(() => <ContextGauge botId={bot.id} sessionId="sess-1" onNewConversation={() => {}} />, {
      handlers: { 'conversations.context': () => standardData },
    });
    await flushUi();
    (view.container.querySelector('button.context-gauge-trigger') as HTMLButtonElement).click();
    await flushUi();
    expect(view.container.querySelector('[data-testid="context-auto-compact-threshold"]')).not.toBeNull();
    expect(view.container.querySelector('[data-testid="context-popover-extended-toggle"]')).toBeNull();
    view.unmount();

    // BotInspector Runtime section exposes the Extended context switch and saves allowExtendedContextWindow.
    view = renderWithProviders(() => <BotInspector bot={bot} />, {
      handlers: {
        'memory.list': () => [],
        'models.list': () => ({ connections: [], catalog: [], routes: [], defaults: {} }),
        'bots.list': () => [bot],
        'flows.list': () => [],
        'skills.list': () => [],
        'skills.listExecutor': () => ({ skills: [], optOutIds: [] }),
        'tools.list': () => [],
        'mcp.list': () => [],
        'computer.listOptOuts': () => [],
        'grants.list': () => [],
        'workspace.listFolders': () => ({ folders: [] }),
        'schedules.list': () => ({ rules: [] }),
        'watchers.list': () => [],
        'waits.list': () => [],
        'webhooks.list': () => [],
        'proactive.getConfig': () => ({ enabled: false }),
        'bots.save': (input) => ({ ...bot, ...(input as Partial<Bot>), version: 5 }),
      },
    });
    await flushUi();

    const inspectorSwitch = view.container.querySelector(
      '[data-inspector-target="extended-context"] button[role="switch"]',
    ) as HTMLButtonElement;
    expect(inspectorSwitch).not.toBeNull();
    expect(inspectorSwitch.getAttribute('aria-checked')).toBe('false');
    inspectorSwitch.click();
    await flushUi();

    const saveFromInspector = view.bridge.calls.find((call) => call.action === 'bots.save');
    expect(saveFromInspector?.input).toMatchObject({
      id: 'bot-ext-1',
      expectedVersion: 4,
      allowExtendedContextWindow: true,
    });
  });

  it('preserves stacked bar proportions above 200K soft cap, omits redacted role in remote mode, and hides toggle for non-managers', async () => {
    const overCapData: ContextBreakdown = {
      usedTokens: 350_000,
      windowTokens: 1_048_576,
      effectiveAutoCompactWindow: 200_000,
      autoCompactAtTokens: 160_000,
      allowExtendedContextWindow: false,
      estimated: false,
      messageCount: 18,
      compactedCount: 0,
      categories: {
        system: 10_000,
        memory: 5_000,
        tools: 20_000,
        skills: 5_000,
        messages: 310_000,
      },
    };
    const now = Date.now();
    const bot = makeBot({ id: 'bot-remote-1', version: 7, role: '<host>/redacted-instructions' });
    const remoteHost = {
      hostId: 'host-remote-1',
      alias: 'Office Mac',
      hostName: 'Office Mac',
      fingerprint: 'a9f4c2e8b10d',
      relayUrl: 'https://relay.tidehand.app',
      pairedAt: now - 60_000,
      connectionState: { kind: 'online' as const, route: 'relay' as const, connectedAt: now - 10_000 },
      route: 'relay' as const,
      subscriptionMode: 'full' as const,
      pendingAttentionCount: 0,
    };

    // Remote manager: toggle is visible and saves WITHOUT sending redacted name/role.
    view = renderWithProviders(() => <ContextGauge botId={bot.id} sessionId="sess-1" onNewConversation={() => {}} />, {
      remoteHost,
      canManage: true,
      handlers: {
        'conversations.context': () => overCapData,
        'bots.get': () => bot,
        'bots.save': (input) => ({ ...bot, ...(input as Partial<Bot>), version: 8 }),
      },
    });
    await flushUi();

    (view.container.querySelector('button.context-gauge-trigger') as HTMLButtonElement).click();
    await flushUi();

    const dialog = view.container.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog.textContent).toContain('100%');
    const msgSeg = dialog.querySelector('.ctx-seg.ctx-messages') as HTMLElement;
    // 310K / 350K = 88.57% (not distorted by clamping individual categories to 100% against 200K).
    expect(Number.parseFloat(msgSeg.style.width)).toBeCloseTo(88.57, 1);

    const toggle = dialog.querySelector(
      '[data-testid="context-popover-extended-toggle"] button[role="switch"]',
    ) as HTMLButtonElement;
    expect(toggle).not.toBeNull();
    toggle.click();
    await flushUi();

    const saveCall = view.bridge.calls.find((call) => call.action === 'bots.save');
    expect(saveCall?.input).toEqual({
      id: 'bot-remote-1',
      expectedVersion: 7,
      allowExtendedContextWindow: true,
    });
    expect(Object.hasOwn(saveCall?.input as object, 'role')).toBe(false);
    expect(Object.hasOwn(saveCall?.input as object, 'name')).toBe(false);
    view.unmount();

    // Remote non-manager: popover hides the extended-context toggle cleanly.
    view = renderWithProviders(() => <ContextGauge botId={bot.id} sessionId="sess-1" onNewConversation={() => {}} />, {
      remoteHost,
      canManage: false,
      handlers: {
        'conversations.context': () => overCapData,
      },
    });
    await flushUi();
    (view.container.querySelector('button.context-gauge-trigger') as HTMLButtonElement).click();
    await flushUi();
    expect(view.container.querySelector('[data-testid="context-popover-extended-toggle"]')).toBeNull();
  });
});
