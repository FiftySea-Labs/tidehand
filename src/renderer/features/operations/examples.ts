import type { DesktopStaticKey } from '@tidehand/i18n/desktop';

export interface ExampleSchedule {
  id: 'monday' | 'friday';
  name: DesktopStaticKey;
  when: DesktopStaticKey;
  next: DesktopStaticKey;
  mode: 'botMode' | 'flowMode';
  executor: DesktopStaticKey;
  enabled: boolean;
  timezone: string;
}

export const exampleSchedules: readonly ExampleSchedule[] = [
  {
    id: 'monday',
    name: 'desktop.base.mondaySchedule',
    when: 'desktop.base.mondayTime',
    next: 'desktop.base.mondayNext',
    mode: 'botMode',
    executor: 'desktop.base.harbor',
    enabled: true,
    timezone: 'America/Los_Angeles',
  },
  {
    id: 'friday',
    name: 'desktop.base.fridaySchedule',
    when: 'desktop.base.fridayTime',
    next: 'desktop.base.fridayNext',
    mode: 'flowMode',
    executor: 'desktop.base.weeklyFlow',
    enabled: false,
    timezone: 'America/Los_Angeles',
  },
];

export interface ExampleRun {
  id: 'brief-01' | 'review-01';
  flowId: 'weekly' | 'review';
  name: DesktopStaticKey;
  status: 'completed' | 'waiting';
  origin: 'manual' | 'scheduled';
  input: DesktopStaticKey;
  output: DesktopStaticKey;
}

export const exampleRuns: readonly ExampleRun[] = [
  {
    id: 'brief-01',
    flowId: 'weekly',
    name: 'desktop.base.weeklyFlow',
    status: 'completed',
    origin: 'scheduled',
    input: 'desktop.base.weeklyInput',
    output: 'desktop.base.weeklyOutput',
  },
  {
    id: 'review-01',
    flowId: 'review',
    name: 'desktop.base.reviewFlow',
    status: 'waiting',
    origin: 'manual',
    input: 'desktop.base.reviewInput',
    output: 'desktop.base.reviewOutput',
  },
];
