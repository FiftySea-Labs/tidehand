import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { RemoteRpcClient } from '@tidehand/remote-protocol';
import { createBotChatController } from './features/bots/botChatStore';
import { createFlowController } from './features/flows/flowStore';

const mobileRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

function createMockRpc(handler: (action: string, input: Record<string, unknown>) => Promise<unknown>): RemoteRpcClient {
  return {
    invoke: handler as RemoteRpcClient['invoke'],
    subscribe: async () => {},
    unsubscribe: async () => {},
    onTopicEvent() {
      return () => {};
    },
    hasNegotiatedCapability: () => true,
  } as unknown as RemoteRpcClient;
}

test('createFlowController.getFlowDetail preserves flow definition and surfaces historyError when flows.history fails', async () => {
  const rpc = createMockRpc(async (action) => {
    if (action === 'flows.get') {
      return { id: 'flow-1', version: 7, name: 'Daily List Summary', goal: 'Collect posts', steps: [] };
    }
    if (action === 'flows.history') {
      throw Object.assign(new Error('PAYLOAD_TOO_LARGE'), { code: 'PAYLOAD_TOO_LARGE' });
    }
    return null;
  });

  const ctrl = createFlowController(rpc);
  const detail = await ctrl.getFlowDetail('flow-1');
  assert.equal(detail.flow.id, 'flow-1');
  assert.equal(detail.flow.name, 'Daily List Summary');
  assert.deepEqual(detail.history, []);
  assert.ok(detail.historyError);
});

test('botChatStore.catchUpRun paginates past 1000+ events to capture settled status and error', async () => {
  const totalEvents = 1063;
  const eventCalls: Array<{ afterSeq: number; limit: number }> = [];
  const rpc = createMockRpc(async (action, input) => {
    if (action === 'runs.events') {
      const afterSeq = Number(input.afterSeq ?? 0);
      const limit = Number(input.limit ?? 200);
      eventCalls.push({ afterSeq, limit });
      const batch: Array<{ seq: number; type: string; payload: Record<string, unknown> }> = [];
      const end = Math.min(totalEvents, afterSeq + limit);
      for (let seq = afterSeq + 1; seq <= end; seq++) {
        if (seq === 1060) {
          batch.push({ seq, type: 'delta', payload: { text: 'Batch 1/4 starting.' } });
        } else if (seq === totalEvents) {
          batch.push({
            seq,
            type: 'settled',
            payload: {
              status: 'failed',
              error: 'MODEL_DUPLICATE_DISPATCH',
              errorDetail: { errRef: 'runtime/MODEL_DUPLICATE_DISPATCH' },
            },
          });
        } else {
          batch.push({ seq, type: 'reasoning_delta', payload: { text: '.' } });
        }
      }
      return batch;
    }
    return null;
  });

  const chatCtrl = createBotChatController(rpc);
  chatCtrl.seedActiveRun({
    runId: 'run-big-1',
    status: 'running',
    text: '',
    reasoningText: '',
    steps: [],
    lastSeq: 100,
  });

  const caught = await chatCtrl.catchUpRun('run-big-1');
  assert.ok(caught);
  assert.equal(caught.status, 'failed');
  assert.equal(caught.error, 'MODEL_DUPLICATE_DISPATCH');
  assert.equal(caught.lastSeq, 1063);
  assert.equal(caught.text, 'Batch 1/4 starting.');
  assert.equal(eventCalls.length, 2, 'should paginate across two 500-event pages');
  assert.deepEqual(eventCalls[0], { afterSeq: 100, limit: 500 });
  assert.deepEqual(eventCalls[1], { afterSeq: 600, limit: 500 });
});

test('botChatStore.catchUpRun reconciles against runs.get when event stream returns empty or exceeds page cap', async () => {
  let runsGetCalls = 0;
  const rpc = createMockRpc(async (action) => {
    if (action === 'runs.events') return [];
    if (action === 'runs.get') {
      runsGetCalls += 1;
      return {
        id: 'run-stale-1',
        status: 'failed',
        lastSeq: 1063,
        text: 'Partial output before error.',
        reasoning: 'Long reasoning trace.',
        error: 'MODEL_DUPLICATE_DISPATCH',
        errorDetail: { errRef: 'runtime/MODEL_DUPLICATE_DISPATCH' },
        endedAt: 1796372984722,
      };
    }
    return null;
  });

  const chatCtrl = createBotChatController(rpc);
  chatCtrl.seedActiveRun({
    runId: 'run-stale-1',
    status: 'running',
    text: '',
    reasoningText: 'Thinking...',
    steps: [],
    lastSeq: 120,
  });

  const caught = await chatCtrl.catchUpRun('run-stale-1');
  assert.equal(runsGetCalls, 1);
  assert.equal(caught?.status, 'failed');
  assert.equal(caught?.text, 'Partial output before error.');
  assert.equal(caught?.error, 'MODEL_DUPLICATE_DISPATCH');
  assert.equal(caught?.lastSeq, 1063);
  assert.equal(caught?.endedAt, 1796372984722);
});

