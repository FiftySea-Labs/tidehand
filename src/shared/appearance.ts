/**
 * Shared appearance domain types, curated dual-mode theme presets, accent palettes,
 * semantic token resolution, and WCAG 2.1 contrast utilities.
 *
 * Used by both the Electron main process (authoritative persistence & pre-window snapshot)
 * and the renderer (instant zero-flicker styling & live settings preview).
 */

import { AVATAR_TONE_IDS, AVATAR_TONE_PALETTES } from '@tidehand/avatar-kit';
import { APP_ICON_CATALOG, APP_ICON_IDS, DEFAULT_APP_ICON_ID, isAppIconId, type AppIconId } from './app-icons';
import { resolveTooltipTokens } from './tooltip-tokens';
import {
  type AccentPalette,
  type AppearanceSurfacePalette,
  type ColorScheme,
  contrastRatio,
  parseHexColor,
  relativeLuminance,
  type Rgb,
} from './color-math';
import {
  type CustomThemeDocumentV1,
  customThemeIdFromSlug,
  deriveCustomThemePalettes,
  isCustomThemeId,
  slugFromCustomThemeId,
} from './custom-theme';

export {
  type AccentPalette,
  APP_ICON_CATALOG,
  APP_ICON_IDS,
  type AppearanceSurfacePalette,
  type ColorScheme,
  contrastRatio,
  DEFAULT_APP_ICON_ID,
  isAppIconId,
  parseHexColor,
  relativeLuminance,
  type AppIconId,
  type Rgb,
};

export const APPEARANCE_MODES = ['auto', 'light', 'dark'] as const;
export type AppearanceMode = (typeof APPEARANCE_MODES)[number];

export const BUILTIN_THEME_PRESET_IDS = ['stone', 'paper', 'slate', 'sage', 'high-contrast'] as const;
export type BuiltinThemePresetId = (typeof BUILTIN_THEME_PRESET_IDS)[number];
export type ThemeId = BuiltinThemePresetId | `custom:${string}`;

export const ACCENT_PRESET_IDS = ['theme', 'coral', 'cobalt', 'forest', 'amber', 'violet', 'graphite'] as const;
export type AccentPresetId = (typeof ACCENT_PRESET_IDS)[number];
export type ConcreteAccentId = Exclude<AccentPresetId, 'theme'>;

export const FONT_SIZE_PRESETS = ['small', 'default', 'large', 'xlarge'] as const;
export type FontSizePreset = (typeof FONT_SIZE_PRESETS)[number];

export const DENSITY_PRESETS = ['compact', 'comfortable', 'spacious'] as const;
export type DensityPreset = (typeof DENSITY_PRESETS)[number];

export const CONTRAST_MODES = ['auto', 'standard', 'high'] as const;
export type ContrastMode = (typeof CONTRAST_MODES)[number];

export const MOTION_MODES = ['auto', 'reduce', 'normal'] as const;
export type MotionMode = (typeof MOTION_MODES)[number];

export const CHAT_WIDTH_PRESETS = ['standard', 'wide'] as const;
export type ChatWidthPreset = (typeof CHAT_WIDTH_PRESETS)[number];

