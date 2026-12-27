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

test('computeMarkdownTableLayout fits 2-column key-value tables inside narrow mobile viewports without clipping', () => {
  const layout = computeMarkdownTableLayout(
    ['项目', '状态'],
    [
      ['`/v1/join` 公网 TLS', '经 nginx 19132 → 127.0.0.1:19134 返回同上 ✅'],
      ['扩展包', '`Avaritia: ULTIMATE 1.9.0` 行为包加载正常；启动日志唯一 WARN 是原有的提示'],
    ],
    358,
  );
  assert.equal(layout.overflows, false);
  assert.equal(layout.totalWidth, 358);
  assert.equal((layout.columnWidths[0] ?? 0) + (layout.columnWidths[1] ?? 0), 358);
  assert.ok((layout.columnWidths[1] ?? 0) >= 200);
});

test('serializeTableToCsv escapes quotes and commas cleanly', () => {
  const csv = serializeTableToCsv(['Item', 'Price'], [['**Widget, "Pro"**', '$12.08']]);
  assert.equal(csv, 'Item,Price\n"Widget, ""Pro""",$12.08');
});
