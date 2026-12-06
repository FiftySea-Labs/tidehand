/**
 * Pure color-space math and base surface/accent palette interfaces shared between
 * built-in appearance presets and custom theme derivation.
 */

export type ColorScheme = 'light' | 'dark';

export interface AppearanceSurfacePalette {
  surface: string;
  sidebar: string;
  inspector: string;
  raised: string;
  quiet: string;
  hover: string;
  selected: string;
  line: string;
  fieldLine: string;
  fieldLineFocus: string;
  text: string;
  textSecondary: string;
  muted: string;
  textDisabled: string;
  overlay: string;
  shadow: string;
  shadowSoft: string;
  shadowFloat: string;
  codeBg: string;
  codeHeaderBg: string;
  codeBorder: string;
  codeText: string;
}

export interface AccentPalette {
  accent: string;
  accentOutline: string;
  accentWash: string;
  action: string;
  actionHover: string;
  onAction: string;
  focus: string;
  actionShadow: string;
  swatch: string;
}

export interface Rgb {
  r: number;
  g: number;
  b: number;
}

export function parseHexColor(raw: string): Rgb | null {
  const match = /^#([0-9a-fA-F]{6})(?:[0-9a-fA-F]{2})?$/.exec(raw.trim());
  if (!match) return null;
  const value = Number.parseInt(match[1], 16);
  return { r: (value >> 16) & 255, g: (value >> 8) & 255, b: value & 255 };
}

export function relativeLuminance(rgb: Rgb): number {
  const channel = (value: number): number => {
    const normalized = Math.min(255, Math.max(0, value)) / 255;
    return normalized <= 0.03928 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(rgb.r) + 0.7152 * channel(rgb.g) + 0.0722 * channel(rgb.b);
}

export function contrastRatio(foregroundHex: string, backgroundHex: string): number {
  const fg = parseHexColor(foregroundHex);
  const bg = parseHexColor(backgroundHex);
  if (!fg || !bg) return 0;
  const lumA = relativeLuminance(fg);
  const lumB = relativeLuminance(bg);
  const lighter = Math.max(lumA, lumB);
  const darker = Math.min(lumA, lumB);
  return (lighter + 0.05) / (darker + 0.05);
}
