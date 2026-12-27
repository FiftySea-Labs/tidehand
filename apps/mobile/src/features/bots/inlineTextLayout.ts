export type InlineTextFontWeight = '400' | '500' | '600' | '700';
export type MobileProseDensity = 'compact' | 'standard' | 'spacious';

export interface MobileProseRhythm {
  blockGap: number;
  listGap: number;
  headingTopMajor: number;
  headingTopMinor: number;
  headingBottomPull: number;
  cardTopGap: number;
}

export const MOBILE_LIST_INDENT = {
  unordered: 15,
  ordered: 20,
  orderedWide: 26,
  orderedExtraWide: 32,
  task: 24,
  nestedStep: 12,
} as const;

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

export interface InlineChipTextLayout {
  fontSize: number;
  lineHeight: number;
  includeFontPadding?: false;
}

export interface InlineChipMetrics {
  textLayout: InlineChipTextLayout;
  boxHeight: number;
  translateY: number;
}

export interface InlineMentionMetrics {
  textLayout: InlineChipTextLayout;
  avatarSize: number;
  iconSize: number;
  iconBoxSize: number;
  boxHeight: number;
  translateY: number;
}

export interface InlineLinkIconMetrics {
  iconSize: number;
  boxSize: number;
  width: number;
  translateY: number;
}

export const INLINE_CHIP_PADDING_VERTICAL = 1.5;
const INLINE_CHIP_HAIRLINE_BORDER_SUM = 0.67;

