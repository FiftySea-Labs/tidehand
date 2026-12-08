import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { parseFlowOptimizationView } from '../src/renderer/features/operations/inbox/flow-optimization-view';

test('Desktop Phase 2: parseFlowOptimizationView normalizes payload fields, categories, diffs, and repair context cleanly', () => {
  const parsed = parseFlowOptimizationView(
    {
      suggestionId: 'fsug_123',
      flowId: 'flow_abc',
      baseFlowVersion: 7,
      rootCauseCategory: 'definition_design',
      failureCount: 3,
      analyzedRunIds: ['run-1', 'run-2', ''],
      proposedPatch: {
        summary: 'Enable repeatable on step 4',
        changedCount: 2,
        diffItems: [
          {
            scope: 'step',
            targetId: 's4',
            targetLabel: 's4 (Write Notion)',
            field: 'repeatable',
            kind: 'added',
            afterSummary: 'true',
          },
          {
            scope: 'step',
            targetId: 's4',
            targetLabel: 's4 (Write Notion)',
            field: 'instruction',
            kind: 'changed',
            beforeSummary: 'Include EventTime',
            afterSummary: 'Use parent, title, url',
          },
        ],
      },
    },
    {
      ref: 'fallback-ref',
      flowId: 'fallback-flow',
      flowName: 'Daily Digest',
      title: 'Enable repeatable batch writes',
      summary: 'Step 4 hit single-execution lock.',
    },
  );

  assert.equal(parsed.suggestionId, 'fsug_123');
  assert.equal(parsed.flowId, 'flow_abc');
  assert.equal(parsed.baseFlowVersion, 7);
  assert.equal(parsed.rootCauseCategory, 'definition_design');
  assert.deepEqual(parsed.analyzedRunIds, ['run-1', 'run-2']);
  assert.equal(parsed.proposedPatch?.changedCount, 2);
  assert.equal(parsed.proposedPatch?.diffItems.length, 2);

  // Unknown category falls back to definition_design and empty diff strips proposedPatch.
  const advisory = parseFlowOptimizationView(
    {
      rootCauseCategory: 'unknown_cat',
      proposedPatch: { summary: 'empty', diffItems: [] },
      repairContext: { browserProfileKey: 'work', browserDomain: 'x.com' },
    },
    {
      ref: 'fsug_adv',
      flowId: 'flow_xyz',
      title: 'Sign in required',
      summary: 'Browser session expired',
    },
  );
  assert.equal(advisory.suggestionId, 'fsug_adv');
  assert.equal(advisory.rootCauseCategory, 'definition_design');
  assert.equal(advisory.proposedPatch, undefined);
  assert.equal(advisory.repairContext?.browserProfileKey, 'work');
});

test('Desktop Phase 2: InboxPage, InboxItemBody, FlowPage, and FlowInspector wire all retrospective & rollback actions', () => {
  const root = process.cwd();
  const inboxPage = readFileSync(join(root, 'src/renderer/features/operations/inbox/InboxPage.tsx'), 'utf8');
  const inboxBody = readFileSync(join(root, 'src/renderer/features/operations/inbox/InboxItemBody.tsx'), 'utf8');
  const flowPage = readFileSync(join(root, 'src/renderer/features/flows/FlowPage.tsx'), 'utf8');
  const flowInspector = readFileSync(join(root, 'src/renderer/features/flows/FlowInspector.tsx'), 'utf8');
  const flowOptBody = readFileSync(
    join(root, 'src/renderer/features/operations/inbox/FlowOptimizationBody.tsx'),
    'utf8',
  );

  assert.ok(inboxPage.includes("'flows.retrospective.apply'"));
  assert.ok(inboxPage.includes("'flows.retrospective.dismiss'"));
  assert.ok(inboxPage.includes("'flows.retrospective.undo'"));
  assert.ok(inboxPage.includes("'flows.retrospective.rollback'"));
  assert.ok(inboxPage.includes("'flows.retrospective.handoffToBot'"));
  assert.ok(inboxPage.includes('FLOW_MODIFIED_SINCE_APPLY'));
  assert.ok(inboxPage.includes("'flows.rerun'"));
  assert.ok(inboxBody.includes("item().kind === 'flow_optimization'"));
  assert.ok(inboxBody.includes('optimizationSuggestionId'));

  assert.ok(flowPage.includes("'flows.retrospective.list'"));
  assert.ok(flowPage.includes("'flows.retrospective.trigger'"));
  assert.ok(flowPage.includes('lastRetroFailure'));
  assert.ok(flowPage.includes('desktop.flows.analysisFailed'));
  assert.ok(flowPage.includes('desktop.flows.retryAnalysis'));
  assert.ok(flowPage.includes('FlowOptimizationBody'));
  assert.ok(flowPage.includes('remoteActive={props.remoteActive}'));
  assert.ok(flowPage.includes('ACL_FORBIDDEN'));
  assert.ok(flowInspector.includes("'flows.rollbackVersion'"));
  assert.ok(flowOptBody.includes('pointerdown'));
  assert.ok(flowOptBody.includes("'Escape'"));
});
