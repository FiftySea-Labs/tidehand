import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Run } from '../../shared/host';
import { projectRunForList } from './run-helpers';

const terminalStatuses = new Set<Run['status']>(['succeeded', 'failed', 'cancelled', 'interrupted', 'partial']);
const isTerminal = (status: Run['status']) => terminalStatuses.has(status);

function makeHeavyRun(status: Run['status']): Run {
  return {
    id: `run-${status}`,
    version: 1,
    status,
    lastSeq: 12,
    createdAt: 1_700_000_000_000,
    startedAt: 1_700_000_000_100,
    endedAt: isTerminal(status) ? 1_700_000_005_000 : undefined,
    text: 'Final response text '.repeat(80),
    reasoning: 'Deep chain of thought '.repeat(12_000),
    totalStepCount: 2,
    steps: [
      {
        id: 'step-1',
        kind: 'tool',
        name: 'mcp_notion_fetch',
        label: 'Notion · fetch',
        status: 'confirmed',
        startedAt: 1_700_000_001_000,
        endedAt: 1_700_000_002_000,
        summary: '{"id":"page-1"}',
        inputPreview: 'I'.repeat(20_000),
        outputPreview: 'O'.repeat(250_000),
        outputBytes: 250_000,
      },
      {
        id: 'step-2',
        kind: 'tool',
        name: 'read_file',
        label: 'Read file',
        status: isTerminal(status) ? 'confirmed' : 'running',
        startedAt: 1_700_000_002_100,
        summary: 'src/index.ts',
        inputPreview: '{"path":"src/index.ts"}',
        outputPreview: 'X'.repeat(80_000),
      },
    ],
    stepNotes: [{ id: 'n-1', afterStepCount: 1, text: 'Checking docs', createdAt: 1_700_000_002_050 }],
    uiBlocks: [{ id: 'ui-1', kind: 'a2ui', surfaceId: 's1', messages: [] }],
    request: {
      requestId: 'req-1',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-1' },
      input: { text: 'hello' },
    },
  };
}

describe('projectRunForList lightweight runs.list projections', () => {
  it('returns the full run unchanged when projection is omitted', () => {
    const settled = makeHeavyRun('succeeded');
    assert.equal(projectRunForList(settled, undefined, isTerminal), settled);
  });

  it('trims >95% of heavy settled runs under projection="chat" while flagging truncated reasoning', () => {
    const settled = makeHeavyRun('succeeded');
    const rawSize = JSON.stringify(settled).length;
    const projected = projectRunForList(settled, 'chat', isTerminal);
    const projectedSize = JSON.stringify(projected).length;

    assert.ok(projectedSize < rawSize * 0.05, `expected >95% reduction, raw=${rawSize} projected=${projectedSize}`);
    assert.equal(projected.reasoningTruncated, true);
    assert.equal(projected.reasoning?.length, 2_000);
    assert.equal(projected.text, settled.text);
    assert.equal(projected.steps?.length, 2);
    assert.equal(projected.steps?.[0]?.summary, '{"id":"page-1"}');
    assert.equal(projected.steps?.[0]?.inputPreview, undefined);
    assert.equal(projected.steps?.[0]?.outputPreview, undefined);
    assert.equal(projected.stepNotes?.length, 1);
    assert.equal(projected.uiBlocks?.length, 1);
  });

  it('preserves full active reasoning under projection="chat" while still stripping step previews', () => {
    const running = makeHeavyRun('running');
    const projected = projectRunForList(running, 'chat', isTerminal);

    assert.equal(projected.reasoningTruncated, undefined);
    assert.equal(projected.reasoning, running.reasoning);
    assert.equal(projected.steps?.[0]?.inputPreview, undefined);
    assert.equal(projected.steps?.[0]?.outputPreview, undefined);
    assert.equal(projected.steps?.[1]?.status, 'running');
  });

  it('strips steps, reasoning, uiBlocks, and settled text under projection="summary"', () => {
    const settled = makeHeavyRun('succeeded');
    const summarySettled = projectRunForList(settled, 'summary', isTerminal);
    assert.equal(summarySettled.text, '');
    assert.equal(summarySettled.reasoning, undefined);
    assert.equal(summarySettled.steps, undefined);
    assert.equal(summarySettled.uiBlocks, undefined);
    assert.equal(summarySettled.stepNotes, undefined);
    assert.equal(summarySettled.status, 'succeeded');

    const running = makeHeavyRun('running');
    const summaryRunning = projectRunForList(running, 'summary', isTerminal);
    assert.equal(summaryRunning.text.length, 500);
    assert.equal(summaryRunning.reasoning, undefined);
    assert.equal(summaryRunning.steps?.length, 2);
    assert.equal(summaryRunning.steps?.[0]?.outputPreview, undefined);
    assert.equal(summaryRunning.steps?.[1]?.label, 'Read file');
  });

  it('never splits UTF-16 surrogate pairs when truncating active text or settled reasoning', () => {
    const base = makeHeavyRun('succeeded');
    // Put a 4-byte emoji (2 UTF-16 code units) right across the 2,000-char boundary.
    const emojiRun: Run = {
      ...base,
      reasoning: `${'a'.repeat(1_999)}🚀tail`,
    };
    const projected = projectRunForList(emojiRun, 'chat', isTerminal);
    assert.equal(projected.reasoningTruncated, true);
    assert.equal(projected.reasoning?.length, 1_999);
    const lastCode = projected.reasoning!.charCodeAt(projected.reasoning!.length - 1);
    assert.equal(lastCode >= 0xd800 && lastCode <= 0xdbff, false, 'must not end on an orphan high surrogate');
  });
});
