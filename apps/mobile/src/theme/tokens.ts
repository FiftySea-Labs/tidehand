/**
 * Semantic theme tokens for TideHand Mobile (M07).
 *
 * Mirrors the desktop Appearance contract (`src/shared/appearance.ts`):
 * - 5 dual-mode neutral theme presets: stone, paper, slate, sage, high-contrast
 * - 6 curated dual-mode accent palettes: coral, cobalt, forest, amber, violet, graphite
 * - 4 bounded font-size presets (13..16px), Geist font roles, and 4px spacing scale
 * - Independent WCAG-verified semantic status colors
 */

import { AVATAR_TONE_PALETTES, type AvatarToneId, type AvatarTonePalette } from '@tidehand/avatar-kit';

export type MobileColorScheme = 'light' | 'dark';
export type MobileAppearanceMode = 'auto' | 'light' | 'dark';
export type MobileThemePresetId = 'stone' | 'paper' | 'slate' | 'sage' | 'high-contrast';
export type MobileAccentId = 'theme' | 'coral' | 'cobalt' | 'forest' | 'amber' | 'violet' | 'graphite';
export type MobileConcreteAccentId = Exclude<MobileAccentId, 'theme'>;
export type MobileFontSizePreset = 'small' | 'default' | 'large' | 'xlarge';
export type MobileDensityPreset = 'compact' | 'standard' | 'spacious';

export interface MobileSurfaceTokens {
  background: string;
  surface: string;
  raised: string;
  quiet: string;
  selected: string;
  border: string;
  fieldBorder: string;
  text: string;
  textSecondary: string;
  muted: string;
  codeBg: string;
  codeText: string;
}

export interface MobileAccentTokens {
  accent: string;
  accentWash: string;
  action: string;
  onAction: string;
}

export interface MobileStatusTokens {
  success: string;
  successBg: string;
  successFg: string;
  warning: string;
  warningBg: string;
  warningFg: string;
  danger: string;
  dangerBg: string;
  dangerFg: string;
  /** High-contrast foreground text placed directly on a solid `danger` fill (e.g., armed high-risk CTA). */
  onDanger: string;
  info: string;
  infoBg: string;
  infoFg: string;
}

export interface MobileConversationTokens {
  /** Softened prose ink (~87-88% of `text`) so headings and bold anchors stand out effortlessly. */
  proseBody: string;
  /** Subtle borderless fill for inline code runs across light and dark canvases. */
  inlineCodeBg: string;
  /** Theme-aware neutral inverse primary CTA fill inside conversation cards. */
  ctaNeutral: string;
  /** High-contrast foreground text on `ctaNeutral`. */
  onCtaNeutral: string;
  /** Calm L2 content container surface (errors, turn changes, code/diff). */
  surfaceL2: string;
  /** Elevated L3 decision card surface (approvals, structured inputs). */
  surfaceL3: string;
  /** Restrained crimson border for Step-1 high-risk confirmation buttons. */
  dangerBorderSoft: string;
  /** Subtle light neutral pill backing behind loaded inline favicons in dark mode (WCAG >= 4.5:1 for #000000). */
  faviconDarkBacking: string;
}

export interface MobileGlassTokens {
  fallbackBg: string;
  subtleRim: string;
  outerHairline: string;
  tint: string;
  tintStrong: string;
  activePillBg: string;
  tabBorder: string;
  badgeCutout: string;
}

export interface MobileSyntaxTokens {
  keyword: string;
  string: string;
  comment: string;
  number: string;
  type: string;
}

/**
 * Scheme-invariant brand mark constants exported from the authoritative theme token module.
 */
export const MOBILE_BRAND_COLORS = {
  coral: '#E35A42',
} as const;

/**
 * Scheme-invariant overlay, shadow, document canvas, and camera viewfinder colors
 * exported from the authoritative theme token module so static `StyleSheet.create` definitions
 * never embed raw hex/rgba literals.
 */
