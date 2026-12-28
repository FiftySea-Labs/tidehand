import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { readCssBundle } from './helpers/read-css';
import { formatCompactSessionTime, groupSessionsByRecency } from '../src/renderer/features/bots/session-grouping.ts';

test('groupSessionsByRecency buckets conversations into today, last7Days, and earlier without empty buckets', () => {
  const now = new Date(2026, 11, 2, 10, 30, 0).getTime(); // Dec 2, 2026 10:30 local
  const items = [
    { id: 's1', updatedAt: new Date(2026, 11, 2, 10, 28, 0).getTime() },
    { id: 's2', updatedAt: new Date(2026, 11, 2, 8, 10, 0).getTime() },
    { id: 's3', updatedAt: new Date(2026, 11, 1, 21, 49, 0).getTime() },
    { id: 's4', updatedAt: new Date(2026, 10, 28, 14, 0, 0).getTime() },
    { id: 's5', updatedAt: new Date(2026, 10, 10, 9, 0, 0).getTime() },
  ];

  const groups = groupSessionsByRecency(items, now);
  assert.deepEqual(
    groups.map((g) => ({ bucket: g.bucket, ids: g.items.map((x) => x.id) })),
    [
      { bucket: 'today', ids: ['s1', 's2'] },
      { bucket: 'last7Days', ids: ['s3', 's4'] },
      { bucket: 'earlier', ids: ['s5'] },
    ],
  );

  // Omits empty buckets cleanly.
  const onlyToday = groupSessionsByRecency([items[0]!], now);
  assert.deepEqual(
    onlyToday.map((g) => g.bucket),
    ['today'],
  );
});

test('formatCompactSessionTime formats just now, same-day HH:mm, yesterday, MM/DD, and prior-year YYYY/MM/DD', () => {
  const now = new Date(2026, 11, 2, 10, 30, 0).getTime();
  const labels = { justNow: 'Just now', yesterday: 'Yesterday' };

  assert.equal(formatCompactSessionTime(new Date(2026, 11, 2, 10, 28, 0).getTime(), now, labels), 'Just now');
  assert.equal(formatCompactSessionTime(new Date(2026, 11, 2, 8, 5, 0).getTime(), now, labels), '08:05');
  assert.equal(formatCompactSessionTime(new Date(2026, 11, 1, 21, 49, 0).getTime(), now, labels), 'Yesterday');
  assert.equal(formatCompactSessionTime(new Date(2026, 10, 28, 16, 12, 0).getTime(), now, labels), '11/28');
  assert.equal(formatCompactSessionTime(new Date(2025, 4, 3, 12, 0, 0).getTime(), now, labels), '2025/05/03');
});

test('SessionPopover implements Proposal A Quiet Command layout with hover-overlay actions and labeled footer', () => {
  const tsx = readFileSync(join(process.cwd(), 'src/renderer/features/bots/SessionPopover.tsx'), 'utf8');
  const css = readCssBundle(join(process.cwd(), 'src/renderer/features/bots/bots.css'));

  assert.match(tsx, /class="session-popover-head"/);
  assert.match(tsx, /class="session-popover-footer"/);
  assert.match(tsx, /groupSessionsByRecency/);
  assert.doesNotMatch(tsx, /session-export-btn/, 'Must not render unlabeled top-row icon circles');
  assert.match(tsx, /class="session-current-dot"/);
  assert.match(css, /\.session-row\.is-current\s*\{[^}]*background:\s*transparent;/s);
  assert.match(css, /\.session-current-dot\s*\{[^}]*border-radius:\s*50%;/s);
  assert.match(css, /\.session-row-actions\s*\{[^}]*position:\s*absolute;/s);
  assert.match(css, /@keyframes session-popover-in/);
});

test('desktop dropdowns and sub-lists keep active rows transparent to prevent stacked gray bars on hover', () => {
  const checks: Array<[string, RegExp]> = [
    [
      'src/renderer/features/bots/bots.css',
      /\.composer-policy-menu \.nav-link\.is-active\s*\{[^}]*background:\s*transparent;/s,
    ],
    [
      'src/renderer/app/workspace/workspace.css',
      /\.inspector-policy-option\.is-active\s*\{[^}]*background:\s*transparent;/s,
    ],
    [
      'src/renderer/features/settings/styles/model-picker.css',
      /\.picker-option-btn\[aria-pressed="true"\]\s*\{[^}]*background:\s*transparent;/s,
    ],
    ['src/renderer/app/app.css', /\.host-option\[aria-current="true"\]\s*\{[^}]*background:\s*transparent;/s],
    [
      'src/renderer/features/flows/flows.css',
      /\.flow-run-row\[aria-current="true"\]\s*\{[^}]*background:\s*transparent;/s,
    ],
    ['src/renderer/features/groups/groups.css', /\.group-picker-row\.is-selected\s*\{[^}]*background:\s*transparent;/s],
    [
      'src/renderer/features/diagnostics/diagnostics.css',
      /\.diag-file-item\[aria-current="true"\]\s*\{[^}]*background:\s*transparent;/s,
    ],
  ];
  for (const [rel, pattern] of checks) {
    const content = readCssBundle(join(process.cwd(), rel));
    assert.match(content, pattern, `${rel} active row must use transparent background`);
  }
});
