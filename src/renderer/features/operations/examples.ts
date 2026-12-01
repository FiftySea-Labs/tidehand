import type { Message } from '../../i18n/en';

export interface ExampleSchedule {
  id: 'monday' | 'friday';
  name: Message;
  when: Message;
  next: Message;
  mode: 'botMode' | 'flowMode';
  executor: Message;
  enabled: boolean;
  timezone: string;
}
export const exampleSchedules: readonly ExampleSchedule[] = [
  {
    id: 'monday',
    name: 'mondaySchedule',
    when: 'mondayTime',
    next: 'mondayNext',
    mode: 'botMode',
    executor: 'harbor',
    enabled: true,
    timezone: 'America/Los_Angeles',
  },
  {
    id: 'friday',
    name: 'fridaySchedule',
    when: 'fridayTime',
    next: 'fridayNext',
    mode: 'flowMode',
    executor: 'weeklyFlow',
    enabled: false,
    timezone: 'America/Los_Angeles',
  },
];

export interface ExampleRun {
  id: 'brief-01' | 'review-01';
  flowId: 'weekly' | 'review';
  name: Message;
  status: 'completed' | 'waiting';
  origin: 'manual' | 'scheduled';
  input: Message;
  output: Message;
}

export const exampleRuns: readonly ExampleRun[] = [
  {
    id: 'brief-01',
    flowId: 'weekly',
    name: 'weeklyFlow',
    status: 'completed',
    origin: 'scheduled',
    input: 'weeklyInput',
    output: 'weeklyOutput',
  },
  {
    id: 'review-01',
    flowId: 'review',
    name: 'reviewFlow',
    status: 'waiting',
    origin: 'manual',
    input: 'reviewInput',
    output: 'reviewOutput',
  },
];
