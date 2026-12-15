import assert from 'node:assert/strict';
import test from 'node:test';
import { repairStreamingMarkdown, STREAM_REVEAL_DEFAULTS } from '@tidehand/composer-kit';
import { parseRichBlocks, reconcileRichBlocks, sameRichBlock } from './richMarkdownBlocks';
import {
  computeMobileRevealWindow,
  createMobileStreamRevealPool,
  resolveMobileInlineWordFadeEnabled,
} from './streamingRevealModel';

test('resolveMobileInlineWordFadeEnabled restricts inline word fade to iOS under safe budgets', () => {
  assert.equal(resolveMobileInlineWordFadeEnabled({ platformOS: 'ios', reduceMotion: false }), true);
  assert.equal(resolveMobileInlineWordFadeEnabled({ platformOS: 'android', reduceMotion: false }), false);
  assert.equal(resolveMobileInlineWordFadeEnabled({ platformOS: 'ios', reduceMotion: true }), false);
  assert.equal(
    resolveMobileInlineWordFadeEnabled({ platformOS: 'ios', reduceMotion: false, concurrentStreams: 3 }),
    false,
  );
  assert.equal(
    resolveMobileInlineWordFadeEnabled({
      platformOS: 'ios',
      reduceMotion: false,
      textLength: STREAM_REVEAL_DEFAULTS.wordFadeDisableLength + 1,
    }),
    false,
  );
});

test('reconcileRichBlocks preserves exact object identity for completed leading blocks during streaming', () => {
  const step1 = parseRichBlocks('# Heading\n\nFirst paragraph.\n\nSecond ');
  const step2 = reconcileRichBlocks(step1, parseRichBlocks('# Heading\n\nFirst paragraph.\n\nSecond paragraph grows.'));
  assert.equal(step2.length, 3);
  assert.equal(step2[0], step1[0]);
  assert.equal(step2[1], step1[1]);
  assert.notEqual(step2[2], step1[2]);
  assert.equal(sameRichBlock(step2[0]!, step1[0]!), true);
});

test('computeMobileRevealWindow caps active words and preserves exact string concatenation', () => {
  const full = 'Prefix text. 你好世界 streaming reveal works cleanly!';
  const win = computeMobileRevealWindow(full, 'Prefix text. ', true, 4);
  assert.equal(win.words.length, 4);
  assert.equal(win.prefix + win.words.map((w) => w.text).join(''), full);

  const disabled = computeMobileRevealWindow(full, 'Prefix text. ', false);
  assert.equal(disabled.prefix, full);
  assert.equal(disabled.words.length, 0);
});

test('createMobileStreamRevealPool starts queued words and skips pending slots cleanly on clear', async () => {
  const pool = createMobileStreamRevealPool(2, 4, 10);
  let started = 0;
  let skipped = 0;
  for (let i = 0; i < 6; i += 1) {
    pool.add({
      start: () => {
        started += 1;
      },
      skip: () => {
        skipped += 1;
      },
    });
  }
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.ok(started >= 1);
  pool.clear();
  assert.ok(started + skipped >= 6);
});

test('repairStreamingMarkdown protects Mobile streaming blocks from unclosed syntax flashes', () => {
  const blocks = parseRichBlocks(repairStreamingMarkdown('Check **bold text'));
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0]?.kind, 'paragraph');
  if (blocks[0]?.kind === 'paragraph') {
    assert.equal(blocks[0].text, 'Check **bold text**');
  }
});
