import { afterEach, describe, expect, it } from 'vitest';
import type { Bot } from '../../src/renderer/features/bots/live-types';
import { DesktopSchedules } from '../../src/renderer/features/operations/DesktopSchedules';
import { EntityAutomationSection } from '../../src/renderer/features/operations/EntityAutomationSection';
import type { Occurrence, Schedule } from '../../src/renderer/features/operations/live-types';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

function makeBot(id: string, name: string): Bot {
  return {
    id,
    version: 1,
    name,
    role: 'assistant',
    archived: false,
    updatedAt: 1,
  } as unknown as Bot;
}

function makeRule(overrides: Partial<Schedule> & { id: string; name: string }): Schedule {
  return {
    version: 3,
    owner: { kind: 'bot', id: 'bot-1' },
    mode: 'bot',
    targetId: 'bot-1',
    timeZone: 'Asia/Shanghai',
    frequency: 'daily',
    time: '09:00',
    enabled: true,
    ...overrides,
  };
}

describe('Desktop schedule manual trigger history alignment', () => {
  const views: RenderedView[] = [];

  afterEach(() => {
    while (views.length > 0) {
      views.pop()?.unmount();
    }
  });

  it('DesktopSchedules detail renders unified chronologically ordered occurrences with manual trigger labels and real runStatus', async () => {
    const rule = makeRule({ id: 'sched-1', name: 'Morning Digest' });
    const unifiedOccurrences: Occurrence[] = [
      {
        id: 'sched-1:trial:req-2',
        scheduleId: 'sched-1',
        scheduledForUtc: Date.UTC(2026, 11, 9, 7, 18, 20),
        actualStartedAt: Date.UTC(2026, 11, 9, 7, 18, 21),
        nominalLocal: '2026-12-09T15:18',
        status: 'claimed',
        trigger: 'schedule_trial',
        runId: 'run-trial-1',
        runStatus: 'succeeded',
      },
      {
        id: 'sched-1:1796778000000',
        scheduleId: 'sched-1',
        scheduledForUtc: Date.UTC(2026, 11, 9, 1, 0, 0),
        actualStartedAt: Date.UTC(2026, 11, 9, 1, 0, 1),
        nominalLocal: '2026-12-09T09:00',
        status: 'claimed',
        runId: 'run-auto-1',
        runStatus: 'failed',
      },
    ];

    const view = renderWithProviders(
      () => <DesktopSchedules id="sched-1" bots={[makeBot('bot-1', 'Digest Bot')]} flows={[]} onNew={() => {}} />,
      {
        language: 'en',
        handlers: {
          'schedules.list': () => ({ rules: [rule], occurrences: unifiedOccurrences }),
          'schedules.occurrences': () => unifiedOccurrences,
        },
      },
    );
    views.push(view);
    await flushUi(4);

    const rows = Array.from(view.container.querySelectorAll('li.live-row'));
    expect(rows.length).toBe(2);
    // Newest manual run appears FIRST, ahead of the earlier automated run.
    expect(rows[0]?.textContent).toContain('2026-12-09 15:18');
    expect(rows[0]?.textContent).toContain('Test run');
    expect(rows[0]?.textContent).toContain('Succeeded');

    expect(rows[1]?.textContent).toContain('2026-12-09 09:00');
    expect(rows[1]?.textContent).toContain('Scheduled');
    expect(rows[1]?.textContent).toContain('Failed');
  });

  it('DesktopSchedules list clears stale Last failed badge when a newer manual trigger succeeded', async () => {
    const rule = makeRule({ id: 'sched-1', name: 'Morning Digest' });
    const occurrences: Occurrence[] = [
      {
        id: 'sched-1:trial:req-2',
        scheduleId: 'sched-1',
        scheduledForUtc: Date.UTC(2026, 11, 9, 7, 18, 20),
        actualStartedAt: Date.UTC(2026, 11, 9, 7, 18, 21),
        nominalLocal: '2026-12-09T15:18',
        status: 'claimed',
        trigger: 'schedule_trial',
        runId: 'run-trial-1',
        runStatus: 'succeeded',
      },
      {
        id: 'sched-1:1796778000000',
        scheduleId: 'sched-1',
        scheduledForUtc: Date.UTC(2026, 11, 9, 1, 0, 0),
        actualStartedAt: Date.UTC(2026, 11, 9, 1, 0, 1),
        nominalLocal: '2026-12-09T09:00',
        status: 'claimed',
        runId: 'run-auto-1',
        runStatus: 'failed',
      },
    ];

    const view = renderWithProviders(
      () => <DesktopSchedules bots={[makeBot('bot-1', 'Digest Bot')]} flows={[]} onNew={() => {}} />,
      {
        language: 'en',
        handlers: {
          'schedules.list': () => ({ rules: [rule], occurrences }),
        },
      },
    );
    views.push(view);
    await flushUi(4);

    expect(view.container.querySelector('.schedule-issue-pill')).toBeNull();
  });

  it('EntityAutomationSection inspector displays manual trigger records with real runStatus', async () => {
    const rule = makeRule({ id: 'sched-1', name: 'Morning Digest' });
    const occs: Occurrence[] = [
      {
        id: 'sched-1:trial:req-9',
        scheduleId: 'sched-1',
        scheduledForUtc: Date.UTC(2026, 11, 9, 7, 18, 20),
        actualStartedAt: Date.UTC(2026, 11, 9, 7, 18, 21),
        nominalLocal: '2026-12-09T15:18',
        status: 'claimed',
        trigger: 'schedule_trial',
        runId: 'run-trial-9',
        runStatus: 'succeeded',
      },
    ];

    const view = renderWithProviders(
      () => <EntityAutomationSection owner={{ kind: 'bot', id: 'bot-1' }} archived={false} />,
      {
        language: 'en',
        handlers: {
          'schedules.list': () => ({ rules: [rule], occurrences: occs }),
          'schedules.occurrences': () => occs,
          'schedules.readiness': () => ({ ready: true, issues: [] }),
          'webhooks.list': () => [],
          'proactive.getConfig': () => ({ enabled: false, checklistItems: [] }),
          'watchers.list': () => [],
          'waits.list': () => [],
          'bots.list': () => [makeBot('bot-1', 'Digest Bot')],
          'flows.list': () => [],
        },
      },
    );
    views.push(view);
    await flushUi(4);

    const expandBtn = view.container.querySelector<HTMLButtonElement>('button.entity-schedule-main');
    expect(expandBtn).toBeTruthy();
    expandBtn!.click();
    await flushUi(4);

    const occRow = view.container.querySelector('li.entity-occ-row');
    expect(occRow).toBeTruthy();
    expect(occRow?.textContent).toContain('2026-12-09 15:18');
    expect(occRow?.textContent).toContain('Test run');
    expect(occRow?.textContent).toContain('Succeeded');
  });
});
