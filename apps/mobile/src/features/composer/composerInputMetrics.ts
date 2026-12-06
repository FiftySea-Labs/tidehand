import type { MentionKind } from '@tidehand/composer-kit';
import type { MobileTheme } from '../../theme/tokens';

/** Shared height (pt) of flanking circular composer controls (+, @, mic, send/stop). */
export const COMPOSER_CONTROL_HEIGHT = 34;

export interface ComposerInputMetrics {
  minHeight: number;
  fontSize: number;
  lineHeight: number;
  paddingTop: number;
  paddingBottom: number;
  includeFontPadding?: boolean;
  textAlignVertical?: 'center';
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
 * Computes single-line and multiline `<TextInput>` vertical metrics so the active text line's
 * optical center aligns with the `34pt` flanking circular icons (`17pt` from the bottom edge of
 * `composerInner` under `alignItems: 'flex-end'`) across all 4 font-size presets on iOS & Android.
 *
 * Uses `1.4 × fontSize` line height to match PingFang SC intrinsic height (`19.6–23.8pt` across
 * `14–17pt` font sizes) without cramping multiline CJK/mixed-script input. On iOS Fabric
 * (`RCTUITextView`), `paddingTop` and `paddingBottom` map directly to `textContainerInset`; setting
 * `paddingBottom - paddingTop` to `2–3pt` shifts the line box center upward by `1–1.5pt` to
 * compensate for iOS glyph baseline optical weight while keeping single-line and multiline last-line
 * text centered against the 34pt controls.
 */
export function resolveComposerInputMetrics(
  baseFontSize: number,
  platform: 'ios' | 'android' | string,
): ComposerInputMetrics {
  const safeBase = Number.isFinite(baseFontSize) && baseFontSize > 0 ? baseFontSize : 14;
  const fontSize = safeBase + 1;
  const lineHeight = Math.round(fontSize * 1.4);
  const slack = Math.max(8, COMPOSER_CONTROL_HEIGHT - lineHeight);

  if (platform === 'ios') {
    const paddingTop = Math.max(4, Math.floor(slack / 2) - 1);
    const paddingBottom = Math.max(4, slack - paddingTop);
    return {
      minHeight: COMPOSER_CONTROL_HEIGHT,
      fontSize,
      lineHeight,
      paddingTop,
      paddingBottom,
    };
  }

  const paddingTop = Math.floor(slack / 2);
  const paddingBottom = slack - paddingTop;
  return {
    minHeight: COMPOSER_CONTROL_HEIGHT,
    fontSize,
    lineHeight,
    paddingTop,
    paddingBottom,
    includeFontPadding: false,
    textAlignVertical: 'center',
  };
}