export const MOBILE_OVERLAY_COLORS = {
  scrim: 'rgba(0, 0, 0, 0.36)',
  scrimSheet: 'rgba(0, 0, 0, 0.34)',
  scrimLight: 'rgba(0, 0, 0, 0.24)',
  scrimSubtle: 'rgba(0, 0, 0, 0.14)',
  shadow: '#000',
  documentCanvas: '#ffffff',
  cameraBackdrop: '#000000',
  cameraOverlaySurface: 'rgba(24, 24, 24, 0.56)',
  cameraOverlayStrong: 'rgba(24, 24, 24, 0.62)',
  cameraControlBg: 'rgba(255, 255, 255, 0.18)',
  cameraFrameBorder: 'rgba(255, 255, 255, 0.88)',
  onCameraOverlay: '#ffffff',
} as const;

export const MOBILE_GLASS_COLORS: Readonly<Record<MobileColorScheme, MobileGlassTokens>> = {
  light: {
    fallbackBg: 'rgba(255, 255, 255, 0.88)',
    subtleRim: 'rgba(255, 255, 255, 0.72)',
    outerHairline: 'rgba(24, 24, 24, 0.07)',
    tint: 'rgba(255, 255, 255, 0.74)',
    tintStrong: 'rgba(255, 255, 255, 0.82)',
    activePillBg: 'rgba(24, 24, 24, 0.065)',
    tabBorder: 'rgba(255, 255, 255, 0.55)',
    badgeCutout: '#ffffff',
  },
  dark: {
    fallbackBg: 'rgba(28, 27, 26, 0.88)',
    subtleRim: 'rgba(255, 255, 255, 0.14)',
    outerHairline: 'rgba(255, 255, 255, 0.08)',
    tint: 'rgba(28, 27, 26, 0.72)',
    tintStrong: 'rgba(28, 27, 26, 0.78)',
    activePillBg: 'rgba(255, 255, 255, 0.13)',
    tabBorder: 'rgba(255, 255, 255, 0.10)',
    badgeCutout: '#1c1b1a',
  },
};

export const MOBILE_SYNTAX_COLORS: Readonly<Record<MobileColorScheme, MobileSyntaxTokens>> = {
  light: {
    keyword: '#B93E28',
    string: '#1F6B46',
    comment: '#7A7874',
    number: '#8F5512',
    type: '#2556A6',
  },
  dark: {
    keyword: '#FF8E7B',
    string: '#8CD4A5',
    comment: '#8B8986',
    number: '#E8BE74',
    type: '#8EB9F5',
  },
};

export interface MobileTheme {
  scheme: MobileColorScheme;
  presetId: MobileThemePresetId;
  accentId: MobileConcreteAccentId;
  density: MobileDensityPreset;
  highContrastBoost: boolean;
  reduceMotion: boolean;
  colors: MobileSurfaceTokens & MobileAccentTokens & MobileStatusTokens & MobileConversationTokens;
  glass: MobileGlassTokens;
  syntax: MobileSyntaxTokens;
  avatarTones: Readonly<Record<AvatarToneId, AvatarTonePalette>>;
  typography: {
    base: number;
    heading: number;
    code: number;
    caption: number;
    fontRegular: string;
    fontMedium: string;
    fontSemiBold: string;
    fontBold: string;
    fontMono: string;
  };
  space: {
    xs: number;
    sm: number;
    md: number;
    lg: number;
    xl: number;
    xxl: number;
  };
  radius: {
    sm: 8;
    md: 12;
    lg: 18;
    xl: 24;
    pill: 9999;
  };
}

/** 4px-grid aligned spacing presets matching AGENTS.md §3 density controls. */
export const MOBILE_DENSITY_SPACE: Record<MobileDensityPreset, MobileTheme['space']> = {
  compact: { xs: 4, sm: 4, md: 8, lg: 12, xl: 16, xxl: 24 },
  standard: { xs: 4, sm: 8, md: 12, lg: 16, xl: 24, xxl: 32 },
  spacious: { xs: 4, sm: 8, md: 16, lg: 20, xl: 28, xxl: 40 },
};

