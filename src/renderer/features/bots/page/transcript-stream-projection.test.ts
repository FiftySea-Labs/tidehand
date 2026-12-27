import assert from 'node:assert/strict';
import test from 'node:test';
import type { Run } from '../../../../shared/host';
import type { GroupMessage } from '../../groups/live-types';
import type { Bot, ConversationMessage } from '../live-types';
import {
  deterministicRunMessageId,
  isDeliverableSettledRun,
  isSilentNoReplyOutput,
  orderBotTranscriptByTurnAnchor,
  projectBotTranscriptWithStream,
  projectGroupTranscriptWithStreams,
  selectDesktopGroupFailedRuns,
} from './transcript-stream-projection';

function makeRun(overrides: Partial<Run> = {}): Run {
  return {
    id: 'run-1',
    version: 1,
    status: 'running',
    lastSeq: 1,
    text: 'Streaming answer',
    createdAt: 1_700_000_000_000,
    startedAt: 1_700_000_000_100,
    request: {
      requestId: 'req-1',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-1' },
    },
    ...overrides,
  };
}

test('isSilentNoReplyOutput and isDeliverableSettledRun filter non-deliverable and silent runs', () => {
  assert.equal(isSilentNoReplyOutput('NO_REPLY'), true);
  assert.equal(isSilentNoReplyOutput('  [NO_REPLY]\n'), true);
  assert.equal(isSilentNoReplyOutput('Normal answer'), false);

  assert.equal(isDeliverableSettledRun(makeRun({ status: 'succeeded', text: 'Done!' })), true);
  assert.equal(isDeliverableSettledRun(makeRun({ status: 'partial', text: 'Partial output' })), true);
  assert.equal(
    isDeliverableSettledRun(
      makeRun({
        status: 'succeeded',
        text: '',
        uiBlocks: [{ id: 'blk-1', kind: 'html_artifact', title: 'Preview', html: '<p>hi</p>' }],
      }),
    ),
    true,
  );
  assert.equal(isDeliverableSettledRun(makeRun({ status: 'failed', text: 'Halfway' })), false);
  assert.equal(isDeliverableSettledRun(makeRun({ status: 'cancelled', text: 'Stopped' })), false);
  assert.equal(isDeliverableSettledRun(makeRun({ status: 'succeeded', text: '   ' })), false);
  assert.equal(isDeliverableSettledRun(makeRun({ status: 'succeeded', text: 'NO_REPLY' })), false);
  assert.equal(
    isDeliverableSettledRun(makeRun({ status: 'succeeded', text: 'Ignored', result: { noUpdate: true } })),
    false,
  );
  assert.equal(
    isDeliverableSettledRun(makeRun({ status: 'succeeded', text: 'Briefing', result: { deferredToBriefing: true } })),
    false,
  );
});

test('projectBotTranscriptWithStream preserves deterministic id run:<runId> across streaming -> held -> persisted', () => {
  const userMsg: ConversationMessage = {
    id: 'msg-user-1',
    seq: 1,
    role: 'user',
    text: 'Explain this',
    createdAt: 1_700_000_000_000,
  };
  const liveRun = makeRun({ id: 'run-42', status: 'running', text: 'Hello world' });
  const streamedRunIds = new Set(['run-42']);

  // 1. Live streaming phase
  const duringStream = projectBotTranscriptWithStream({
    transcript: [userMsg],
    runsById: new Map([[liveRun.id, liveRun]]),
    activeRun: liveRun,
    interim: liveRun.text,
    streamedRunIds,
  });
  assert.equal(duringStream.length, 2);
  assert.equal(duringStream[1]!.id, deterministicRunMessageId('run-42'));
  assert.equal(duringStream[1]!.streaming, true);
  assert.equal(duringStream[1]!.message.text, 'Hello world');

  // 2. Held phase (runs.list settled before conversations.page arrived)
  const settledRun = makeRun({ id: 'run-42', status: 'succeeded', text: 'Hello world!' });
  const duringHold = projectBotTranscriptWithStream({
    transcript: [userMsg],
    runsById: new Map([[settledRun.id, settledRun]]),
    activeRun: undefined,
    interim: '',
    heldRun: settledRun,
    streamedRunIds,
  });
  assert.equal(duringHold.length, 2);
  assert.equal(duringHold[1]!.id, 'run:run-42');
  assert.equal(duringHold[1]!.streaming, false);
  assert.equal(duringHold[1]!.settledFromStream, true);
  assert.equal(duringHold[1]!.message.text, 'Hello world!');

  // 3. Persisted phase (conversations.page arrived with id run:run-42)
  const persistedAssistant: ConversationMessage = {
    id: 'run:run-42',
    seq: 2,
    role: 'assistant',
    runId: 'run-42',
    text: 'Hello world!',
    createdAt: 1_700_000_005_000,
  };
  const afterPersist = projectBotTranscriptWithStream({
    transcript: [userMsg, persistedAssistant],
    runsById: new Map([[settledRun.id, settledRun]]),
    activeRun: undefined,
    interim: '',
    heldRun: settledRun,
    streamedRunIds,
  });
  assert.equal(afterPersist.length, 2, 'must not duplicate when persisted message arrives');
  assert.equal(afterPersist[1]!.id, 'run:run-42');
  assert.equal(afterPersist[1]!.streaming, false);
  assert.equal(afterPersist[1]!.settledFromStream, true);
  assert.equal(afterPersist[1]!.message, persistedAssistant);
});

