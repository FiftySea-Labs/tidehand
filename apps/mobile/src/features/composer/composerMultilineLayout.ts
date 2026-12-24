import {
  COMPOSER_CAPSULE_RADIUS,
  COMPOSER_CONTROL_HEIGHT,
  COMPOSER_MAX_VISIBLE_LINES,
  COMPOSER_STACKED_RADIUS,
  COMPOSER_TOOLBAR_ROW_GAP,
  resolveEffectiveComposerFontScale,
} from './composerInputMetrics';

export const COMPOSER_CONTROL_GAP = 8;
export const COMPOSER_INNER_PADDING_X = 10;
export const COMPOSER_INNER_PADDING_Y = 8;
export const COMPOSER_STACKED_INPUT_INSET_X = 4;

/**
 * Hysteresis margins (pt) relative to the single-row text slot width.
 * Entering stacked mode slightly before touching the right icon avoids visual cramping;
 * exiting only after shrinking past a wider margin eliminates boundary oscillation.
 */
export const COMPOSER_STACKED_ENTER_MARGIN = 10;
export const COMPOSER_STACKED_EXIT_MARGIN = 26;

/** Single-line capsule outer card height (34pt controls + 8pt top/bottom inner padding). */
export const COMPOSER_SINGLE_LINE_CARD_HEIGHT = COMPOSER_CONTROL_HEIGHT + COMPOSER_INNER_PADDING_Y * 2;

/**
 * Character-count delta threshold above which a draft change is treated as a bulk edit
 * (paste / mass delete / draft swap) rather than incremental typing, allowing immediate
 * heuristic estimation before native `onTextLayout` resolves on the next frame.
 */
export const COMPOSER_BULK_EDIT_DELTA = 8;

function countNewlines(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  return count;
}

export interface ComposerMeasuredText {
  text: string;
  lines: number;
  maxLineWidth: number;
}

export interface ComposerHorizontalInsetsInput {
  hasLeadingButton: boolean;
  hasVoiceButton?: boolean;
  extraTrailingWidth?: number;
  stacked: boolean;
}

export interface ComposerHorizontalInsets {
  marginLeft: number;
  marginRight: number;
  marginBottom: number;
}

export function resolveComposerHorizontalInsets(input: ComposerHorizontalInsetsInput): ComposerHorizontalInsets {
  if (input.stacked) {
    return {
      marginLeft: COMPOSER_STACKED_INPUT_INSET_X,
      marginRight: COMPOSER_STACKED_INPUT_INSET_X,
      marginBottom: COMPOSER_CONTROL_HEIGHT + COMPOSER_TOOLBAR_ROW_GAP,
    };
  }
  const hasVoice = input.hasVoiceButton !== false;
  const extraTrailing =
    typeof input.extraTrailingWidth === 'number' &&
    Number.isFinite(input.extraTrailingWidth) &&
    input.extraTrailingWidth > 0
      ? input.extraTrailingWidth
      : 0;
  const marginLeft = input.hasLeadingButton ? COMPOSER_CONTROL_HEIGHT + COMPOSER_CONTROL_GAP : 4;
  const marginRight =
    (hasVoice ? COMPOSER_CONTROL_HEIGHT + COMPOSER_CONTROL_GAP : 0) +
    extraTrailing +
    COMPOSER_CONTROL_HEIGHT +
    COMPOSER_CONTROL_GAP;
  return {
    marginLeft,
    marginRight,
    marginBottom: 0,
  };
}

export function resolveSingleRowInputWidth(input: {
  cardWidth: number;
  hasLeadingButton: boolean;
  hasVoiceButton?: boolean;
  extraTrailingWidth?: number;
}): number {
  const safeCardWidth = Number.isFinite(input.cardWidth) && input.cardWidth > 0 ? input.cardWidth : 328;
  const innerWidth = Math.max(0, safeCardWidth - COMPOSER_INNER_PADDING_X * 2);
  const insets = resolveComposerHorizontalInsets({
    hasLeadingButton: input.hasLeadingButton,
    hasVoiceButton: input.hasVoiceButton,
    extraTrailingWidth: input.extraTrailingWidth,
    stacked: false,
  });
  return Math.max(80, innerWidth - insets.marginLeft - insets.marginRight);
}

/**
 * Estimates single-line text width (pt) before native `onTextLayout` resolves (e.g. instant
 * paste, voice dictation burst, or initial draft hydration).
 */
export function estimateComposerLineWidth(line: string, fontSize: number, fontScale = 1): number {
  if (!line) return 0;
  const effectiveFontSize = fontSize * resolveEffectiveComposerFontScale(fontScale);
  let width = 0;
  for (const ch of line) {
    const code = ch.codePointAt(0) ?? 0;
    const isWide =
      (code >= 0x1100 && code <= 0x11ff) ||
      (code >= 0x2e80 && code <= 0xa4cf) ||
      (code >= 0xac00 && code <= 0xd7af) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe10 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      code >= 0x1f000;
    width += isWide ? effectiveFontSize : effectiveFontSize * 0.56;
  }
  return width;
}

export function resolveFullInputWidth(cardWidth: number): number {
  const safeCardWidth = Number.isFinite(cardWidth) && cardWidth > 0 ? cardWidth : 328;
  return Math.max(120, safeCardWidth - COMPOSER_INNER_PADDING_X * 2 - COMPOSER_STACKED_INPUT_INSET_X * 2 - 4);
}

export interface ComposerStackedLayoutInput {
  draft: string;
  prevStacked: boolean;
  singleRowInputWidth: number;
  fullInputWidth?: number;
  measuredText: ComposerMeasuredText | null;
  contentHeight: number;
  maxInputHeight: number;
  fontSize: number;
  fontScale?: number;
  maxVisibleLines?: number;
}

