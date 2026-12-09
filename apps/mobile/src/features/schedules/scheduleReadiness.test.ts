import assert from 'node:assert/strict';
import test from 'node:test';
import { buildFlowPrivilegeSaveInput, isValidPreRunGuardRelativePath } from '../flows/flowPrivilegeHelpers';
import {
  normalizeMobileFlow,
  type MobileScheduleReadinessBlockerCode,
  type MobileScheduleReadinessReport,
} from '../flows/flowStore';
import {
  dedupeScheduleUpgradeTargets,
  formatScheduleReadinessBlockerMessage,
  mergeScheduleHistoryWithTrials,
  prepareScheduleFlowInputPayload,
  sanitizeFallbackScheduleInput,
} from './scheduleReadiness';

const ALL_BLOCKER_CODES: readonly MobileScheduleReadinessBlockerCode[] = [
  'EXECUTOR_ASK_POLICY',
  'BOT_NOT_TRUSTED_FOR_SCHEDULE',
  'FLOW_NOT_TRUSTED_FOR_SCHEDULE',
  'FLOW_UNPINNED_DELEGATION_STEP',
  'FLOW_CHILD_BOT_NOT_TRUSTED',
  'FLOW_CHILD_FLOW_NOT_TRUSTED',
  'FLOW_APPROVAL_STEP_BLOCKED',
  'FLOW_MCP_GRANT_MISSING',
  'FLOW_MCP_SERVER_UNHEALTHY',
  'FLOW_MCP_DRIFT_DETECTED',
  'FLOW_MCP_IRREVERSIBLE_TOOL',
  'WORKSPACE_SKILLS_UNTRUSTED',
  'FLOW_NESTING_DEPTH_EXCEEDED',
  'FLOW_CHILD_PRIVILEGE_DRIFT',
];

test('formatScheduleReadinessBlockerMessage renders localized copy for all 14 blocker codes', () => {
  for (const code of ALL_BLOCKER_CODES) {
    const blocker = {
      code,
      severity: 'blocking' as const,
      executor: { kind: 'flow' as const, id: 'f1' },
      executorName: 'Release Flow',
      currentPolicy: 'ask' as const,
      canUpgradeToTrusted: false,
      stepTitle: 'Deploy',
      toolName: 'mcp.deploy',
      serverName: 'ProdMCP',
    };
    const en = formatScheduleReadinessBlockerMessage(blocker, 'en');
    const zh = formatScheduleReadinessBlockerMessage(blocker, 'zh-CN');
    assert.ok(en.length > 5 && !en.includes('mobile.flows.'), `EN copy invalid for ${code}: ${en}`);
    assert.ok(zh.length > 4 && !zh.includes('mobile.flows.'), `ZH copy invalid for ${code}: ${zh}`);
  }
});

test('dedupeScheduleUpgradeTargets collapses duplicate upgradeable executors cleanly', () => {
  const report: MobileScheduleReadinessReport = {
    ready: false,
    target: { kind: 'flow', id: 'f1' },
    targetName: 'Main Flow',
    blockers: [
      {
        code: 'EXECUTOR_ASK_POLICY',
        severity: 'blocking',
        executor: { kind: 'flow', id: 'f1' },
        executorName: 'Main Flow',
        currentPolicy: 'ask',
        canUpgradeToTrusted: true,
      },
      {
        code: 'FLOW_NOT_TRUSTED_FOR_SCHEDULE',
        severity: 'blocking',
        executor: { kind: 'flow', id: 'f1' },
        executorName: 'Main Flow',
        currentPolicy: 'ask',
        canUpgradeToTrusted: true,
      },
      {
        code: 'FLOW_CHILD_BOT_NOT_TRUSTED',
        severity: 'blocking',
        executor: { kind: 'bot', id: 'b1' },
        executorName: 'Researcher',
        currentPolicy: 'workspace_auto',
        canUpgradeToTrusted: true,
      },
      {
        code: 'FLOW_APPROVAL_STEP_BLOCKED',
        severity: 'blocking',
        executor: { kind: 'flow', id: 'f1' },
        executorName: 'Main Flow',
        currentPolicy: 'ask',
        canUpgradeToTrusted: false,
      },
    ],
  };

  assert.deepEqual(dedupeScheduleUpgradeTargets(report), [
    { kind: 'flow', id: 'f1', name: 'Main Flow' },
    { kind: 'bot', id: 'b1', name: 'Researcher' },
  ]);
});

