import type { DesktopStaticKey } from '@tidehand/i18n/desktop';

export interface ExampleFlow {
  id: 'weekly' | 'review';
  name: DesktopStaticKey;
  goal: DesktopStaticKey;
  steps: readonly DesktopStaticKey[];
  input: DesktopStaticKey;
  output: DesktopStaticKey;
  lastRun?: 'brief-01' | 'review-01';
}

export const exampleFlows: readonly ExampleFlow[] = [
  {
    id: 'weekly',
    name: 'desktop.base.weeklyFlow',
    goal: 'desktop.base.weeklyGoal',
    steps: ['desktop.base.weeklyStep1', 'desktop.base.weeklyStep2', 'desktop.base.weeklyStep3'],
    input: 'desktop.base.weeklyInput',
    output: 'desktop.base.weeklyOutput',
    lastRun: 'brief-01',
  },
  {
    id: 'review',
    name: 'desktop.base.reviewFlow',
    goal: 'desktop.base.reviewGoal',
    steps: ['desktop.base.reviewStep1', 'desktop.base.reviewStep2'],
    input: 'desktop.base.reviewInput',
    output: 'desktop.base.reviewOutput',
    lastRun: 'review-01',
  },
];
