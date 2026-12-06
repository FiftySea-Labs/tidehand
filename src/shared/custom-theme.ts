/**
 * TideHand Custom Theme JSON v1 schema validation, protected semantic token exemptions,
 * WCAG 2.1 contrast guardrails, perceptual lightness auto-calibration, and token derivation.
 *
 * Pure module (zero IO / zero DOM) shared between Electron main and renderer.
 */

import {
  type AccentPalette,
  type AppearanceSurfacePalette,
  type ColorScheme,
  contrastRatio,
  parseHexColor,
  relativeLuminance,
  type Rgb,
} from './color-math';

export const CUSTOM_THEME_SCHEMA_VERSION = 1 as const;
export const CUSTOM_THEME_ID_PREFIX = 'custom:';
export const CUSTOM_THEME_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/;
export const CUSTOM_THEME_HEX_PATTERN = /^#[0-9a-fA-F]{6}$/;
export const MAX_CUSTOM_THEME_BYTES = 64 * 1024;
export const MAX_CUSTOM_THEME_FILES = 32;

export const CUSTOM_THEME_REQUIRED_ANCHORS = [
  'surface',
  'sidebar',
  'inspector',
  'text',
  'muted',
  'line',
  'accent',
  'action',
  'onAction',
] as const;

export const CUSTOM_THEME_OPTIONAL_ANCHORS = ['codeBg', 'raised', 'quiet', 'hover', 'selected'] as const;

export type CustomThemeAnchorKey =
  | (typeof CUSTOM_THEME_REQUIRED_ANCHORS)[number]
  | (typeof CUSTOM_THEME_OPTIONAL_ANCHORS)[number];

/**
 * Host-owned semantic exemption keys that external/custom themes are never allowed to override.
 * Protects critical semantic tokens so status red/amber/green, diffs, overlays,
 * and focus visibility remain trustworthy across every custom theme.
 */
export const PROTECTED_CUSTOM_THEME_KEYS = new Set<string>([
  'statusSuccess',
  'statusSuccessBg',
  'statusSuccessFg',
  'statusWarning',
  'statusWarningBg',
  'statusWarningFg',
  'statusDanger',
  'statusDangerBg',
  'statusDangerFg',
  'statusInfo',
  'statusInfoBg',
  'statusInfoFg',
  'diffAddBg',
  'diffAddFg',
  'diffDelBg',
  'diffDelFg',
  'overlay',
  'danger',
  'warning',
  'success',
]);

export interface CustomThemeVariantAnchors {
  surface: string;
  sidebar: string;
  inspector: string;
  text: string;
  muted: string;
  line: string;
  accent: string;
  action: string;
  onAction: string;
  codeBg?: string;
  raised?: string;
  quiet?: string;
  hover?: string;
  selected?: string;
}

export interface CustomThemeDocumentV1 {
  schemaVersion: 1;
  id: string;
  name: string;
  author?: string;
  variants: {
    light?: CustomThemeVariantAnchors;
    dark?: CustomThemeVariantAnchors;
  };
}

export interface ThemeValidationIssue {
  variant: ColorScheme;
  pair: string;
  actualRatio: number;
  requiredRatio: number;
  severity: 'error' | 'warning';
  autoFixable: boolean;
  code: 'LOW_CONTRAST' | 'WRONG_POLARITY';
}

export interface CustomThemeParseResult {
  ok: true;
  document: CustomThemeDocumentV1;
  strippedProtectedKeys: string[];
  issues: ThemeValidationIssue[];
}

export interface CustomThemeParseError {
  ok: false;
  code: 'INVALID_JSON' | 'INVALID_SCHEMA' | 'FILE_TOO_LARGE';
  message: string;
}

export type CustomThemeValidationResult = CustomThemeParseResult | CustomThemeParseError;

export function isCustomThemeId(id: string): boolean {
  return (
    id.startsWith(CUSTOM_THEME_ID_PREFIX) && CUSTOM_THEME_SLUG_PATTERN.test(id.slice(CUSTOM_THEME_ID_PREFIX.length))
  );
}

export function customThemeIdFromSlug(slug: string): string {
  return `${CUSTOM_THEME_ID_PREFIX}${slug}`;
}

