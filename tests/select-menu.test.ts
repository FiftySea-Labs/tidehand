import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { computeSelectMenuPosition } from '../src/renderer/ui/select-menu-position';

const ROOT = process.cwd();

function listFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listFiles(full));
    } else if (entry.name.endsWith('.tsx') || entry.name.endsWith('.ts')) {
      results.push(full);
    }
  }
  return results;
}

test('computeSelectMenuPosition places dropdown below trigger when space permits', () => {
  const pos = computeSelectMenuPosition(
    { left: 120, right: 320, top: 80, bottom: 116, width: 200 },
    { width: 1280, height: 800 },
    'start',
    180,
  );
  assert.equal(pos.openUpward, false);
  assert.equal(pos.top, 122); // 116 + 6px gap
  assert.equal(pos.left, 120);
  assert.equal(pos.minWidth, 200);
});

test('computeSelectMenuPosition flips upward near viewport bottom and clamps horizontal bounds', () => {
  const pos = computeSelectMenuPosition(
    { left: 1150, right: 1250, top: 720, bottom: 756, width: 100 },
    { width: 1280, height: 800 },
    'start',
    180,
  );
  assert.equal(pos.openUpward, true);
  assert.equal(pos.minWidth, 176);
  // Clamped to viewport.width - minWidth - 8 = 1096
  assert.equal(pos.left, 1096);
  assert.ok(pos.top < 720, 'upward popover top should be above trigger top');
});

test('computeSelectMenuPosition respects end alignment', () => {
  const pos = computeSelectMenuPosition(
    { left: 600, right: 700, top: 100, bottom: 130, width: 100 },
    { width: 1280, height: 800 },
    'end',
    160,
  );
  assert.equal(pos.openUpward, false);
  assert.equal(pos.minWidth, 176);
  assert.equal(pos.left, 524); // 700 - 176
});

test('SecondarySessionPane uses ArrowSwapHorizontal swap icon and custom SelectMenu', () => {
  const iconsSource = readFileSync(join(ROOT, 'src/renderer/ui/icons.tsx'), 'utf8');
  assert.match(iconsSource, /ArrowSwapHorizontal/);
  assert.match(iconsSource, /swap:\s*ArrowSwapHorizontal/);

  const paneSource = readFileSync(join(ROOT, 'src/renderer/features/bots/SecondarySessionPane.tsx'), 'utf8');
  assert.match(paneSource, /<SelectMenu\b/);
  assert.match(paneSource, /icon="swap"/);
  assert.doesNotMatch(paneSource, /icon="refresh"/);
  assert.doesNotMatch(paneSource, /<select[\s>]/);
});

test('no native HTML <select> elements remain anywhere in desktop renderer', () => {
  const files = listFiles(join(ROOT, 'src/renderer'));
  const offenders: string[] = [];
  for (const file of files) {
    const src = readFileSync(file, 'utf8');
    // Strip block and line comments before checking JSX tags
    const stripped = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    if (/<select[\s>]/.test(stripped)) {
      offenders.push(file.slice(ROOT.length + 1));
    }
  }
  assert.deepEqual(offenders, []);
});
