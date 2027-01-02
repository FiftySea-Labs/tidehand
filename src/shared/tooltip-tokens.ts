/**
 * Semantic tooltip color & shadow token resolver for TideHand Desktop themes.
 * Produces warm-inverse high-contrast capsules in Light mode and calm elevated
 * obsidian capsules in Dark mode, with strict High Contrast elevation collapse.
 */

export interface TooltipTokenSurface {
  readonly text: string;
  readonly textSecondary: string;
  readonly sidebar: string;
  readonly inspector: string;
  readonly raised: string;
}

export interface ResolveTooltipTokensInput {
  readonly surface: TooltipTokenSurface;
  readonly scheme: 'light' | 'dark';
  readonly highContrast: boolean;
  readonly boostedMuted: string;
  readonly boostedFieldLine: string;
  readonly mixHexColors: (baseHex: string, mixHex: string, ratio: number) => string;
}

export function resolveTooltipTokens(input: ResolveTooltipTokensInput): Record<string, string> {
  const { surface, scheme, highContrast, boostedMuted, boostedFieldLine, mixHexColors } = input;
  const isDark = scheme === 'dark';

  const shadowTooltip = highContrast
    ? 'none'
    : isDark
      ? '0 2px 8px rgba(0, 0, 0, 0.36), 0 12px 28px rgba(0, 0, 0, 0.42)'
      : '0 2px 6px rgba(24, 20, 18, 0.16), 0 10px 24px rgba(24, 20, 18, 0.18)';
  const tooltipBg = isDark
    ? highContrast
      ? '#111114'
      : mixHexColors(surface.raised, surface.text, 0.06)
    : highContrast
      ? '#09090b'
      : mixHexColors(surface.text, surface.sidebar, 0.04);
  const tooltipText = isDark ? surface.text : highContrast ? '#ffffff' : surface.inspector;
  const tooltipMuted = isDark ? boostedMuted : highContrast ? '#e4e4e7' : 'rgba(250, 249, 247, 0.72)';
  const tooltipBorder = isDark
    ? boostedFieldLine
    : highContrast
      ? 'rgba(255, 255, 255, 0.5)'
      : 'rgba(255, 255, 255, 0.09)';
  const tooltipKbdBg = isDark
    ? highContrast
      ? 'rgba(255, 255, 255, 0.18)'
      : 'rgba(255, 255, 255, 0.1)'
    : highContrast
      ? 'rgba(255, 255, 255, 0.22)'
      : 'rgba(255, 255, 255, 0.14)';
  const tooltipKbdText = isDark ? surface.textSecondary : highContrast ? '#ffffff' : 'rgba(250, 249, 247, 0.88)';

  return {
    '--shadow-tooltip': shadowTooltip,
    '--tooltip-bg': tooltipBg,
    '--tooltip-text': tooltipText,
    '--tooltip-muted': tooltipMuted,
    '--tooltip-border': tooltipBorder,
    '--tooltip-kbd-bg': tooltipKbdBg,
    '--tooltip-kbd-text': tooltipKbdText,
  };
}