export function slugFromCustomThemeId(id: string): string | null {
  if (!isCustomThemeId(id)) return null;
  return id.slice(CUSTOM_THEME_ID_PREFIX.length);
}

export function normalizeHex(hex: string): string {
  return hex.trim().toLowerCase();
}

function clamp255(value: number): number {
  return Math.min(255, Math.max(0, Math.round(value)));
}

export function toHex({ r, g, b }: Rgb): string {
  const n = (clamp255(r) << 16) | (clamp255(g) << 8) | clamp255(b);
  return `#${n.toString(16).padStart(6, '0')}`;
}

export function mixRgb(a: Rgb, b: Rgb, weightB: number): Rgb {
  const t = Math.min(1, Math.max(0, weightB));
  return {
    r: clamp255(a.r + (b.r - a.r) * t),
    g: clamp255(a.g + (b.g - a.g) * t),
    b: clamp255(a.b + (b.b - a.b) * t),
  };
}

export function mixHex(hexA: string, hexB: string, weightB: number): string {
  const a = parseHexColor(hexA);
  const b = parseHexColor(hexB);
  if (!a || !b) return hexA;
  return toHex(mixRgb(a, b, weightB));
}

export function hexToRgba(hex: string, alpha: number): string {
  const rgb = parseHexColor(hex);
  if (!rgb) return `rgba(0, 0, 0, ${alpha})`;
  return `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, ${alpha})`;
}

interface Hsl {
  h: number;
  s: number;
  l: number;
}

function rgbToHsl({ r, g, b }: Rgb): Hsl {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const d = max - min;
  const l = (max + min) / 2;
  let h = 0;
  let s = 0;
  if (d > 0) {
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === rn) h = ((gn - bn) / d + (gn < bn ? 6 : 0)) * 60;
    else if (max === gn) h = ((bn - rn) / d + 2) * 60;
    else h = ((rn - gn) / d + 4) * 60;
  }
  return { h, s, l };
}

function hslToRgb({ h, s, l }: Hsl): Rgb {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const hp = (((h % 360) + 360) % 360) / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  let r1 = 0;
  let g1 = 0;
  let b1 = 0;
  if (hp < 1) [r1, g1, b1] = [c, x, 0];
  else if (hp < 2) [r1, g1, b1] = [x, c, 0];
  else if (hp < 3) [r1, g1, b1] = [0, c, x];
  else if (hp < 4) [r1, g1, b1] = [0, x, c];
  else if (hp < 5) [r1, g1, b1] = [x, 0, c];
  else [r1, g1, b1] = [c, 0, x];
  const m = l - c / 2;
  return {
    r: clamp255((r1 + m) * 255),
    g: clamp255((g1 + m) * 255),
    b: clamp255((b1 + m) * 255),
  };
}

/**
 * Adjusts foreground lightness while preserving hue/saturation until it meets `targetRatio`
 * against `backgroundHex` (using binary search toward darker or lighter pole).
 */