test('mergeScheduleHistoryWithTrials merges schedule_trial runs newest-first, preserves trial occurrences, and deduplicates by runId', () => {
  const merged = mergeScheduleHistoryWithTrials(
    'sched-1',
    [
      {
        id: 'occ-1',
        scheduleId: 'sched-1',
        scheduleVersion: 1,
        nominalLocal: '2026-12-09T09:00',
        status: 'claimed',
        trigger: 'schedule',
        actualStartedAt: 1000,
        runId: 'run-1',
        runStatus: 'succeeded',
      },
      {
        id: 'occ-trial-persisted',
        scheduleId: 'sched-1',
        scheduleVersion: 1,
        nominalLocal: '2026-12-09T10:00',
        status: 'claimed',
        trigger: 'schedule_trial',
        actualStartedAt: 2500,
        runId: 'run-persisted-trial',
        runStatus: 'succeeded',
      },
    ],
    [
      {
        id: 'run-trial',
        status: 'succeeded',
        createdAt: 2000,
        startedAt: 2000,
        request: {
          executor: { kind: 'flow', id: 'f1' },
          trigger: 'schedule_trial',
          origin: { scheduleId: 'sched-1' },
        },
      },
      {
        id: 'run-persisted-trial',
        status: 'succeeded',
        createdAt: 2500,
        startedAt: 2500,
        request: {
          executor: { kind: 'flow', id: 'f1' },
          trigger: 'schedule_trial',
          origin: { scheduleId: 'sched-1' },
        },
      },
      {
        id: 'run-other-sched',
        status: 'succeeded',
        createdAt: 3000,
        request: {
          executor: { kind: 'flow', id: 'f1' },
          trigger: 'schedule_trial',
          origin: { scheduleId: 'sched-2' },
        },
      },
    ],
  );

  assert.equal(merged.length, 3);
  assert.equal(merged[0]?.id, 'occ-trial-persisted');
  assert.equal(merged[0]?.isTrial, true);
  assert.equal(merged[1]?.id, 'trial:run-trial');
  assert.equal(merged[1]?.isTrial, true);
  assert.equal(merged[2]?.id, 'occ-1');
  assert.equal(merged[2]?.isTrial, false);
});

test('prepareScheduleFlowInputPayload strips directory fields while validating non-directory inputs', () => {
  const fields = [
    { key: 'repoDir', name: 'repoDir', label: 'Repo', type: 'directory' as const, required: true },
    { key: 'topic', name: 'topic', label: 'Topic', type: 'text' as const, required: true },
  ];

  const valid = prepareScheduleFlowInputPayload(fields, {
    repoDir: '/Users/alice/secret',
    topic: 'Weekly release notes',
  });
  assert.deepEqual(valid.errors, {});
  assert.deepEqual(valid.payload, { topic: 'Weekly release notes' });
  assert.equal('repoDir' in valid.payload, false);

  const missing = prepareScheduleFlowInputPayload(fields, { repoDir: '/Users/alice/secret', topic: '' });
  assert.ok('topic' in missing.errors);
  assert.equal('repoDir' in missing.errors, false);
});

test('normalizeMobileFlow, buildFlowPrivilegeSaveInput, and preRunGuard relative path validator stay aligned', () => {
  const flow = normalizeMobileFlow({
    id: 'f-guard',
    version: 3,
    name: 'Guard Flow',
    hasWorkspace: true,
    workspaceLabel: 'TideHand',
    notifyPolicy: 'on_error_only',
    silentWhenNoUpdate: true,
    preRunGuard: { mode: 'file_exists', path: 'dist/report.md', applyOnManual: true },
    selection: { kind: 'direct', connectionId: 'c1', modelId: 'm1' },
  });
  assert.ok(flow);
  assert.equal(flow.hasWorkspace, true);
  assert.equal(flow.workspaceLabel, 'TideHand');
  assert.equal(flow.notifyPolicy, 'on_error_only');
  assert.deepEqual(flow.preRunGuard, { mode: 'file_exists', path: 'dist/report.md', applyOnManual: true });
  assert.deepEqual(flow.selection, { kind: 'direct', connectionId: 'c1', modelId: 'm1' });

  const clearedSelection = JSON.parse(
    JSON.stringify(
      buildFlowPrivilegeSaveInput(
        {
          ...flow,
          inputFields: [
            {
              key: 'repoDir',
              name: 'repoDir',
              label: 'Repo',
              type: 'directory',
              required: false,
              defaultValue: '<host>/TideHand',
            },
            { key: 'topic', name: 'topic', label: 'Topic', type: 'text', required: false, defaultValue: 'weekly' },
          ],
        },
        { selection: null },
      ),
    ),
  );
  assert.equal(Object.hasOwn(clearedSelection, 'selection'), true);
  assert.equal(clearedSelection.selection, null);
  assert.equal(clearedSelection.inputFields[0].defaultValue, undefined);
  assert.equal(clearedSelection.inputFields[1].defaultValue, 'weekly');
  assert.deepEqual(clearedSelection.preRunGuard, { mode: 'file_exists', path: 'dist/report.md', applyOnManual: true });

  assert.deepEqual(
    sanitizeFallbackScheduleInput({ repoDir: '<host>/repo', otherDir: '/Users/<user>/docs', topic: 'ok' }),
    { topic: 'ok' },
  );

  assert.equal(isValidPreRunGuardRelativePath('dist/report.md'), true);
  assert.equal(isValidPreRunGuardRelativePath('../secrets/.env'), false);
  assert.equal(isValidPreRunGuardRelativePath('/etc/hosts'), false);
  assert.equal(isValidPreRunGuardRelativePath('C:\\Windows\\win.ini'), false);
});
