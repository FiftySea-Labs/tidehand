import type { MentionKind } from '@tidehand/composer-kit';
import type { MobileTheme } from '../../theme/tokens';

/** Shared height (pt) of flanking circular composer controls (+, mic, send/stop). */
export const COMPOSER_CONTROL_HEIGHT = 34;

/** Maximum number of visible text lines before the composer switches to internal scrolling. */
export const COMPOSER_MAX_VISIBLE_LINES = 6;

/** Upper bound on OS dynamic font scaling applied to composer text so glyphs never clip. */
export const COMPOSER_MAX_FONT_SCALE = 1.35;

/** Vertical gap (pt) between the full-width text area and bottom control bar in stacked mode. */
export const COMPOSER_TOOLBAR_ROW_GAP = 6;

/** Outer corner radius (pt) for the single-line capsule vs expanded stacked card. */
export const COMPOSER_CAPSULE_RADIUS = 28;
export const COMPOSER_STACKED_RADIUS = 22;

export interface ComposerInputMetrics {
  minHeight: number;
  maxHeight: number;
  fontSize: number;
  lineHeight: number;
  paddingTop: number;
  paddingBottom: number;
  includeFontPadding?: boolean;
  textAlignVertical?: 'top';
}

export interface ComposerInputMetricsOptions {
  /** Live OS accessibility font scale from `useWindowDimensions().fontScale`. */
  fontScale?: number;
  /** True when the composer has expanded into its two-row full-width card layout. */
  stacked?: boolean;
  /** Optional viewport height (pt) to bound maxHeight safely on landscape or compact screens. */
  maxViewportHeight?: number;
}

export function resolveEffectiveComposerFontScale(fontScale?: number): number {
  if (typeof fontScale !== 'number' || !Number.isFinite(fontScale) || fontScale <= 1) {
    return 1;
  }
  return Math.min(COMPOSER_MAX_FONT_SCALE, fontScale);
}

/**
 * Computes the actual visible line budget inside `metrics.maxHeight` after accounting for
 * OS `fontScale` and viewport height clamping (e.g. landscape / split-screen).
 */
export function resolveEffectiveMaxVisibleLines(metrics: ComposerInputMetrics, fontScale?: number): number {
  const scaledLineHeight = Math.max(1, Math.ceil(metrics.lineHeight * resolveEffectiveComposerFontScale(fontScale)));
  const availableTextHeight = Math.max(0, metrics.maxHeight - metrics.paddingTop - metrics.paddingBottom);
  return Math.max(2, Math.min(COMPOSER_MAX_VISIBLE_LINES, Math.floor(availableTextHeight / scaledLineHeight)));
}

export function resolveComposerMentionSegmentColors(
  kind: MentionKind,
  theme: Pick<MobileTheme, 'colors' | 'avatarTones'>,
): { color: string; backgroundColor: string } {
  if (kind === 'skill') return { color: theme.avatarTones.violet.fg, backgroundColor: theme.avatarTones.violet.bg };
  if (kind === 'flow') return { color: theme.avatarTones.amber.fg, backgroundColor: theme.avatarTones.amber.bg };
  if (kind === 'session') return { color: theme.avatarTones.teal.fg, backgroundColor: theme.avatarTones.teal.bg };
  if (kind === 'file' || kind === 'dir' || kind === 'attachment') {
    return { color: theme.colors.text, backgroundColor: theme.colors.surfaceL2 };
  }
  return { color: theme.colors.accent, backgroundColor: theme.colors.accentWash };
}

/**
 * Computes single-line and multiline `<TextInput>` vertical metrics across all 4 font-size
 * presets and OS font scales on iOS & Android.
 *
 * - Single-line capsule: centers a single line optically against the `34pt` flanking circular
 *   controls (`paddingTop + lineHeight + paddingBottom === 34` at `1.0×` scale) and grows
 *   `minHeight` safely when OS `fontScale > 1` so CJK glyphs never clip vertically.
 * - Stacked two-row card: uses balanced vertical padding (`6pt` top/bottom) and scales
 *   `maxHeight` to fit up to `COMPOSER_MAX_VISIBLE_LINES` (`6` lines), bounded safely on
 *   landscape / split-screen viewports.
 * - Android always uses `includeFontPadding: false` and `textAlignVertical: 'top'` so
 *   single-line centering is handled cleanly by padding while multiline vertical scrolling
 *   and cursor tracking never fight `Gravity.CENTER_VERTICAL`.
 */
export function resolveComposerInputMetrics(
  baseFontSize: number,
  platform: 'ios' | 'android' | string,
  options?: ComposerInputMetricsOptions,
): ComposerInputMetrics {
  const safeBase = Number.isFinite(baseFontSize) && baseFontSize > 0 ? baseFontSize : 14;
  const fontSize = safeBase + 1;
  const lineHeight = Math.round(fontSize * 1.4);
  const effectiveScale = resolveEffectiveComposerFontScale(options?.fontScale);
  const scaledLineHeight = Math.ceil(lineHeight * effectiveScale);
  const stacked = Boolean(options?.stacked);

  let paddingTop: number;
  let paddingBottom: number;
  if (stacked) {
    paddingTop = 6;
    paddingBottom = 6;
  } else {
    const slack = Math.max(8, COMPOSER_CONTROL_HEIGHT - scaledLineHeight);
    if (platform === 'ios') {
      paddingTop = Math.max(4, Math.floor(slack / 2) - 1);
      paddingBottom = Math.max(4, slack - paddingTop);
    } else {
      paddingTop = Math.floor(slack / 2);
      paddingBottom = slack - paddingTop;
    }
  }

  const minHeight = Math.max(COMPOSER_CONTROL_HEIGHT, scaledLineHeight + paddingTop + paddingBottom);
  const sixLineHeight = scaledLineHeight * COMPOSER_MAX_VISIBLE_LINES + paddingTop + paddingBottom;
  const maxViewportHeight = options?.maxViewportHeight;
  const viewportCap =
    typeof maxViewportHeight === 'number' && Number.isFinite(maxViewportHeight) && maxViewportHeight > 0
      ? Math.max(minHeight + scaledLineHeight, Math.round(maxViewportHeight * 0.28))
      : Number.POSITIVE_INFINITY;
  const maxHeight = Math.max(minHeight, Math.min(sixLineHeight, viewportCap));

  if (platform === 'ios') {
    return {
      minHeight,
      maxHeight,
      fontSize,
      lineHeight,
      paddingTop,
      paddingBottom,
    };
  }

  return {
    minHeight,
    maxHeight,
    fontSize,
    lineHeight,
    paddingTop,
    paddingBottom,
    includeFontPadding: false,
    textAlignVertical: 'top',
  };
}