export const APP_FONT_FAMILY_PATTERN = /^[^\p{Cc}"\\;{}<>]{1,96}$/u;

export interface AppearancePreference {
  version: number;
  mode: AppearanceMode;
  themeId: ThemeId;
  accent: AccentPresetId;
  appIcon: AppIconId;
  fontSize: FontSizePreset;
  density: DensityPreset;
  contrast: ContrastMode;
  motion: MotionMode;
  interfaceFont: string | null;
  codeFont: string | null;
  chatWidth: ChatWidthPreset;
  sidebarVibrancy: boolean;
}

export type AppearanceUpdatePatch = Partial<Omit<AppearancePreference, 'version'>>;

export interface SystemAppearanceState {
  dark: boolean;
  highContrast: boolean;
  reducedMotion: boolean;
}

export interface ThemePresetDefinition {
  id: BuiltinThemePresetId;
  defaultAccent: ConcreteAccentId;
  highContrastNative?: boolean;
  variants: Record<ColorScheme, AppearanceSurfacePalette>;
}

export interface ThemePresetSummary {
  id: ThemeId;
  builtin: boolean;
  name?: string;
  author?: string;
  defaultAccent: ConcreteAccentId;
  supportedSchemes: ColorScheme[];
  preview: Record<
    ColorScheme,
    {
      surface: string;
      sidebar: string;
      line: string;
      quiet: string;
      text: string;
      accent: string;
      action: string;
    }
  >;
}

export interface AppearanceSnapshot {
  preference: AppearancePreference;
  themes: ThemePresetSummary[];
  customThemes: CustomThemeDocumentV1[];
  supportsVibrancy: boolean;
}

export interface AppearanceBootstrapSnapshot {
  preference: AppearancePreference;
  system: SystemAppearanceState;
  resolvedScheme: ColorScheme;
  lockedScheme: ColorScheme | null;
  resolvedHighContrast: boolean;
  resolvedReducedMotion: boolean;
  sidebarBgHex: string;
  tokens: Record<string, string>;
  customThemes?: CustomThemeDocumentV1[];
}

export const DEFAULT_APPEARANCE_PREFERENCE: AppearancePreference = {
  version: 0,
  mode: 'auto',
  themeId: 'stone',
  accent: 'theme',
  appIcon: DEFAULT_APP_ICON_ID,
  fontSize: 'default',
  density: 'comfortable',
  contrast: 'auto',
  motion: 'auto',
  interfaceFont: null,
  codeFont: null,
  chatWidth: 'standard',
  sidebarVibrancy: false,
};

export const DEFAULT_INTERFACE_FONT_STACK = "'Geist Variable', 'PingFang SC', 'Microsoft YaHei', sans-serif";
export const DEFAULT_CODE_FONT_STACK = "'SF Mono', ui-monospace, Menlo, Monaco, 'Cascadia Code', monospace";

export const CHAT_WIDTH_MEASURE_PX: Record<ChatWidthPreset, number> = {
  standard: 700,
  wide: 880,
};

export const FONT_SIZE_SCALE: Record<FontSizePreset, { base: number; heading: number; code: number; chat: number }> = {
  small: { base: 13, heading: 17, code: 12, chat: 13.5 },
  default: { base: 14, heading: 18, code: 13, chat: 14.5 },
  large: { base: 15, heading: 19, code: 14, chat: 15.5 },
  xlarge: { base: 16, heading: 20, code: 15, chat: 16.5 },
};

export const DENSITY_SCALE: Record<
  DensityPreset,
  { scale: number; rowMinHeight: number; chatGap: number; pagePadY: number }
> = {
  compact: { scale: 0.875, rowMinHeight: 48, chatGap: 12, pagePadY: 40 },
  comfortable: { scale: 1, rowMinHeight: 60, chatGap: 18, pagePadY: 52 },
  spacious: { scale: 1.125, rowMinHeight: 68, chatGap: 24, pagePadY: 60 },
};

export const ACCENT_PALETTES: Record<ConcreteAccentId, Record<ColorScheme, AccentPalette>> = {
  coral: {
    light: {
      accent: '#c23e28',
      accentOutline: '#d8553e',
      accentWash: '#fdece8',
      action: '#c94630',
      actionHover: '#b33b27',
      onAction: '#ffffff',
      focus: '#c23e28',
      actionShadow: '0 2px 6px rgba(201, 70, 48, 0.22)',
      swatch: '#d8553e',
    },
    dark: {
      accent: '#ff9480',
      accentOutline: '#e47f6d',
      accentWash: 'rgba(228, 127, 109, 0.18)',
      action: '#c94630',
      actionHover: '#d8523b',
      onAction: '#ffffff',
      focus: '#ff9e8b',
      actionShadow: '0 2px 8px rgba(0, 0, 0, 0.36)',
      swatch: '#e8664e',
    },
  },
  cobalt: {
    light: {
      accent: '#1d5fd6',
      accentOutline: '#3b78eb',
      accentWash: '#eaf1fe',
      action: '#1d5fd6',
      actionHover: '#174fb5',
      onAction: '#ffffff',
      focus: '#1d5fd6',
      actionShadow: '0 2px 6px rgba(29, 95, 214, 0.22)',
      swatch: '#2563eb',
    },
    dark: {
      accent: '#7eb6ff',
      accentOutline: '#5d9df5',
      accentWash: 'rgba(93, 157, 245, 0.18)',
      action: '#2563eb',
      actionHover: '#3574f5',
      onAction: '#ffffff',
      focus: '#8ec0ff',
      actionShadow: '0 2px 8px rgba(0, 0, 0, 0.36)',
      swatch: '#4c8dff',
    },
  },
  forest: {
    light: {
      accent: '#1c7448',
      accentOutline: '#2e8b5c',
      accentWash: '#e7f5ee',
      action: '#1c7448',
      actionHover: '#155e39',
      onAction: '#ffffff',
      focus: '#1c7448',
      actionShadow: '0 2px 6px rgba(28, 116, 72, 0.22)',
      swatch: '#238654',
    },
    dark: {
      accent: '#6fd6a0',
      accentOutline: '#4ebd84',
      accentWash: 'rgba(78, 189, 132, 0.18)',
      action: '#1e7e4e',
      actionHover: '#26945d',
      onAction: '#ffffff',
      focus: '#83e0af',
      actionShadow: '0 2px 8px rgba(0, 0, 0, 0.36)',
      swatch: '#38a86c',
    },
  },
  amber: {
    light: {
      accent: '#995306',
      accentOutline: '#c47616',
      accentWash: '#fbf1e1',
      action: '#9e5607',
      actionHover: '#844705',
      onAction: '#ffffff',
      focus: '#995306',
      actionShadow: '0 2px 6px rgba(158, 86, 7, 0.22)',
      swatch: '#c47616',
    },
    dark: {
      accent: '#f5b85c',
      accentOutline: '#e09f3e',
      accentWash: 'rgba(224, 159, 62, 0.18)',
      action: '#e09f3e',
      actionHover: '#ebb054',
      onAction: '#15120c',
      focus: '#f8c678',
      actionShadow: '0 2px 8px rgba(0, 0, 0, 0.36)',
      swatch: '#e09f3e',
    },
  },
  violet: {
    light: {
      accent: '#5f42c4',
      accentOutline: '#7b61d9',
      accentWash: '#f0ecfc',
      action: '#5f42c4',
      actionHover: '#4e34a8',
      onAction: '#ffffff',
      focus: '#5f42c4',
      actionShadow: '0 2px 6px rgba(95, 66, 196, 0.22)',
      swatch: '#7050db',
    },
    dark: {
      accent: '#bca6ff',
      accentOutline: '#9a7ff5',
      accentWash: 'rgba(154, 127, 245, 0.18)',
      action: '#6b4fd4',
      actionHover: '#7c62e0',
      onAction: '#ffffff',
      focus: '#cbbaff',
      actionShadow: '0 2px 8px rgba(0, 0, 0, 0.36)',
      swatch: '#8b70eb',
    },
  },
  graphite: {
    light: {
      accent: '#242428',
      accentOutline: '#52525b',
      accentWash: '#ececef',
      action: '#1e1e22',
      actionHover: '#323238',
      onAction: '#ffffff',
      focus: '#1e1e22',
      actionShadow: '0 2px 6px rgba(24, 24, 28, 0.18)',
      swatch: '#323238',
    },
    dark: {
      accent: '#e4e4e8',
      accentOutline: '#a1a1aa',
      accentWash: 'rgba(228, 228, 232, 0.14)',
      action: '#ececf0',
      actionHover: '#ffffff',
      onAction: '#141416',
      focus: '#f2f2f6',
      actionShadow: '0 2px 8px rgba(0, 0, 0, 0.36)',
      swatch: '#d4d4dc',
    },
  },
};

export const BUILTIN_THEME_PRESETS: Record<BuiltinThemePresetId, ThemePresetDefinition> = {
  stone: {
    id: 'stone',
    defaultAccent: 'coral',
    variants: {
      light: {
        surface: '#ffffff',
        sidebar: '#f5f3f0',
        inspector: '#faf9f7',
        raised: '#ffffff',
        quiet: '#f2f0ec',
        hover: '#eae7e2',
        selected: '#ebe8e3',
        line: 'rgba(24, 24, 24, 0.08)',
        fieldLine: '#dedad4',
        fieldLineFocus: 'rgba(24, 24, 24, 0.24)',
        text: '#181818',
        textSecondary: '#3d3a37',
        muted: '#6a6a6a',
        textDisabled: '#8d8882',
        overlay: 'rgba(24, 20, 18, 0.24)',
        shadow: 'rgba(24, 20, 18, 0.06)',
        shadowSoft: '0 1px 3px rgba(24, 20, 18, 0.05), 0 1px 2px rgba(24, 20, 18, 0.03)',
        shadowFloat: '0 4px 16px rgba(24, 20, 18, 0.07), 0 1px 3px rgba(24, 20, 18, 0.04)',
        codeBg: '#f6f4f0',
        codeHeaderBg: '#efece6',
        codeBorder: 'rgba(24, 24, 24, 0.09)',
        codeText: '#1f1d1b',
      },
      dark: {
        surface: '#151413',
        sidebar: '#1c1b1a',
        inspector: '#191817',
        raised: '#22201f',
        quiet: '#262422',
        hover: '#2e2b29',
        selected: '#2d2a27',
        line: 'rgba(255, 255, 255, 0.08)',
        fieldLine: 'rgba(255, 255, 255, 0.14)',
        fieldLineFocus: 'rgba(255, 255, 255, 0.26)',
        text: '#f4f2ef',
        textSecondary: '#d8d3cd',
        muted: '#a69f99',
        textDisabled: '#7c7670',
        overlay: 'rgba(0, 0, 0, 0.52)',
        shadow: 'rgba(0, 0, 0, 0.32)',
        shadowSoft: '0 1px 3px rgba(0, 0, 0, 0.28)',
        shadowFloat: '0 6px 20px rgba(0, 0, 0, 0.4)',
        codeBg: '#1c1a19',
        codeHeaderBg: '#23201e',
        codeBorder: 'rgba(255, 255, 255, 0.1)',
        codeText: '#efece8',
      },
    },
  },
  paper: {
    id: 'paper',
    defaultAccent: 'graphite',
    variants: {
      light: {
        surface: '#ffffff',
        sidebar: '#f4f4f5',
        inspector: '#fafafa',
        raised: '#ffffff',
        quiet: '#f1f1f3',
        hover: '#e8e8ec',
        selected: '#e9e9ed',
        line: 'rgba(20, 20, 22, 0.08)',
        fieldLine: '#dcdce0',
        fieldLineFocus: 'rgba(20, 20, 22, 0.26)',
        text: '#141416',
        textSecondary: '#36363a',
        muted: '#66666d',
        textDisabled: '#8c8c94',
        overlay: 'rgba(20, 20, 22, 0.24)',
        shadow: 'rgba(20, 20, 22, 0.06)',
        shadowSoft: '0 1px 3px rgba(20, 20, 22, 0.05), 0 1px 2px rgba(20, 20, 22, 0.03)',
        shadowFloat: '0 4px 16px rgba(20, 20, 22, 0.07), 0 1px 3px rgba(20, 20, 22, 0.04)',
        codeBg: '#f6f6f8',
        codeHeaderBg: '#ededf0',
        codeBorder: 'rgba(20, 20, 22, 0.09)',
        codeText: '#18181b',
      },
      dark: {
        surface: '#0f0f11',
        sidebar: '#161618',
        inspector: '#131315',
        raised: '#1d1d20',
        quiet: '#222226',
        hover: '#2a2a2f',
        selected: '#29292e',
        line: 'rgba(255, 255, 255, 0.09)',
        fieldLine: 'rgba(255, 255, 255, 0.15)',
        fieldLineFocus: 'rgba(255, 255, 255, 0.28)',
        text: '#f2f2f4',
        textSecondary: '#d1d1d6',
        muted: '#9e9ea7',
        textDisabled: '#73737c',
        overlay: 'rgba(0, 0, 0, 0.56)',
        shadow: 'rgba(0, 0, 0, 0.36)',
        shadowSoft: '0 1px 3px rgba(0, 0, 0, 0.3)',
        shadowFloat: '0 6px 20px rgba(0, 0, 0, 0.44)',
        codeBg: '#17171a',
        codeHeaderBg: '#1f1f23',
        codeBorder: 'rgba(255, 255, 255, 0.1)',
        codeText: '#ededf0',
      },
    },
  },
  slate: {
    id: 'slate',
    defaultAccent: 'cobalt',
    variants: {
      light: {
        surface: '#fcfdff',
        sidebar: '#f0f3f8',
        inspector: '#f6f8fc',
        raised: '#ffffff',
        quiet: '#edf1f7',
        hover: '#e3e9f2',
        selected: '#e5ebf4',
        line: 'rgba(22, 31, 46, 0.09)',
        fieldLine: '#d4dce8',
        fieldLineFocus: 'rgba(22, 31, 46, 0.26)',
        text: '#161b22',
        textSecondary: '#333d4b',
        muted: '#5d697a',
        textDisabled: '#838f9f',
        overlay: 'rgba(15, 23, 36, 0.26)',
        shadow: 'rgba(15, 23, 36, 0.07)',
        shadowSoft: '0 1px 3px rgba(15, 23, 36, 0.05), 0 1px 2px rgba(15, 23, 36, 0.03)',
        shadowFloat: '0 4px 16px rgba(15, 23, 36, 0.08), 0 1px 3px rgba(15, 23, 36, 0.04)',
        codeBg: '#f3f6fb',
        codeHeaderBg: '#e9eef6',
        codeBorder: 'rgba(22, 31, 46, 0.1)',
        codeText: '#161f2d',
      },
      dark: {
        surface: '#0f1318',
        sidebar: '#161b22',
        inspector: '#13171e',
        raised: '#1c222b',
        quiet: '#212833',
        hover: '#293240',
        selected: '#28313f',
        line: 'rgba(226, 236, 248, 0.09)',
        fieldLine: 'rgba(226, 236, 248, 0.16)',
        fieldLineFocus: 'rgba(226, 236, 248, 0.28)',
        text: '#edf2f7',
        textSecondary: '#cbd5e1',
        muted: '#94a3b8',
        textDisabled: '#69788d',
        overlay: 'rgba(2, 6, 14, 0.58)',
        shadow: 'rgba(2, 6, 14, 0.38)',
        shadowSoft: '0 1px 3px rgba(2, 6, 14, 0.34)',
        shadowFloat: '0 6px 20px rgba(2, 6, 14, 0.46)',
        codeBg: '#151a22',
        codeHeaderBg: '#1d2430',
        codeBorder: 'rgba(226, 236, 248, 0.1)',
        codeText: '#e6edf6',
      },
    },
  },
  sage: {
    id: 'sage',
    defaultAccent: 'forest',
    variants: {
      light: {
        surface: '#fbfbf8',
        sidebar: '#f1f3ec',
        inspector: '#f6f7f2',
        raised: '#ffffff',
        quiet: '#ecefe7',
        hover: '#e2e7dc',
        selected: '#e4e9de',
        line: 'rgba(26, 36, 28, 0.09)',
        fieldLine: '#d5dccf',
        fieldLineFocus: 'rgba(26, 36, 28, 0.25)',
        text: '#1b221c',
        textSecondary: '#374239',
        muted: '#5e6b60',
        textDisabled: '#839085',
        overlay: 'rgba(20, 28, 22, 0.24)',
        shadow: 'rgba(20, 28, 22, 0.06)',
        shadowSoft: '0 1px 3px rgba(20, 28, 22, 0.05), 0 1px 2px rgba(20, 28, 22, 0.03)',
        shadowFloat: '0 4px 16px rgba(20, 28, 22, 0.07), 0 1px 3px rgba(20, 28, 22, 0.04)',
        codeBg: '#f3f5ee',
        codeHeaderBg: '#e9ede3',
        codeBorder: 'rgba(26, 36, 28, 0.1)',
        codeText: '#1d251e',
      },
      dark: {
        surface: '#121513',
        sidebar: '#181c19',
        inspector: '#151916',
        raised: '#1f2420',
        quiet: '#242a25',
        hover: '#2c332d',
        selected: '#2b322c',
        line: 'rgba(232, 242, 234, 0.09)',
        fieldLine: 'rgba(232, 242, 234, 0.15)',
        fieldLineFocus: 'rgba(232, 242, 234, 0.28)',
        text: '#eef1ec',
        textSecondary: '#ced6cc',
        muted: '#9ba69c',
        textDisabled: '#707b71',
        overlay: 'rgba(4, 8, 5, 0.56)',
        shadow: 'rgba(4, 8, 5, 0.36)',
        shadowSoft: '0 1px 3px rgba(4, 8, 5, 0.32)',
        shadowFloat: '0 6px 20px rgba(4, 8, 5, 0.44)',
        codeBg: '#171b18',
        codeHeaderBg: '#1f2520',
        codeBorder: 'rgba(232, 242, 234, 0.1)',
        codeText: '#e9ede8',
      },
    },
  },
  'high-contrast': {
    id: 'high-contrast',
    defaultAccent: 'cobalt',
    highContrastNative: true,
    variants: {
      light: {
        surface: '#ffffff',
        sidebar: '#ededf0',
        inspector: '#f5f5f7',
        raised: '#ffffff',
        quiet: '#e6e6eb',
        hover: '#dadae2',
        selected: '#dcdce5',
        line: '#6e6e77',
        fieldLine: '#52525b',
        fieldLineFocus: '#09090b',
        text: '#09090b',
        textSecondary: '#18181b',
        muted: '#3f3f46',
        textDisabled: '#52525b',
        overlay: 'rgba(9, 9, 11, 0.36)',
        shadow: 'rgba(9, 9, 11, 0.12)',
        shadowSoft: '0 1px 2px rgba(9, 9, 11, 0.12)',
        shadowFloat: '0 4px 16px rgba(9, 9, 11, 0.16)',
        codeBg: '#f2f2f5',
        codeHeaderBg: '#e5e5ea',
        codeBorder: '#52525b',
        codeText: '#09090b',
      },
      dark: {
        surface: '#0b0b0d',
        sidebar: '#121215',
        inspector: '#101013',
        raised: '#1a1a1f',
        quiet: '#202026',
        hover: '#2b2b33',
        selected: '#2a2a33',
        line: '#71717c',
        fieldLine: '#8f8f9b',
        fieldLineFocus: '#f7f7fa',
        text: '#f7f7fa',
        textSecondary: '#e4e4ec',
        muted: '#c4c4d0',
        textDisabled: '#a1a1b0',
        overlay: 'rgba(0, 0, 0, 0.68)',
        shadow: 'rgba(0, 0, 0, 0.5)',
        shadowSoft: '0 1px 3px rgba(0, 0, 0, 0.44)',
        shadowFloat: '0 6px 22px rgba(0, 0, 0, 0.56)',
        codeBg: '#131317',
        codeHeaderBg: '#1d1d23',
        codeBorder: '#71717c',
        codeText: '#f7f7fa',
      },
    },
  },
};

function buildAvatarToneCssVars(scheme: ColorScheme): Record<string, string> {
  const vars: Record<string, string> = {};
  const palettes = AVATAR_TONE_PALETTES[scheme];
  for (const tone of AVATAR_TONE_IDS) {
    const palette = palettes[tone];
    vars[`--tone-${tone}-bg`] = palette.bg;
    vars[`--tone-${tone}-fg`] = palette.fg;
    vars[`--tone-${tone}-eye`] = palette.eye;
    vars[`--tone-${tone}-swatch`] = palette.swatch;
  }
  // Legacy alias kept for older selectors.
  vars['--tone-slate-swatch'] = palettes.cobalt.swatch;
  return vars;
}

/**
 * Host-owned semantic status, syntax, diff, chart, and avatar-tone tokens.
 * Kept independent of accent overrides so warning/danger/success never lose meaning.
 */
const SEMANTIC_EXEMPT_TOKENS: Record<ColorScheme, Record<string, string>> = {
  light: {
    '--on-status': '#ffffff',
    '--toggle-thumb': '#ffffff',
    '--status-success': '#1f7a4c',
    '--status-success-bg': '#e7f5ee',
    '--status-success-fg': '#165f3a',
    '--status-warning': '#a86209',
    '--status-warning-bg': '#fbf1e0',
    '--status-warning-fg': '#854c06',
    '--status-danger': '#c52d28',
    '--status-danger-bg': '#fdeceb',
    '--status-danger-fg': '#9e211d',
    '--status-info': '#1d5fd6',
    '--status-info-bg': '#eaf1fe',
    '--status-info-fg': '#174aa8',
    '--syntax-keyword': '#b53d2a',
    '--syntax-string': '#1e6e48',
    '--syntax-number': '#96560d',
    '--syntax-comment': '#666b73',
    '--syntax-function': '#245896',
    '--syntax-type': '#6444b8',
    '--syntax-operator': '#475569',
    '--syntax-punctuation': '#5a6270',
    '--diff-add-bg': '#e7f6ed',
    '--diff-add-fg': '#165f3a',
    '--diff-del-bg': '#fdeceb',
    '--diff-del-fg': '#9e211d',
    '--chart-1': '#3b76c4',
    '--chart-2': '#2e8b67',
    '--chart-3': '#d07838',
    '--chart-4': '#7b61c2',
    '--chart-5': '#2c8c99',
    '--chart-6': '#c45c7c',
    '--chart-grid': 'rgba(24, 24, 24, 0.08)',
    '--chart-axis': '#6a6a6a',
    ...buildAvatarToneCssVars('light'),
  },
  dark: {
    '--on-status': '#0b120e',
    '--toggle-thumb': '#ffffff',
    '--status-success': '#5cd095',
    '--status-success-bg': '#193426',
    '--status-success-fg': '#96e6bc',
    '--status-warning': '#f2b458',
    '--status-warning-bg': '#362712',
    '--status-warning-fg': '#f9cf89',
    '--status-danger': '#ff817a',
    '--status-danger-bg': '#3a1c1b',
    '--status-danger-fg': '#ffb2ad',
    '--status-info': '#7eb6ff',
    '--status-info-bg': '#192a42',
    '--status-info-fg': '#b2d4ff',
    '--syntax-keyword': '#ff9480',
    '--syntax-string': '#83dcb0',
    '--syntax-number': '#f2be6b',
    '--syntax-comment': '#959ba6',
    '--syntax-function': '#85b8f5',
    '--syntax-type': '#c2a8ff',
    '--syntax-operator': '#b4becd',
    '--syntax-punctuation': '#9aa4b4',
    '--diff-add-bg': '#173224',
    '--diff-add-fg': '#96e6bc',
    '--diff-del-bg': '#3a1c1b',
    '--diff-del-fg': '#ffb2ad',
    '--chart-1': '#6ea8fe',
    '--chart-2': '#5ed1a2',
    '--chart-3': '#f09e65',
    '--chart-4': '#b59ef5',
    '--chart-5': '#5ac8d8',
    '--chart-6': '#eb89a8',
    '--chart-grid': 'rgba(255, 255, 255, 0.08)',
    '--chart-axis': '#a69f99',
    ...buildAvatarToneCssVars('dark'),
  },
};

/**
 * Linearly blends two 6-digit hex colors in sRGB space (`weightB` in 0..1).
 * Falls back to `hexA` when either input is not a 6-digit hex literal.
 */
export function mixHexColors(hexA: string, hexB: string, weightB: number): string {
  const a = parseHexColor(hexA);
  const b = parseHexColor(hexB);
  if (!a || !b) return hexA;
  const t = Math.max(0, Math.min(1, weightB));
  const toHex = (value: number) => Math.round(value).toString(16).padStart(2, '0');
  const r = a.r + (b.r - a.r) * t;
  const g = a.g + (b.g - a.g) * t;
  const bl = a.b + (b.b - a.b) * t;
  return `#${toHex(r)}${toHex(g)}${toHex(bl)}`;
}

export function isAppearanceMode(value: unknown): value is AppearanceMode {
  return typeof value === 'string' && (APPEARANCE_MODES as readonly string[]).includes(value);
}

export function isBuiltinThemePresetId(value: unknown): value is BuiltinThemePresetId {
  return typeof value === 'string' && (BUILTIN_THEME_PRESET_IDS as readonly string[]).includes(value);
}

export function isAccentPresetId(value: unknown): value is AccentPresetId {
  return typeof value === 'string' && (ACCENT_PRESET_IDS as readonly string[]).includes(value);
}

export function isFontSizePreset(value: unknown): value is FontSizePreset {
  return typeof value === 'string' && (FONT_SIZE_PRESETS as readonly string[]).includes(value);
}

export function isDensityPreset(value: unknown): value is DensityPreset {
  return typeof value === 'string' && (DENSITY_PRESETS as readonly string[]).includes(value);
}

export function isContrastMode(value: unknown): value is ContrastMode {
  return typeof value === 'string' && (CONTRAST_MODES as readonly string[]).includes(value);
}

export function isMotionMode(value: unknown): value is MotionMode {
  return typeof value === 'string' && (MOTION_MODES as readonly string[]).includes(value);
}

export function isChatWidthPreset(value: unknown): value is ChatWidthPreset {
  return typeof value === 'string' && (CHAT_WIDTH_PRESETS as readonly string[]).includes(value);
}

export function isThemeId(value: unknown): value is ThemeId {
  return isBuiltinThemePresetId(value) || (typeof value === 'string' && isCustomThemeId(value));
}

export function isSafeFontFamily(value: unknown): value is string {
  return typeof value === 'string' && value.trim() === value && APP_FONT_FAMILY_PATTERN.test(value);
}

export function normalizeAppearancePreference(raw: unknown): AppearancePreference {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_APPEARANCE_PREFERENCE };
  }
  const value = raw as Record<string, unknown>;
  const version =
    typeof value.version === 'number' && Number.isInteger(value.version) && value.version >= 0 ? value.version : 0;
  return {
    version,
    mode: isAppearanceMode(value.mode) ? value.mode : DEFAULT_APPEARANCE_PREFERENCE.mode,
    themeId: isThemeId(value.themeId) ? value.themeId : DEFAULT_APPEARANCE_PREFERENCE.themeId,
    accent: isAccentPresetId(value.accent) ? value.accent : DEFAULT_APPEARANCE_PREFERENCE.accent,
    appIcon: isAppIconId(value.appIcon) ? value.appIcon : DEFAULT_APPEARANCE_PREFERENCE.appIcon,
    fontSize: isFontSizePreset(value.fontSize) ? value.fontSize : DEFAULT_APPEARANCE_PREFERENCE.fontSize,
    density: isDensityPreset(value.density) ? value.density : DEFAULT_APPEARANCE_PREFERENCE.density,
    contrast: isContrastMode(value.contrast) ? value.contrast : DEFAULT_APPEARANCE_PREFERENCE.contrast,
    motion: isMotionMode(value.motion) ? value.motion : DEFAULT_APPEARANCE_PREFERENCE.motion,
    interfaceFont: isSafeFontFamily(value.interfaceFont) ? value.interfaceFont : null,
    codeFont: isSafeFontFamily(value.codeFont) ? value.codeFont : null,
    chatWidth: isChatWidthPreset(value.chatWidth) ? value.chatWidth : DEFAULT_APPEARANCE_PREFERENCE.chatWidth,
    sidebarVibrancy: value.sidebarVibrancy === true,
  };
}

