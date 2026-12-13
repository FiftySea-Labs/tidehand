import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { COMPACT_SWITCH_METRICS, resolveCompactSwitchColors } from './features/schedules/compactSwitchSpec';
import { hexContrastRatio, resolveMobileTheme, type MobileAccentId, type MobileThemePresetId } from './theme/tokens';

const MOBILE_ROOT = path.resolve(import.meta.dirname, '..');

function readMobileSource(rel: string): string {
  return fs.readFileSync(path.join(MOBILE_ROOT, rel), 'utf8');
}

const PRESETS: readonly MobileThemePresetId[] = ['stone', 'paper', 'slate', 'sage', 'high-contrast'];
const ACCENTS: readonly MobileAccentId[] = ['theme', 'coral', 'cobalt', 'forest', 'amber', 'violet', 'graphite'];

test('CompactSwitch metrics satisfy exact symmetric geometry and >= 44x44pt Apple HIG touch targets', () => {
  for (const [size, m] of Object.entries(COMPACT_SWITCH_METRICS)) {
    assert.equal(
      m.inset * 2 + m.thumbSize + m.travel,
      m.trackWidth,
      `${size} switch inset + thumb + travel must equal trackWidth symmetrically`,
    );
    assert.ok(
      m.trackWidth + m.hitSlop.left + m.hitSlop.right >= 44,
      `${size} effective horizontal touch area must be >= 44pt`,
    );
    assert.ok(
      m.trackHeight + m.hitSlop.top + m.hitSlop.bottom >= 44,
      `${size} effective vertical touch area must be >= 44pt`,
    );
  }
  assert.equal(COMPACT_SWITCH_METRICS.sm.trackWidth, 36);
  assert.equal(COMPACT_SWITCH_METRICS.sm.trackHeight, 20);
  assert.equal(COMPACT_SWITCH_METRICS.md.trackWidth, 40);
  assert.equal(COMPACT_SWITCH_METRICS.md.trackHeight, 24);
});

test('CompactSwitch meets WCAG 2.1 SC 1.4.11 (>= 3:1) thumb-vs-track contrast across all 10 theme modes and 7 accents', () => {
  for (const presetId of PRESETS) {
    for (const scheme of ['light', 'dark'] as const) {
      for (const accent of ACCENTS) {
        const theme = resolveMobileTheme({
          mode: scheme,
          systemScheme: scheme,
          presetId,
          accent,
          fontSize: 'default',
        });
        const palette = resolveCompactSwitchColors(theme.colors);
        const offContrast = hexContrastRatio(palette.thumbOff, palette.trackOff);
        const onContrast = hexContrastRatio(palette.thumbOn, palette.trackOn);

        assert.ok(
          offContrast >= 3.0,
          `OFF switch thumb/track contrast must be >= 3.0 for ${presetId}/${scheme}/${accent} (got ${offContrast.toFixed(2)})`,
        );
        assert.ok(
          onContrast >= 3.0,
          `ON switch thumb/track contrast must be >= 3.0 for ${presetId}/${scheme}/${accent} (got ${onContrast.toFixed(2)})`,
        );
      }
    }
  }
});

test('CompactSwitch stops propagation even when disabled, animates track/thumb colors, respects Reduce Motion, and uses zero hardcoded colors', () => {
  const src = readMobileSource('src/components/CompactSwitch.tsx');

  assert.match(src, /event\.stopPropagation\(\)/);
  assert.match(src, /if\s*\(\s*disabled\s*\)\s*return;/);
  assert.doesNotMatch(
    src,
    /<Pressable[\s\S]*?disabled=\{disabled\}/,
    'Pressable must stay active so disabled switches inside pressable rows still stop event propagation',
  );
  assert.match(src, /accessibilityRole="switch"/);
  assert.match(src, /accessibilityState=\{\{\s*checked:\s*value,\s*disabled\s*\}\}/);
  assert.match(src, /interpolateColor/);
  assert.match(src, /theme\.reduceMotion/);
  assert.doesNotMatch(src, /#[0-9a-fA-F]{3,8}\b/);
});

test('All mobile schedule and automation rows use CompactSwitch with per-item in-flight toggle guards', () => {
  for (const [rel, expectedSize] of [
    ['src/components/ScheduleRowCard.tsx', 'sm'],
    ['src/components/flow-detail/FlowSchedulesSheet.tsx', 'sm'],
    ['src/components/bot-inspector/BotInspectorActivityTab.tsx', 'sm'],
    ['src/components/WebhookSummarySection.tsx', 'sm'],
    ['src/components/ScheduleDetailView.tsx', 'md'],
  ] as const) {
    const src = readMobileSource(rel);
    assert.match(
      src,
      new RegExp(`<CompactSwitch\\b[\\s\\S]*?size="${expectedSize}"`),
      `${rel} must use CompactSwitch (${expectedSize})`,
    );
    assert.doesNotMatch(src, /<Switch\b/, `${rel} must not render raw native <Switch>`);
  }

  const phoneSchedulesSrc = readMobileSource('app/schedules/index.tsx');
  assert.match(phoneSchedulesSrc, /toggleDisabled=\{togglingIds\.has\(/);

  const tabletSchedulesSrc = readMobileSource('src/components/TabletSchedulesMasterPane.tsx');
  assert.match(tabletSchedulesSrc, /toggleDisabled=\{togglingIds\.has\(/);

  const detailSrc = readMobileSource('src/components/ScheduleDetailView.tsx');
  assert.match(detailSrc, /disabled=\{busyToggle\}/);
});
