import assert from 'node:assert/strict';
import test from 'node:test';
import type { Run } from '../../../../shared/host';
import type { GroupMessage } from '../../groups/live-types';
import type { Bot, ConversationMessage } from '../live-types';
import {
  deterministicRunMessageId,
  isDeliverableSettledRun,
  isSilentNoReplyOutput,
  projectBotTranscriptWithStream,
  projectGroupTranscriptWithStreams,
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
  assert.equal(projected[1]!.id, 'run:grun-a');
  assert.equal(projected[1]!.streaming, true);
  assert.equal(projected[1]!.message.sender.displayName, 'Alpha');
  assert.equal(projected[2]!.id, 'run:grun-b');
  assert.equal(projected[2]!.streaming, false);
  assert.equal(projected[2]!.message.sender.displayName, 'Beta');
});
