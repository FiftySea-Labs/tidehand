import assert from 'node:assert/strict';
import test from 'node:test';
import {
  getRichContentCacheStats,
  parseInlineSpansCached,
  parseRichBlocksCached,
  resetRichContentCacheStats,
} from '../../features/bots/richContentCache';

test('streaming parses with cache:false never evict settled historical entries from richBlocksCache or inlineSpansCache', () => {
  resetRichContentCacheStats();

  // Seed 40 settled historical messages into both block and inline caches.
  const settledMessages = Array.from(
    { length: 40 },
    (_, i) => `Historical message #${i} with **bold_${i}** and \`code_${i}()\`.`,
  );
  const initialBlockRefs = settledMessages.map((msg) => parseRichBlocksCached(msg));
  const initialSpanRefs = settledMessages.map((msg) => parseInlineSpansCached(msg));

  const statsAfterSeed = getRichContentCacheStats();
  assert.equal(statsAfterSeed.size, 40);
  assert.equal(statsAfterSeed.misses, 40);

  // Simulate 250 streaming frames (well past RICH_BLOCKS_CACHE_MAX=160) writing growing prefixes with cache:false.
  let streamPrefix = 'Streaming reply start';
  for (let frame = 0; frame < 250; frame += 1) {
    streamPrefix += ` token_${frame}`;
    const blocks = parseRichBlocksCached(streamPrefix, { cache: false });
    assert.ok(blocks.length >= 1);
    const spans = parseInlineSpansCached(streamPrefix, { cache: false });
    assert.ok(spans.length >= 1);
  }

  // Cache size and miss count must remain untouched by transient streaming frames.
  const statsAfterStream = getRichContentCacheStats();
  assert.equal(statsAfterStream.size, 40, 'streaming parses must not insert transient prefixes into richBlocksCache');
  assert.equal(statsAfterStream.misses, 40, 'streaming parses must not record cache misses or evict settled entries');

  // Every single settled historical message must still be a 100% cache hit returning identical object references.
  for (let i = 0; i < settledMessages.length; i += 1) {
    assert.equal(
      parseRichBlocksCached(settledMessages[i]!),
      initialBlockRefs[i],
      `settled block entry #${i} must survive 250 streaming frames`,
    );
    assert.equal(
      parseInlineSpansCached(settledMessages[i]!),
      initialSpanRefs[i],
      `settled inline span entry #${i} must survive 250 streaming frames`,
    );
  }

  // Once the stream settles (default cache:true), its final text is cached cleanly.
  const finalBlocks1 = parseRichBlocksCached(streamPrefix);
  const finalBlocks2 = parseRichBlocksCached(streamPrefix);
  assert.equal(finalBlocks1, finalBlocks2);
  assert.equal(getRichContentCacheStats().size, 41);

  resetRichContentCacheStats();
});