test('botChatStore.catchUpRun reconciles against runs.get even when legacy host returns 200 events without settled', async () => {
  let runsGetCalls = 0;
  const rpc = createMockRpc(async (action, input) => {
    if (action === 'runs.events') {
      const afterSeq = Number(input.afterSeq ?? 0);
      return Array.from({ length: 200 }, (_, idx) => ({
        seq: afterSeq + idx + 1,
        type: 'reasoning_delta',
        payload: { text: '.' },
      }));
    }
    if (action === 'runs.get') {
      runsGetCalls += 1;
      return {
        id: 'run-legacy-1',
        status: 'interrupted',
        lastSeq: 450,
        text: 'Recovered output.',
        error: 'HOST_RESTARTED',
        endedAt: 1796372999000,
      };
    }
    return null;
  });

  const chatCtrl = createBotChatController(rpc);
  chatCtrl.seedActiveRun({
    runId: 'run-legacy-1',
    status: 'running',
    text: '',
    reasoningText: '',
    steps: [],
    lastSeq: 100,
  });

  const caught = await chatCtrl.catchUpRun('run-legacy-1');
  assert.equal(runsGetCalls, 1);
  assert.equal(caught?.status, 'interrupted');
  assert.equal(caught?.text, 'Recovered output.');
  assert.equal(caught?.error, 'HOST_RESTARTED');
  assert.equal(caught?.lastSeq, 450);
});

test('FlowRunDetailScreen, FlowDetailScreen, FlowPage, and RemoteAppContext enforce decoupled run inspection and terminal reconciliation', () => {
  const runDetailSrc = readFileSync(join(mobileRoot, 'app/flows/[flowId]/runs/[runId].tsx'), 'utf8');
  assert.match(runDetailSrc, /inspectRunDetail\(runId,\s*\{\s*throwOnError:\s*true\s*\}\)/);
  assert.match(runDetailSrc, /reconcileTerminalRun\(runId,\s*found\)/);
  assert.match(runDetailSrc, /active=\{isActive\}/);
  assert.match(runDetailSrc, /common\.action\.retry/);
  assert.doesNotMatch(runDetailSrc, /<RunActivityPanel[\s\S]*?\bactive\s*\n/);
  assert.doesNotMatch(runDetailSrc, /getFlowDetail\(flowId\)/);

  const flowDetailSrc = readFileSync(join(mobileRoot, 'app/flows/[flowId]/index.tsx'), 'utf8');
  assert.match(flowDetailSrc, /useFocusEffect/);
  assert.match(flowDetailSrc, /reconcileTerminalRun/);
  assert.match(flowDetailSrc, /historyError/);
  assert.match(flowDetailSrc, /liveRunIdRef/);

  const remoteCtxSrc = readFileSync(join(mobileRoot, 'src/context/RemoteAppContext.tsx'), 'utf8');
  assert.match(remoteCtxSrc, /const reconcileCaughtTerminalRun = useCallback/);
  assert.match(remoteCtxSrc, /target\?\.kind === 'flow' && !isRunStatusActive\(caught\.status\)/);
  assert.match(remoteCtxSrc, /foregroundCatchUpRef\.current\?\.\(\)/);
  const helperCallMatches = remoteCtxSrc.match(
    /reconcileCaughtTerminalRun\(hostId,\s*rpc,\s*chatCtrl,\s*flowCtrl,\s*runId,\s*caught\)/g,
  );
  assert.equal(
    helperCallMatches?.length,
    2,
    'both reconnect and foreground catch-up must share reconcileCaughtTerminalRun',
  );

  const desktopFlowPageSrc = readFileSync(join(mobileRoot, '../../src/renderer/features/flows/FlowPage.tsx'), 'utf8');
  assert.match(
    desktopFlowPageSrc,
    /const targetRunId = (?:createMemo\()?\(\) => activeRunId\(\) \?\? history\.data\(\)\?\.\[0\]\?\.id\)?;/,
  );
  assert.match(desktopFlowPageSrc, /targetRunId\(\) \? \{ runId: targetRunId\(\) \} : undefined/);
});
