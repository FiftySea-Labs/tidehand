import type { ProactiveAuditLogPublic, ProactiveConfigPublic } from '@tidehand/remote-protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProactiveCheckinSubpage } from '../../src/renderer/features/operations/ProactiveCheckinSubpage';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

describe('ProactiveCheckinSubpage (Initiative UX)', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
  });

  it('shows waiting-for-focus notice and triggers proactive.bootstrapNow when focus ledger is empty', async () => {
    const bootstrapSpy = vi.fn(() => ({ started: true, runId: 'boot-1' }));
    const emptyCfg: ProactiveConfigPublic = {
      id: 'bot-adou',
      version: 3,
      botId: 'bot-adou',
      enabled: true,
      rhythm: 'balanced',
      cadence: '4h',
      autoCaptureLoops: true,
      checklistItems: [],
      openLoops: [],
      dailyNotificationCap: 5,
      dailyTokenBudget: 200_000,
      updatedAt: Date.now(),
      readinessState: 'waiting_for_focus',
      activeFocusCount: 0,
      openLoopCount: 0,
    };

    view = renderWithProviders(() => <ProactiveCheckinSubpage botId="bot-adou" archived={false} />, {
      handlers: {
        'proactive.getConfig': () => emptyCfg,
        'proactive.listAuditLogs': () => [],
        'proactive.bootstrapNow': bootstrapSpy,
      },
    });
    await flushUi();

    expect(view.container.textContent).toContain('Needs focus items');
    const suggestBtn = view.container.querySelector<HTMLButtonElement>('button.proactive-notice-action');
    expect(suggestBtn).not.toBeNull();
    suggestBtn!.click();
    await flushUi();
    expect(bootstrapSpy).toHaveBeenCalledWith({ botId: 'bot-adou' });
  });

  it('renders suggested focus items, open loops with pin/dismiss, and 7-day log innerNote', async () => {
    const manageLoopSpy = vi.fn(() => ({ ok: true }));
    const now = Date.now();
    const activeCfg: ProactiveConfigPublic = {
      id: 'bot-adou',
      version: 5,
      botId: 'bot-adou',
      enabled: true,
      rhythm: 'balanced',
      cadence: '4h',
      autoCaptureLoops: true,
      checklistItems: [
        {
          id: 'focus-1',
          text: 'Watch scheduled runs for failures',
          enabled: true,
          origin: 'bootstrap',
          updatedAt: now,
        },
      ],
      openLoops: [
        {
          id: 'loop-1',
          title: 'Confirm Thursday release checklist',
          context: 'Mentioned in recent chat',
          origin: 'conversation',
          revisitAt: now + 3_600_000,
          expiresAt: now + 5 * 86_400_000,
          status: 'open',
          createdAt: now,
          updatedAt: now,
        },
      ],
      dailyNotificationCap: 5,
      dailyTokenBudget: 200_000,
      nextCheckAt: now + 7_200_000,
      updatedAt: now,
      readinessState: 'active',
      activeFocusCount: 1,
      openLoopCount: 1,
    };

    const logs: ProactiveAuditLogPublic[] = [
      {
        id: 'log-1',
        botId: 'bot-adou',
        triggerKind: 'heartbeat',
        sourceLabel: 'Initiative setup',
        outcome: 'bootstrapped',
        innerNote: 'Prepared 1 steward focus item from role and recent chats.',
        toolsUsed: [],
        dataSources: ['Role', 'Recent chat'],
        tokensUsed: 180,
        createdAt: now - 60_000,
      },
      {
        id: 'log-2',
        botId: 'bot-adou',
        triggerKind: 'heartbeat',
        sourceLabel: 'Initiative',
        outcome: 'queued_briefing',
        innerNote: 'Bundled low-urgency update for calm briefing.',
        toolsUsed: [],
        dataSources: ['Workspace'],
        tokensUsed: 240,
        createdAt: now - 30_000,
      },
    ];

    view = renderWithProviders(() => <ProactiveCheckinSubpage botId="bot-adou" archived={false} />, {
      handlers: {
        'proactive.getConfig': () => activeCfg,
        'proactive.listAuditLogs': () => logs,
        'proactive.manageLoop': manageLoopSpy,
      },
    });
    await flushUi();

    expect(view.container.textContent).toContain('Watch scheduled runs for failures');
    expect(view.container.textContent).toContain('Suggested');
    expect(view.container.textContent).toContain('Confirm Thursday release checklist');
    expect(view.container.textContent).toContain('Initial setup');
    expect(view.container.textContent).toContain('Bundled for briefing');
    expect(view.container.textContent).toContain('Prepared 1 steward focus item from role and recent chats.');

    const loopBtns = Array.from(view.container.querySelectorAll<HTMLButtonElement>('button.proactive-loop-btn'));
    expect(loopBtns.length).toBe(2);
    loopBtns[0]!.click();
    await flushUi();
    expect(manageLoopSpy).toHaveBeenCalledWith({
      botId: 'bot-adou',
      expectedVersion: 5,
      loopId: 'loop-1',
      action: 'promote',
    });
  });

  it('hides bootstrap failure banner and keeps Check in now visible when manual focus items exist (P0-4)', async () => {
    const runNowSpy = vi.fn(() => ({ started: true, runId: 'hb-1' }));
    const now = Date.now();
    const recoveredCfg: ProactiveConfigPublic = {
      id: 'bot-adou',
      version: 6,
      botId: 'bot-adou',
      enabled: true,
      rhythm: 'balanced',
      cadence: '4h',
      autoCaptureLoops: true,
      bootstrapStatus: 'failed',
      checklistItems: [
        {
          id: 'manual-1',
          text: 'Watch release pipeline',
          enabled: true,
          origin: 'user',
          updatedAt: now,
        },
      ],
      openLoops: [],
      dailyNotificationCap: 5,
      dailyTokenBudget: 200_000,
      nextCheckAt: now + 7_200_000,
      updatedAt: now,
      readinessState: 'active',
      activeFocusCount: 1,
      openLoopCount: 0,
    };

    view = renderWithProviders(() => <ProactiveCheckinSubpage botId="bot-adou" archived={false} />, {
      handlers: {
        'proactive.getConfig': () => recoveredCfg,
        'proactive.listAuditLogs': () => [],
        'proactive.runCheckNow': runNowSpy,
      },
    });
    await flushUi();

    expect(view.container.querySelector('.proactive-notice-card')).toBeNull();
    const runNowBtn = view.container.querySelector<HTMLButtonElement>('button.proactive-run-now-btn');
    expect(runNowBtn).not.toBeNull();
    runNowBtn!.click();
    await flushUi();
    expect(runNowSpy).toHaveBeenCalledWith({ botId: 'bot-adou' });
  });
});
