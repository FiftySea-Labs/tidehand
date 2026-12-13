import type { MobileTheme } from '../../theme/tokens';

export type CompactSwitchSize = 'sm' | 'md';

export interface CompactSwitchMetrics {
  readonly trackWidth: number;
  readonly trackHeight: number;
  readonly thumbSize: number;
  readonly inset: number;
  readonly travel: number;
  readonly hitSlop: {
    readonly top: number;
    readonly bottom: number;
    readonly left: number;
    readonly right: number;
  };
}

/**
 * Compact switch geometry aligned to the 4px/2px grid while preserving
 * an Apple HIG >= 44x44pt effective touch area via `hitSlop`.
 */
export const COMPACT_SWITCH_METRICS: Readonly<Record<CompactSwitchSize, CompactSwitchMetrics>> = {
  sm: {
    trackWidth: 36,
    trackHeight: 20,
    thumbSize: 16,
    inset: 2,
    travel: 16,
    hitSlop: { top: 12, bottom: 12, left: 8, right: 8 },
  },
  md: {
    trackWidth: 40,
    trackHeight: 24,
    thumbSize: 18,
    inset: 3,
    travel: 16,
    hitSlop: { top: 10, bottom: 10, left: 6, right: 6 },
  },
};

export interface CompactSwitchPalette {
  readonly trackOff: string;
  readonly trackOn: string;
  readonly trackOffBorder: string;
  readonly thumbOff: string;
  readonly thumbOn: string;
}

/**
 * Resolves WCAG 2.1 SC 1.4.11 (>= 3:1) verified track and thumb colors for both
 * ON and OFF states across every TideHand Mobile theme preset and accent.
 * Mirrors Desktop `live.css` (`--muted` thumb on `--quiet` track when OFF,
 * `--on-action` thumb on `--action` track when ON).
 */
export function resolveCompactSwitchColors(colors: MobileTheme['colors']): CompactSwitchPalette {
  return {
    trackOff: colors.quiet,
    trackOn: colors.action,
    trackOffBorder: colors.fieldBorder,
    thumbOff: colors.muted,
    thumbOn: colors.onAction,
  };
}