export function isAppearanceCustomized(preference: AppearancePreference): boolean {
  return (
    preference.mode !== DEFAULT_APPEARANCE_PREFERENCE.mode ||
    preference.themeId !== DEFAULT_APPEARANCE_PREFERENCE.themeId ||
    preference.accent !== DEFAULT_APPEARANCE_PREFERENCE.accent ||
    preference.appIcon !== DEFAULT_APPEARANCE_PREFERENCE.appIcon ||
    preference.fontSize !== DEFAULT_APPEARANCE_PREFERENCE.fontSize ||
    preference.density !== DEFAULT_APPEARANCE_PREFERENCE.density ||
    preference.contrast !== DEFAULT_APPEARANCE_PREFERENCE.contrast ||
    preference.motion !== DEFAULT_APPEARANCE_PREFERENCE.motion ||
    preference.interfaceFont !== null ||
    preference.codeFont !== null ||
    preference.chatWidth !== DEFAULT_APPEARANCE_PREFERENCE.chatWidth ||
    preference.sidebarVibrancy !== DEFAULT_APPEARANCE_PREFERENCE.sidebarVibrancy
  );
}

export function listBuiltinThemeSummaries(): ThemePresetSummary[] {
  return BUILTIN_THEME_PRESET_IDS.map((id) => {
    const preset = BUILTIN_THEME_PRESETS[id];
    const lightAccent = ACCENT_PALETTES[preset.defaultAccent].light;
    const darkAccent = ACCENT_PALETTES[preset.defaultAccent].dark;
    return {
      id,
      builtin: true,
      defaultAccent: preset.defaultAccent,
      supportedSchemes: ['light', 'dark'],
      preview: {
        light: {
          surface: preset.variants.light.surface,
          sidebar: preset.variants.light.sidebar,
          line: preset.variants.light.line,
          quiet: preset.variants.light.quiet,
          text: preset.variants.light.text,
          accent: lightAccent.accent,
          action: lightAccent.action,
        },
        dark: {
          surface: preset.variants.dark.surface,
          sidebar: preset.variants.dark.sidebar,
          line: preset.variants.dark.line,
          quiet: preset.variants.dark.quiet,
          text: preset.variants.dark.text,
          accent: darkAccent.accent,
          action: darkAccent.action,
        },
      },
    };
  });
}

