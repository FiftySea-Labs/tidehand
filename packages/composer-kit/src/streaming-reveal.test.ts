import assert from 'node:assert/strict';
import test from 'node:test';
import {
  alignRevealBoundary,
  pruneStreamingTrail,
  repairStreamingMarkdown,
  segmentRevealText,
  splitStreamingTrail,
  STREAM_REVEAL_DEFAULTS,
  StreamingRevealBuffer,
  streamingTailOffsets,
  streamingTrailReach,
} from './streaming-reveal';

test('StreamingRevealBuffer starts fully revealed for historical text and paces appended deltas', () => {
  const buf = new StreamingRevealBuffer('Initial settled message.');
  assert.equal(buf.text, 'Initial settled message.');
  assert.equal(buf.pending, false);

  const live = new StreamingRevealBuffer('');
  live.update('Hello world, this is a streamed response.', 1000);
  assert.equal(live.pending, true);
  assert.equal(live.text, '');

  const stepped = live.tick(1016);
  assert.equal(stepped, true);
  assert.ok(live.text.length > 0 && live.text.length < live.sourceLength);
  assert.ok('Hello world, this is a streamed response.'.startsWith(live.text));

  // Advance until caught up within bounded frames.
  let now = 1016;
  for (let i = 0; i < 60 && live.pending; i += 1) {
    now += 16;
    live.tick(now);
  }
  assert.equal(live.pending, false);
  assert.equal(live.text, 'Hello world, this is a streamed response.');
});

test('StreamingRevealBuffer drains cleanly within endDrainMs and flushes on non-append reset', () => {
  const buf = new StreamingRevealBuffer('');
  const chunk = 'Alpha beta gamma delta epsilon zeta eta theta iota kappa lambda.';
  buf.update(chunk, 0);
  buf.tick(16);
  assert.equal(buf.pending, true);

  // Simulate end-drain over <= 120ms.
  let now = 16;
  const drainUntil = now + STREAM_REVEAL_DEFAULTS.endDrainMs;
  while (now < drainUntil && buf.pending) {
    now += 16;
    buf.tick(now, Math.max(16, drainUntil - now));
  }
  if (buf.pending) buf.flush();
  assert.equal(buf.text, chunk);

  // Non-append replacement (e.g., pre-tool archive reset) flushes immediately.
  buf.update('', now + 16);
  assert.equal(buf.text, '');
  assert.equal(buf.pending, false);
});

test('alignRevealBoundary protects surrogate pairs, table rows, CJK chars, and structured mentions', () => {
  const emoji = 'Hi 🚀 there';
  // Index 4 splits the surrogate pair at indices 3..4.
  assert.equal(alignRevealBoundary(emoji, 4), 5);

  const table = '| Col A | Col B |\n| --- | --- |\n| 1 | 2 |\nNext';
  assert.equal(alignRevealBoundary(table, 3), table.indexOf('\n') + 1);

  const cjk = '你好世界测试';
  assert.equal(alignRevealBoundary(cjk, 2), 2);

  const mention = 'Check @[Design Doc](file:docs/spec.md) please';
  const insideMention = mention.indexOf('Design') + 3;
  assert.equal(alignRevealBoundary(mention, insideMention), mention.indexOf(' please'));

  const incompleteMention = 'Check @[Design';
  assert.equal(
    alignRevealBoundary(incompleteMention, incompleteMention.length - 1, 0),
    incompleteMention.indexOf('@['),
  );
});

test('splitStreamingTrail and streamingTailOffsets isolate only the active reading frontier', () => {
  const trail = [
    { id: 1, length: 5, revealedAt: 100 },
    { id: 2, length: 6, revealedAt: 140 },
  ];
  assert.equal(streamingTrailReach(trail), 11);

  const split = splitStreamingTrail('Hello bright world!', trail, 0);
  assert.equal(split.prefix + split.chunks.map((c) => c.text).join(''), 'Hello bright world!');
  assert.equal(split.prefix, 'Hello br');
  assert.deepEqual(
    split.chunks.map((c) => c.text),
    ['ight ', 'world!'],
  );

  const pruned = pruneStreamingTrail(trail, 330, 220);
  assert.equal(pruned.length, 1);
  assert.equal(pruned[0]!.id, 2);

  const offsets = streamingTailOffsets([10, 8, 5], 0, 11);
  assert.deepEqual(offsets, [undefined, 5, 0]);
});

test('segmentRevealText preserves exact concatenation for English and CJK text', () => {
  const mixed = 'Hello world，这是一段中英文混排 streaming 测试！';
  const segments = segmentRevealText(mixed);
  assert.ok(segments.length > 3);
  assert.equal(segments.join(''), mixed);
});

test('repairStreamingMarkdown closes unclosed inline/math syntax without mutating fenced code blocks', () => {
  assert.equal(repairStreamingMarkdown('Hello **bold'), 'Hello **bold**');
  assert.equal(repairStreamingMarkdown('Run `pnpm check'), 'Run `pnpm check`');
  assert.equal(repairStreamingMarkdown('See [TideHand Docs](https://tidehand.ap'), 'See TideHand Docs');
  assert.equal(repairStreamingMarkdown('Check @[Spec](file:a.md'), 'Check @[Spec](file:a.md');
  assert.equal(repairStreamingMarkdown('$$\nx^2 + y^2'), '$$\nx^2 + y^2\n$$');

  const openCode = '```ts\nconst x = "**unclosed';
  assert.equal(repairStreamingMarkdown(openCode), openCode);

  const settledParagraph = 'First **bold** paragraph.\n\nSecond ~~strike';
  assert.equal(repairStreamingMarkdown(settledParagraph), 'First **bold** paragraph.\n\nSecond ~~strike~~');
});
