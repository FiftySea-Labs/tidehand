import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { FONT_SIZE_SCALE } from '../../src/shared/appearance';

const REPO_ROOT = resolve(__dirname, '../..');
const GROUP_COMPOSER_CONTROL_HEIGHT = 32;
const RICH_COMPOSER_LINE_HEIGHT = 1.54;

test('RichComposerInput synchronizes editor padding and placeholder inset via shared CSS custom properties', () => {
  const richCss = readFileSync(resolve(REPO_ROOT, 'src/renderer/shared/composer/rich-composer.css'), 'utf8');
  assert.match(richCss, /--rich-composer-pad-top:\s*2px;/);
  assert.match(richCss, /--rich-composer-pad-bottom:\s*0px;/);
  assert.match(richCss, /--rich-composer-pad-x:\s*2px;/);
  assert.match(
    richCss,
    /padding:\s*var\(--rich-composer-pad-top\)\s+var\(--rich-composer-pad-x\)\s+var\(--rich-composer-pad-bottom\);/,
  );
  assert.match(richCss, /\.rich-composer-editor\.is-empty::before\s*\{[\s\S]*?top:\s*var\(--rich-composer-pad-top\);/);
  assert.match(richCss, /\.rich-composer-editor\.is-empty::before\s*\{[\s\S]*?left:\s*var\(--rich-composer-pad-x\);/);
  assert.match(richCss, /\.rich-composer-editor\.is-empty::before\s*\{[\s\S]*?right:\s*var\(--rich-composer-pad-x\);/);

  // Keep inline @-mention chips baseline-independent and bounded within the single-line height
  // so BOT/Flow avatar portals and SVG file icons never expand the 32px row or shift adjacent text.
  const chipMatch = richCss.match(/\.composer-inline-chip\s*\{([\s\S]*?)\}/);
  assert.ok(chipMatch, 'Expected .composer-inline-chip rule in rich-composer.css');
  const chipBody = chipMatch[1] ?? '';
  assert.match(chipBody, /vertical-align:\s*text-bottom;/);
  assert.match(chipBody, /padding:\s*0\s+6px\s+0\s+5px;/);
  assert.match(chipBody, /line-height:\s*1\.35;/);
});

test('Desktop Group Chat capsule vertically centers RichComposerInput against 32px controls across all font presets', () => {
  const groupsCss = readFileSync(resolve(REPO_ROOT, 'src/renderer/features/groups/groups.css'), 'utf8');
  assert.doesNotMatch(groupsCss, /\.composer-group-pill\s+\.composer-editor-backdrop/);
  assert.doesNotMatch(groupsCss, /\.composer-group-pill\s+textarea/);

  const ruleMatch = groupsCss.match(/\.composer-group-pill\s+\.rich-composer-editor\s*\{([\s\S]*?)\}/);
  assert.ok(ruleMatch, 'Expected .composer-group-pill .rich-composer-editor rule in groups.css');
  const ruleBody = ruleMatch[1] ?? '';
  assert.match(ruleBody, /min-height:\s*32px;/);
  assert.match(
    ruleBody,
    /--rich-composer-pad-top:\s*max\(3px,\s*calc\(\(32px\s*-\s*var\(--text-chat\)\s*\*\s*1\.54\)\s*\/\s*2\)\);/,
  );
  assert.match(ruleBody, /--rich-composer-pad-bottom:\s*var\(--rich-composer-pad-top\);/);

  // Verify the symmetric padding formula yields an exact 32px single-line box centered at 16px across all font presets.
  for (const [preset, scale] of Object.entries(FONT_SIZE_SCALE)) {
    const linePx = scale.chat * RICH_COMPOSER_LINE_HEIGHT;
    const padY = Math.max(3, (GROUP_COMPOSER_CONTROL_HEIGHT - linePx) / 2);
    const totalHeight = padY + linePx + padY;
    const textCenter = padY + linePx / 2;
    assert.ok(
      Math.abs(totalHeight - GROUP_COMPOSER_CONTROL_HEIGHT) < 0.01,
      `Preset ${preset}: expected 32px single-line height, got ${totalHeight}`,
    );
    assert.ok(
      Math.abs(textCenter - GROUP_COMPOSER_CONTROL_HEIGHT / 2) < 0.01,
      `Preset ${preset}: expected 16px centerline, got ${textCenter}`,
    );
  }
});