export function summarizeCustomTheme(doc: CustomThemeDocumentV1): ThemePresetSummary {
  const supportedSchemes: ColorScheme[] = [
    ...(doc.variants.light ? (['light'] as const) : []),
    ...(doc.variants.dark ? (['dark'] as const) : []),
  ];
  const fallbackVariant = doc.variants.light ?? doc.variants.dark!;
  const lightAnchors = doc.variants.light ?? fallbackVariant;
  const darkAnchors = doc.variants.dark ?? fallbackVariant;
  const lightDerived = deriveCustomThemePalettes('light', lightAnchors);
  const darkDerived = deriveCustomThemePalettes('dark', darkAnchors);
  return {
    id: customThemeIdFromSlug(doc.id) as ThemeId,
    builtin: false,
    name: doc.name,
    author: doc.author,
    defaultAccent: 'coral',
    supportedSchemes,
    preview: {
      light: {
        surface: lightDerived.surface.surface,
        sidebar: lightDerived.surface.sidebar,
        line: lightDerived.surface.line,
        quiet: lightDerived.surface.quiet,
        text: lightDerived.surface.text,
        accent: lightDerived.accent.accent,
        action: lightDerived.accent.action,
      },
      dark: {
        surface: darkDerived.surface.surface,
        sidebar: darkDerived.surface.sidebar,
        line: darkDerived.surface.line,
        quiet: darkDerived.surface.quiet,
        text: darkDerived.surface.text,
        accent: darkDerived.accent.accent,
        action: darkDerived.accent.action,
      },
    },
  };
}

