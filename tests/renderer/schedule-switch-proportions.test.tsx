import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Bot } from '../../src/renderer/features/bots/live-types';
import { DesktopSchedules } from '../../src/renderer/features/operations/DesktopSchedules';
import { EntityAutomationSection } from '../../src/renderer/features/operations/EntityAutomationSection';
import type { Schedule } from '../../src/renderer/features/operations/live-types';
import { SwitchControl } from '../../src/renderer/ui/live';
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
    version: 2,
    owner: { kind: 'bot', id: 'bot-1' },
    mode: 'bot',
    targetId: 'bot-1',
    timeZone: 'Asia/Shanghai',
    frequency: 'weekdays',
    time: '09:00',
    enabled: true,
    ...overrides,
  };
}

describe('SwitchControl sizing and DesktopSchedules row proportions', () => {
  const views: RenderedView[] = [];

  afterEach(() => {
    while (views.length > 0) {
      views.pop()?.unmount();
    }
  });

  it('SwitchControl renders default and sm variants with accessible switch semantics', async () => {
    const onChange = vi.fn();
    const view = renderWithProviders(() => (
      <div>
        <SwitchControl label="Default switch" checked={false} onChange={onChange} />
        <SwitchControl size="sm" label="Compact switch" checked={true} onChange={onChange} />
      </div>
    ));
    views.push(view);
    await flushUi(2);

    const switches = Array.from(view.container.querySelectorAll<HTMLButtonElement>('button[role="switch"]'));
    expect(switches).toHaveLength(2);
    expect(switches[0]?.classList.contains('switch-control')).toBe(true);
    expect(switches[0]?.classList.contains('switch-control--sm')).toBe(false);
    expect(switches[0]?.getAttribute('aria-checked')).toBe('false');

    expect(switches[1]?.classList.contains('switch-control')).toBe(true);
    expect(switches[1]?.classList.contains('switch-control--sm')).toBe(true);
    expect(switches[1]?.getAttribute('aria-checked')).toBe('true');

    switches[1]?.click();
    expect(onChange).toHaveBeenCalledWith(false);
  });

  it('DesktopSchedules renders compact sm switches directly in list rows and toggles schedules cleanly', async () => {
    const toggled: unknown[] = [];
    const activeRule = makeRule({
      id: 'sched-active',
      name: 'Morning Brief',
      enabled: true,
      nextAt: Date.UTC(2026, 11, 14, 1, 0),
    });
    const pausedRule = makeRule({
      id: 'sched-paused',
      name: 'Friday Digest',
      enabled: false,
    });

    const view = renderWithProviders(
      () => <DesktopSchedules bots={[makeBot('bot-1', 'Research Bot')]} flows={[]} onNew={() => {}} />,
      {
        language: 'en',
        handlers: {
          'schedules.list': () => ({ rules: [activeRule, pausedRule], occurrences: [] }),
          'schedules.setEnabled': (input) => {
            toggled.push(input);
            return { ok: true };
          },
        },
      },
    );
    views.push(view);
    await flushUi(4);

    const switches = Array.from(view.container.querySelectorAll<HTMLButtonElement>('button[role="switch"]'));
    expect(switches).toHaveLength(2);
    expect(switches[0]?.classList.contains('switch-control--sm')).toBe(true);
    expect(switches[1]?.classList.contains('switch-control--sm')).toBe(true);
    expect(view.container.querySelector('.schedule-status-badge')).toBeNull();

    switches[0]?.click();
    await flushUi(3);
    expect(toggled).toEqual([{ id: 'sched-active', expectedVersion: 2, enabled: false }]);
  });

  it('EntityAutomationSection renders compact sm switches inside inspector automation rows', async () => {
    const rule = makeRule({ id: 'sched-insp', name: 'Inspector Rule', enabled: true });
    const view = renderWithProviders(
      () => <EntityAutomationSection owner={{ kind: 'bot', id: 'bot-1' }} archived={false} />,
      {
        language: 'en',
        handlers: {
          'schedules.list': () => ({ rules: [rule], occurrences: [] }),
          'webhooks.list': () => [],
          'proactive.getConfig': () => undefined,
          'watchers.list': () => [],
          'waits.list': () => [],
          'bots.list': () => [makeBot('bot-1', 'Research Bot')],
          'flows.list': () => [],
        },
      },
    );
    views.push(view);
    await flushUi(4);

    const sw = view.container.querySelector<HTMLButtonElement>('button[role="switch"]');
    expect(sw).not.toBeNull();
    expect(sw?.classList.contains('switch-control--sm')).toBe(true);
  });
});
