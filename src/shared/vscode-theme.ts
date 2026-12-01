/**
 * Pure VSCode Color Theme (JSON / JSONC) converter to TideHand CustomThemeDocumentV1.
 * Supports comments (`//`, `/* ... *\/`), trailing commas, 3/4/6/8-digit hex colors with
 * alpha compositing over base surfaces, and automatic light/dark polarity detection.
 */

import { contrastRatio, parseHexColor, relativeLuminance } from './appearance';
import {
  type CustomThemeDocumentV1,
  type CustomThemeVariantAnchors,
  mixRgb,
  toHex,
} from './custom-theme';

/**
 * Strips `//` line comments, `/* ... *\/` block comments, and trailing commas from JSONC text
 * while preserving string literals verbatim.
 */
export function stripJsoncComments(input: string): string {
  let out = '';
  let inString = false;
  let escape = false;
  let i = 0;

  while (i < input.length) {
    const ch = input[i]!;
    const next = input[i + 1];

    if (inString) {
      out += ch;
      if (escape) {
        escape = false;
      } else if (ch === '\\') {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      i++;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i++;
      continue;
    }

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < input.length && input[i] !== '\n') i++;
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i < input.length && !(input[i] === '*' && input[i + 1] === '/')) i++;
      i += 2;
      continue;
    }

    out += ch;
    i++;
  }

  // Strip trailing commas before `}` or `]` outside strings.
  return out.replace(/,\s*([}\]])/g, '$1');
}

function parseFlexibleHex(raw: unknown, backdropHex: string): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim();
  if (!cleaned.startsWith('#')) return null;
  const hex = cleaned.slice(1);
  if (!/^[0-9a-fA-F]+$/.test(hex)) return null;

  let r: number;
  let g: number;
  let b: number;
  let alpha = 1;

  if (hex.length === 3 || hex.length === 4) {
    r = Number.parseInt(hex[0]! + hex[0]!, 16);
    g = Number.parseInt(hex[1]! + hex[1]!, 16);
    b = Number.parseInt(hex[2]! + hex[2]!, 16);
    if (hex.length === 4) alpha = Number.parseInt(hex[3]! + hex[3]!, 16) / 255;
  } else if (hex.length === 6 || hex.length === 8) {
    r = Number.parseInt(hex.slice(0, 2), 16);
    g = Number.parseInt(hex.slice(2, 4), 16);
    b = Number.parseInt(hex.slice(4, 6), 16);
    if (hex.length === 8) alpha = Number.parseInt(hex.slice(6, 8), 16) / 255;
  } else {
    return null;
  }

  if (alpha >= 0.995) {
    return toHex({ r, g, b });
  }
  const base = parseHexColor(backdropHex) ?? { r: 24, g: 24, b: 24 };
  return toHex({
    r: Math.round(r * alpha + base.r * (1 - alpha)),
    g: Math.round(g * alpha + base.g * (1 - alpha)),
    b: Math.round(b * alpha + base.b * (1 - alpha)),
  });
}

function pickColor(
  colors: Record<string, unknown>,
  keys: readonly string[],
  backdropHex: string,
  fallback: string,
): string {
  for (const key of keys) {
    const resolved = parseFlexibleHex(colors[key], backdropHex);
    if (resolved) return resolved;
  }
  return fallback;
}

function slugifyThemeName(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 44);
  return slug && /^[a-z0-9]/.test(slug) ? slug : 'vscode-theme';
}

export function isVsCodeThemeObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  if (rec.schemaVersion === 1 && rec.variants && typeof rec.variants === 'object') {
    return false;
  }
  return Boolean(rec.colors && typeof rec.colors === 'object' && !Array.isArray(rec.colors));
}

export type VsCodeThemeConvertResult =
  | { ok: true; document: CustomThemeDocumentV1; polarity: 'light' | 'dark' }
  | { ok: false; message: string };

/**
 * Converts a VSCode Color Theme JSON/JSONC file into a TideHand CustomThemeDocumentV1.
 * The resulting document is then validated and WCAG-calibrated by `custom-theme.ts`.
 */