export const MOBILE_FONT_SIZES: Record<
  MobileFontSizePreset,
  { base: number; heading: number; code: number; caption: number }
> = {
  small: { base: 13, heading: 17, code: 12, caption: 12 },
  default: { base: 14, heading: 18, code: 13, caption: 12 },
  large: { base: 15, heading: 19, code: 14, caption: 13 },
  xlarge: { base: 16, heading: 20, code: 15, caption: 14 },
};

export const MOBILE_ACCENTS: Record<MobileConcreteAccentId, Record<MobileColorScheme, MobileAccentTokens>> = {
  coral: {
    light: { accent: '#c23e28', accentWash: '#fdece8', action: '#c94630', onAction: '#ffffff' },
    dark: { accent: '#ff9480', accentWash: '#3b2420', action: '#c94630', onAction: '#ffffff' },
  },
  cobalt: {
    light: { accent: '#1d5fd6', accentWash: '#eaf1fe', action: '#1d5fd6', onAction: '#ffffff' },
    dark: { accent: '#7eb6ff', accentWash: '#1a2b44', action: '#2563eb', onAction: '#ffffff' },
  },
  forest: {
    light: { accent: '#1c7448', accentWash: '#e7f5ee', action: '#1c7448', onAction: '#ffffff' },
    dark: { accent: '#6fd6a0', accentWash: '#183325', action: '#1e7e4e', onAction: '#ffffff' },
  },
  amber: {
    light: { accent: '#995306', accentWash: '#fbf1e1', action: '#9e5607', onAction: '#ffffff' },
    dark: { accent: '#f5b85c', accentWash: '#362712', action: '#e09f3e', onAction: '#15120c' },
  },
  violet: {
    light: { accent: '#5f42c4', accentWash: '#f0ecfc', action: '#5f42c4', onAction: '#ffffff' },
    dark: { accent: '#bca6ff', accentWash: '#281f47', action: '#6b4fd4', onAction: '#ffffff' },
  },
  graphite: {
    light: { accent: '#242428', accentWash: '#ececef', action: '#1e1e22', onAction: '#ffffff' },
    dark: { accent: '#e4e4e8', accentWash: '#2b2b30', action: '#ececf0', onAction: '#141416' },
  },
};

export const MOBILE_PRESETS: Record<
  MobileThemePresetId,
  { defaultAccent: MobileConcreteAccentId; variants: Record<MobileColorScheme, MobileSurfaceTokens> }