test('projectGroupTranscriptWithStreams merges parallel live and held member runs without duplicates', () => {
  const bots = new Map<string, Bot>([
    ['bot-a', { id: 'bot-a', version: 1, name: 'Alpha', role: 'Analyst', archived: false, updatedAt: 1 }],
    ['bot-b', { id: 'bot-b', version: 1, name: 'Beta', role: 'Reviewer', archived: false, updatedAt: 1 }],
  ]);
  const persisted: GroupMessage[] = [
    {
      id: 'gm-1',
      groupChatId: 'g-1',
      groupSessionId: 'gs-1',
      seq: 1,
      sender: { kind: 'user', displayName: 'Alex' },
      text: 'Status?',
      createdAt: 1_000,
    },
  ];
  const liveA = makeRun({
    id: 'grun-a',
    status: 'running',
    text: 'Checking metrics...',
    request: {
      requestId: 'r-a',
      trigger: 'group_message',
      executor: { kind: 'bot', id: 'bot-a' },
      target: { groupChatId: 'g-1', groupSessionId: 'gs-1', groupRoundId: 'rd-1' },
    },
  });
  const heldB = makeRun({
    id: 'grun-b',
    status: 'succeeded',
    text: 'All green.',
    request: {
      requestId: 'r-b',
      trigger: 'group_message',
      executor: { kind: 'bot', id: 'bot-b' },
      target: { groupChatId: 'g-1', groupSessionId: 'gs-1', groupRoundId: 'rd-1' },
    },
  });

  const projected = projectGroupTranscriptWithStreams({
    transcript: persisted,
    runsById: new Map([
      [liveA.id, liveA],
      [heldB.id, heldB],
    ]),
    liveRuns: [liveA],
    heldRuns: [heldB],
    groupChatId: 'g-1',
    groupSessionId: 'gs-1',
    botsById: bots,
    streamedRunIds: new Set(['grun-a', 'grun-b']),
  });

  assert.equal(projected.length, 3);
  assert.equal(projected[1]!.id, 'run:grun-b');
  assert.equal(projected[1]!.streaming, false);
  assert.equal(projected[1]!.message.sender.displayName, 'Beta');
  assert.equal(projected[2]!.id, 'run:grun-a');
  assert.equal(projected[2]!.streaming, true);
  assert.equal(projected[2]!.message.sender.displayName, 'Alpha');
});

