import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeDesktopTableLayout,
  computeMarkdownTableLayout,
  DESKTOP_TABLE_CHAR_WIDTH_PROFILE,
  estimateTableMaxTokenPx,
  estimateTableVisualPx,
  MOBILE_TABLE_CHAR_WIDTH_PROFILE,
  serializeTableToCsv,
  stripInlineMarkdownForMetrics,
} from './markdown-table-layout';

test('stripInlineMarkdownForMetrics removes inline formatting and normalizes whitespace', () => {
  assert.equal(
    stripInlineMarkdownForMetrics('**Bold** _italic_ `code` ~~old~~ [Link](https://example.com)<br/>Line 2'),
    'Bold italic code old Link Line 2',
  );
});

test('estimateTableVisualPx weights CJK and wide mobile Latin glyphs deterministically', () => {
  assert.equal(estimateTableVisualPx('测试', DESKTOP_TABLE_CHAR_WIDTH_PROFILE), 27);
  assert.equal(estimateTableVisualPx('测试', MOBILE_TABLE_CHAR_WIDTH_PROFILE), 27);
  assert.ok(
    estimateTableVisualPx('Completed', MOBILE_TABLE_CHAR_WIDTH_PROFILE) >
      estimateTableVisualPx('Completed', DESKTOP_TABLE_CHAR_WIDTH_PROFILE),
  );
  assert.equal(estimateTableMaxTokenPx('See filmwits.com today', MOBILE_TABLE_CHAR_WIDTH_PROFILE), 102);
});

test('computeDesktopTableLayout protects indivisible tokens and computes total minimum width', () => {
  const plan = computeDesktopTableLayout(['Domain', 'Price', 'Notes'], [['`filmwits.com`', '$12.08', 'Short note']]);
  assert.equal(plan.columns.length, 3);
  assert.equal(plan.columns[0]?.nowrapHeader, true);
  assert.ok((plan.columns[0]?.minWidth ?? 0) >= 110);
  assert.equal(
    plan.minTableWidth,
    plan.columns.reduce((sum, col) => sum + col.minWidth, 0),
  );
  assert.deepEqual(computeDesktopTableLayout([], []), { columns: [], minTableWidth: 0 });
});

test('computeMarkdownTableLayout preserves PR #521 13pt mobile headroom for Completed on 393pt viewports', () => {
  const layout = computeMarkdownTableLayout(
    ['#', 'Task', 'Progress'],
    [
      ['1', 'Sync', 'Completed'],
      ['2', 'Verify', 'Running'],
    ],
    361,
  );
  assert.equal(layout.overflows, false);
  assert.equal(layout.totalWidth, 361);
  // Compact '#' column stays narrow while Progress gets enough room for single-line 'Completed'
  assert.equal(layout.columnWidths[0], 44);
  assert.ok((layout.columnWidths[2] ?? 0) >= 104);
});

test('computeMarkdownTableLayout fits 2-column tables inside narrow mobile viewports while preserving overflow for indivisible tokens', () => {
  // Standard key/value 2-column table wraps column 2 inside viewport without right-edge clipping.
  const kv = computeMarkdownTableLayout(
    ['Service', 'Status'],
    [
      ['`/v1/health` gateway', 'Proxy 8443 -> 127.0.0.1:8080 healthy and verified'],
      ['Plugin pack', '`runtime-pack: 2.1.0` loaded cleanly with zero startup errors'],
    ],
    358,
  );
  assert.equal(kv.overflows, false);
  assert.equal(kv.totalWidth, 358);
  assert.equal((kv.columnWidths[0] ?? 0) + (kv.columnWidths[1] ?? 0), 358);
  assert.ok((kv.columnWidths[1] ?? 0) >= 200);

  // Left-wide / right-compact 2-column table gives the wider left column proportional room.
  const leftWide = computeMarkdownTableLayout(
    ['Endpoint', 'State'],
    [['https://api.example.com/v1/deployments/status', 'ok']],
    358,
  );
  assert.equal(leftWide.overflows, false);
  assert.equal(leftWide.totalWidth, 358);
  assert.ok((leftWide.columnWidths[0] ?? 0) > (leftWide.columnWidths[1] ?? 0));

  // Two-column table with indivisible long tokens in both columns retains horizontal scroll.
  const unbreakable = computeMarkdownTableLayout(
    ['Primary', 'Secondary'],
    [['https://very-long-primary-host.example.com/v1/alpha', 'https://very-long-secondary-host.example.com/v1/beta']],
    320,
  );
  assert.equal(unbreakable.overflows, true);
});

test('serializeTableToCsv escapes quotes and commas cleanly', () => {
  const csv = serializeTableToCsv(['Item', 'Price'], [['**Widget, "Pro"**', '$12.08']]);
  assert.equal(csv, 'Item,Price\n"Widget, ""Pro""",$12.08');
});
