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
 * Integer-dp list item typography aligned with Mobile body paragraphs and Desktop `--text-chat`,
 * avoiding `.5dp` ceil-rounding drift across Android display densities.
 */
export function resolveListItemTypography(baseFontSize: number): ListItemTypography {
  const fontSize = Math.round(baseFontSize) + 1;
  return {
    fontSize,
    lineHeight: Math.max(24, fontSize + 9),
  };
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
