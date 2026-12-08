import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { UnifiedInboxItem } from '@tidehand/remote-protocol';
import {
  parseMobileFlowOptimizationFromInboxItem,
  parseMobileFlowOptimizationFromRecord,
  requiresDesktopRepair,
} from './features/flows/flowRetrospective';

test('Mobile Phase 3: flowRetrospective parsers normalize inbox payloads, list records, and desktop-only repair hints', () => {
  const inboxItem: UnifiedInboxItem = {
    id: 'flow_opt:fsug_m1',
    kind: 'flow_optimization',
    group: 'suggest',
    fingerprint: 'fp-m1',
    blocking: false,
    title: 'Enable repeatable on step s4',
    summary: 'Step s4 failed twice because batch writes require repeatable execution.',
    entity: { kind: 'flow', id: 'flow-1', name: 'Daily Digest', hostId: 'host-mac' },
    ref: 'fsug_m1',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    availability: 'all',
    batchActions: ['dismiss'],
    payload: {
      suggestionId: 'fsug_m1',
      flowId: 'flow-1',
      baseFlowVersion: 7,
      rootCauseCategory: 'definition_design',
      confidence: 'high',
      failureCount: 3,
      analyzedRunIds: ['run-a', 'run-b', ''],
      evidence: [{ runId: 'run-a', stepId: 's4', detail: 'FLOW_STEP_ALREADY_STARTED' }],
      proposedPatch: {
        summary: 'Enable repeatable on s4',
        changedCount: 1,
        diffItems: [
          {
            scope: 'step',
            targetId: 's4',
            targetLabel: 's4 (Write Batch)',
            field: 'repeatable',
            kind: 'added',
            afterSummary: 'true',
          },
        ],
      },
    },
  };

  const parsed = parseMobileFlowOptimizationFromInboxItem(inboxItem);
  assert.equal(parsed.suggestionId, 'fsug_m1');
  assert.equal(parsed.flowId, 'flow-1');
  assert.equal(parsed.flowName, 'Daily Digest');
  assert.equal(parsed.hostId, 'host-mac');
  assert.equal(parsed.baseFlowVersion, 7);
  assert.equal(parsed.rootCauseCategory, 'definition_design');
  assert.equal(parsed.confidence, 'high');
  assert.deepEqual(parsed.analyzedRunIds, ['run-a', 'run-b']);
  assert.equal(parsed.proposedPatch?.diffItems.length, 1);
  assert.equal(requiresDesktopRepair(parsed), false);

  const authRecord = parseMobileFlowOptimizationFromRecord(
    {
      id: 'fsug_m2',
      flowId: 'flow-2',
      baseFlowVersion: 3,
      status: 'pending',
      rootCauseCategory: 'external_dependency',
      confidence: 'high',
      failureCount: 2,
      title: 'Browser sign-in expired',
      summary: 'Re-authenticate browser profile on Desktop.',
      analyzedRunIds: ['run-auth-1', 'run-auth-2'],
      repairContext: { browserProfileKey: 'work', browserDomain: 'example.com' },
    },
    { flowName: 'Market Watch', hostId: 'host-mac' },
  );
  assert.equal(authRecord.flowName, 'Market Watch');
  assert.equal(authRecord.proposedPatch, undefined);
  assert.equal(requiresDesktopRepair(authRecord), true);
});