export interface ComposerStackedLayoutResult {
  stacked: boolean;
  scrollEnabled: boolean;
  cornerRadius: number;
  effectiveLines: number;
}

/**
 * Pure state machine deciding whether the mobile composer renders as a single-line capsule
 * or an expanded two-row full-width card, and whether internal `<TextInput>` scrolling is
 * enabled. Uses hysteresis on the full-width measurement text so typing near the wrap edge
 * never oscillates between single-line and stacked modes.
 */
export function resolveComposerStackedLayout(input: ComposerStackedLayoutInput): ComposerStackedLayoutResult {
  const {
    draft,
    prevStacked,
    singleRowInputWidth,
    fullInputWidth,
    measuredText,
    contentHeight,
    maxInputHeight,
    fontSize,
    fontScale = 1,
    maxVisibleLines = COMPOSER_MAX_VISIBLE_LINES,
  } = input;

  if (!draft) {
    return {
      stacked: false,
      scrollEnabled: false,
      cornerRadius: COMPOSER_CAPSULE_RADIUS,
      effectiveLines: 1,
    };
  }

  const hasNewline = draft.includes('\n');
  const enterThreshold = Math.max(48, singleRowInputWidth - COMPOSER_STACKED_ENTER_MARGIN);
  const exitThreshold = Math.max(32, singleRowInputWidth - COMPOSER_STACKED_EXIT_MARGIN);

  let lines = 1;
  let stacked: boolean;
  let hasExactNativeMeasurement = false;

  if (measuredText && measuredText.text === draft) {
    hasExactNativeMeasurement = true;
    lines = Math.max(1, measuredText.lines);
    const maxLineWidth = Math.max(0, measuredText.maxLineWidth);
    stacked = hasNewline || lines > 1 || (prevStacked ? maxLineWidth > exitThreshold : maxLineWidth > enterThreshold);
  } else {
    const draftNewlines = countNewlines(draft);
    const measuredNewlines = measuredText ? countNewlines(measuredText.text) : 0;
    const newlineCountChanged = measuredText !== null && draftNewlines !== measuredNewlines;
    const bulkEdit =
      measuredText !== null && Math.abs(draft.length - measuredText.text.length) > COMPOSER_BULK_EDIT_DELTA;

    if (measuredText !== null && !newlineCountChanged && !bulkEdit) {
      // Normal incremental typing between `onChangeText` and the next-frame native
      // `onTextLayout`: hold the previous native measurement to avoid heuristic/native bounce.
      lines = Math.max(1, measuredText.lines);
      stacked = hasNewline || prevStacked;
    } else {
      const paragraphs = draft.split('\n');
      const wrapWidth = Math.max(120, fullInputWidth ?? singleRowInputWidth);
      let estimatedLines = 0;
      let maxLineWidth = 0;
      for (const para of paragraphs) {
        const est = estimateComposerLineWidth(para, fontSize, fontScale);
        if (est > maxLineWidth) maxLineWidth = est;
        estimatedLines += Math.max(1, Math.ceil(est / wrapWidth));
      }
      if (measuredText !== null && draftNewlines > measuredNewlines && draft.length >= measuredText.text.length) {
        lines = Math.max(estimatedLines, measuredText.lines + (draftNewlines - measuredNewlines));
      } else {
        lines = Math.max(1, estimatedLines);
      }
      stacked = hasNewline || lines > 1 || (prevStacked ? maxLineWidth > exitThreshold : maxLineWidth > enterThreshold);
    }
  }

  const exceedsLineCap = lines > maxVisibleLines;
  const staleContentHeightSuppressed = hasExactNativeMeasurement && lines <= maxVisibleLines - 1;
  const exceedsHeightCap =
    !staleContentHeightSuppressed && stacked && Number.isFinite(contentHeight) && contentHeight > maxInputHeight + 2;
  const scrollEnabled = exceedsLineCap || exceedsHeightCap;

  return {
    stacked,
    scrollEnabled,
    cornerRadius: stacked ? COMPOSER_STACKED_RADIUS : COMPOSER_CAPSULE_RADIUS,
    effectiveLines: lines,
  };
}

export interface BottomComposerClearanceInput {
  keyboardHeight: number;
  bottomInset: number;
  /**
   * Measured height (pt) of the persistent composer card only (excluding transient overlays
   * such as `@`/`/` mention palettes or expandable delegation banners).
   */
  composerCardHeight: number;
  fallbackExtraHeight: number;
  closedBasePadding?: number;
}

/**
 * Computes conversation list bottom padding so an expanded multiline composer never covers
 * the bottom message or action bar when either resting or lifted above the software keyboard,
 * without jumping when transient `@`/`/` candidate palettes open above the composer.
 */
export function resolveBottomComposerClearance(input: BottomComposerClearanceInput): number {
  const safeKeyboard = Math.max(0, Math.round(input.keyboardHeight || 0));
  const safeInset = Math.max(0, Math.round(input.bottomInset || 0));
  const safeExtra = Math.max(0, Math.round(input.fallbackExtraHeight || 0));
  const closedBase = input.closedBasePadding ?? 94;
  const staticFallback = (safeKeyboard > 0 ? 86 : Math.max(safeInset, 12) + closedBase) + safeExtra;

  const cardHeight = Math.round(input.composerCardHeight || 0);
  const multilineExpansion = cardHeight > 0 ? Math.max(0, cardHeight - COMPOSER_SINGLE_LINE_CARD_HEIGHT) : 0;
  return staticFallback + multilineExpansion;
}
