import assert from 'node:assert/strict';
import test from 'node:test';
import {
  dedupeScheduleReadinessBlockers,
  dedupeScheduleUpgradeTargets,
  dedupeUntrustedSkillExecutors,
  SCHEDULE_READINESS_BLOCKER_CODES,
  type ScheduleReadinessReport,
} from './schedule-readiness';

test('SCHEDULE_READINESS_BLOCKER_CODES exports all 14 canonical blocker codes', () => {
  assert.equal(SCHEDULE_READINESS_BLOCKER_CODES.length, 14);
  assert.equal(new Set(SCHEDULE_READINESS_BLOCKER_CODES).size, 14);
});

test('dedupeScheduleReadinessBlockers collapses upgradeable blockers per executor and prefers blocking severity', () => {
  const report: ScheduleReadinessReport = {
    ready: false,
    target: { kind: 'flow', id: 'f1' },
    targetName: 'Release Flow',
    blockers: [
      {
        code: 'FLOW_NOT_TRUSTED_FOR_SCHEDULE',
        severity: 'warning',
        executor: { kind: 'flow', id: 'f1' },
        executorName: 'Release Flow',
        currentPolicy: 'workspace_auto',
        canUpgradeToTrusted: true,
      },
      {
        code: 'EXECUTOR_ASK_POLICY',
        severity: 'blocking',
        executor: { kind: 'flow', id: 'f1' },
        executorName: 'Release Flow',
        currentPolicy: 'ask',
        canUpgradeToTrusted: true,
      },
      {
        code: 'FLOW_APPROVAL_STEP_BLOCKED',
        severity: 'blocking',
        executor: { kind: 'flow', id: 'f1' },
        executorName: 'Release Flow',
        currentPolicy: 'ask',
        canUpgradeToTrusted: false,
        stepId: 'step-approve',
        stepTitle: 'Confirm Deploy',
      },
      {
        code: 'WORKSPACE_SKILLS_UNTRUSTED',
        severity: 'blocking',
        executor: { kind: 'bot', id: 'b1' },
        executorName: 'Ops Bot',
        currentPolicy: 'trusted',
        canUpgradeToTrusted: false,
      },
      {
        code: 'WORKSPACE_SKILLS_UNTRUSTED',
        severity: 'blocking',
        executor: { kind: 'bot', id: 'b1' },
        executorName: 'Ops Bot',
        currentPolicy: 'trusted',
        canUpgradeToTrusted: false,
      },
    ],
  };

  const deduped = dedupeScheduleReadinessBlockers(report);
  assert.equal(deduped.length, 3);
  assert.equal(deduped[0]?.code, 'EXECUTOR_ASK_POLICY');
  assert.equal(deduped[0]?.severity, 'blocking');

  assert.deepEqual(dedupeScheduleUpgradeTargets(report), [{ kind: 'flow', id: 'f1', name: 'Release Flow' }]);

  const untrusted = dedupeUntrustedSkillExecutors(report);
  assert.equal(untrusted.length, 1);
  assert.equal(untrusted[0]?.executor.id, 'b1');

  assert.deepEqual(dedupeScheduleReadinessBlockers({ ...report, ready: true }), []);
});