function roundHalf(value: number): number {
  return Math.round(value * 2) / 2;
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
  const inlineCodeFontSize = Math.max(12, Math.round(fontSize * 0.84));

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
 * Resolves density-aware vertical prose rhythm for Mobile Markdown blocks so paragraphs,
 * list items, headings, and follow-up cards form a distinct 4-step breathing hierarchy.
 */
export function resolveMobileProseRhythm(density: MobileProseDensity = 'standard'): MobileProseRhythm {
  if (density === 'compact') {
    return {
      blockGap: 10,
      listGap: 5,
      headingTopMajor: 8,
      headingTopMinor: 6,
      headingBottomPull: -3,
      cardTopGap: 12,
    };
  }
  if (density === 'spacious') {
    return {
      blockGap: 16,
      listGap: 8,
      headingTopMajor: 12,
      headingTopMinor: 10,
      headingBottomPull: -6,
      cardTopGap: 18,
    };
  }
  return {
    blockGap: 13,
    listGap: 6,
    headingTopMajor: 10,
    headingTopMinor: 8,
    headingBottomPull: -5,
    cardTopGap: 16,
  };
}

/**
 * Inserts display-only zero-width break opportunities (`\u200B`) after path/flag
 * separators inside long inline code tokens (>= 16 chars) so narrow mobile lines wrap
 * cleanly without leaving large ragged whitespace gaps on preceding lines.
 * Stripped on copy by `stripInvisibleTextArtifacts` and native selection sanitizers.
 */
export function insertSoftBreakHintsForLongCode(raw: string): string {
  if (raw.length < 16 || !/[/\\\-_.=]/.test(raw)) {
    return raw;
  }
  return raw.replace(/([/\\=]|(?<=[A-Za-z0-9])-(?=[A-Za-z0-9]))/g, '$1\u200B');
}

/**
 * Extra top spacing applied to non-first Markdown headings in default `standard` density
 * so section headings visually group with the content below them across both RN `<Text>`
 * and native iOS `UITextView` inline runs.
 */
export const MOBILE_HEADING_TOP_MARGIN = 8;

/**
 * Integer-dp body prose & list item typography calibrated across all 4 Mobile font-size
 * presets (`small`: 14/23, `default`: 15/25, `large`: 16/26, `xlarge`: 17/27 at standard
 * density) so larger font presets tighten their leading ratio slightly for narrow screens
 * while avoiding `.5dp` ceil-rounding drift across Android display densities.
 */
export function resolveBodyTextTypography(
  baseFontSize: number,
  density: MobileProseDensity = 'standard',
): ListItemTypography {
  const fontSize = Math.round(baseFontSize) + 1;
  const baseLineHeight = fontSize <= 14 ? 23 : fontSize === 15 ? 25 : fontSize === 16 ? 26 : 27;
  const densityDelta = density === 'compact' ? -1 : density === 'spacious' ? 1 : 0;
  return {
    fontSize,
    lineHeight: Math.max(fontSize + 8, baseLineHeight + densityDelta),
  };
}

/**
 * Alias retained for list-item callers sharing the unified body prose typography scale.
 */
export function resolveListItemTypography(
  baseFontSize: number,
  density: MobileProseDensity = 'standard',
): ListItemTypography {
  return resolveBodyTextTypography(baseFontSize, density);
}

/**
 * Scalable user-bubble typography matching body prose rhythm so multi-line `@` mention pills
 * inside user prompts never collide vertically at `default`, `large`, or `xlarge` presets.
 */
export function resolveUserBubbleTypography(baseFontSize: number): ListItemTypography {
  return resolveBodyTextTypography(baseFontSize);
}

/**
 * Scalable blockquote typography so quotes and embedded file/link chips keep comfortable
 * leading across all 4 font-size presets.
 */
export function resolveBlockquoteTypography(baseFontSize: number): ListItemTypography {
  const fontSize = Math.round(baseFontSize);
  return {
    fontSize,
    lineHeight: Math.max(22, fontSize + 8),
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

/**
 * Centers a GFM task-list checkbox vertically against the first line of list prose.
 */
export function resolveTaskCheckboxTopMargin(lineHeight: number, boxSize = 15): number {
  return Math.max(3, Math.round((lineHeight - boxSize) / 2));
}

/**
 * Resolves typography props for inline link chip labels rendered inside a nested `<View>`,
 * which creates an independent Fabric `ParagraphShadowNode` that does not inherit outer
 * Android `includeFontPadding` settings.
 */
export function resolveInlineChipTextLayout(platform: string, inlineCodeFontSize: number): InlineChipTextLayout {
  const lineHeight = Math.max(16, inlineCodeFontSize + 3);
  return platform === 'android'
    ? { fontSize: inlineCodeFontSize, lineHeight, includeFontPadding: false }
    : { fontSize: inlineCodeFontSize, lineHeight };
}

/**
 * Computes the downward `translateY` needed to visually center an inline `<View>` attachment
 * inside a React Native `<Text>` line across iOS and Android Fabric renderers.
 *
 * - Both `RCTTextLayoutManager` (iOS) and `TextLayoutManager` (Android) anchor an inline
 *   attachment's bottom edge to the line baseline (`y = baseline - boxHeight`).
 * - On Android, `CustomLineHeightSpan` distributes half-leading without an attribute baseline
 *   shift, so centering against CJK/Latin visual ink center (`~0.36 * fontSize` above baseline)
 *   requires `boxHeight / 2 - 0.36 * fontSize`.
 * - On iOS Fabric, `RCTApplyBaselineOffset` shifts glyphs upward via `NSBaselineOffsetAttributeName`
 *   while interacting with `NSLayoutManager` attachment placement, adding a line-height-dependent
 *   upward bias calibrated empirically across body, heading, table, and icon sizes.
 */
export function resolveInlineAttachmentTranslateY(input: {
  platform: string;
  fontSize: number;
  lineHeight: number;
  boxHeight: number;
  /** True when the `<Text>` contains only inline chip/attachment view(s) with no sibling text runs. */
  standalone?: boolean;
}): number {
  if (input.standalone) return 0;
  const fontSize = Math.max(10, Number.isFinite(input.fontSize) ? input.fontSize : 15);
  const lineHeight = Math.max(fontSize, Number.isFinite(input.lineHeight) ? input.lineHeight : fontSize + 10);
  const boxHeight = Math.max(0, Number.isFinite(input.boxHeight) ? input.boxHeight : 0);
  if (input.platform === 'ios') {
    // Compact inline attachments (<= font ascender, e.g. link favicons and streaming dots)
    // do not expand the NSLayoutManager line ascender, so centering against CJK/Latin ink
    // center uses direct baseline-to-center math instead of the tall-pill ascender bias.
    const fontAscender = fontSize * 0.95;
    if (boxHeight <= fontAscender) {
      return roundHalf(boxHeight / 2 - 0.36 * fontSize + 0.4);
    }
    const clampedLineHeight = Math.max(lineHeight, fontSize + 8);
    return roundHalf(boxHeight / 2 - 0.1 * fontSize - 0.2 * clampedLineHeight + 3.25);
  }
  return roundHalf(boxHeight / 2 - 0.36 * fontSize);
}

/**
 * Resolves label metrics, outer pill height, and vertical alignment offset for inline
 * file, GitHub, flow, and PDF citation chips rendered inside `<Text>`.
 */
export function resolveInlineChipMetrics(input: {
  platform: string;
  fontSize: number;
  lineHeight: number;
  inlineCodeFontSize?: number;
  standalone?: boolean;
}): InlineChipMetrics {
  const chipFontSize = input.inlineCodeFontSize ?? Math.max(12, Math.floor(input.fontSize - 1.5));
  const textLayout = resolveInlineChipTextLayout(input.platform, chipFontSize);
  const boxHeight = textLayout.lineHeight + INLINE_CHIP_PADDING_VERTICAL * 2 + INLINE_CHIP_HAIRLINE_BORDER_SUM;
  const translateY = resolveInlineAttachmentTranslateY({
    platform: input.platform,
    fontSize: input.fontSize,
    lineHeight: input.lineHeight,
    boxHeight,
    standalone: input.standalone,
  });
  return { textLayout, boxHeight, translateY };
}

/**
 * Resolves label metrics, avatar/icon sizes, pill height, and vertical alignment offset
 * for structured `@` mention pills rendered inside user bubbles or assistant prose.
 */
export function resolveInlineMentionMetrics(input: {
  platform: string;
  fontSize: number;
  lineHeight: number;
  standalone?: boolean;
}): InlineMentionMetrics {
  const chipFontSize = Math.max(12, Math.round(input.fontSize - 1));
  const textLayout = resolveInlineChipTextLayout(input.platform, chipFontSize);
  const avatarSize = Math.max(14, Math.min(18, chipFontSize));
  const iconSize = Math.max(11.5, Math.min(14, chipFontSize - 2));
  const iconBoxSize = Math.max(13, Math.min(16, chipFontSize - 0.5));
  const contentHeight = Math.max(textLayout.lineHeight, avatarSize, iconBoxSize);
  const boxHeight = contentHeight + INLINE_CHIP_PADDING_VERTICAL * 2 + INLINE_CHIP_HAIRLINE_BORDER_SUM;
  const translateY = resolveInlineAttachmentTranslateY({
    platform: input.platform,
    fontSize: input.fontSize,
    lineHeight: input.lineHeight,
    boxHeight,
    standalone: input.standalone,
  });
  return { textLayout, avatarSize, iconSize, iconBoxSize, boxHeight, translateY };
}

/**
 * Resolves favicon/globe slot size and vertical alignment offset for inline web prose links.
 */
export function resolveInlineLinkIconMetrics(input: {
  platform: string;
  fontSize: number;
  lineHeight: number;
}): InlineLinkIconMetrics {
  const iconSize = Math.max(11, Math.min(14, roundHalf(input.fontSize - 3)));
  const boxSize = iconSize + 1;
  const translateY = resolveInlineAttachmentTranslateY({
    platform: input.platform,
    fontSize: input.fontSize,
    lineHeight: input.lineHeight,
    boxHeight: boxSize,
  });
  return {
    iconSize,
    boxSize,
    width: boxSize + 3,
    translateY,
  };
}

/**
 * Resolves subtle, legible inline-code fill across light and dark mobile themes so inline
 * code stays clearly readable on warm-stone canvases and matches native `UITextView` runs.
 */
export function resolveInlineCodeBackground(theme: {
  scheme: 'light' | 'dark';
  colors: { quiet: string; selected: string; inlineCodeBg?: string };
}): string {
  if (theme.colors.inlineCodeBg) return theme.colors.inlineCodeBg;
  return theme.scheme === 'light' ? theme.colors.selected : theme.colors.quiet;
}

/**
 * Resolves calm L2 surface and border colors for inline file/link chips across light and dark modes.
 */
export function resolveInlineChipSurface(theme: {
  scheme: 'light' | 'dark';
  colors: { surfaceL2: string; raised: string; border: string; fieldBorder: string };
}): { backgroundColor: string; borderColor: string } {
  return theme.scheme === 'dark'
    ? { backgroundColor: theme.colors.raised, borderColor: theme.colors.fieldBorder }
    : { backgroundColor: theme.colors.surfaceL2, borderColor: theme.colors.border };
}