export function convertVsCodeThemeJson(
  rawText: string,
  fallbackName = 'VSCode Theme',
): VsCodeThemeConvertResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsoncComments(rawText));
  } catch {
    return { ok: false, message: 'Invalid JSON/JSONC syntax in VSCode theme.' };
  }
  if (!isVsCodeThemeObject(parsed)) {
    return { ok: false, message: 'Not a VSCode color theme (missing colors dictionary).' };
  }

  const colors = parsed.colors as Record<string, unknown>;
  const rawName = typeof parsed.name === 'string' && parsed.name.trim()
    ? parsed.name.trim().slice(0, 64)
    : fallbackName;

  const declaredType = typeof parsed.type === 'string' ? parsed.type.trim().toLowerCase() : '';
  const probeSurface = parseFlexibleHex(colors['editor.background'], '#1e1e1e');
  let polarity: 'light' | 'dark';
  if (declaredType === 'light' || declaredType === 'hc-light') {
    polarity = 'light';
  } else if (declaredType === 'dark' || declaredType === 'hc-black' || declaredType === 'hc') {
    polarity = 'dark';
  } else if (probeSurface) {
    const rgb = parseHexColor(probeSurface)!;
    polarity = relativeLuminance(rgb) >= 0.35 ? 'light' : 'dark';
  } else {
    polarity = 'dark';
  }

  const defaults = polarity === 'light'
    ? {
        surface: '#ffffff',
        sidebar: '#f5f3f0',
        inspector: '#faf9f7',
        text: '#181818',
        muted: '#666666',
        line: '#e4e2de',
        accent: '#d9573f',
        onAction: '#ffffff',
      }
    : {
        surface: '#1c1b1a',
        sidebar: '#171615',
        inspector: '#21201e',
        text: '#f2f0ec',
        muted: '#9b9690',
        line: '#33312e',
        accent: '#e35a42',
        onAction: '#ffffff',
      };

  const surface = pickColor(colors, ['editor.background'], defaults.surface, defaults.surface);
  const sidebar = pickColor(
    colors,
    ['sideBar.background', 'activityBar.background', 'titleBar.activeBackground'],
    surface,
    defaults.sidebar,
  );
  const inspector = pickColor(
    colors,
    ['panel.background', 'editorGroupHeader.tabsBackground', 'sideBar.background'],
    surface,
    defaults.inspector,
  );
  const text = pickColor(
    colors,
    ['editor.foreground', 'foreground'],
    surface,
    defaults.text,
  );
  const muted = pickColor(
    colors,
    ['descriptionForeground', 'editorLineNumber.foreground', 'tab.inactiveForeground'],
    surface,
    defaults.muted,
  );
  const line = pickColor(
    colors,
    ['panel.border', 'sideBar.border', 'editorGroup.border', 'input.border'],
    surface,
    defaults.line,
  );
  const accent = pickColor(
    colors,
    ['button.background', 'focusBorder', 'textLink.foreground', 'activityBarBadge.background'],
    surface,
    defaults.accent,
  );
  const action = pickColor(
    colors,
    ['button.background', 'activityBarBadge.background', 'focusBorder'],
    surface,
    accent,
  );

  let onAction = pickColor(
    colors,
    ['button.foreground', 'activityBarBadge.foreground'],
    action,
    defaults.onAction,
  );
  // Ensure button foreground has readable contrast against action background.
  if (contrastRatio(action, onAction) < 4.5) {
    const whiteRatio = contrastRatio(action, '#ffffff');
    const blackRatio = contrastRatio(action, '#111111');
    onAction = whiteRatio >= blackRatio ? '#ffffff' : '#111111';
  }

  const surfaceRgb = parseHexColor(surface)!;
  const textRgb = parseHexColor(text)!;
  const quiet = pickColor(
    colors,
    ['input.background', 'editorWidget.background', 'list.hoverBackground'],
    surface,
    toHex(mixRgb(surfaceRgb, textRgb, polarity === 'light' ? 0.05 : 0.07)),
  );
  const hover = pickColor(
    colors,
    ['list.hoverBackground', 'toolbar.hoverBackground'],
    surface,
    toHex(mixRgb(surfaceRgb, textRgb, polarity === 'light' ? 0.07 : 0.1)),
  );
  const selected = pickColor(
    colors,
    ['list.activeSelectionBackground', 'list.inactiveSelectionBackground'],
    surface,
    toHex(mixRgb(surfaceRgb, parseHexColor(accent) ?? textRgb, 0.16)),
  );
  const codeBg = pickColor(
    colors,
    ['terminal.background', 'editorWidget.background', 'editor.background'],
    surface,
    quiet,
  );

  const variant: CustomThemeVariantAnchors = {
    surface,
    sidebar,
    inspector,
    text,
    muted,
    line,
    accent,
    action,
    onAction,
    codeBg,
    quiet,
    hover,
    selected,
  };

  const document: CustomThemeDocumentV1 = {
    schemaVersion: 1,
    id: slugifyThemeName(rawName),
    name: rawName,
    author: typeof parsed.author === 'string' ? parsed.author.slice(0, 64) : 'Imported from VSCode',
    variants: polarity === 'light' ? { light: variant } : { dark: variant },
  };

  return { ok: true, document, polarity };
}
