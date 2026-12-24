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

test('streaming table cells parsed with cache:false never evict settled inlineSpansCache entries', () => {
  resetRichContentCacheStats();

  // Seed 40 settled historical inline span entries (e.g. prose + prior table cells).
  const settledEntries = Array.from(
    { length: 40 },
    (_, i) => `Settled historical entry #${i} with **metric_${i}** and \`val_${i}\``,
  );
  const settledRefs = settledEntries.map((text) => parseInlineSpansCached(text));

  // Simulate a streaming Markdown table growing across 100 rows x 4 columns (400+ distinct cell strings,
  // exceeding INLINE_SPANS_CACHE_MAX=320) with cache:false as passed by MarkdownTableBlock during streaming.
  let tableMarkdown = '| **Col A** | **Col B** | **Col C** | **Col D** |\n| --- | --- | --- | --- |\n';
  for (let rowIdx = 0; rowIdx < 100; rowIdx += 1) {
    tableMarkdown += `| item_${rowIdx} | **val_${rowIdx}** | \`code_${rowIdx}\` | ${rowIdx}.5% |\n`;
    const blocks = parseRichBlocksCached(tableMarkdown, { cache: false });
    const tableBlock = blocks.find((b) => b.kind === 'table');
    assert.ok(tableBlock && tableBlock.kind === 'table');
    for (const header of tableBlock.headers) {
      parseInlineSpansCached(header, { cache: false });
    }
    const latestRow = tableBlock.rows[tableBlock.rows.length - 1] ?? [];
    for (const cell of latestRow) {
      parseInlineSpansCached(cell, { cache: false });
    }
  }

  // Every settled historical inline span entry must still hit the cache with identical object reference.
  for (let i = 0; i < settledEntries.length; i += 1) {
    assert.equal(
      parseInlineSpansCached(settledEntries[i]!),
      settledRefs[i],
      `settled inlineSpansCache entry #${i} must survive >400 streaming table cells`,
    );
  }

  // Once settled, table cell parsing with default cache:true caches cleanly.
  const settledCell = '**val_99**';
  const cellRef1 = parseInlineSpansCached(settledCell);
  const cellRef2 = parseInlineSpansCached(settledCell);
  assert.equal(cellRef1, cellRef2);

  resetRichContentCacheStats();
});
