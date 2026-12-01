import type { Message } from '../../i18n/en';

export interface ExampleFlow {
  id: 'weekly' | 'review';
  name: Message;
  goal: Message;
  steps: readonly Message[];
  input: Message;
  output: Message;
  lastRun?: 'brief-01' | 'review-01';
}

export const exampleFlows: readonly ExampleFlow[] = [
  {
    id: 'weekly',
    name: 'weeklyFlow',
    goal: 'weeklyGoal',
    steps: ['weeklyStep1', 'weeklyStep2', 'weeklyStep3'],
    input: 'weeklyInput',
    output: 'weeklyOutput',
    lastRun: 'brief-01',
  },
  {
    id: 'review',
    name: 'reviewFlow',
    goal: 'reviewGoal',
    steps: ['reviewStep1', 'reviewStep2'],
    input: 'reviewInput',
    output: 'reviewOutput',
    lastRun: 'review-01',
  },
];
