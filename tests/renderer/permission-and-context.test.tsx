import { REMOTE_PRIVILEGE_ELEVATE_CAPABILITY } from '@tidehand/remote-protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { inferWatchedScopes } from '../../src/renderer/app/query-stabilizer';
import { BotInspector } from '../../src/renderer/features/bots/BotInspector';
import {
  ContextGauge,
  resolveContextGaugeMetrics,
  resolveContextRuntimeTokens,
} from '../../src/renderer/features/bots/ContextGauge';
import { PermissionPolicyPill } from '../../src/renderer/features/bots/PermissionPolicyPill';
import type { Bot, ContextBreakdown } from '../../src/renderer/features/bots/live-types';
import { ModelCatalogPanel } from '../../src/renderer/features/settings/ModelCatalogPanel';
import { ModelDetailModal } from '../../src/renderer/features/settings/ModelDetailModal';
import type { ModelChoice, ModelConnection } from '../../src/renderer/features/settings/model-types';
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
    const trustedItem = menuItems.find((el) => el.textContent?.includes('Full access'));
    expect(trustedItem).toBeDefined();

    // Selecting Full access opens the confirmation modal rather than saving immediately.
    trustedItem?.click();
    await flushUi();
    expect(view.bridge.calls.some((call) => call.action === 'bots.save')).toBe(false);

    const footerButtons = Array.from(
      view.container.querySelectorAll('.dialog-footer-actions button'),
    ) as HTMLButtonElement[];
    const dialogCancel = footerButtons.at(0);
    const dialogConfirm = footerButtons.at(-1);
    expect(dialogCancel?.hasAttribute('autofocus')).toBe(true);
    expect(dialogConfirm?.classList.contains('danger')).toBe(true);
    expect(dialogConfirm).toBeDefined();
    dialogConfirm?.click();
    await flushUi();

    const saveCall = view.bridge.calls.find((call) => call.action === 'bots.save');
    expect(saveCall?.input).toMatchObject({
      id: 'bot-policy-1',
      expectedVersion: 3,
      permissionPolicy: 'trusted',
    });
  });

  const ownerAcl = {
    principalId: 'owner',
    displayName: 'Owner',
    preset: 'owner' as const,
    isOwner: true,
    aclVersion: 1,
    botModes: {},
    flowModes: {},
    capabilities: {
      canApproveTools: 'full' as const,
      workspaceBrowseAndDiff: true,
      workspaceApplyUndo: true,
      artifactDownload: true,
      attachmentUpload: true,
      canSelectBotModel: true,
      canToggleSchedules: true,
    },
  };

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
        effectiveAcl: ownerAcl,
      },
    });
    await flushUi();

    const pill = view.container.querySelector('button.composer-policy-pill') as HTMLButtonElement;
    pill.click();
    await flushUi();

    const trustedItem = Array.from(view.container.querySelectorAll('[role="menuitemradio"]')).find((el) =>
      el.textContent?.includes('Full access'),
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
        effectiveAcl: ownerAcl,
        capabilities: ['mobile-manage-v1', REMOTE_PRIVILEGE_ELEVATE_CAPABILITY],
      },
    });
    await flushUi();

    const pill = view.container.querySelector('button.composer-policy-pill') as HTMLButtonElement;
    pill.click();
    await flushUi();

    const trustedItem = Array.from(view.container.querySelectorAll('[role="menuitemradio"]')).find((el) =>
      el.textContent?.includes('Full access'),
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

  it('scales soft-capped 1M models to 500K, draws the auto-compact threshold mark, and toggles extended context in popover and inspector', async () => {
    const softCappedData: ContextBreakdown = {
      usedTokens: 380_000,
      windowTokens: 1_048_576,
      effectiveAutoCompactWindow: 500_000,
      autoCompactAtTokens: 400_000,
      allowExtendedContextWindow: false,
      estimated: false,
      messageCount: 12,
      compactedCount: 0,
      categories: {
        system: 8_000,
        memory: 4_000,
        tools: 20_000,
        skills: 2_000,
        messages: 346_000,
      },
    };
    const m = resolveContextGaugeMetrics(softCappedData);
    expect(m.meterWindowTokens).toBe(500_000);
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
    expect(dialog.textContent).toContain('380K / 500K');
    expect(dialog.textContent).toContain('Auto-compact 400K');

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

    // Standard <=500K model (e.g. 400K) hides the popover extended-context row while preserving the threshold mark.
    const standardData: ContextBreakdown = {
      usedTokens: 200_000,
      windowTokens: 400_000,
      effectiveAutoCompactWindow: 400_000,
      autoCompactAtTokens: 320_000,
      allowExtendedContextWindow: false,
      estimated: false,
      messageCount: 6,
      compactedCount: 0,
      categories: { system: 4_000, memory: 2_000, tools: 8_000, skills: 1_000, messages: 185_000 },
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

  it('preserves stacked bar proportions above 500K soft cap, omits redacted role in remote mode, and hides toggle for non-managers', async () => {
    const overCapData: ContextBreakdown = {
      usedTokens: 700_000,
      windowTokens: 1_048_576,
      effectiveAutoCompactWindow: 500_000,
      autoCompactAtTokens: 400_000,
      allowExtendedContextWindow: false,
      estimated: false,
      messageCount: 18,
      compactedCount: 0,
      categories: {
        system: 10_000,
        memory: 5_000,
        tools: 20_000,
        skills: 5_000,
        messages: 660_000,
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
    // 660K / 700K = 94.29% (not distorted by clamping individual categories to 100% against 500K).
    expect(Number.parseFloat(msgSeg.style.width)).toBeCloseTo(94.29, 1);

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

  it('reconciles reported tool/runtime residual into stacked bar and legend, supports live source, and isolates runs:usage scope', async () => {
    const bloatedData: ContextBreakdown = {
      usedTokens: 119_000,
      windowTokens: 128_000,
      effectiveAutoCompactWindow: 128_000,
      autoCompactAtTokens: 102_400,
      allowExtendedContextWindow: false,
      estimated: false,
      reportedSource: 'live_run',
      messageCount: 1,
      compactedCount: 0,
      categories: {
        system: 2_900,
        memory: 0,
        tools: 9_000,
        skills: 1_000,
        messages: 18,
        runtime: 106_082,
      },
    };
    expect(resolveContextRuntimeTokens(bloatedData)).toBe(106_082);

    // Backwards compatibility: older remote hosts omitting categories.runtime derive the residual when reported.
    const legacyHostPayload: ContextBreakdown = {
      ...bloatedData,
      reportedSource: undefined,
      categories: {
        system: 2_900,
        memory: 0,
        tools: 9_000,
        skills: 1_000,
        messages: 18,
      },
    };
    expect(resolveContextRuntimeTokens(legacyHostPayload)).toBe(106_082);
    expect(resolveContextRuntimeTokens({ ...legacyHostPayload, estimated: true })).toBe(0);

    view = renderWithProviders(
      () => <ContextGauge botId="bot-runtime-1" sessionId="sess-1" onNewConversation={() => {}} />,
      {
        handlers: { 'conversations.context': () => bloatedData },
      },
    );
    await flushUi();

    const trigger = view.container.querySelector('button.context-gauge-trigger') as HTMLButtonElement;
    expect(trigger.classList.contains('tone-danger')).toBe(true);
    trigger.click();
    await flushUi();

    const dialog = view.container.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog.textContent).toContain('93%');
    expect(dialog.textContent).toContain('119K / 128K · live');
    expect(dialog.textContent).toContain('Tool calls & runtime');
    expect(dialog.textContent).toContain('106K');

    // Stacked segment widths sum to ~92.97%, matching the 93% header and crossing the 80% threshold mark.
    const segs = Array.from(dialog.querySelectorAll('.context-bar .ctx-seg')) as HTMLElement[];
    const totalPct = segs.reduce((sum, el) => sum + Number.parseFloat(el.style.width || '0'), 0);
    expect(totalPct).toBeCloseTo(92.97, 1);
    const runtimeSeg = dialog.querySelector('[data-testid="context-seg-runtime"]') as HTMLElement;
    expect(runtimeSeg).not.toBeNull();
    expect(Number.parseFloat(runtimeSeg.style.width)).toBeCloseTo((106_082 / 128_000) * 100, 1);

    // Manual compact stays enabled for a 1-message session when reported runtime bloat > 0 and idle.
    const compactBtn = dialog.querySelector('.context-popover-actions button') as HTMLButtonElement;
    expect(compactBtn.disabled).toBe(false);
    view.unmount();

    // Estimated-only sessions keep the 5th runtime row hidden.
    view = renderWithProviders(
      () => <ContextGauge botId="bot-runtime-1" sessionId="sess-2" onNewConversation={() => {}} />,
      {
        handlers: {
          'conversations.context': () => ({
            ...bloatedData,
            usedTokens: 12_918,
            estimated: true,
            reportedSource: undefined,
            categories: { system: 2_900, memory: 0, tools: 9_000, skills: 1_000, messages: 18, runtime: 0 },
          }),
        },
      },
    );
    await flushUi();
    (view.container.querySelector('button.context-gauge-trigger') as HTMLButtonElement).click();
    await flushUi();
    expect(view.container.querySelector('[data-testid="context-seg-runtime"]')).toBeNull();
    expect(view.container.querySelector('[data-testid="context-legend-runtime"]')).toBeNull();

    // Query stabilizer subscribes conversations.context to runs:usage without high-frequency runs:delta.
    const watched = inferWatchedScopes('conversations.context');
    expect(watched).toContain('runs:usage');
    expect(watched).not.toContain('runs:delta');
  });

  it('keeps mixed-version legacy 400K toggle visible when enabled and gates 500K cap copy in ModelCatalogPanel & ModelDetailModal', async () => {
    const legacyEnabled400k = resolveContextGaugeMetrics({
      usedTokens: 150_000,
      windowTokens: 400_000,
      effectiveAutoCompactWindow: 400_000,
      autoCompactAtTokens: 320_000,
      allowExtendedContextWindow: true,
      estimated: false,
      messageCount: 6,
      compactedCount: 0,
      categories: { system: 4_000, memory: 2_000, tools: 8_000, skills: 1_000, messages: 135_000 },
    });
    expect(legacyEnabled400k.isSoftCapped).toBe(false);
    expect(legacyEnabled400k.supportsExtendedContext).toBe(true);

    const conn: ModelConnection = {
      id: 'conn-cap-ui',
      version: 1,
      name: 'Direct API',
      kind: 'pi',
      enabled: true,
      identityEpoch: 1,
      hasCredential: true,
    };
    const model400k: ModelChoice = {
      id: 'gpt-5.5',
      connectionId: conn.id,
      name: 'GPT-5.5',
      modelKey: 'conn-cap-ui/gpt-5.5',
      contextWindow: 400_000,
      maxOutput: 128_000,
    };
    const model1m: ModelChoice = {
      id: 'claude-opus-5',
      connectionId: conn.id,
      name: 'Claude Opus 5',
      modelKey: 'conn-cap-ui/claude-opus-5',
      contextWindow: 1_000_000,
      maxOutput: 64_000,
    };

    view = renderWithProviders(
      () => <ModelCatalogPanel connection={conn} models={[model400k, model1m]} onAddModel={() => {}} />,
      { handlers: {} },
    );
    await flushUi();
    const rows = [...view.container.querySelectorAll('.catalogue-row')];
    const row400k = rows.find((el) => el.textContent?.includes('GPT-5.5'));
    const row1m = rows.find((el) => el.textContent?.includes('Claude Opus 5'));
    expect(row400k).toBeDefined();
    expect(row1m).toBeDefined();
    expect(row400k?.textContent).not.toContain('500K default cap');
    expect(row1m?.textContent).toContain('500K default cap');
    view.unmount();

    // ModelDetailModal hides the 500K soft-cap hint for 400K models and displays it for 1M models.
    view = renderWithProviders(() => <ModelDetailModal model={model400k} connectionEnabled onClose={() => {}} />, {
      handlers: {},
    });
    await flushUi();
    expect(view.container.textContent).not.toContain('500K soft cap');
    view.unmount();

    view = renderWithProviders(() => <ModelDetailModal model={model1m} connectionEnabled onClose={() => {}} />, {
      handlers: {},
    });
    await flushUi();
    expect(view.container.textContent).toContain('500K soft cap');
  });
});
