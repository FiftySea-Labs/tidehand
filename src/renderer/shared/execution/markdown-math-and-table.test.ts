import assert from 'node:assert/strict';
import test from 'node:test';
import { computeDesktopTableLayout, serializeTableToCsv } from './markdown-table-layout';

test('computeDesktopTableLayout protects 7-column domain tables so horizontal scroll triggers instead of crushing cells', () => {
  const headers = ['域名', '构词', '用途', '掉落日期口径', '历史风险', '首年 / 续费', '溢价'];
  const rows = [
    [
      '**filmwits.com** (8)',
      'film + wits，双拼巧思',
      '影像 / 创作作品集、个人品牌',
      'NameDry 2026-12-07（标注 "listed Dec 7"）',
      'Wayback 2025-02 仅 Laravel 默认欢迎页，无实质内容 → 低',
      '$12.08 / $15.98',
      '未见标记',
    ],
    [
      '**spotgy.com** (6)',
      'coined short，6 字母好读',
      '个人主页 / 短工作室品牌',
      'HumbleWorth 「Monday, December 7 drop」',
      'Wayback 2021-12 为停放页，无垃圾内容 → 低',
      '$12.08 / $15.98',
      '未见标记',
    ],
  ];

  const layout = computeDesktopTableLayout(headers, rows);
  assert.equal(layout.columns.length, 7);
  assert.ok(layout.minTableWidth > 760, `Expected wide table minWidth > 760, got ${layout.minTableWidth}`);
  assert.ok(layout.columns[0]!.minWidth >= 110, 'domain column must protect filmwits.com');
  assert.ok(layout.columns[5]!.minWidth >= 100, 'price column must protect $12.08 / $15.98');
  assert.ok(layout.columns[6]!.minWidth >= 70, 'premium column must protect 未见标记');
  assert.equal(layout.columns[6]!.nowrapHeader, true);

  const csv = serializeTableToCsv(headers, rows);
  assert.ok(csv.includes('filmwits.com (8)'));
  assert.ok(csv.includes('$12.08 / $15.98'));
});

test('computeDesktopTableLayout keeps narrow tables below prose measure so width:100% fills cleanly', () => {
  const layout = computeDesktopTableLayout(
    ['Key', 'Value'],
    [
      ['Region', 'US'],
      ['Tier', 'Pro'],
    ],
  );
  assert.equal(layout.columns.length, 2);
  assert.ok(layout.minTableWidth < 400);
});

test('serializeTableToCsv strips <br> tags and inline italic markers cleanly', () => {
  const csv = serializeTableToCsv(['Name', 'Notes'], [['*filmwits.com*', 'Line 1<br>Line 2<br/>_emphasis_']]);
  assert.ok(!csv.includes('<br'));
  assert.ok(csv.includes('filmwits.com'));
  assert.ok(csv.includes('Line 1 Line 2 emphasis'));
});