test('selectDesktopGroupFailedRuns and projectGroupTranscriptWithStreams anchor failed member runs in-place beneath trigger message', () => {
  const bots = new Map<string, Bot>([
    ['bot-a', { id: 'bot-a', version: 1, name: 'Alpha', role: 'Analyst', archived: false, updatedAt: 1 }],
    ['bot-b', { id: 'bot-b', version: 1, name: 'Beta', role: 'Reviewer', archived: false, updatedAt: 1 }],
  ]);
  const persisted: GroupMessage[] = [
    {
      id: 'gm-u1',
      groupChatId: 'g-1',
      groupSessionId: 'gs-1',
      seq: 1,
      sender: { kind: 'user', displayName: 'You' },
      text: '@all Check portfolio',
      createdAt: 1000,
    },
    {
      id: 'run:grun-ok',
      groupChatId: 'g-1',
      groupSessionId: 'gs-1',
      seq: 2,
      roundId: 'rd-1',
      runId: 'grun-ok',
      sender: { kind: 'bot', botId: 'bot-b', displayName: 'Beta' },
      text: 'Beta succeeded.',
      createdAt: 1500,
    },
    {
      id: 'gm-u2',
      groupChatId: 'g-1',
      groupSessionId: 'gs-1',
      seq: 3,
      sender: { kind: 'user', displayName: 'You' },
      text: 'Next question',
      createdAt: 3000,
    },
  ];
  const failedA = makeRun({
    id: 'grun-fail-a',
    status: 'failed',
    error: 'MODEL_TOOL_DENIED',
    text: '',
    createdAt: 1100,
    request: {
      requestId: 'r-fail-a',
      trigger: 'group_message',
      executor: { kind: 'bot', id: 'bot-a' },
      target: { groupChatId: 'g-1', groupSessionId: 'gs-1', groupRoundId: 'rd-1' },
      input: { messageId: 'gm-u1', originalUserMessageId: 'gm-u1' },
    },
  });
  const okB = makeRun({
    id: 'grun-ok',
    status: 'succeeded',
    text: 'Beta succeeded.',
    createdAt: 1100,
    request: {
      requestId: 'r-ok-b',
      trigger: 'group_message',
      executor: { kind: 'bot', id: 'bot-b' },
      target: { groupChatId: 'g-1', groupSessionId: 'gs-1', groupRoundId: 'rd-1' },
      input: { messageId: 'gm-u1', originalUserMessageId: 'gm-u1' },
    },
  });

  const failedRuns = selectDesktopGroupFailedRuns({
    sessionRuns: [failedA, okB],
    transcript: persisted,
  });
  assert.deepEqual(
    failedRuns.map((r) => r.id),
    ['grun-fail-a'],
  );

  const projected = projectGroupTranscriptWithStreams({
    transcript: persisted,
    runsById: new Map([
      [failedA.id, failedA],
      [okB.id, okB],
    ]),
    liveRuns: [],
    heldRuns: [],
    failedRuns,
    groupChatId: 'g-1',
    groupSessionId: 'gs-1',
    botsById: bots,
  });

  assert.deepEqual(
    projected.map((p) => p.id),
    ['gm-u1', 'run:grun-ok', 'failed-run:grun-fail-a', 'gm-u2'],
  );
  assert.equal(projected[2]!.failedRun, true);
  assert.equal(projected[2]!.run?.id, 'grun-fail-a');
});

test('projectBotTranscriptWithStream preserves historical wrapper references across streaming token deltas', () => {
  const history: ConversationMessage[] = Array.from({ length: 20 }, (_, i) => ({
    id: i % 2 === 0 ? `u-${i}` : `run:hist-${i}`,
    seq: i + 1,
    role: i % 2 === 0 ? 'user' : 'assistant',
    runId: i % 2 === 0 ? undefined : `hist-${i}`,
    text: `History turn ${i}`,
    createdAt: 1_000 + i * 100,
  }));
  const liveRun = makeRun({ id: 'run-live-ref', status: 'running', text: 't0' });
  const runsById = new Map<string, Run>([[liveRun.id, liveRun]]);

  let prev = projectBotTranscriptWithStream({
    transcript: history,
    runsById,
    activeRun: liveRun,
    interim: 't0',
  });
  const baselineHistoryWrappers = prev.slice(0, history.length);

  for (let tok = 1; tok <= 10; tok += 1) {
    const nextRun = makeRun({ id: 'run-live-ref', status: 'running', text: `t${tok}` });
    const next = projectBotTranscriptWithStream({
      transcript: history,
      runsById: new Map([[nextRun.id, nextRun]]),
      activeRun: nextRun,
      interim: `t${tok}`,
      previous: prev,
    });
    assert.equal(next.length, history.length + 1);
    for (let i = 0; i < history.length; i += 1) {
      assert.equal(next[i], baselineHistoryWrappers[i], `history row ${i} wrapper must keep === identity`);
    }
    assert.equal(next[history.length]!.message.text, `t${tok}`);
    prev = next;
  }
});

