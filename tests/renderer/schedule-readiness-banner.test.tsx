import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AttentionItem } from '../../src/renderer/features/operations/live-types';
import { ScheduleReadinessBanner } from '../../src/renderer/features/operations/ScheduleReadinessBanner';
import { AttentionCardView } from '../../src/renderer/shared/execution/AttentionCardView';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

describe('Scheduled permission readiness UI', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
  });

  it('shows scheduled-run hint on interactive approval cards when hasEnabledSchedule is true', async () => {
    const item: AttentionItem = {
      id: 'att-sched-hint',
      version: 1,
      runId: 'run-manual-1',
      kind: 'approval',
      status: 'pending',
      createdAt: Date.now(),
      expiresAt: Date.now() + 10 * 60_000,
      details: {
        type: 'object_action',
        toolName: 'invoke_bot',
        flowId: 'flow-daily-sync',
        flowName: 'Daily Reading Sync',
        executor: { kind: 'flow', id: 'flow-daily-sync' },
        executorPermissionPolicy: 'ask',
        riskLevel: 'medium',
        reason: 'TOOL_APPROVAL_REQUIRED',
        hasEnabledSchedule: true,
      },
    };

    view = renderWithProviders(() => (
      <AttentionCardView item={item} surface="inline" pending={true} onRespond={vi.fn()} onUpgradeTrusted={vi.fn()} />
    ));
    await flushUi();

    expect(view.container.textContent).toContain('Scheduled runs do not pause for approval.');
  });

  it('renders readiness blocker and upgrades target BOT to trusted after confirmation', async () => {
    let upgraded = false;
    view = renderWithProviders(
      () => <ScheduleReadinessBanner target={{ kind: 'flow', id: 'flow-daily' }} active={true} />,
      {
        handlers: {
          'schedules.readiness': () =>
            upgraded
              ? { ready: true, target: { kind: 'flow', id: 'flow-daily' }, targetName: 'Daily Sync', blockers: [] }
              : {
                  ready: false,
                  target: { kind: 'flow', id: 'flow-daily' },
                  targetName: 'Daily Sync',
                  blockers: [
                    {
                      code: 'FLOW_CHILD_BOT_NOT_TRUSTED',
                      severity: 'warning',
                      executor: { kind: 'bot', id: 'bot-reader' },
                      executorName: 'Reader Bot',
                      currentPolicy: 'workspace_auto',
                      canUpgradeToTrusted: true,
                      stepId: 's1',
                      stepTitle: 'Sync',
                    },
                  ],
                },
          'bots.list': () => [
            {
              id: 'bot-reader',
              version: 2,
              name: 'Reader Bot',
              role: 'Read stats',
              archived: false,
              permissionPolicy: upgraded ? 'trusted' : 'workspace_auto',
            },
          ],
          'bots.save': () => {
            upgraded = true;
            return { id: 'bot-reader', version: 3, permissionPolicy: 'trusted' };
          },
        },
      },
    );
    await flushUi();

    const bannerText = view.container.textContent ?? '';
    expect(bannerText).toContain('Reader Bot');

    const trigger = view.container.querySelector('button.run-diag-pill-link') as HTMLButtonElement | null;
    expect(trigger).not.toBeNull();
    trigger?.click();
    await flushUi();

    const confirmBtns = Array.from(document.querySelectorAll('.dialog-footer-actions button')) as HTMLButtonElement[];
    confirmBtns.at(-1)?.click();
    await flushUi();
    await flushUi();

    expect(
      view.bridge.calls.some(
        (c) =>
          c.action === 'bots.save' &&
          (c.input as { id?: string; permissionPolicy?: string } | undefined)?.id === 'bot-reader' &&
          (c.input as { permissionPolicy?: string } | undefined)?.permissionPolicy === 'trusted',
      ),
    ).toBe(true);
  });

  it('handles malformed or empty schedules.readiness payloads without throwing', async () => {
    view = renderWithProviders(() => <ScheduleReadinessBanner target={{ kind: 'bot', id: 'bot-1' }} active={true} />, {
      handlers: {
        'schedules.readiness': () => ({}),
      },
    });
    await flushUi();

    expect(view.container.querySelector('.schedule-readiness-stack')).toBeNull();
  });

  it('surfaces an error notice instead of succeeding when the target BOT was archived', async () => {
    view = renderWithProviders(
      () => <ScheduleReadinessBanner target={{ kind: 'flow', id: 'flow-daily' }} active={true} />,
      {
        handlers: {
          'schedules.readiness': () => ({
            ready: false,
            target: { kind: 'flow', id: 'flow-daily' },
            targetName: 'Daily Sync',
            blockers: [
              {
                code: 'FLOW_CHILD_BOT_NOT_TRUSTED',
                severity: 'warning',
                executor: { kind: 'bot', id: 'bot-archived' },
                executorName: 'Archived Bot',
                currentPolicy: 'workspace_auto',
                canUpgradeToTrusted: true,
              },
            ],
          }),
          'bots.list': () => [
            {
              id: 'bot-archived',
              version: 2,
              name: 'Archived Bot',
              role: 'Archived',
              archived: true,
              permissionPolicy: 'workspace_auto',
            },
          ],
        },
      },
    );
    await flushUi();

    const trigger = view.container.querySelector('button.run-diag-pill-link') as HTMLButtonElement | null;
    trigger?.click();
    await flushUi();

    const confirmBtns = Array.from(document.querySelectorAll('.dialog-footer-actions button')) as HTMLButtonElement[];
    confirmBtns.at(-1)?.click();
    await flushUi();
    await flushUi();

    expect(view.bridge.calls.some((c) => c.action === 'bots.save')).toBe(false);
    const alert = view.container.querySelector('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert?.textContent).toContain('BOT_ARCHIVED');
  });
});