export function calibrateForegroundContrast(
  foregroundHex: string,
  backgroundHex: string,
  targetRatio: number,
  preferDarker: boolean,
): string {
  if (contrastRatio(foregroundHex, backgroundHex) >= targetRatio) {
    return normalizeHex(foregroundHex);
  }
  const fgRgb = parseHexColor(foregroundHex);
  if (!fgRgb) return preferDarker ? '#141416' : '#f4f4f6';
  const hsl = rgbToHsl(fgRgb);
  let lo = preferDarker ? 0.02 : hsl.l;
  let hi = preferDarker ? hsl.l : 0.98;
  let best = preferDarker ? '#111114' : '#f6f6f8';

  for (let i = 0; i < 20; i += 1) {
    const mid = (lo + hi) / 2;
    const candidate = toHex(hslToRgb({ h: hsl.h, s: hsl.s, l: mid }));
    const ratio = contrastRatio(candidate, backgroundHex);
    if (ratio >= targetRatio) {
      best = candidate;
      if (preferDarker) lo = mid;
      else hi = mid;
    } else if (preferDarker) {
      hi = mid;
    } else {
      lo = mid;
    }
  }
  if (contrastRatio(best, backgroundHex) >= targetRatio) return best;
  // Fallback: desaturate toward crisp neutral ink/paper if extreme chroma prevented target contrast.
  return preferDarker ? '#111114' : '#f7f7fa';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseVariantAnchors(
  raw: unknown,
  scheme: ColorScheme,
  strippedProtectedKeys: string[],
): { ok: true; anchors: CustomThemeVariantAnchors } | { ok: false; message: string } {
  if (!isRecord(raw)) {
    return { ok: false, message: `Variant '${scheme}' must be an object.` };
  }
  const allowed = new Set<string>([...CUSTOM_THEME_REQUIRED_ANCHORS, ...CUSTOM_THEME_OPTIONAL_ANCHORS]);
  for (const key of Object.keys(raw)) {
    if (PROTECTED_CUSTOM_THEME_KEYS.has(key) || key.startsWith('status') || key.startsWith('diff')) {
      strippedProtectedKeys.push(`${scheme}.${key}`);
      continue;
    }
    if (!allowed.has(key)) {
      return { ok: false, message: `Unknown token '${scheme}.${key}'.` };
    }
  }
  const out: Partial<CustomThemeVariantAnchors> = {};
  for (const key of CUSTOM_THEME_REQUIRED_ANCHORS) {
    const val = raw[key];
    if (typeof val !== 'string' || !CUSTOM_THEME_HEX_PATTERN.test(val.trim())) {
      return { ok: false, message: `Invalid or missing 6-digit hex color at '${scheme}.${key}'.` };
    }
    out[key] = normalizeHex(val);
  }
  for (const key of CUSTOM_THEME_OPTIONAL_ANCHORS) {
    const val = raw[key];
    if (val === undefined) continue;
    if (typeof val !== 'string' || !CUSTOM_THEME_HEX_PATTERN.test(val.trim())) {
      return { ok: false, message: `Invalid 6-digit hex color at '${scheme}.${key}'.` };
    }
    out[key] = normalizeHex(val);
  }
  return { ok: true, anchors: out as CustomThemeVariantAnchors };
}

export function validateCustomThemeVariant(
  scheme: ColorScheme,
  anchors: CustomThemeVariantAnchors,
): ThemeValidationIssue[] {
  const issues: ThemeValidationIssue[] = [];
  const surfaceRgb = parseHexColor(anchors.surface);
  if (surfaceRgb) {
    const lum = relativeLuminance(surfaceRgb);
    if (scheme === 'light' && lum < 0.45) {
      issues.push({
        variant: scheme,
        pair: 'surface/polarity',
        actualRatio: Number(lum.toFixed(2)),
        requiredRatio: 0.45,
        severity: 'error',
        autoFixable: false,
        code: 'WRONG_POLARITY',
      });
    } else if (scheme === 'dark' && lum > 0.25) {
      issues.push({
        variant: scheme,
        pair: 'surface/polarity',
        actualRatio: Number(lum.toFixed(2)),
        requiredRatio: 0.25,
        severity: 'error',
        autoFixable: false,
        code: 'WRONG_POLARITY',
      });
    }
  }

  const checkPair = (pair: string, fg: string, bg: string, required: number, severity: 'error' | 'warning') => {
    const actual = contrastRatio(fg, bg);
    if (actual < required) {
      issues.push({
        variant: scheme,
        pair,
        actualRatio: Number(actual.toFixed(2)),
        requiredRatio: required,
        severity,
        autoFixable: true,
        code: 'LOW_CONTRAST',
      });
    }
  };

  checkPair('text/surface', anchors.text, anchors.surface, 4.5, 'error');
  checkPair('text/sidebar', anchors.text, anchors.sidebar, 4.5, 'error');
  checkPair('accent/surface', anchors.accent, anchors.surface, 4.5, 'error');
  checkPair('onAction/action', anchors.onAction, anchors.action, 4.5, 'error');
  const mutedRatio = contrastRatio(anchors.muted, anchors.surface);
  if (mutedRatio < 3.0) {
    issues.push({
      variant: scheme,
      pair: 'muted/surface',
      actualRatio: Number(mutedRatio.toFixed(2)),
      requiredRatio: 4.5,
      severity: 'error',
      autoFixable: true,
      code: 'LOW_CONTRAST',
    });
  } else if (mutedRatio < 4.5) {
    issues.push({
      variant: scheme,
      pair: 'muted/surface',
      actualRatio: Number(mutedRatio.toFixed(2)),
      requiredRatio: 4.5,
      severity: 'warning',
      autoFixable: true,
      code: 'LOW_CONTRAST',
    });
  }

  return issues;
}

export function parseAndValidateCustomThemeJson(rawText: string): CustomThemeValidationResult {
  if (Buffer.byteLength(rawText, 'utf8') > MAX_CUSTOM_THEME_BYTES) {
    return { ok: false, code: 'FILE_TOO_LARGE', message: 'Theme file exceeds the 64 KB limit.' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, code: 'INVALID_JSON', message: 'Theme file is not valid JSON.' };
  }
  return parseAndValidateCustomThemeObject(parsed);
}

export function parseAndValidateCustomThemeObject(raw: unknown): CustomThemeValidationResult {
  if (!isRecord(raw)) {
    return { ok: false, code: 'INVALID_SCHEMA', message: 'Theme document must be a JSON object.' };
  }
  if (raw.schemaVersion !== CUSTOM_THEME_SCHEMA_VERSION) {
    return { ok: false, code: 'INVALID_SCHEMA', message: "Theme 'schemaVersion' must be 1." };
  }
  if (typeof raw.id !== 'string' || !CUSTOM_THEME_SLUG_PATTERN.test(raw.id.trim())) {
    return { ok: false, code: 'INVALID_SCHEMA', message: "Theme 'id' must match /^[a-z0-9][a-z0-9-]{0,47}$/." };
  }
  if (typeof raw.name !== 'string' || raw.name.trim().length < 1 || raw.name.trim().length > 48) {
    return { ok: false, code: 'INVALID_SCHEMA', message: "Theme 'name' must be 1–48 characters." };
  }
  if (raw.author !== undefined && (typeof raw.author !== 'string' || raw.author.trim().length > 64)) {
    return { ok: false, code: 'INVALID_SCHEMA', message: "Theme 'author' must be a string up to 64 characters." };
  }
  if (!isRecord(raw.variants)) {
    return { ok: false, code: 'INVALID_SCHEMA', message: "Theme 'variants' must be an object." };
  }

  const strippedProtectedKeys: string[] = [];
  const variants: CustomThemeDocumentV1['variants'] = {};
  const issues: ThemeValidationIssue[] = [];

  for (const scheme of ['light', 'dark'] as const) {
    if (raw.variants[scheme] === undefined) continue;
    const res = parseVariantAnchors(raw.variants[scheme], scheme, strippedProtectedKeys);
    if (!res.ok) {
      return { ok: false, code: 'INVALID_SCHEMA', message: res.message };
    }
    variants[scheme] = res.anchors;
    issues.push(...validateCustomThemeVariant(scheme, res.anchors));
  }

  if (!variants.light && !variants.dark) {
    return {
      ok: false,
      code: 'INVALID_SCHEMA',
      message: 'Theme must declare at least one of variants.light or variants.dark.',
    };
  }

  const document: CustomThemeDocumentV1 = {
    schemaVersion: 1,
    id: raw.id.trim(),
    name: raw.name.trim(),
    ...(typeof raw.author === 'string' && raw.author.trim() ? { author: raw.author.trim() } : {}),
    variants,
  };
  return { ok: true, document, strippedProtectedKeys, issues };
}

/**
 * Calibrates failing contrast pairs in a CustomThemeDocumentV1 while preserving hue.
 * Cannot fix wrong-polarity surfaces (light theme with dark surface or vice versa).
 */
export function autoFixCustomThemeDocument(document: CustomThemeDocumentV1): CustomThemeDocumentV1 {
  const fixVariant = (scheme: ColorScheme, anchors: CustomThemeVariantAnchors): CustomThemeVariantAnchors => {
    const preferDarkText = scheme === 'light';
    let text = calibrateForegroundContrast(anchors.text, anchors.surface, 4.7, preferDarkText);
    if (contrastRatio(text, anchors.sidebar) < 4.5) {
      text = calibrateForegroundContrast(text, anchors.sidebar, 4.7, preferDarkText);
    }
    const muted = calibrateForegroundContrast(anchors.muted, anchors.surface, 4.6, preferDarkText);
    const accent = calibrateForegroundContrast(anchors.accent, anchors.surface, 4.7, preferDarkText);

    // Choose optimal high-contrast button foreground (white vs deep ink), then calibrate action if needed.
    const whiteRatio = contrastRatio('#ffffff', anchors.action);
    const darkInkRatio = contrastRatio('#141416', anchors.action);
    let action = anchors.action;
    let onAction = anchors.onAction;
    if (contrastRatio(onAction, action) < 4.5) {
      if (whiteRatio >= 4.5) {
        onAction = '#ffffff';
      } else if (darkInkRatio >= 4.5) {
        onAction = '#141416';
      } else {
        onAction = preferDarkText ? '#ffffff' : '#141416';
        action = calibrateForegroundContrast(action, onAction, 4.7, onAction === '#ffffff');
      }
    }

    return {
      ...anchors,
      text,
      muted,
      accent,
      action,
      onAction,
    };
  };

  return {
    ...document,
    variants: {
      ...(document.variants.light ? { light: fixVariant('light', document.variants.light) } : {}),
      ...(document.variants.dark ? { dark: fixVariant('dark', document.variants.dark) } : {}),
    },
  };
}

/**
 * Derives a complete AppearanceSurfacePalette and AccentPalette from 9–14 custom anchors.
 */
export function deriveCustomThemePalettes(
  scheme: ColorScheme,
  anchors: CustomThemeVariantAnchors,
): { surface: AppearanceSurfacePalette; accent: AccentPalette } {
  const isDark = scheme === 'dark';
  const raised =
    anchors.raised ?? (isDark ? mixHex(anchors.surface, anchors.text, 0.06) : mixHex(anchors.surface, '#ffffff', 0.65));
  const quiet = anchors.quiet ?? mixHex(anchors.surface, anchors.text, isDark ? 0.08 : 0.05);
  const hover = anchors.hover ?? mixHex(anchors.surface, anchors.text, isDark ? 0.12 : 0.08);
  const selected = anchors.selected ?? mixHex(anchors.surface, anchors.text, isDark ? 0.11 : 0.075);
  const codeBg = anchors.codeBg ?? mixHex(anchors.surface, anchors.sidebar, 0.55);
  const codeHeaderBg = mixHex(codeBg, anchors.text, isDark ? 0.06 : 0.04);

  const surface: AppearanceSurfacePalette = {
    surface: anchors.surface,
    sidebar: anchors.sidebar,
    inspector: anchors.inspector,
    raised,
    quiet,
    hover,
    selected,
    line: anchors.line,
    fieldLine: mixHex(anchors.line, anchors.text, isDark ? 0.14 : 0.12),
    fieldLineFocus: mixHex(anchors.line, anchors.text, isDark ? 0.32 : 0.3),
    text: anchors.text,
    textSecondary: mixHex(anchors.text, anchors.muted, 0.35),
    muted: anchors.muted,
    textDisabled: mixHex(anchors.muted, anchors.surface, 0.32),
    overlay: isDark ? 'rgba(0, 0, 0, 0.56)' : 'rgba(20, 20, 22, 0.24)',
    shadow: isDark ? 'rgba(0, 0, 0, 0.36)' : 'rgba(20, 20, 22, 0.06)',
    shadowSoft: isDark
      ? '0 1px 3px rgba(0, 0, 0, 0.3)'
      : '0 1px 3px rgba(20, 20, 22, 0.05), 0 1px 2px rgba(20, 20, 22, 0.03)',
    shadowFloat: isDark
      ? '0 6px 20px rgba(0, 0, 0, 0.44)'
      : '0 4px 16px rgba(20, 20, 22, 0.07), 0 1px 3px rgba(20, 20, 22, 0.04)',
    codeBg,
    codeHeaderBg,
    codeBorder: anchors.line,
    codeText: anchors.text,
  };

  const accent: AccentPalette = {
    accent: anchors.accent,
    accentOutline: mixHex(anchors.accent, anchors.action, 0.5),
    accentWash: hexToRgba(anchors.accent, isDark ? 0.18 : 0.12),
    action: anchors.action,
    actionHover: mixHex(anchors.action, isDark ? '#ffffff' : '#000000', 0.1),
    onAction: anchors.onAction,
    focus: anchors.accent,
    actionShadow: isDark ? '0 2px 8px rgba(0, 0, 0, 0.36)' : `0 2px 6px ${hexToRgba(anchors.action, 0.22)}`,
    swatch: anchors.action,
  };

  return { surface, accent };
}