export function listAllThemeSummaries(customThemes: readonly CustomThemeDocumentV1[] = []): ThemePresetSummary[] {
  return [...listBuiltinThemeSummaries(), ...customThemes.map(summarizeCustomTheme)];
}

function findCustomTheme(
  themeId: ThemeId,
  customThemes: readonly CustomThemeDocumentV1[] = [],
): CustomThemeDocumentV1 | undefined {
  const slug = slugFromCustomThemeId(themeId);
  if (!slug) return undefined;
  return customThemes.find((item) => item.id === slug);
}

export function resolveColorScheme(mode: AppearanceMode, systemDark: boolean): ColorScheme {
  if (mode === 'light' || mode === 'dark') return mode;
  return systemDark ? 'dark' : 'light';
}

export function resolveEffectiveHighContrast(preference: AppearancePreference, systemHighContrast: boolean): boolean {
  if (isBuiltinThemePresetId(preference.themeId) && BUILTIN_THEME_PRESETS[preference.themeId].highContrastNative) {
    return true;
  }
  if (preference.contrast === 'high') return true;
  if (preference.contrast === 'standard') return false;
  return systemHighContrast;
}

export function resolveEffectiveReducedMotion(preference: AppearancePreference, systemReducedMotion: boolean): boolean {
  if (preference.motion === 'reduce') return true;
  if (preference.motion === 'normal') return false;
  return systemReducedMotion;
}

