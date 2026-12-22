import React, { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  findNodeHandle,
  Linking,
  Platform,
  Text,
  View,
  type LayoutChangeEvent,
  type StyleProp,
  type TextProps,
  type ViewStyle,
} from 'react-native';
import {
  addAndroidSelectionMenuListener,
  attachAndroidSelectionMenu,
  detachAndroidSelectionMenu,
  InlineSelectableTextNativeView,
  isNativeAndroidSelectionMenuAvailable,
  isNativeInlineSelectableTextAvailable,
  type AttachedAndroidMenuActionEvent,
  type SelectableMenuActionEvent,
  type SelectableSegment,
} from 'tidehand-selectable-text';
import { openMobileExternalLink } from '../../features/bots/mobileExternalLink';
import { normalizeSelectedExcerpt } from '../../features/selection/sanitizeSelectedText';
import { selectableSegmentsToPlainText } from '../../features/selection/selectableDocumentProjection';
import { MobileInlineSelectionContext } from '../../features/selection/selectionContext';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { buildSelectableThemePalette } from './NativeSelectableDocumentView';

// --- Android in-place ReactTextView ActionMode menu registry ---

let nextAndroidRegSeq = 0;
const androidRegHandlers = new Map<string, (event: AttachedAndroidMenuActionEvent) => void>();
let androidSharedSub: { remove(): void } | null = null;

function registerAndroidActionHandler(
  registration: string,
  handler: (event: AttachedAndroidMenuActionEvent) => void,
): void {
  androidRegHandlers.set(registration, handler);
  if (!androidSharedSub && isNativeAndroidSelectionMenuAvailable()) {
    androidSharedSub = addAndroidSelectionMenuListener((event) => {
      androidRegHandlers.get(event.registration)?.(event);
    });
  }
}

function unregisterAndroidActionHandler(registration: string): void {
  androidRegHandlers.delete(registration);
  if (androidRegHandlers.size === 0 && androidSharedSub) {
    androidSharedSub.remove();
    androidSharedSub = null;
  }
}

/**
 * Drop-in `<Text>` replacement that automatically attaches TideHand's native Android
 * `ActionMode.Callback2` custom selection menu (`Quote`, `Ask`) when rendered inside
 * a `MobileInlineSelectionContext` with `selectable={true}`. On iOS or when the native
 * module is unavailable, renders a standard `<Text>` with zero overhead.
 */
export const AndroidSelectionMenuText = React.memo(function AndroidSelectionMenuText({
  onLayout,
  ...props
}: TextProps) {
  const ctx = useContext(MobileInlineSelectionContext);
  const latestCtxRef = useRef(ctx);
  useLayoutEffect(() => {
    latestCtxRef.current = ctx;
  }, [ctx]);

  const textRef = useRef<React.ComponentRef<typeof Text>>(null);
  const tagRef = useRef<number | null>(null);
  const attachedRef = useRef<{ tag: number; registration: string; actionsKey: string } | null>(null);

  const nativeReady = Platform.OS === 'android' && isNativeAndroidSelectionMenuAvailable();
  const actionsKey = ctx ? ctx.menuActions.map((a) => `${a.id}:${a.title}`).join('|') : '';
  const shouldAttach = Boolean(nativeReady && props.selectable && ctx && ctx.menuActions.length > 0);

  const detachCurrent = useCallback(() => {
    const prev = attachedRef.current;
    if (!prev) return;
    attachedRef.current = null;
    unregisterAndroidActionHandler(prev.registration);
    void detachAndroidSelectionMenu(prev.registration).catch(() => {});
  }, []);

  const syncAttachment = useCallback(() => {
    const tag = tagRef.current;
    const currentCtx = latestCtxRef.current;
    if (!shouldAttach || !tag || !currentCtx || currentCtx.menuActions.length === 0) {
      detachCurrent();
      return;
    }
    const existing = attachedRef.current;
    if (existing && existing.tag === tag && existing.actionsKey === actionsKey) {
      return;
    }
    detachCurrent();
    const registration = `th-sel-${++nextAndroidRegSeq}`;
    attachedRef.current = { tag, registration, actionsKey };
    registerAndroidActionHandler(registration, (event) => {
      const clean = normalizeSelectedExcerpt(event.selectedText);
      if (clean) {
        latestCtxRef.current?.onSelectionAction(event.actionId, clean);
      }
    });
    void attachAndroidSelectionMenu(tag, registration, currentCtx.menuActions).catch(() => {});
  }, [actionsKey, detachCurrent, shouldAttach]);

  useEffect(() => {
    syncAttachment();
  }, [syncAttachment]);

  useEffect(() => detachCurrent, [detachCurrent]);

  const handleLayout = useCallback(
    (event: LayoutChangeEvent) => {
      if (nativeReady) {
        const nextTag = findNodeHandle(textRef.current) ?? null;
        if (tagRef.current !== nextTag) {
          tagRef.current = nextTag;
          syncAttachment();
        }
      }
      onLayout?.(event);
    },
    [nativeReady, onLayout, syncAttachment],
  );

  return <Text {...props} ref={textRef} onLayout={nativeReady || onLayout ? handleLayout : undefined} />;
});

