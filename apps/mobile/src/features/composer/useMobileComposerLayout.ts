import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Platform,
  type LayoutChangeEvent,
  type NativeSyntheticEvent,
  type TextInputContentSizeChangeEventData,
  type TextLayoutEventData,
} from 'react-native';
import { useReliableWindowDimensions } from '../../components/ResponsiveLayout';
import {
  COMPOSER_MAX_FONT_SCALE,
  resolveComposerInputMetrics,
  resolveEffectiveMaxVisibleLines,
  type ComposerInputMetrics,
} from './composerInputMetrics';
import {
  COMPOSER_BULK_EDIT_DELTA,
  COMPOSER_INNER_PADDING_X,
  COMPOSER_STACKED_INPUT_INSET_X,
  resolveComposerHorizontalInsets,
  resolveComposerStackedLayout,
  resolveFullInputWidth,
  resolveSingleRowInputWidth,
  type ComposerHorizontalInsets,
  type ComposerMeasuredText,
} from './composerMultilineLayout';

export interface UseMobileComposerLayoutParams {
  draft: string;
  baseFontSize: number;
  hasLeadingButton: boolean;
  hasVoiceButton?: boolean;
  extraTrailingWidth?: number;
  maxWidth?: number;
  composerFocused?: boolean;
  onCardHeightChange?: (height: number) => void;
}

export interface MobileComposerLayoutState {
  stacked: boolean;
  scrollEnabled: boolean;
  cornerRadius: number;
  glassInteractive: boolean;
  metrics: ComposerInputMetrics;
  inputInsets: ComposerHorizontalInsets;
  maxFontSizeMultiplier: number;
  measureText: string;
  measureHorizontalInset: number;
  onCardLayout: (event: LayoutChangeEvent) => void;
  onMeasureTextLayout: (event: NativeSyntheticEvent<TextLayoutEventData>) => void;
  onInputContentSizeChange: (event: NativeSyntheticEvent<TextInputContentSizeChangeEventData>) => void;
}

/**
 * Coordinates single-line capsule ↔ full-width two-row stacked card layout, font-scale-safe
 * metrics, and overflow-gated internal scrolling for Mobile 1:1 BOT and Group Chat composers.
 */
