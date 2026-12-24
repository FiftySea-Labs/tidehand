import assert from 'node:assert/strict';
import test from 'node:test';
import {
  normalizeMobileFailedRunSummary,
  parseInlineSpans,
  parseRichBlocks,
  type MobileActiveRunStream,
} from './botChatStore';
import { applyRunEventToStream, mergeHydratedActiveRunStream } from './run-event-reducer';
import { computeMarkdownTableLayout } from './tableLayout';

test('Mobile parseInlineSpans blocks currency dollar false positives and parses guarded LaTeX', () => {
  const regression =
    'Namecheap 价格已取到（filmwits.com $12.08 首年 / $15.98 续费，无溢价标记）。批量核其余候选价格 + 历史存档内容。价格全部确认一致（$12.08 首年 / $15.98 续费，无溢价标记）。';
  const spans = parseInlineSpans(regression);
  assert.equal(
    spans.some((s) => s.kind === 'math'),
    false,
  );
  assert.equal(spans.map((s) => (s.kind === 'text' ? s.text : '')).join(''), regression);

  const cellSpans = parseInlineSpans('$12.08 / $15.98');
  assert.equal(
    cellSpans.some((s) => s.kind === 'math'),
    false,
  );

  const validMath = parseInlineSpans('公式 $E = mc^2$ 与 \\(a^2 + b^2\\) 与 $a * b * c$');
  const mathSpans = validMath.filter((s) => s.kind === 'math');
  assert.deepEqual(
    mathSpans.map((s) => (s.kind === 'math' ? s.text : '')),
    ['E = mc^2', 'a^2 + b^2', 'a * b * c'],
  );

  // Guard edge cases: parenthesized currency, env var hyphens, and currency + operator.
  assert.equal(
    parseInlineSpans('价格 $100 ($x)').some((s) => s.kind === 'math'),
    false,
  );
  assert.equal(
    parseInlineSpans('echo "$FOO-$BAR"').some((s) => s.kind === 'math'),
    false,
  );
  assert.equal(
    parseInlineSpans('总计 $100+$x 元').some((s) => s.kind === 'math'),
    false,
  );
});

test('Mobile parseRichBlocks parses bracket \\[...\\] display math alongside $$...$$', () => {
  const blocks = parseRichBlocks('\\[\n\\sum_{i=1}^n i\n\\]');
  assert.equal(blocks.length, 1);
  assert.deepEqual(blocks[0], { kind: 'math', expression: '\\sum_{i=1}^n i' });
});