> = {
  stone: {
    defaultAccent: 'coral',
    variants: {
      light: {
        background: '#f5f3f0',
        surface: '#ffffff',
        raised: '#ffffff',
        quiet: '#f2f0ec',
        selected: '#ebe8e3',
        border: '#e5e2dc',
        fieldBorder: '#dedad4',
        text: '#181818',
        textSecondary: '#3d3a37',
        muted: '#6a6a6a',
        codeBg: '#f6f4f0',
        codeText: '#1f1d1b',
      },
      dark: {
        background: '#1c1b1a',
        surface: '#151413',
        raised: '#22201f',
        quiet: '#262422',
        selected: '#2d2a27',
        border: '#2f2c29',
        fieldBorder: '#3b3733',
        text: '#f4f2ef',
        textSecondary: '#d8d3cd',
        muted: '#a69f99',
        codeBg: '#1c1a19',
        codeText: '#efece8',
      },
    },
  },
  paper: {
    defaultAccent: 'graphite',
    variants: {
      light: {
        background: '#f4f4f5',
        surface: '#ffffff',
        raised: '#ffffff',
        quiet: '#f1f1f3',
        selected: '#e9e9ed',
        border: '#e4e4e7',
        fieldBorder: '#dcdce0',
        text: '#141416',
        textSecondary: '#36363a',
        muted: '#66666d',
        codeBg: '#f6f6f8',
        codeText: '#18181b',
      },
      dark: {
        background: '#161618',
        surface: '#0f0f11',
        raised: '#1d1d20',
        quiet: '#222226',
        selected: '#29292e',
        border: '#2d2d33',
        fieldBorder: '#3b3b42',
        text: '#f2f2f4',
        textSecondary: '#d1d1d6',
        muted: '#9e9ea7',
        codeBg: '#17171a',
        codeText: '#ededf0',
      },
    },
  },
  slate: {
    defaultAccent: 'cobalt',
    variants: {
      light: {
        background: '#f0f3f8',
        surface: '#fcfdff',
        raised: '#ffffff',
        quiet: '#edf1f7',
        selected: '#e5ebf4',
        border: '#dce3ee',
        fieldBorder: '#d4dce8',
        text: '#161b22',
        textSecondary: '#333d4b',
        muted: '#5d697a',
        codeBg: '#f3f6fb',
        codeText: '#161f2d',
      },
      dark: {
        background: '#161b22',
        surface: '#0f1318',
        raised: '#1c222b',
        quiet: '#212833',
        selected: '#28313f',
        border: '#2a3340',
        fieldBorder: '#384354',
        text: '#edf2f7',
        textSecondary: '#cbd5e1',
        muted: '#94a3b8',
        codeBg: '#151a22',
        codeText: '#e6edf6',
      },
    },
  },
  sage: {
    defaultAccent: 'forest',
    variants: {
      light: {
        background: '#f1f3ec',
        surface: '#fbfbf8',
        raised: '#ffffff',
        quiet: '#ecefe7',
        selected: '#e4e9de',
        border: '#dde2d6',
        fieldBorder: '#d5dccf',
        text: '#1b221c',
        textSecondary: '#374239',
        muted: '#5e6b60',
        codeBg: '#f3f5ee',
        codeText: '#1d251e',
      },
      dark: {
        background: '#181c19',
        surface: '#121513',
        raised: '#1f2420',
        quiet: '#242a25',
        selected: '#2b322c',
        border: '#2d342e',
        fieldBorder: '#3a423b',
        text: '#eef1ec',
        textSecondary: '#ced6cc',
        muted: '#9ba69c',
        codeBg: '#171b18',
        codeText: '#e9ede8',
      },
    },
  },
  'high-contrast': {
    defaultAccent: 'cobalt',
    variants: {
      light: {
        background: '#ededf0',
        surface: '#ffffff',
        raised: '#ffffff',
        quiet: '#e6e6eb',
        selected: '#dcdce5',
        border: '#6e6e77',
        fieldBorder: '#52525b',
        text: '#09090b',
        textSecondary: '#18181b',
        muted: '#3f3f46',
        codeBg: '#f2f2f5',
        codeText: '#09090b',
      },
      dark: {
        background: '#121215',
        surface: '#0b0b0d',
        raised: '#1a1a1f',
        quiet: '#202026',
        selected: '#2a2a33',
        border: '#71717c',
        fieldBorder: '#8f8f9b',
        text: '#f7f7fa',
        textSecondary: '#e4e4ec',
        muted: '#c4c4d0',
        codeBg: '#131317',
        codeText: '#f7f7fa',
      },
    },
  },
};

export const MOBILE_STATUS_COLORS: Record<MobileColorScheme, MobileStatusTokens> = {
  light: {
    success: '#1f7a4c',
    successBg: '#e7f5ee',
    successFg: '#165f3a',
    warning: '#a86209',
    warningBg: '#fbf1e0',
    warningFg: '#854c06',
    danger: '#c52d28',
    dangerBg: '#fdeceb',
    dangerFg: '#9e211d',
    onDanger: '#ffffff',
    info: '#1d5fd6',
    infoBg: '#eaf1fe',
    infoFg: '#174aa8',
  },
  dark: {
    success: '#5cd095',
    successBg: '#193426',
    successFg: '#96e6bc',
    warning: '#f2b458',
    warningBg: '#362712',
    warningFg: '#f9cf89',
    danger: '#ff817a',
    dangerBg: '#3a1c1b',
    dangerFg: '#ffb2ad',
    onDanger: '#0b120e',
    info: '#7eb6ff',
    infoBg: '#192a42',
    infoFg: '#b2d4ff',
  },
};