// --- iOS in-place UITextView block ---

export interface InlineNativeSelectableRunProps {
  segments: readonly SelectableSegment[];
  baseFontSize: number;
  lineHeight?: number;
  selectable: boolean;
  style?: StyleProp<ViewStyle>;
  onLinkPress?: (url: string) => void;
}

/**
 * Renders a settled, chip-free run of Markdown text or code inside a real iOS
 * `UITextView` (`TideHandInlineSelectableTextView`) for native in-place drag-handle
 * selection and iOS 16+ `editMenuForTextInRange` custom actions.
 *
 * Uses an initial line-count height estimate until `onContentHeightChange` reports
 * the exact intrinsic `sizeThatFits` height on the first layout pass.
 */
export const InlineNativeSelectableRun = React.memo(function InlineNativeSelectableRun(
  props: InlineNativeSelectableRunProps,
) {
  const { theme } = useMobileTheme();
  const ctx = useContext(MobileInlineSelectionContext);
  const palette = useMemo(() => buildSelectableThemePalette(theme), [theme]);
  const plainEstimate = useMemo(() => selectableSegmentsToPlainText(props.segments), [props.segments]);
  const estimatedHeight = useMemo(() => {
    const lh = props.lineHeight ?? Math.max(24, props.baseFontSize + 10);
    const lines = Math.max(1, plainEstimate.split('\n').length);
    return Math.max(lh, lines * lh);
  }, [plainEstimate, props.baseFontSize, props.lineHeight]);

  const [measuredHeight, setMeasuredHeight] = useState<number | null>(null);

  const handleHeightChange = useCallback((height: number) => {
    setMeasuredHeight((prev) => (prev !== null && Math.abs(prev - height) < 0.5 ? prev : height));
  }, []);

  const handleMenuAction = useCallback(
    (event: SelectableMenuActionEvent) => {
      const clean = normalizeSelectedExcerpt(event.selectedText);
      if (clean) {
        ctx?.onSelectionAction(event.actionId, clean);
      }
    },
    [ctx],
  );

  const handleLinkPress = useCallback(
    (url: string) => {
      if (props.onLinkPress) {
        props.onLinkPress(url);
        return;
      }
      void openMobileExternalLink(url, (target) => Linking.openURL(target));
    },
    [props.onLinkPress],
  );

  if (!isNativeInlineSelectableTextAvailable()) {
    return null;
  }

  return (
    <View style={[{ width: '100%', minHeight: measuredHeight ?? estimatedHeight }, props.style]}>
      <InlineSelectableTextNativeView
        segments={props.segments}
        themePalette={palette}
        baseFontSize={props.baseFontSize}
        lineHeight={props.lineHeight}
        selectable={props.selectable}
        menuActions={ctx?.menuActions ?? []}
        style={{ width: '100%', height: measuredHeight ?? estimatedHeight }}
        onContentHeightChange={handleHeightChange}
        onMenuAction={handleMenuAction}
        onLinkPress={handleLinkPress}
      />
    </View>
  );
});