export function resolveConcreteAccent(preference: AppearancePreference): ConcreteAccentId {
  if (preference.accent !== 'theme') return preference.accent;
  if (isBuiltinThemePresetId(preference.themeId)) {
    return BUILTIN_THEME_PRESETS[preference.themeId].defaultAccent;
  }
  return 'coral';
}

export function resolveSidebarBackgroundHex(
  preference: AppearancePreference,
  systemDark: boolean,
  customThemes: readonly CustomThemeDocumentV1[] = [],
): string {
  const requestedScheme = resolveColorScheme(preference.mode, systemDark);
  const custom = findCustomTheme(preference.themeId, customThemes);
  if (custom) {
    const variant = custom.variants[requestedScheme] ?? custom.variants.dark ?? custom.variants.light!;
    return variant.sidebar;
  }
  const builtinId = isBuiltinThemePresetId(preference.themeId) ? preference.themeId : 'stone';
  return BUILTIN_THEME_PRESETS[builtinId].variants[requestedScheme].sidebar;
}

export function buildFontStack(customFont: string | null, fallbackStack: string): string {
  if (!customFont || !isSafeFontFamily(customFont)) return fallbackStack;
  return `"${customFont}", ${fallbackStack}`;
}

export function exportThemeAsDocument(
  preference: AppearancePreference,
  customThemes: readonly CustomThemeDocumentV1[] = [],
): CustomThemeDocumentV1 {
  const existingCustom = findCustomTheme(preference.themeId, customThemes);
  if (existingCustom) {
    return {
      schemaVersion: 1,
      id: `${existingCustom.id}-copy`.slice(0, 48).replace(/-+$/, ''),
      name: `${existingCustom.name} Copy`.slice(0, 48),
      ...(existingCustom.author ? { author: existingCustom.author } : {}),
      variants: {
        ...(existingCustom.variants.light ? { light: { ...existingCustom.variants.light } } : {}),
        ...(existingCustom.variants.dark ? { dark: { ...existingCustom.variants.dark } } : {}),
      },
    };
  }
  const builtinId = isBuiltinThemePresetId(preference.themeId) ? preference.themeId : 'stone';
  const preset = BUILTIN_THEME_PRESETS[builtinId];
  const accentId = resolveConcreteAccent(preference);
  const toHexBorder = (scheme: ColorScheme, raw: string) =>
    /^#[0-9a-fA-F]{6}$/.test(raw) ? raw : scheme === 'dark' ? '#323130' : '#dedad4';

  const buildVariant = (scheme: ColorScheme) => {
    const v = preset.variants[scheme];
    const a = ACCENT_PALETTES[accentId][scheme];
    return {
      surface: v.surface,
      sidebar: v.sidebar,
      inspector: v.inspector,
      text: v.text,
      muted: v.muted,
      line: toHexBorder(scheme, v.fieldLine),
      accent: a.accent,
      action: a.action,
      onAction: a.onAction,
      codeBg: v.codeBg,
    };
  };

  return {
    schemaVersion: 1,
    id: `${builtinId}-custom`,
    name: `TideHand ${builtinId.charAt(0).toUpperCase()}${builtinId.slice(1)} Custom`,
    author: 'local',
    variants: {
      light: buildVariant('light'),
      dark: buildVariant('dark'),
    },
  };
}