export const MOBILE_PDF_HIGHLIGHT_TOKENS = {
  swatchBorder: 'rgba(0, 0, 0, 0.14)',
  swatches: {
    amber: '#f2be42',
    coral: '#e87a64',
    sage: '#77b785',
    sky: '#6baee5',
    lavender: '#a88cdd',
  },
  overlay: {
    amber: 'rgba(245, 196, 81, 0.42)',
    coral: 'rgba(235, 128, 108, 0.38)',
    sage: 'rgba(126, 189, 138, 0.38)',
    sky: 'rgba(114, 178, 232, 0.38)',
    lavender: 'rgba(173, 146, 224, 0.38)',
  },
} as const;

export function resolveMobileTheme(options: {
  mode: MobileAppearanceMode;
  systemScheme: MobileColorScheme;
  presetId: MobileThemePresetId;
  accent: MobileAccentId;
  fontSize: MobileFontSizePreset;
  density?: MobileDensityPreset;
  highContrastBoost?: boolean;
  reduceMotion?: boolean;
  platform?: 'ios' | 'android' | 'web';
}): MobileTheme {
  const scheme: MobileColorScheme = options.mode === 'auto' ? options.systemScheme : options.mode;
  const preset = MOBILE_PRESETS[options.presetId];
  const accentId: MobileConcreteAccentId = options.accent === 'theme' ? preset.defaultAccent : options.accent;
  const density: MobileDensityPreset = options.density ?? 'standard';
  const highContrastBoost = Boolean(options.highContrastBoost);
  const reduceMotion = Boolean(options.reduceMotion);
  const fontScale = MOBILE_FONT_SIZES[options.fontSize];
  const fontMono = options.platform === 'android' ? 'monospace' : 'Menlo';
  const baseSurface = preset.variants[scheme];
  const boostedSurface: MobileSurfaceTokens = highContrastBoost
    ? scheme === 'light'
      ? {
          ...baseSurface,
          border: '#6e6e77',
          fieldBorder: '#52525b',
          text: '#09090b',
          textSecondary: '#18181b',
          muted: '#3f3f46',
        }
      : {
          ...baseSurface,
          border: '#7a7a86',
          fieldBorder: '#9898a6',
          text: '#ffffff',
          textSecondary: '#e8e8f0',
          muted: '#c8c8d4',
        }
    : baseSurface;

  const effectiveHighContrast = highContrastBoost || options.presetId === 'high-contrast';
  const statusColors = MOBILE_STATUS_COLORS[scheme];
  const conversationTokens: MobileConversationTokens = {
    proseBody: effectiveHighContrast
      ? boostedSurface.text
      : mixMobileHex(boostedSurface.text, boostedSurface.surface, scheme === 'dark' ? 0.12 : 0.13),
    inlineCodeBg: hexWithAlpha(
      boostedSurface.text,
      effectiveHighContrast ? (scheme === 'dark' ? 0.16 : 0.11) : scheme === 'dark' ? 0.09 : 0.055,
    ),
    ctaNeutral: boostedSurface.text,
    onCtaNeutral: scheme === 'dark' ? boostedSurface.surface : '#ffffff',
    surfaceL2: mixMobileHex(boostedSurface.surface, boostedSurface.quiet, 0.55),
    surfaceL3: boostedSurface.raised,
    dangerBorderSoft: effectiveHighContrast
      ? statusColors.danger
      : scheme === 'dark'
        ? 'rgba(255, 129, 122, 0.42)'
        : 'rgba(197, 45, 40, 0.34)',
    faviconDarkBacking: scheme === 'dark' ? (effectiveHighContrast ? '#f4f4f6' : '#e6e4df') : 'transparent',
  };

  return {
    scheme,
    presetId: options.presetId,
    accentId,
    density,
    highContrastBoost,
    reduceMotion,
    colors: {
      ...boostedSurface,
      ...MOBILE_ACCENTS[accentId][scheme],
      ...statusColors,
      ...conversationTokens,
    },
    glass: MOBILE_GLASS_COLORS[scheme],
    syntax: MOBILE_SYNTAX_COLORS[scheme],
    avatarTones: AVATAR_TONE_PALETTES[scheme],
    typography: {
      ...fontScale,
      fontRegular: 'Geist-Regular',
      fontMedium: 'Geist-Medium',
      fontSemiBold: 'Geist-SemiBold',
      fontBold: 'Geist-Bold',
      fontMono,
    },
    space: MOBILE_DENSITY_SPACE[density],
    radius: { sm: 8, md: 12, lg: 18, xl: 24, pill: 9999 },
  };
}

