export type InlineTextFontWeight = '400' | '500' | '600' | '700';

export interface InlineMarkdownTextLayoutInput {
  platform: string;
  fontSize: number;
  lineHeight: number;
  fontWeight?: InlineTextFontWeight;
  tabularNums?: boolean;
}

export interface InlineMarkdownTextLayout {
  textBreakStrategy?: 'simple';
  inlineCodeFontSize: number;
  style: {
    fontSize: number;
    lineHeight: number;
    fontWeight: InlineTextFontWeight;
    fontVariant?: ['tabular-nums'];
    includeFontPadding?: false;
  };
}

export interface ListItemTypography {
  fontSize: number;
  lineHeight: number;
}

/**
 * Resolves platform-safe React Native `<Text>` layout props for rich inline Markdown.
 *
 * On Android (RN Fabric), `TextLayoutManager.updateTextPaint()` resets `TextPaint`
 * without `SUBPIXEL_TEXT_FLAG` and only attaches `CustomStyleSpan` (which re-enables
 * `isSubpixelText = true`) when `fontFamily`, `fontWeight`, or `fontStyle` is explicit.
 * Passing an explicit `fontWeight` (default `'400'`), using `textBreakStrategy: 'simple'`,
 * and disabling `includeFontPadding` aligns Yoga `StaticLayout` measurement with
 * `ReactTextView` drawing so CJK + inline-code lines never reserve a ghost extra line.
 */
export function resolveInlineMarkdownTextLayout(input: InlineMarkdownTextLayoutInput): InlineMarkdownTextLayout {
  const isAndroid = input.platform === 'android';
  const fontSize = input.fontSize;
  const inlineCodeFontSize = Math.max(12, Math.floor(fontSize - 1.5));

  return {
    ...(isAndroid ? { textBreakStrategy: 'simple' as const } : {}),
    inlineCodeFontSize,
    style: {
      fontSize,
      lineHeight: input.lineHeight,
      fontWeight: input.fontWeight ?? '400',
      ...(input.tabularNums ? { fontVariant: ['tabular-nums' as const] } : {}),
      ...(isAndroid ? { includeFontPadding: false as const } : {}),
    },
  };
}

/**
 * Extra top spacing applied to non-first Markdown headings (`root.gap` 10pt + 6pt = 16pt)
 * so section headings visually group with the content below them across both RN `<Text>`
 * and native iOS `UITextView` inline runs.
 */
export const MOBILE_HEADING_TOP_MARGIN = 6;

/**
 * Integer-dp body prose & list item typography aligned across all 4 Mobile font-size presets
 * (`small`: 14/24, `default`: 15/25, `large`: 16/26, `xlarge`: 17/27) and Desktop `--text-chat`,
 * giving CJK + Latin prose comfortable breathing room while avoiding `.5dp` ceil-rounding drift
 * across Android display densities.
 */
export function resolveBodyTextTypography(baseFontSize: number): ListItemTypography {
  const fontSize = Math.round(baseFontSize) + 1;
  return {
    fontSize,
    lineHeight: Math.max(24, fontSize + 10),
  };
}

/**
 * Alias retained for list-item callers sharing the unified body prose typography scale.
 */
export function resolveListItemTypography(baseFontSize: number): ListItemTypography {
  return resolveBodyTextTypography(baseFontSize);
}

/**
 * Aligns bullet and ordered-index markers with the first line of list item prose.
 */
export function resolveListMarkerTextLayout(
  platform: string,
  lineHeight: number,
): { lineHeight: number; includeFontPadding?: false } {
  return platform === 'android' ? { lineHeight, includeFontPadding: false } : { lineHeight };
}

/**
 * Resolves typography props for inline link chip labels rendered inside a nested `<View>`,
 * which creates an independent Fabric `ParagraphShadowNode` that does not inherit outer
 * Android `includeFontPadding` settings.
 */
export function resolveInlineChipTextLayout(
  platform: string,
  inlineCodeFontSize: number,
): { fontSize: number; lineHeight: number; includeFontPadding?: false } {
  const lineHeight = Math.max(16, inlineCodeFontSize + 3);
  return platform === 'android'
    ? { fontSize: inlineCodeFontSize, lineHeight, includeFontPadding: false }
    : { fontSize: inlineCodeFontSize, lineHeight };
}
