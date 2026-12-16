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

export interface ComposerMeasuredText {
  text: string;
  lines: number;
  maxLineWidth: number;
}

export interface ComposerHorizontalInsetsInput {
  hasLeadingButton: boolean;
  hasVoiceButton?: boolean;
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
  const marginLeft = input.hasLeadingButton ? COMPOSER_CONTROL_HEIGHT + COMPOSER_CONTROL_GAP : 4;
  const marginRight =
    (hasVoice ? COMPOSER_CONTROL_HEIGHT + COMPOSER_CONTROL_GAP : 0) + COMPOSER_CONTROL_HEIGHT + COMPOSER_CONTROL_GAP;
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
}): number {
  const safeCardWidth = Number.isFinite(input.cardWidth) && input.cardWidth > 0 ? input.cardWidth : 328;
  const innerWidth = Math.max(0, safeCardWidth - COMPOSER_INNER_PADDING_X * 2);
  const insets = resolveComposerHorizontalInsets({
    hasLeadingButton: input.hasLeadingButton,
    hasVoiceButton: input.hasVoiceButton,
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
  let lines = 1;
  let maxLineWidth = 0;

  if (measuredText && measuredText.text === draft) {
    lines = Math.max(1, measuredText.lines);
    maxLineWidth = Math.max(0, measuredText.maxLineWidth);
  } else {
    const paragraphs = draft.split('\n');
    const wrapWidth = Math.max(120, fullInputWidth ?? singleRowInputWidth);
    let estimatedLines = 0;
    for (const para of paragraphs) {
      const est = estimateComposerLineWidth(para, fontSize, fontScale);
      if (est > maxLineWidth) maxLineWidth = est;
      estimatedLines += Math.max(1, Math.ceil(est / wrapWidth));
    }
    lines = Math.max(1, estimatedLines);
  }

  const enterThreshold = Math.max(48, singleRowInputWidth - COMPOSER_STACKED_ENTER_MARGIN);
  const exitThreshold = Math.max(32, singleRowInputWidth - COMPOSER_STACKED_EXIT_MARGIN);
  const stacked =
    hasNewline || lines > 1 || (prevStacked ? maxLineWidth > exitThreshold : maxLineWidth > enterThreshold);

  const exceedsLineCap = lines > maxVisibleLines;
  const exceedsHeightCap = stacked && Number.isFinite(contentHeight) && contentHeight > maxInputHeight + 2;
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
  composerDockHeight: number;
  fallbackExtraHeight: number;
  closedBasePadding?: number;
}

/**
 * Computes conversation list bottom padding so an expanded multiline composer never covers
 * the bottom message or action bar when either resting or lifted above the software keyboard.
 */
export function resolveBottomComposerClearance(input: BottomComposerClearanceInput): number {
  const safeKeyboard = Math.max(0, Math.round(input.keyboardHeight || 0));
  const safeInset = Math.max(0, Math.round(input.bottomInset || 0));
  const safeExtra = Math.max(0, Math.round(input.fallbackExtraHeight || 0));
  const closedBase = input.closedBasePadding ?? 94;
  const staticFallback = (safeKeyboard > 0 ? 86 : Math.max(safeInset, 12) + closedBase) + safeExtra;

  const dockHeight = Math.round(input.composerDockHeight || 0);
  if (dockHeight <= 0) {
    return staticFallback;
  }

  const measuredClearance = dockHeight + (safeKeyboard > 0 ? 16 : Math.max(safeInset - 2, 12) + 18);
  return Math.max(staticFallback, measuredClearance);
}