test('projectBotTranscriptWithStream keeps held settled run mounted alongside a queued follow-up active run', () => {
  const userMsg: ConversationMessage = { id: 'u-1', seq: 1, role: 'user', text: 'First', createdAt: 1_000 };
  const heldRun1 = makeRun({ id: 'run-1', status: 'succeeded', text: 'Answer 1' });
  const activeRun2 = makeRun({ id: 'run-2', status: 'running', text: 'Streaming answer 2...' });
  const runsById = new Map<string, Run>([
    [heldRun1.id, heldRun1],
    [activeRun2.id, activeRun2],
  ]);

  const projected = projectBotTranscriptWithStream({
    transcript: [userMsg],
    runsById,
    heldRun: heldRun1,
    activeRun: activeRun2,
    interim: activeRun2.text,
    streamedRunIds: new Set(['run-1', 'run-2']),
  });

  assert.equal(projected.length, 3);
  assert.equal(projected[1]!.id, 'run:run-1');
  assert.equal(projected[1]!.streaming, false);
  assert.equal(projected[1]!.message.text, 'Answer 1');
  assert.equal(projected[2]!.id, 'run:run-2');
  assert.equal(projected[2]!.streaming, true);
  assert.equal(projected[2]!.message.text, 'Streaming answer 2...');
});

test('orderBotTranscriptByTurnAnchor preserves identity when ordered and reorders legacy interleaved queued turns', () => {
  const clean: ConversationMessage[] = [
    { id: 'u1', seq: 1, role: 'user', text: 'Q1', runId: 'r1', createdAt: 1_000 },
    { id: 'run:r1', seq: 2, role: 'assistant', text: 'A1', runId: 'r1', userMessageId: 'u1', createdAt: 1_500 },
    { id: 'u2', seq: 3, role: 'user', text: 'Q2', runId: 'r2', createdAt: 2_000 },
  ];
  assert.equal(orderBotTranscriptByTurnAnchor(clean), clean, 'already-ordered transcript must keep array identity');

  // Legacy DB row order where U2_queued took seq=2, late steer took seq=3, and A1 settled at seq=4.
  const interleaved: ConversationMessage[] = [
    { id: 'u1', seq: 1, role: 'user', text: 'Q1', runId: 'r1', createdAt: 1_000 },
    { id: 'u2', seq: 2, role: 'user', text: 'Q2 queued', runId: 'r2', createdAt: 1_200 },
    { id: 's1', seq: 3, role: 'user', text: 'Steer Q1', runId: 'r1', steered: true, createdAt: 1_300 },
    { id: 'run:r1', seq: 4, role: 'assistant', text: 'A1', runId: 'r1', userMessageId: 'u1', createdAt: 1_500 },
    { id: 'run:r2', seq: 5, role: 'assistant', text: 'A2', runId: 'r2', userMessageId: 'u2', createdAt: 2_000 },
  ];
  const reordered = orderBotTranscriptByTurnAnchor(interleaved);
  assert.deepEqual(
    reordered.map((m) => m.id),
    ['u1', 's1', 'run:r1', 'u2', 'run:r2'],
  );
});

test('projectBotTranscriptWithStream anchors activeRun after its originating user turn when legacy queued U2 exists', () => {
  const u1: ConversationMessage = { id: 'u1', seq: 1, role: 'user', text: 'Q1', runId: 'r1', createdAt: 1_000 };
  const u2: ConversationMessage = { id: 'u2', seq: 2, role: 'user', text: 'Q2 queued', runId: 'r2', createdAt: 1_200 };
  const activeR1 = makeRun({
    id: 'r1',
    status: 'running',
    text: 'Streaming A1...',
    request: {
      requestId: 'req-1',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-1' },
      input: { text: 'Q1', messageId: 'u1' },
    },
  });
  const projected = projectBotTranscriptWithStream({
    transcript: [u1, u2],
    runsById: new Map([[activeR1.id, activeR1]]),
    activeRun: activeR1,
    interim: activeR1.text,
  });
  assert.deepEqual(
    projected.map((item) => item.id),
    ['u1', 'run:r1', 'u2'],
  );
});
