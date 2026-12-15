import type { ITheme } from '@xterm/xterm';

export interface XtermTokenSnapshot {
  isDark: boolean;
  surface: string;
  text: string;
  muted: string;
  accent: string;
  selection: string;
  danger: string;
  success: string;
  warning: string;
  info: string;
  fontMono: string;
}

function readVar(style: CSSStyleDeclaration, name: string, fallback: string): string {
  const val = style.getPropertyValue(name).trim();
  return val || fallback;
}

/**
 * Reads TideHand's active CSS custom properties from `document.documentElement`
 * so `@xterm/xterm` stays synchronized across Light, Dark, and custom themes.
 */
export function readXtermTokenSnapshot(root: HTMLElement): XtermTokenSnapshot {
  const style = window.getComputedStyle(root);
  const dataTheme = root.dataset.theme;
  const isDark =
    dataTheme === 'dark' ||
    (dataTheme !== 'light' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-color-scheme: dark)').matches);

  return {
    isDark,
    surface: readVar(style, '--surface', isDark ? 'rgb(28, 27, 26)' : 'rgb(245, 243, 240)'),
    text: readVar(style, '--text', isDark ? 'rgb(245, 243, 240)' : 'rgb(24, 24, 24)'),
    muted: readVar(style, '--muted', isDark ? 'rgb(163, 160, 154)' : 'rgb(106, 106, 106)'),
    accent: readVar(style, '--accent', 'rgb(227, 90, 66)'),
    selection: readVar(style, '--accent-wash', isDark ? 'rgba(227, 90, 66, 0.25)' : 'rgba(227, 90, 66, 0.16)'),
    danger: readVar(style, '--status-danger', 'rgb(217, 68, 54)'),
    success: readVar(style, '--status-success', 'rgb(47, 133, 90)'),
    warning: readVar(style, '--status-warning', 'rgb(217, 119, 6)'),
    info: readVar(style, '--status-info', 'rgb(37, 99, 235)'),
    fontMono: readVar(style, '--font-mono', 'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace'),
  };
}

/**
 * Maps TideHand semantic design tokens into an `@xterm/xterm` `ITheme` with
 * transparent background (`allowTransparency: true`) and legible ANSI palette.
 */
export function buildXtermTheme(tokens: XtermTokenSnapshot): ITheme {
  const { isDark, text, muted, accent, selection, danger, success, warning, info } = tokens;
  return {
    background: 'transparent',
    foreground: text,
    cursor: accent,
    cursorAccent: tokens.surface,
    selectionBackground: selection,
    black: isDark ? '#2a2927' : '#242321',
    red: danger,
    green: success,
    yellow: warning,
    blue: info,
    magenta: isDark ? '#c084fc' : '#9333ea',
    cyan: isDark ? '#2dd4bf' : '#0f766e',
    white: isDark ? '#e7e5e0' : '#f5f3f0',
    brightBlack: muted,
    brightRed: danger,
    brightGreen: success,
    brightYellow: warning,
    brightBlue: info,
    brightMagenta: isDark ? '#d8b4fe' : '#a855f7',
    brightCyan: isDark ? '#5eead4' : '#0d9488',
    brightWhite: text,
  };
}

function parseCssColorToRgb(raw: string): [number, number, number] | null {
  const trimmed = raw.trim();
  const hex6 = /^#([0-9a-f]{6})$/i.exec(trimmed);
  if (hex6) {
    const n = Number.parseInt(hex6[1]!, 16);
    return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
  }
  const hex3 = /^#([0-9a-f]{3})$/i.exec(trimmed);
  if (hex3) {
    const s = hex3[1]!;
    return [Number.parseInt(s[0]! + s[0]!, 16), Number.parseInt(s[1]! + s[1]!, 16), Number.parseInt(s[2]! + s[2]!, 16)];
  }
  const rgb = /^rgba?\(\s*(\d+(?:\.\d+)?)\s*[,\s]\s*(\d+(?:\.\d+)?)\s*[,\s]\s*(\d+(?:\.\d+)?)/i.exec(trimmed);
  if (rgb) {
    return [
      Math.max(0, Math.min(255, Math.round(Number(rgb[1])))),
      Math.max(0, Math.min(255, Math.round(Number(rgb[2])))),
      Math.max(0, Math.min(255, Math.round(Number(rgb[3])))),
    ];
  }
  return null;
}

/**
 * Formats an OSC 11 background color reply (`\x1b]11;rgb:rrrr/gggg/bbbb\x1b\\`)
 * for interactive CLI apps (Vim, Claude CLI, Ink) that probe dark/light background.
 */
export function formatOsc11BackgroundResponse(cssColor: string): string | null {
  const rgb = parseCssColorToRgb(cssColor);
  if (!rgb) return null;
  const toHex16 = (c: number) => ((c << 8) | c).toString(16).padStart(4, '0');
  return `\x1b]11;rgb:${toHex16(rgb[0])}/${toHex16(rgb[1])}/${toHex16(rgb[2])}\x1b\\`;
}

export function chunkPasteText(text: string, chunkSize = 1024): string[] {
  if (!text) return [];
  if (text.length <= chunkSize) return [text];
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += chunkSize) {
    chunks.push(text.slice(i, i + chunkSize));
  }
  return chunks;
}