export function hexWithAlpha(hex: string, alpha: number): string {
  const clean = hex.replace('#', '');
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return hex;
  const n = Number.parseInt(clean, 16);
  const clamped = Math.max(0, Math.min(1, alpha));
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${clamped})`;
}

export function mixMobileHex(hexA: string, hexB: string, weightB: number): string {
  const cleanA = hexA.replace('#', '');
  const cleanB = hexB.replace('#', '');
  if (!/^[0-9a-fA-F]{6}$/.test(cleanA) || !/^[0-9a-fA-F]{6}$/.test(cleanB)) return hexA;
  const a = Number.parseInt(cleanA, 16);
  const b = Number.parseInt(cleanB, 16);
  const t = Math.max(0, Math.min(1, weightB));
  const blend = (shift: number) => {
    const ca = (a >> shift) & 255;
    const cb = (b >> shift) & 255;
    return Math.round(ca + (cb - ca) * t)
      .toString(16)
      .padStart(2, '0');
  };
  return `#${blend(16)}${blend(8)}${blend(0)}`;
}

export function hexContrastRatio(fgHex: string, bgHex: string): number {
  const parse = (hex: string) => {
    const clean = hex.replace('#', '');
    const n = Number.parseInt(clean, 16);
    const ch = (v: number) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * ch((n >> 16) & 255) + 0.7152 * ch((n >> 8) & 255) + 0.0722 * ch(n & 255);
  };
  const l1 = parse(fgHex);
  const l2 = parse(bgHex);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

/**
 * Converts a solid hex or rgb/rgba color into its zero-alpha twin (`rgba(r, g, b, 0)`)
 * so Reanimated color interpolation never passes through muddy black in Dark Mode.
 */
export function colorWithZeroAlpha(color: string): string {
  const trimmed = color.trim();
  const hex6 = /^#([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})(?:[0-9a-fA-F]{2})?$/.exec(trimmed);
  if (hex6) {
    return `rgba(${Number.parseInt(hex6[1]!, 16)}, ${Number.parseInt(hex6[2]!, 16)}, ${Number.parseInt(hex6[3]!, 16)}, 0)`;
  }
  const hex3 = /^#([0-9a-fA-F])([0-9a-fA-F])([0-9a-fA-F])$/.exec(trimmed);
  if (hex3) {
    const r = Number.parseInt(hex3[1]! + hex3[1]!, 16);
    const g = Number.parseInt(hex3[2]! + hex3[2]!, 16);
    const b = Number.parseInt(hex3[3]! + hex3[3]!, 16);
    return `rgba(${r}, ${g}, ${b}, 0)`;
  }
  const rgb = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*[\d.]+)?\s*\)$/i.exec(trimmed);
  if (rgb) {
    return `rgba(${rgb[1]!}, ${rgb[2]!}, ${rgb[3]!}, 0)`;
  }
  return 'transparent';
}