test('Mobile run-event-reducer handles run.stepNote archiving and resets interim text cleanly', () => {
  const stream: MobileActiveRunStream = {
    runId: 'run-1',
    status: 'running',
    text: '先扫描 12-08 已删除清单。',
    reasoningText: '',
    steps: [],
    lastSeq: 1,
  };

  applyRunEventToStream(
    stream,
    2,
    'run.stepNote',
    {
      resetText: true,
      note: {
        id: 'note-1',
        text: '先扫描 12-08 已删除清单。',
        createdAt: 1000,
        afterStepCount: 0,
      },
    },
    () => undefined,
  );
  assert.equal(stream.text, '');
  assert.equal(stream.stepNotes?.length, 1);
  assert.equal(stream.stepNotes?.[0]?.text, '先扫描 12-08 已删除清单。');

  applyRunEventToStream(stream, 3, 'run.delta', { text: '查完了。先回答你：定时任务没坏。' }, () => undefined);
  assert.equal(stream.text, '查完了。先回答你：定时任务没坏。');

  const merged = mergeHydratedActiveRunStream(
    {
      runId: 'run-2',
      status: 'running',
      text: 'stale long pre-tool chatter text',
      reasoningText: '',
      steps: [],
      lastSeq: 2,
    },
    {
      runId: 'run-2',
      status: 'running',
      text: 'short final',
      reasoningText: '',
      steps: [{ id: 's1', title: 'read_file', status: 'confirmed' }],
      stepNotes: [{ id: 'n1', text: 'stale long pre-tool chatter text', createdAt: 1000, afterStepCount: 0 }],
      lastSeq: 5,
    },
    (s) => ({ ...s, steps: [...s.steps], ...(s.stepNotes ? { stepNotes: [...s.stepNotes] } : {}) }),
  );
  assert.equal(merged.merged.text, 'short final');
  assert.equal(merged.merged.stepNotes?.length, 1);

  // Sliding window at the 40-note projection cap: length stays 40, but trailing note ID advances -> text resets.
  const existing40 = Array.from({ length: 40 }, (_, i) => ({
    id: `n-${i + 1}`,
    text: `step note ${i + 1}`,
    createdAt: 1000 + i,
    afterStepCount: i,
  }));
  const snapshot40Advanced = Array.from({ length: 40 }, (_, i) => ({
    id: `n-${i + 2}`,
    text: `step note ${i + 2}`,
    createdAt: 1001 + i,
    afterStepCount: i + 1,
  }));
  const mergedWindow = mergeHydratedActiveRunStream(
    {
      runId: 'run-40cap',
      status: 'running',
      text: 'stale long narration before note 41',
      reasoningText: '',
      steps: [],
      stepNotes: existing40,
      lastSeq: 50,
    },
    {
      runId: 'run-40cap',
      status: 'running',
      text: 'fresh',
      reasoningText: '',
      steps: [],
      stepNotes: snapshot40Advanced,
      lastSeq: 55,
    },
    (s) => ({ ...s, steps: [...s.steps], ...(s.stepNotes ? { stepNotes: [...s.stepNotes] } : {}) }),
  );
  assert.equal(mergedWindow.merged.text, 'fresh');
  assert.equal(mergedWindow.merged.stepNotes?.at(-1)?.id, 'n-41');

  // normalizeMobileFailedRunSummary preserves stepNotes for failed-turn activity panels.
  const failedSummary = normalizeMobileFailedRunSummary({
    id: 'run-fail-1',
    status: 'failed',
    error: 'EXECUTION_FAILED',
    stepNotes: [{ id: 'nf-1', text: '先查接口状态。', createdAt: 1000, afterStepCount: 0 }],
  });
  assert.equal(failedSummary?.stepNotes?.length, 1);
  assert.equal(failedSummary?.stepNotes?.[0]?.text, '先查接口状态。');
});

test('Mobile tableLayout protects indivisible domain and price tokens', () => {
  const layout = computeMarkdownTableLayout(
    ['域名', '首年 / 续费', '溢价'],
    [['**filmwits.com** (8)', '$12.08 / $15.98', '未见标记']],
    320,
  );
  assert.ok(layout.columnWidths[0]! >= 100);
  assert.ok(layout.columnWidths[1]! >= 90);
});

test('Mobile tableLayout gives Progress column enough headroom for Completed on a 393pt iPhone viewport', () => {
  // 393pt viewport with 16pt horizontal margins -> ~361pt card container width.
  const layout = computeMarkdownTableLayout(
    ['Module', 'Progress', 'Highlight'],
    [
      ['Mobile Onboarding', 'Completed', '3-step guide + 8-char short code'],
      ['Offline Demo Mode', 'Ready', 'Interactive sample workspace'],
      ['Relay Handshake', 'Verified', 'LAN direct first + E2EE fallback'],
    ],
    361,
  );
  // Progress column (index 1) has 24px horizontal cell padding; inner width >= 76px prevents
  // single-letter "Complete\nd" wrapping at 13pt proportional iOS font metrics without over-widening.
  const progressColWidth = layout.columnWidths[1]!;
  assert.ok(progressColWidth >= 100, `expected Progress col >= 100px, got ${progressColWidth}`);
  assert.ok(progressColWidth <= 140, `expected Progress col <= 140px to avoid bloating table, got ${progressColWidth}`);
});