test('Mobile Phase 3: RemoteAppContext, Inbox, FlowSuggestionReviewSheet, Flow Detail, and FlowDefinitionModal wire all retrospective & rollback paths', () => {
  const root = process.cwd();
  const remoteCtx = readFileSync(join(root, 'src/context/remote-app/useGovernanceAndInboxActions.ts'), 'utf8');
  const triageCard = readFileSync(join(root, 'src/components/MobileInboxTriageCard.tsx'), 'utf8');
  const reviewSheet = readFileSync(join(root, 'src/components/FlowSuggestionReviewSheet.tsx'), 'utf8');
  const inboxScreen = readFileSync(join(root, 'app/(tabs)/inbox.tsx'), 'utf8');
  const flowDetail = readFileSync(join(root, 'app/flows/[flowId]/index.tsx'), 'utf8');
  const flowDefModal = readFileSync(join(root, 'src/components/FlowStructuredResult.tsx'), 'utf8');

  assert.ok(remoteCtx.includes("'flows.retrospective.list'"));
  assert.ok(remoteCtx.includes('lastFailure: res?.lastFailure'));
  assert.ok(remoteCtx.includes('fetchFailed: true'));
  assert.ok(remoteCtx.includes("'flows.retrospective.trigger'"));
  assert.ok(remoteCtx.includes("'flows.retrospective.apply'"));
  assert.ok(remoteCtx.includes("'flows.retrospective.rollback'"));
  assert.ok(remoteCtx.includes("'flows.retrospective.dismiss'"));
  assert.ok(remoteCtx.includes("'flows.retrospective.undo'"));
  assert.ok(remoteCtx.includes("'flows.retrospective.handoffToBot'"));
  assert.ok(remoteCtx.includes("'flows.rollbackVersion'"));

  assert.ok(triageCard.includes("item.kind === 'flow_optimization'"));
  assert.ok(triageCard.includes('optimizationSuggestionId'));
  assert.ok(triageCard.includes('onReviewFlowOptimization'));

  // Native scrolling bottom sheet must use KeyboardAwareBottomSheet + single top-level ScrollView + cross-platform mono font
  assert.ok(reviewSheet.includes('KeyboardAwareBottomSheet'));
  assert.ok(reviewSheet.includes('nestedScrollEnabled'));
  assert.ok(reviewSheet.includes('requiresDesktopRepair'));
  assert.ok(reviewSheet.includes('Platform.select'));
  assert.equal(reviewSheet.includes("'Courier'"), false);

  assert.ok(inboxScreen.includes('FlowSuggestionReviewSheet'));
  assert.ok(inboxScreen.includes('undoFlowOptimization'));
  assert.ok(inboxScreen.includes('rollbackFlowOptimization'));
  assert.ok(inboxScreen.includes('handoffFlowOptimizationToBot'));
  assert.ok(inboxScreen.includes('reviewingSuggestion?.hostId && reviewingSuggestion.hostId !== activeHostId'));
  assert.ok(inboxScreen.includes('FLOW_MODIFIED_SINCE_APPLY'));
  assert.ok(inboxScreen.includes('FLOW_INPUT_REQUIRED'));

  assert.ok(flowDetail.includes('listFlowRetrospective'));
  assert.ok(flowDetail.includes('triggerFlowRetrospective'));
  assert.ok(flowDetail.includes('refreshRetrospective'));
  assert.ok(flowDetail.includes('retroPollingActive'));
  assert.ok(flowDetail.includes('triggerInFlightRef'));
  assert.ok(flowDetail.includes('lastInboxGeneratedAtRef'));
  assert.ok(flowDetail.includes('retro.fetchFailed'));
  assert.ok(flowDetail.includes("setActiveTab('runs')"));
  assert.ok(flowDetail.includes('setInterval'));
  assert.ok(flowDetail.includes('lastRetroFailure'));
  assert.ok(flowDetail.includes('onRetryRetrospective'));
  assert.ok(flowDetail.includes('FlowSuggestionReviewSheet'));
  assert.ok(flowDetail.includes('rollbackFlowVersion'));
  assert.ok(flowDetail.includes('browserAuthRequired'));
  assert.ok(flowDetail.includes('unattendedBlocked'));
  assert.ok(flowDefModal.includes('onRollbackVersion'));
  assert.ok(flowDefModal.includes('restoreError'));
  assert.ok(remoteCtx.includes('resolved.resolvedHostId === useHostSessionStore.getState().activeHost?.hostId'));
});