export function useMobileComposerLayout(params: UseMobileComposerLayoutParams): MobileComposerLayoutState {
  const {
    draft,
    baseFontSize,
    hasLeadingButton,
    hasVoiceButton = true,
    extraTrailingWidth = 0,
    maxWidth,
    composerFocused = false,
    onCardHeightChange,
  } = params;
  const { width: windowWidth, height: windowHeight, fontScale } = useReliableWindowDimensions();

  const estimatedCardWidth = Math.max(240, maxWidth ? Math.min(maxWidth, windowWidth - 32) : windowWidth - 32);
  const [measuredCardWidth, setMeasuredCardWidth] = useState(0);
  const cardWidth = measuredCardWidth > 0 ? measuredCardWidth : estimatedCardWidth;

  const [measuredText, setMeasuredText] = useState<ComposerMeasuredText | null>(null);
  const [contentHeight, setContentHeight] = useState(0);
  const prevStackedRef = useRef(false);
  const prevDraftLengthRef = useRef(draft.length);
  const lastReportedCardHeightRef = useRef(0);
  const onCardHeightChangeRef = useRef(onCardHeightChange);
  useLayoutEffect(() => {
    onCardHeightChangeRef.current = onCardHeightChange;
  }, [onCardHeightChange]);

  useEffect(() => {
    const prevLength = prevDraftLengthRef.current;
    prevDraftLengthRef.current = draft.length;
    if (!draft) {
      prevStackedRef.current = false;
      setMeasuredText(null);
      setContentHeight(0);
      return;
    }
    if (prevLength - draft.length > COMPOSER_BULK_EDIT_DELTA) {
      setContentHeight(0);
    }
  }, [draft]);

  const stackedBoundsMetrics = useMemo(
    () =>
      resolveComposerInputMetrics(baseFontSize, Platform.OS, {
        fontScale,
        stacked: true,
        maxViewportHeight: windowHeight,
      }),
    [baseFontSize, fontScale, windowHeight],
  );

  const effectiveMaxVisibleLines = useMemo(
    () => resolveEffectiveMaxVisibleLines(stackedBoundsMetrics, fontScale),
    [stackedBoundsMetrics, fontScale],
  );

  const singleRowInputWidth = useMemo(
    () =>
      resolveSingleRowInputWidth({
        cardWidth,
        hasLeadingButton,
        hasVoiceButton,
        extraTrailingWidth,
      }),
    [cardWidth, extraTrailingWidth, hasLeadingButton, hasVoiceButton],
  );

  const fullInputWidth = useMemo(() => resolveFullInputWidth(cardWidth), [cardWidth]);

  const layoutDecision = useMemo(
    () =>
      resolveComposerStackedLayout({
        draft,
        prevStacked: prevStackedRef.current,
        singleRowInputWidth,
        fullInputWidth,
        measuredText,
        contentHeight,
        maxInputHeight: stackedBoundsMetrics.maxHeight,
        fontSize: stackedBoundsMetrics.fontSize,
        fontScale,
        maxVisibleLines: effectiveMaxVisibleLines,
      }),
    [
      draft,
      singleRowInputWidth,
      fullInputWidth,
      measuredText,
      contentHeight,
      stackedBoundsMetrics.maxHeight,
      stackedBoundsMetrics.fontSize,
      fontScale,
      effectiveMaxVisibleLines,
    ],
  );

  useLayoutEffect(() => {
    prevStackedRef.current = layoutDecision.stacked;
  }, [layoutDecision.stacked]);

  const metrics = useMemo(
    () =>
      resolveComposerInputMetrics(baseFontSize, Platform.OS, {
        fontScale,
        stacked: layoutDecision.stacked,
        maxViewportHeight: windowHeight,
      }),
    [baseFontSize, fontScale, layoutDecision.stacked, windowHeight],
  );

  const inputInsets = useMemo(
    () =>
      resolveComposerHorizontalInsets({
        hasLeadingButton,
        hasVoiceButton,
        extraTrailingWidth,
        stacked: layoutDecision.stacked,
      }),
    [extraTrailingWidth, hasLeadingButton, hasVoiceButton, layoutDecision.stacked],
  );

  const onCardLayout = useCallback((event: LayoutChangeEvent) => {
    const nextWidth = Math.round(event.nativeEvent.layout.width);
    if (nextWidth > 0) {
      setMeasuredCardWidth((prev) => (Math.abs(prev - nextWidth) >= 1 ? nextWidth : prev));
    }
    const nextHeight = Math.round(event.nativeEvent.layout.height);
    if (nextHeight > 0 && Math.abs(lastReportedCardHeightRef.current - nextHeight) >= 1) {
      lastReportedCardHeightRef.current = nextHeight;
      onCardHeightChangeRef.current?.(nextHeight);
    }
  }, []);

  const draftRef = useRef(draft);
  useLayoutEffect(() => {
    draftRef.current = draft;
  }, [draft]);

  const onMeasureTextLayout = useCallback((event: NativeSyntheticEvent<TextLayoutEventData>) => {
    const textAtLayout = draftRef.current;
    if (!textAtLayout) return;
    const lines = event.nativeEvent.lines;
    const count = Math.max(1, lines.length);
    let widest = 0;
    for (const line of lines) {
      if (line.width > widest) widest = line.width;
    }
    setMeasuredText((prev) => {
      if (prev && prev.text === textAtLayout && prev.lines === count && Math.abs(prev.maxLineWidth - widest) < 1) {
        return prev;
      }
      return { text: textAtLayout, lines: count, maxLineWidth: widest };
    });
  }, []);

  const onInputContentSizeChange = useCallback((event: NativeSyntheticEvent<TextInputContentSizeChangeEventData>) => {
    const nextHeight = Math.round(event.nativeEvent.contentSize.height);
    if (Number.isFinite(nextHeight) && nextHeight >= 0) {
      setContentHeight((prev) => (Math.abs(prev - nextHeight) >= 1 ? nextHeight : prev));
    }
  }, []);

  return {
    stacked: layoutDecision.stacked,
    scrollEnabled: layoutDecision.scrollEnabled,
    cornerRadius: layoutDecision.cornerRadius,
    glassInteractive: !layoutDecision.stacked && !composerFocused,
    metrics,
    inputInsets,
    maxFontSizeMultiplier: COMPOSER_MAX_FONT_SCALE,
    measureText: draft ? `${draft}\u200B` : '',
    measureHorizontalInset: COMPOSER_INNER_PADDING_X + COMPOSER_STACKED_INPUT_INSET_X + 2,
    onCardLayout,
    onMeasureTextLayout,
    onInputContentSizeChange,
  };
}