export function resolveAppearanceTokens(
  preference: AppearancePreference,
  system: SystemAppearanceState,
  customThemes: readonly CustomThemeDocumentV1[] = [],
): AppearanceBootstrapSnapshot {
  const requestedScheme = resolveColorScheme(preference.mode, system.dark);
  const custom = findCustomTheme(preference.themeId, customThemes);

  let resolvedScheme: ColorScheme = requestedScheme;
  let lockedScheme: ColorScheme | null = null;
  let surface: AppearanceSurfacePalette;
  let accent: AccentPalette;
  let highContrastNative = false;

  if (custom) {
    if (custom.variants.light && !custom.variants.dark) {
      resolvedScheme = 'light';
      lockedScheme = 'light';
    } else if (!custom.variants.light && custom.variants.dark) {
      resolvedScheme = 'dark';
      lockedScheme = 'dark';
    }
    const anchors = custom.variants[resolvedScheme] ?? custom.variants.dark ?? custom.variants.light!;
    const derived = deriveCustomThemePalettes(resolvedScheme, anchors);
    surface = derived.surface;
    accent = preference.accent === 'theme' ? derived.accent : ACCENT_PALETTES[preference.accent][resolvedScheme];
  } else {
    const builtinId = isBuiltinThemePresetId(preference.themeId) ? preference.themeId : 'stone';
    const preset = BUILTIN_THEME_PRESETS[builtinId];
    highContrastNative = Boolean(preset.highContrastNative);
    surface = preset.variants[resolvedScheme];
    const accentId = resolveConcreteAccent({ ...preference, themeId: builtinId });
    accent = ACCENT_PALETTES[accentId][resolvedScheme];
  }

  const resolvedHighContrast = resolveEffectiveHighContrast(preference, system.highContrast);
  const resolvedReducedMotion = resolveEffectiveReducedMotion(preference, system.reducedMotion);
  const fontScale = FONT_SIZE_SCALE[preference.fontSize];
  const densityScale = DENSITY_SCALE[preference.density];
  const measurePx = CHAT_WIDTH_MEASURE_PX[preference.chatWidth];

  const boostedLine =
    resolvedHighContrast && !highContrastNative
      ? resolvedScheme === 'dark'
        ? 'rgba(255, 255, 255, 0.28)'
        : 'rgba(18, 18, 22, 0.26)'
      : surface.line;
  const boostedFieldLine =
    resolvedHighContrast && !highContrastNative
      ? resolvedScheme === 'dark'
        ? 'rgba(255, 255, 255, 0.44)'
        : 'rgba(18, 18, 22, 0.44)'
      : surface.fieldLine;
  const boostedMuted =
    resolvedHighContrast && !highContrastNative ? (resolvedScheme === 'dark' ? '#c8c8d2' : '#3d3d44') : surface.muted;

  const ctaNeutral = resolvedHighContrast ? (resolvedScheme === 'dark' ? '#fafafa' : '#09090b') : surface.text;
  const onCtaNeutral = resolvedHighContrast
    ? resolvedScheme === 'dark'
      ? '#09090b'
      : '#ffffff'
    : resolvedScheme === 'dark'
      ? surface.surface
      : '#ffffff';
  const ctaNeutralHover = resolvedHighContrast
    ? mixHexColors(ctaNeutral, onCtaNeutral, 0.1)
    : mixHexColors(surface.text, surface.surface, 0.14);
  const surfaceL2 = mixHexColors(surface.surface, surface.quiet, 0.55);
  const surfaceL3 = surface.raised;
  const shadowL3 = resolvedHighContrast
    ? 'none'
    : resolvedScheme === 'dark'
      ? '0 2px 6px rgba(0, 0, 0, 0.28), 0 10px 26px rgba(0, 0, 0, 0.34)'
      : '0 1px 2px rgba(24, 20, 18, 0.04), 0 6px 20px rgba(24, 20, 18, 0.05)';
  const tooltipTokens = resolveTooltipTokens({
    surface,
    scheme: resolvedScheme,
    highContrast: resolvedHighContrast,
    boostedMuted,
    boostedFieldLine,
    mixHexColors,
  });
  const dangerBorderSoft = resolvedHighContrast
    ? SEMANTIC_EXEMPT_TOKENS[resolvedScheme]['--status-danger']
    : resolvedScheme === 'dark'
      ? 'rgba(255, 129, 122, 0.42)'
      : 'rgba(197, 45, 40, 0.34)';
  const proseBody = resolvedHighContrast
    ? surface.text
    : mixHexColors(surface.text, surface.surface, resolvedScheme === 'dark' ? 0.12 : 0.13);
  const proseCodeText = resolvedHighContrast
    ? surface.codeText
    : mixHexColors(surface.codeText, surface.surface, resolvedScheme === 'dark' ? 0.08 : 0.09);
  const parsedTextRgb = parseHexColor(surface.text);
  const inlineCodeBg = resolvedHighContrast
    ? surface.quiet
    : parsedTextRgb
      ? `rgba(${parsedTextRgb.r}, ${parsedTextRgb.g}, ${parsedTextRgb.b}, ${resolvedScheme === 'dark' ? 0.085 : 0.055})`
      : surface.quiet;
  const proseMeasure = preference.chatWidth === 'wide' ? '720px' : '100%';

  const tokens: Record<string, string> = {
    '--surface': surface.surface,
    '--sidebar': surface.sidebar,
    '--inspector': surface.inspector,
    '--raised': surface.raised,
    '--quiet': surface.quiet,
    '--surface-l2': surfaceL2,
    '--surface-l3': surfaceL3,
    '--hover': surface.hover,
    '--selected': surface.selected,
    '--line': boostedLine,
    '--field-line': boostedFieldLine,
    '--field-line-focus': surface.fieldLineFocus,
    '--text': surface.text,
    '--prose-body': proseBody,
    '--prose-code-text': proseCodeText,
    '--text-secondary': surface.textSecondary,
    '--muted': boostedMuted,
    '--text-disabled': surface.textDisabled,
    '--overlay': surface.overlay,
    '--shadow': surface.shadow,
    '--shadow-soft': surface.shadowSoft,
    '--shadow-float': surface.shadowFloat,
    '--shadow-l3': shadowL3,
    ...tooltipTokens,
    '--rim-l3': resolvedHighContrast
      ? 'none'
      : resolvedScheme === 'dark'
        ? 'inset 0 1px 0 rgba(255, 255, 255, 0.07)'
        : 'inset 0 1px 0 rgba(255, 255, 255, 0.78)',
    '--cta-neutral': ctaNeutral,
    '--cta-neutral-hover': ctaNeutralHover,
    '--on-cta-neutral': onCtaNeutral,
    '--danger-border-soft': dangerBorderSoft,
    '--code-bg': surface.codeBg,
    '--inline-code-bg': inlineCodeBg,
    '--code-header-bg': surface.codeHeaderBg,
    '--code-border': resolvedHighContrast ? boostedFieldLine : surface.codeBorder,
    '--code-text': surface.codeText,
    '--accent': accent.accent,
    '--accent-outline': accent.accentOutline,
    '--accent-wash': accent.accentWash,
    '--action': accent.action,
    '--action-hover': accent.actionHover,
    '--on-action': accent.onAction,
    '--focus': accent.focus,
    '--action-shadow': accent.actionShadow,
    ...SEMANTIC_EXEMPT_TOKENS[resolvedScheme],
    '--font-sans': buildFontStack(preference.interfaceFont, DEFAULT_INTERFACE_FONT_STACK),
    '--font-mono': buildFontStack(preference.codeFont, DEFAULT_CODE_FONT_STACK),
    '--text-base': `${fontScale.base}px`,
    '--text-heading': `${fontScale.heading}px`,
    '--text-code': `${fontScale.code}px`,
    '--text-chat': `${fontScale.chat}px`,
    '--density-scale': String(densityScale.scale),
    '--space-row-min': `${densityScale.rowMinHeight}px`,
    '--space-chat-gap': `${densityScale.chatGap}px`,
    '--space-page-top': `${densityScale.pagePadY}px`,
    '--workspace-measure': `${measurePx}px`,
    '--prose-measure': proseMeasure,
    '--motion-scale': resolvedReducedMotion ? '0' : '1',
    '--duration-fast': resolvedReducedMotion ? '0ms' : '120ms',
    '--duration-normal': resolvedReducedMotion ? '0ms' : '140ms',
    '--duration-panel': resolvedReducedMotion ? '0ms' : '260ms',
    '--motion-hover': '0ms',
    '--motion-instant': resolvedReducedMotion ? '0ms' : '80ms',
    '--motion-fast': resolvedReducedMotion ? '0ms' : '150ms',
    '--motion-base': resolvedReducedMotion ? '0ms' : '220ms',
    '--motion-enter': resolvedReducedMotion ? '0ms' : '260ms',
    '--motion-exit': resolvedReducedMotion ? '0ms' : '140ms',
    '--motion-stage': resolvedReducedMotion ? '0ms' : '320ms',
    '--delay-loading-show': resolvedReducedMotion ? '0ms' : '240ms',
    '--ease-out': 'cubic-bezier(0.16, 1, 0.3, 1)',
    '--ease-in': 'cubic-bezier(0.4, 0, 1, 1)',
    '--ease-move': 'cubic-bezier(0.32, 0.72, 0, 1)',
    '--ease-silk': 'cubic-bezier(0.19, 1, 0.22, 1)',
    '--ease-spring-calm':
      'linear(0, 0.006, 0.025 3.1%, 0.101 6.4%, 0.226 10.2%, 0.515 18.8%, 0.795 28.4%, 0.957 38.6%, 1.012 49.5%, 1.014 58.2%, 1.004 74%, 1)',
    '--ease-spring-snappy':
      'linear(0, 0.009, 0.035 2.1%, 0.141, 0.281 6.7%, 0.723 12.9%, 0.938 16.7%, 1.017, 1.077, 1.105 24%, 1.095 28%, 1.038 38%, 0.996 52%, 1.002 74%, 1)',
    '--ease-spring-soft':
      'linear(0, 0.004, 0.016, 0.035, 0.063 9.1%, 0.141, 0.25 18.2%, 0.391, 0.563 29.5%, 0.765 40.9%, 0.891 50%, 0.953 59.1%, 0.984 68.2%, 0.996 77.3%, 1)',
  };

  return {
    preference,
    system,
    resolvedScheme,
    lockedScheme,
    resolvedHighContrast,
    resolvedReducedMotion,
    sidebarBgHex: surface.sidebar,
    tokens,
    ...(custom ? { customThemes: [custom] } : {}),
  };
}

export function serializeAppearanceCssVars(tokens: Record<string, string>, scheme: ColorScheme): string {
  const declarations = [`color-scheme:${scheme}`];
  for (const [key, value] of Object.entries(tokens)) {
    if (!/^--[a-z0-9-]+$/i.test(key)) continue;
    if (/[<>{}@;\\]/.test(value)) continue;
    declarations.push(`${key}:${value}`);
  }
  return `:root,:root[data-theme="light"],:root[data-theme="dark"]{${declarations.join(';')};}`;
}
