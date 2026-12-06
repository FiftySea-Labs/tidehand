import assert from 'node:assert/strict';
import test from 'node:test';
import type { Run } from '../../../../shared/host';
import {
  buildRunMarkdownReport,
  dispatchRunA2uiAction,
  exportRunMarkdownReport,
  resolveRunAvatarLiveState,
} from './run-detail-actions';

test('resolveRunAvatarLiveState maps run status categories to avatar states', () => {
  assert.equal(resolveRunAvatarLiveState('running'), 'working');
  assert.equal(resolveRunAvatarLiveState('preparing'), 'working');
  assert.equal(resolveRunAvatarLiveState('dispatching'), 'working');
  assert.equal(resolveRunAvatarLiveState('waiting_approval'), 'waiting');
  assert.equal(resolveRunAvatarLiveState('waiting_input'), 'waiting');
  assert.equal(resolveRunAvatarLiveState('failed'), 'error');
  assert.equal(resolveRunAvatarLiveState('interrupted'), 'error');
  assert.equal(resolveRunAvatarLiveState('succeeded'), 'idle');
});

test('buildRunMarkdownReport and exportRunMarkdownReport format metadata and handle clipboard fallback', async () => {
  const md = buildRunMarkdownReport({
    executorName: 'Deploy Helper',
    run: { status: 'succeeded', text: 'All green.' },
    startedAtLabel: '2026-12-06 16:00',
    durationText: '4.2s',
    modelCompact: 'gpt-5',
  });
  assert.match(md, /^# Deploy Helper/);
  assert.match(md, /- Status: succeeded/);
  assert.match(md, /- Duration: 4\.2s/);
  assert.match(md, /- Model: gpt-5/);
  assert.match(md, /All green\./);

  let copied = '';
  const exported = await exportRunMarkdownReport({
    run: { id: 'run-1234567890abcdef', status: 'succeeded', text: 'Done' },
    isFlowRun: false,
    executorName: 'Deploy Helper',
    startedAtLabel: '2026-12-06 16:00',
    invoke: async <T = unknown>() => ({ saved: false }) as T,
    writeClipboard: async (txt) => {
      copied = txt;
    },
  });
  assert.deepEqual(exported, { destination: 'clipboard', fileName: 'run-run-12345678.md' });
  assert.match(copied, /# Deploy Helper/);
});

test('dispatchRunA2uiAction routes group runs, bot runs, and standalone flow runs accurately', async () => {
  const calls: string[] = [];
  const invoke = async <T = unknown>(action: string): Promise<T> => {
    calls.push(action);
    if (action === 'groupChats.send') return { groupSessionId: 'gs-2' } as T;
    if (action === 'conversations.send') return { sessionId: 's-9', runId: 'run-next' } as T;
    return {} as T;
  };

  const groupRun = {
    id: 'r-group',
    request: {
      trigger: 'group_message',
      executor: { kind: 'bot', id: 'b-1' },
      target: { groupChatId: 'gc-1', groupSessionId: 'gs-1' },
    },
  } as unknown as Run;
  const gRes = await dispatchRunA2uiAction({
    run: groupRun,
    executorName: 'Bot A',
    targetNamesById: new Map([['gc-1', 'Design Room']]),
    act: {
      name: 'confirm',
      surfaceId: 'surf-g',
      sourceComponentId: 'btn-g',
      timestamp: '2026-12-06T00:00:00Z',
      context: {},
    },
    summary: 'Confirmed',
    blockId: 'blk-1',
    requestId: 'req-1',
    invoke,
  });
  assert.equal(gRes.kind, 'group');
  if (gRes.kind === 'group') {
    assert.equal(gRes.receipt.targetPath, 'groups/gc-1/gs-2');
    assert.equal(gRes.receipt.targetName, 'Design Room');
  }
  assert.deepEqual(calls, ['groupChats.send', 'mcpApps.recordA2uiAction']);

  calls.length = 0;
  const botRun = {
    id: 'r-bot',
    request: {
      trigger: 'chat',
      executor: { kind: 'bot', id: 'b-1' },
      target: { sessionId: 's-1' },
    },
  } as unknown as Run;
  const bRes = await dispatchRunA2uiAction({
    run: botRun,
    executorName: 'Bot A',
    act: {
      name: 'next',
      surfaceId: 'surf-b',
      sourceComponentId: 'btn-b',
      timestamp: '2026-12-06T00:00:00Z',
      context: {},
    },
    summary: 'Next',
    blockId: 'md-a2ui-1',
    requestId: 'req-2',
    invoke,
  });
  assert.equal(bRes.kind, 'bot');
  if (bRes.kind === 'bot') {
    assert.equal(bRes.receipt.targetPath, 'bots/b-1/s-9');
    assert.equal(bRes.receipt.followUpRunId, 'run-next');
  }
  assert.deepEqual(calls, ['conversations.send']);

  calls.length = 0;
  const flowRun = {
    id: 'r-flow',
    request: {
      trigger: 'manual',
      executor: { kind: 'flow', id: 'f-1' },
      target: {},
    },
  } as unknown as Run;
  const fRes = await dispatchRunA2uiAction({
    run: flowRun,
    executorName: 'Release Flow',
    act: {
      name: 'ack',
      surfaceId: 'surf-f',
      sourceComponentId: 'btn-f',
      timestamp: '2026-12-06T00:00:00Z',
      context: { ok: true },
    },
    summary: 'Acknowledged',
    blockId: 'blk-flow-1',
    requestId: 'req-3',
    invoke,
  });
  assert.deepEqual(fRes, { kind: 'recorded' });
  assert.deepEqual(calls, ['mcpApps.recordA2uiAction']);
});
