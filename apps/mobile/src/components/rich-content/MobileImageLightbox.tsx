import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, FlatList, Pressable, StyleSheet, Text, View, type ViewToken } from 'react-native';
import * as MediaLibrary from 'expo-media-library';
import { Image as ExpoImage } from 'expo-image';
import { Gesture, GestureDetector, GestureHandlerRootView } from 'react-native-gesture-handler';
import Animated, {
  runOnJS,
  useAnimatedReaction,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  buildMobileArtifactThemeCss,
  buildSandboxedArtifactHtml,
  isArtifactNavigationAllowed,
} from '../../features/attention/attentionStore';
import {
  clampLightboxTranslation,
  computeFittedLightboxContentSize,
  LIGHTBOX_MAX_SCALE,
  LIGHTBOX_MIN_SCALE,
  lightboxBackgroundOpacity,
  lightboxDoubleTapTranslate,
  lightboxPinchTranslation,
  rubberBandLightboxScale,
  shouldDismissLightbox,
} from '../../features/media/imageLightboxModel';
import { shareFileSafely } from '../../features/media/safeSharing';
import { tMobile, type MobileLanguage } from '../../i18n';
import { MOBILE_MOTION, MOBILE_SPRING_SNAPPY, useMotionConfig } from '../../theme/motion';
import { useReliableWindowDimensions } from '../ResponsiveLayout';
import { MOBILE_OVERLAY_COLORS } from '../../theme/tokens';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { Reicon } from '../Reicon';
import { SafeModal } from '../SafeModal';
import { mobileToast } from '../toast';
import { SandboxedWebView } from './SandboxedWebView';

export type MobileGalleryResolvedUri =
  | string
  | {
      uri: string;
      isPreview?: boolean;
      originalBytes?: number;
    };

export interface MobileGalleryImageItem {
  id: string;
  name: string;
  mimeType: string;
  uri?: string;
  caption?: string;
  width?: number;
  height?: number;
  svgText?: string;
  isPreview?: boolean;
  originalBytes?: number;
  resolveUri?: () => Promise<MobileGalleryResolvedUri | undefined>;
  resolveOriginalUri?: () => Promise<string | undefined>;
}

function formatOriginalBytesLabel(bytes?: number): string | null {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

interface ZoomableImagePageProps {
  item: MobileGalleryImageItem;
  resolvedUri?: string;
  resolving: boolean;
  viewportW: number;
  viewportH: number;
  isActive: boolean;
  isZoomed: boolean;
  reduceMotion: boolean;
  language: MobileLanguage;
  themeCss: string;
  onZoomStateChange: (zoomed: boolean) => void;
  onDismissProgress: (translateY: number) => void;
  onRequestClose: () => void;
  onToggleChrome: () => void;
  onRetryResolve: () => void;
}

const MAX_SVG_WEBVIEW_CRASH_RECOVERIES = 2;

const ZoomableImagePage = React.memo(function ZoomableImagePage(props: ZoomableImagePageProps) {
  const {
    item,
    resolvedUri,
    resolving,
    viewportW,
    viewportH,
    isActive,
    isZoomed,
    reduceMotion,
    language,
    themeCss,
    onZoomStateChange,
    onDismissProgress,
    onRequestClose,
    onToggleChrome,
    onRetryResolve,
  } = props;
  const { theme } = useMobileTheme();
  const [decodeFailed, setDecodeFailed] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);
  const [svgWebViewKey, setSvgWebViewKey] = useState(0);
  const [svgWebViewFailed, setSvgWebViewFailed] = useState(false);
  const [naturalSize, setNaturalSize] = useState<{ w: number; h: number } | null>(
    item.width && item.height ? { w: item.width, h: item.height } : null,
  );

  const scale = useSharedValue(1);
  const savedScale = useSharedValue(1);
  const translateX = useSharedValue(0);
  const translateY = useSharedValue(0);
  const savedX = useSharedValue(0);
  const savedY = useSharedValue(0);
  const dismissY = useSharedValue(0);

  const fitted = useMemo(
    () => computeFittedLightboxContentSize(viewportW, viewportH, naturalSize?.w, naturalSize?.h),
    [naturalSize?.h, naturalSize?.w, viewportH, viewportW],
  );
  const contentW = fitted.width;
  const contentH = fitted.height;

  useEffect(() => {
    setDecodeFailed(false);
    setRetryNonce(0);
    setSvgWebViewKey(0);
    setSvgWebViewFailed(false);
  }, [resolvedUri, item.id]);

  // Track active pinch/double-tap zoom locally so `<ExpoImage>` disables downscaling
  // during zoom for crisp native-resolution detail while keeping resting/neighbor pages memory-safe.
  const [pageZoomed, setPageZoomed] = useState(false);

  useAnimatedReaction(
    () => isActive && scale.value > 1.01,
    (next, prev) => {
      if (next !== prev) {
        runOnJS(setPageZoomed)(next);
      }
    },
    [isActive],
  );

  // Reset zoom whenever the user swipes away from this page.
  useEffect(() => {
    if (!isActive) {
      setPageZoomed(false);
      scale.value = 1;
      savedScale.value = 1;
      translateX.value = 0;
      translateY.value = 0;
      savedX.value = 0;
      savedY.value = 0;
      dismissY.value = 0;
    }
  }, [dismissY, isActive, savedScale, savedX, savedY, scale, translateX, translateY]);

  const isSvg = item.mimeType.toLowerCase() === 'image/svg+xml' || /\.svg$/i.test(item.name);

  const animateValue = useCallback(
    (target: number) => {
      'worklet';
      return reduceMotion ? target : withSpring(target, MOBILE_SPRING_SNAPPY);
    },
    [reduceMotion],
  );

  const pinchGesture = useMemo(
    () =>
      Gesture.Pinch()
        .onStart(() => {
          dismissY.value = 0;
          savedScale.value = scale.value;
          savedX.value = translateX.value;
          savedY.value = translateY.value;
        })
        .onUpdate((e) => {
          const next = rubberBandLightboxScale(savedScale.value * e.scale, LIGHTBOX_MIN_SCALE, LIGHTBOX_MAX_SCALE);
          const shifted = lightboxPinchTranslation({
            focalX: e.focalX,
            focalY: e.focalY,
            startTranslateX: savedX.value,
            startTranslateY: savedY.value,
            startScale: savedScale.value,
            nextScale: next,
            viewportW,
            viewportH,
          });
          scale.value = next;
          translateX.value = shifted.x;
          translateY.value = shifted.y;
        })
        .onEnd(() => {
          const finalScale = Math.max(LIGHTBOX_MIN_SCALE, Math.min(LIGHTBOX_MAX_SCALE, scale.value));
          const clamped =
            finalScale <= 1.02
              ? { x: 0, y: 0 }
              : clampLightboxTranslation(
                  translateX.value,
                  translateY.value,
                  finalScale,
                  viewportW,
                  viewportH,
                  contentW,
                  contentH,
                );
          const settledScale = finalScale <= 1.02 ? 1 : finalScale;
          scale.value = animateValue(settledScale);
          translateX.value = animateValue(clamped.x);
          translateY.value = animateValue(clamped.y);
          savedScale.value = settledScale;
          savedX.value = clamped.x;
          savedY.value = clamped.y;
          runOnJS(onZoomStateChange)(settledScale > 1.02);
        }),
    [
      animateValue,
      contentH,
      contentW,
      dismissY,
      onZoomStateChange,
      savedScale,
      savedX,
      savedY,
      scale,
      translateX,
      translateY,
      viewportH,
      viewportW,
    ],
  );

  // Single-finger omnidirectional pan when zoomed in (no activeOffsetY so pure horizontal panning works).
  // maxPointers(1) ensures zoomPan never competes with 2-finger pinchGesture on the same frame.
  const zoomPan = useMemo(
    () =>
      Gesture.Pan()
        .enabled(isZoomed)
        .minPointers(1)
        .maxPointers(1)
        .onStart(() => {
          savedX.value = translateX.value;
          savedY.value = translateY.value;
        })
        .onUpdate((e) => {
          const clamped = clampLightboxTranslation(
            savedX.value + e.translationX,
            savedY.value + e.translationY,
            scale.value,
            viewportW,
            viewportH,
            contentW,
            contentH,
          );
          translateX.value = clamped.x;
          translateY.value = clamped.y;
        })
        .onEnd(() => {
          const clamped = clampLightboxTranslation(
            translateX.value,
            translateY.value,
            scale.value,
            viewportW,
            viewportH,
            contentW,
            contentH,
          );
          translateX.value = animateValue(clamped.x);
          translateY.value = animateValue(clamped.y);
          savedX.value = clamped.x;
          savedY.value = clamped.y;
        }),
    [animateValue, contentH, contentW, isZoomed, savedX, savedY, scale, translateX, translateY, viewportH, viewportW],
  );

  // Strictly vertical single-finger swipe-to-dismiss at 1x scale; failOffsetX yields horizontal paging
  // immediately to the FlatList and maxPointers(1) prevents fighting two-finger pinch.
  const dismissPan = useMemo(
    () =>
      Gesture.Pan()
        .enabled(!isZoomed)
        .minPointers(1)
        .maxPointers(1)
        .activeOffsetY([-12, 12])
        .failOffsetX([-15, 15])
        .onUpdate((e) => {
          if (scale.value > 1.02) return;
          dismissY.value = e.translationY;
          runOnJS(onDismissProgress)(e.translationY);
        })
        .onEnd((e) => {
          if (scale.value > 1.02) {
            dismissY.value = 0;
            return;
          }
          if (shouldDismissLightbox(dismissY.value, e.velocityY, scale.value)) {
            runOnJS(onRequestClose)();
          } else {
            dismissY.value = animateValue(0);
            runOnJS(onDismissProgress)(0);
          }
        })
        .onFinalize((_e, success) => {
          if (!success && dismissY.value !== 0) {
            dismissY.value = animateValue(0);
            runOnJS(onDismissProgress)(0);
          }
        }),
    [animateValue, dismissY, isZoomed, onDismissProgress, onRequestClose, scale],
  );

  const doubleTapGesture = useMemo(
    () =>
      Gesture.Tap()
        .numberOfTaps(2)
        .maxDuration(260)
        .onEnd((e, success) => {
          if (!success) return;
          const next = lightboxDoubleTapTranslate({
            tapX: e.x,
            tapY: e.y,
            currentScale: scale.value,
            viewportW,
            viewportH,
            contentW,
            contentH,
          });
          scale.value = animateValue(next.scale);
          translateX.value = animateValue(next.x);
          translateY.value = animateValue(next.y);
          savedScale.value = next.scale;
          savedX.value = next.x;
          savedY.value = next.y;
          runOnJS(onZoomStateChange)(next.scale > 1.02);
        }),
    [
      animateValue,
      contentH,
      contentW,
      onZoomStateChange,
      savedScale,
      savedX,
      savedY,
      scale,
      translateX,
      translateY,
      viewportH,
      viewportW,
    ],
  );

  const singleTapGesture = useMemo(
    () =>
      Gesture.Tap()
        .numberOfTaps(1)
        .onEnd((_e, success) => {
          if (!success) return;
          runOnJS(onToggleChrome)();
        }),
    [onToggleChrome],
  );

  const composedGesture = useMemo(
    () =>
      Gesture.Simultaneous(pinchGesture, zoomPan, dismissPan, Gesture.Exclusive(doubleTapGesture, singleTapGesture)),
    [dismissPan, doubleTapGesture, pinchGesture, singleTapGesture, zoomPan],
  );

  const animatedTransform = useAnimatedStyle(() => ({
    transform: [
      { translateX: translateX.value },
      { translateY: translateY.value + dismissY.value },
      { scale: scale.value },
    ],
  }));

  const shouldRenderSvgFallback = Boolean(isSvg && item.svgText && !svgWebViewFailed && (decodeFailed || !resolvedUri));

  if (resolving && !resolvedUri) {
    return (
      <Pressable onPress={onToggleChrome} style={[styles.page, { width: viewportW, height: viewportH }]}>
        <ActivityIndicator size="large" color={MOBILE_OVERLAY_COLORS.onCameraOverlay} />
      </Pressable>
    );
  }

  if (shouldRenderSvgFallback && item.svgText) {
    return (
      <View style={[styles.page, { width: viewportW, height: viewportH }]}>
        <SandboxedWebView
          key={`svg-${item.id}-${svgWebViewKey}`}
          slotPriority="modal"
          language={language}
          maxAutoRemounts={MAX_SVG_WEBVIEW_CRASH_RECOVERIES}
          originWhitelist={['about:blank', 'data:*']}
          source={{ html: buildSandboxedArtifactHtml(item.svgText, { themeCss }) }}
          javaScriptEnabled={false}
          domStorageEnabled={false}
          mixedContentMode="never"
          allowFileAccess={false}
          onShouldStartLoadWithRequest={(req) => isArtifactNavigationAllowed(req.url)}
          onCrashFallback={() => setSvgWebViewFailed(true)}
          style={{ width: viewportW, height: viewportH, backgroundColor: theme.colors.surface }}
        />
      </View>
    );
  }

  if (decodeFailed || svgWebViewFailed || !resolvedUri) {
    return (
      <Pressable onPress={onToggleChrome} style={[styles.page, { width: viewportW, height: viewportH }]}>
        <Reicon name="alertCircle" color={theme.colors.danger} size={32} boxSize={44} />
        <Text style={styles.errorTitle} numberOfLines={2}>
          {item.name}
        </Text>
        <Text style={styles.errorSub}>{tMobile(language, 'common.media.imageDecodeFailed')}</Text>
        <Pressable
          onPress={() => {
            setDecodeFailed(false);
            setSvgWebViewFailed(false);
            setSvgWebViewKey((k) => k + 1);
            setRetryNonce((n) => n + 1);
            onRetryResolve();
          }}
          style={styles.retryBtn}
        >
          <Text style={styles.retryBtnText}>{tMobile(language, 'common.action.retry')}</Text>
        </Pressable>
      </Pressable>
    );
  }

  return (
    <GestureDetector gesture={composedGesture}>
      <View style={[styles.page, { width: viewportW, height: viewportH }]}>
        <Animated.View style={[styles.mediaStage, { width: viewportW, height: viewportH }, animatedTransform]}>
          <ExpoImage
            key={`${resolvedUri}:${retryNonce}`}
            source={{ uri: resolvedUri }}
            style={{ width: viewportW, height: viewportH }}
            contentFit="contain"
            cachePolicy="memory-disk"
            allowDownscaling={!pageZoomed}
            transition={0}
            onLoad={(e) => {
              const w = e.source?.width;
              const h = e.source?.height;
              if (w && h && w > 0 && h > 0) {
                setNaturalSize({ w, h });
              }
            }}
            onError={() => setDecodeFailed(true)}
          />
        </Animated.View>
      </View>
    </GestureDetector>
  );
});

/**
 * Full-screen cross-platform image lightbox supporting focal-point pinch zoom (1x-4x),
 * double-tap zoom (1x<->2.5x), vertical swipe-to-dismiss, horizontal multi-image
 * swipe paging, lazy sibling URI resolution, Share, and Save to Photos.
 */
export function MobileImageLightbox(props: {
  visible: boolean;
  items: readonly MobileGalleryImageItem[];
  initialIndex?: number;
  language: MobileLanguage;
  /**
   * When `true`, renders inside the caller's existing modal/screen as an absolute-fill overlay
   * instead of opening a second native `<SafeModal>`.
   */
  embedded?: boolean;
  onClose: () => void;
}) {
  const { visible, items, initialIndex = 0, language, embedded = false, onClose } = props;
  const { theme } = useMobileTheme();
  const { reduceMotion } = useMotionConfig();
  const insets = useSafeAreaInsets();
  const windowDims = useReliableWindowDimensions();
  const [embeddedSize, setEmbeddedSize] = useState<{ width: number; height: number } | null>(null);
  const viewportW = embedded && embeddedSize && embeddedSize.width > 0 ? embeddedSize.width : windowDims.width;
  const viewportH = embedded && embeddedSize && embeddedSize.height > 0 ? embeddedSize.height : windowDims.height;

  const clampedInitial = Math.max(0, Math.min(initialIndex, Math.max(0, items.length - 1)));
  const [activeIndex, setActiveIndex] = useState(clampedInitial);
  const [chromeVisible, setChromeVisible] = useState(true);
  const [isZoomed, setIsZoomed] = useState(false);
  const [resolvedUris, setResolvedUris] = useState<Record<string, string>>({});
  const [resolvingIds, setResolvingIds] = useState<Record<string, boolean>>({});
  const [saving, setSaving] = useState(false);
  const [sharing, setSharing] = useState(false);

  const backdropOpacity = useSharedValue(1);
  const flatListRef = useRef<FlatList<MobileGalleryImageItem> | null>(null);
  const themeCss = useMemo(() => buildMobileArtifactThemeCss(theme), [theme]);

  useEffect(() => {
    if (!visible) return;
    const nextIdx = Math.max(0, Math.min(initialIndex, Math.max(0, items.length - 1)));
    setActiveIndex(nextIdx);
    setChromeVisible(true);
    setIsZoomed(false);
    backdropOpacity.value = 1;
  }, [backdropOpacity, initialIndex, items.length, visible]);

  const [resolvedPreviewFlags, setResolvedPreviewFlags] = useState<Record<string, boolean>>({});
  const [resolvedOriginalBytes, setResolvedOriginalBytes] = useState<Record<string, number>>({});

  const resolveItemByIndex = useCallback(
    (idx: number) => {
      const target = items[idx];
      if (!target || target.uri || resolvedUris[target.id] || !target.resolveUri) return;
      setResolvingIds((prev) => (prev[target.id] ? prev : { ...prev, [target.id]: true }));
      void target
        .resolveUri()
        .then((resolved) => {
          if (!resolved) return;
          const uri = typeof resolved === 'string' ? resolved : resolved.uri;
          if (!uri) return;
          setResolvedUris((prev) => (prev[target.id] === uri ? prev : { ...prev, [target.id]: uri }));
          if (typeof resolved !== 'string') {
            if (typeof resolved.isPreview === 'boolean') {
              setResolvedPreviewFlags((prev) =>
                prev[target.id] === resolved.isPreview ? prev : { ...prev, [target.id]: resolved.isPreview! },
              );
            }
            if (typeof resolved.originalBytes === 'number' && resolved.originalBytes > 0) {
              setResolvedOriginalBytes((prev) =>
                prev[target.id] === resolved.originalBytes ? prev : { ...prev, [target.id]: resolved.originalBytes! },
              );
            }
          }
        })
        .catch(() => {
          // Error surface is handled by the page's retry state.
        })
        .finally(() => {
          setResolvingIds((prev) => {
            if (!prev[target.id]) return prev;
            const next = { ...prev };
            delete next[target.id];
            return next;
          });
        });
    },
    [items, resolvedUris],
  );

  // Lazy-resolve active image plus immediate neighbors (`activeIndex - 1`, `activeIndex + 1`).
  useEffect(() => {
    if (!visible || items.length === 0) return;
    resolveItemByIndex(activeIndex);
    resolveItemByIndex(activeIndex - 1);
    resolveItemByIndex(activeIndex + 1);
  }, [activeIndex, items.length, resolveItemByIndex, visible]);

  const activeItem = items[activeIndex] ?? items[0];
  const [originalUris, setOriginalUris] = useState<Record<string, string>>({});
  const [upgradingIds, setUpgradingIds] = useState<Record<string, boolean>>({});
  const inflightUpgradesRef = useRef(new Map<string, Promise<string | undefined>>());

  const upgradeItemToOriginal = useCallback(
    async (target: MobileGalleryImageItem): Promise<string | undefined> => {
      const existing = originalUris[target.id];
      if (existing) return existing;
      if (!target.resolveOriginalUri) return target.uri ?? resolvedUris[target.id];

      const pending = inflightUpgradesRef.current.get(target.id);
      if (pending) return pending;

      setUpgradingIds((prev) => (prev[target.id] ? prev : { ...prev, [target.id]: true }));
      const task = target
        .resolveOriginalUri()
        .then((nextUri) => {
          if (nextUri) {
            setOriginalUris((prev) => (prev[target.id] === nextUri ? prev : { ...prev, [target.id]: nextUri }));
          }
          return nextUri;
        })
        .finally(() => {
          inflightUpgradesRef.current.delete(target.id);
          setUpgradingIds((prev) => {
            if (!prev[target.id]) return prev;
            const next = { ...prev };
            delete next[target.id];
            return next;
          });
        });
      inflightUpgradesRef.current.set(target.id, task);
      return task;
    },
    [originalUris, resolvedUris],
  );

  const activeUri = activeItem
    ? (originalUris[activeItem.id] ?? activeItem.uri ?? resolvedUris[activeItem.id])
    : undefined;
  const activeIsPreview = Boolean(
    activeItem && !originalUris[activeItem.id] && (activeItem.isPreview || resolvedPreviewFlags[activeItem.id]),
  );
  const activeOriginalBytes = activeItem
    ? (activeItem.originalBytes ?? resolvedOriginalBytes[activeItem.id])
    : undefined;
  const activeUpgrading = Boolean(activeItem && upgradingIds[activeItem.id]);

  const handleDismissProgress = useCallback(
    (dragY: number) => {
      const nextOpacity = lightboxBackgroundOpacity(dragY);
      backdropOpacity.value = reduceMotion
        ? nextOpacity
        : withTiming(nextOpacity, { duration: dragY === 0 ? MOBILE_MOTION.fast : 16 });
    },
    [backdropOpacity, reduceMotion],
  );

  const handleToggleChrome = useCallback(() => {
    setChromeVisible((prev) => !prev);
  }, []);

  const handleViewOriginal = useCallback(async () => {
    if (!activeItem || !activeIsPreview || !activeItem.resolveOriginalUri || activeUpgrading) return;
    try {
      const upgraded = await upgradeItemToOriginal(activeItem);
      if (!upgraded) {
        mobileToast.error(tMobile(language, 'mobile.media.loadOriginalFailed'));
      }
    } catch {
      mobileToast.error(tMobile(language, 'mobile.media.loadOriginalFailed'));
    }
  }, [activeIsPreview, activeItem, activeUpgrading, language, upgradeItemToOriginal]);

  const handleShare = useCallback(async () => {
    if (!activeItem || !activeUri || sharing) return;
    setSharing(true);
    try {
      let targetUri = activeUri;
      if (activeIsPreview && activeItem.resolveOriginalUri) {
        const upgraded = await upgradeItemToOriginal(activeItem).catch(() => undefined);
        if (!upgraded) {
          mobileToast.error(tMobile(language, 'mobile.media.loadOriginalFailed'));
          return;
        }
        targetUri = upgraded;
      }
      const shareRes = await shareFileSafely(targetUri, {
        mimeType: activeItem.mimeType || undefined,
        dialogTitle: activeItem.name,
      });
      if (!shareRes.ok) {
        if (shareRes.reason === 'unavailable') {
          mobileToast.warning(tMobile(language, 'mobile.workspace.systemSharingIsUnavailableOn'));
        } else if (shareRes.reason !== 'busy') {
          mobileToast.error(tMobile(language, 'mobile.workspace.couldNotOpenShareSheet'));
        }
      }
    } finally {
      setSharing(false);
    }
  }, [activeIsPreview, activeItem, activeUri, language, sharing, upgradeItemToOriginal]);

  const handleSave = useCallback(async () => {
    if (!activeItem || !activeUri || saving) return;
    setSaving(true);
    let targetUri = activeUri;
    let hasOriginal = !activeIsPreview;
    try {
      if (activeIsPreview && activeItem.resolveOriginalUri) {
        const upgraded = await upgradeItemToOriginal(activeItem).catch(() => undefined);
        if (!upgraded) {
          mobileToast.error(tMobile(language, 'mobile.media.loadOriginalFailed'));
          return;
        }
        targetUri = upgraded;
        hasOriginal = true;
      }
      const canUseMediaLibrary =
        typeof MediaLibrary.requestPermissionsAsync === 'function' &&
        typeof MediaLibrary.saveToLibraryAsync === 'function';
      if (canUseMediaLibrary) {
        const perm = await MediaLibrary.requestPermissionsAsync(true);
        if (!perm.granted) {
          mobileToast.warning(tMobile(language, 'mobile.media.savePhotoPermissionDenied'));
          return;
        }
        await MediaLibrary.saveToLibraryAsync(targetUri);
        mobileToast.success(tMobile(language, 'mobile.media.savedToPhotos'));
        return;
      }
      throw new Error('MEDIA_LIBRARY_UNAVAILABLE');
    } catch {
      // Defensive fallback for older binaries or photo-library save errors: fall back to system Share sheet.
      if (!hasOriginal) {
        mobileToast.error(tMobile(language, 'mobile.media.savePhotoFailed'));
        return;
      }
      const shareRes = await shareFileSafely(targetUri, {
        mimeType: activeItem?.mimeType || undefined,
        dialogTitle: activeItem?.name,
      });
      if (shareRes.ok || shareRes.reason === 'busy') {
        return;
      }
      mobileToast.error(tMobile(language, 'mobile.media.savePhotoFailed'));
    } finally {
      setSaving(false);
    }
  }, [activeIsPreview, activeItem, activeUri, language, saving, upgradeItemToOriginal]);

  const backdropStyle = useAnimatedStyle(() => ({
    opacity: backdropOpacity.value,
  }));

  const viewabilityConfig = useRef({ itemVisiblePercentThreshold: 60 }).current;
  const onViewableItemsChanged = useRef(({ viewableItems }: { viewableItems: ViewToken[] }) => {
    const first = viewableItems[0];
    if (typeof first?.index === 'number') {
      setActiveIndex(first.index);
      setIsZoomed(false);
    }
  }).current;

  const isOpen = visible && items.length > 0;

  const renderStage = () => (
    <GestureHandlerRootView style={styles.root}>
      <Animated.View style={[StyleSheet.absoluteFill, styles.backdrop, backdropStyle]} />

      <FlatList
        ref={flatListRef}
        data={items}
        keyExtractor={(it) => it.id}
        horizontal
        pagingEnabled
        scrollEnabled={!isZoomed && items.length > 1}
        showsHorizontalScrollIndicator={false}
        initialScrollIndex={clampedInitial}
        getItemLayout={(_data, index) => ({ length: viewportW, offset: viewportW * index, index })}
        onViewableItemsChanged={onViewableItemsChanged}
        viewabilityConfig={viewabilityConfig}
        extraData={{
          resolvedUris,
          resolvingIds,
          originalUris,
          upgradingIds,
          activeIndex,
          isZoomed,
          viewportW,
          viewportH,
        }}
        renderItem={({ item, index }) => (
          <ZoomableImagePage
            item={item}
            resolvedUri={originalUris[item.id] ?? item.uri ?? resolvedUris[item.id]}
            resolving={Boolean(resolvingIds[item.id])}
            viewportW={viewportW}
            viewportH={viewportH}
            isActive={index === activeIndex}
            isZoomed={isZoomed}
            reduceMotion={reduceMotion}
            language={language}
            themeCss={themeCss}
            onZoomStateChange={setIsZoomed}
            onDismissProgress={handleDismissProgress}
            onRequestClose={onClose}
            onToggleChrome={handleToggleChrome}
            onRetryResolve={() => resolveItemByIndex(index)}
          />
        )}
      />

      {chromeVisible ? (
        <View style={[styles.topBar, { paddingTop: embedded ? 12 : insets.top + 8 }]} pointerEvents="box-none">
          <Pressable
            onPress={onClose}
            hitSlop={10}
            accessibilityLabel={tMobile(language, 'common.action.close')}
            style={styles.circleBtn}
          >
            <Reicon name="x" color={MOBILE_OVERLAY_COLORS.onCameraOverlay} size={18} />
          </Pressable>

          <View style={styles.titleBlock}>
            {items.length > 1 ? (
              <Text style={styles.counterText}>
                {activeIndex + 1} / {items.length}
              </Text>
            ) : null}
            <Text style={styles.fileNameText} numberOfLines={1}>
              {activeItem?.name ?? ''}
            </Text>
          </View>

          <View style={styles.topActions}>
            {activeUri?.startsWith('file://') ? (
              <Pressable
                disabled={saving}
                onPress={() => void handleSave()}
                hitSlop={8}
                accessibilityLabel={tMobile(language, 'mobile.media.saveToPhotosAction')}
                style={styles.circleBtn}
              >
                {saving ? (
                  <ActivityIndicator size="small" color={MOBILE_OVERLAY_COLORS.onCameraOverlay} />
                ) : (
                  <Reicon name="download" color={MOBILE_OVERLAY_COLORS.onCameraOverlay} size={17} />
                )}
              </Pressable>
            ) : null}
            {activeUri?.startsWith('file://') ? (
              <Pressable
                disabled={sharing}
                onPress={() => void handleShare()}
                hitSlop={8}
                accessibilityLabel={tMobile(language, 'mobile.workspace.share')}
                style={styles.circleBtn}
              >
                {sharing ? (
                  <ActivityIndicator size="small" color={MOBILE_OVERLAY_COLORS.onCameraOverlay} />
                ) : (
                  <Reicon name="share" color={MOBILE_OVERLAY_COLORS.onCameraOverlay} size={17} />
                )}
              </Pressable>
            ) : null}
          </View>
        </View>
      ) : null}

      {chromeVisible && (activeItem?.caption || (activeIsPreview && activeItem?.resolveOriginalUri)) ? (
        <View
          style={[styles.captionBar, { paddingBottom: embedded ? 16 : Math.max(16, insets.bottom + 10) }]}
          pointerEvents="box-none"
        >
          {activeItem?.caption ? (
            <Text style={styles.captionText} numberOfLines={4}>
              {activeItem.caption}
            </Text>
          ) : null}
          {activeIsPreview && activeItem?.resolveOriginalUri ? (
            <View style={styles.originalPillRow}>
              <Pressable
                disabled={activeUpgrading}
                onPress={() => void handleViewOriginal()}
                style={styles.originalPill}
                accessibilityRole="button"
                accessibilityLabel={tMobile(language, 'mobile.media.viewOriginal')}
              >
                {activeUpgrading ? (
                  <ActivityIndicator size="small" color={MOBILE_OVERLAY_COLORS.onCameraOverlay} />
                ) : null}
                <Text style={styles.originalPillText}>
                  {activeUpgrading
                    ? tMobile(language, 'mobile.media.loadingOriginal')
                    : formatOriginalBytesLabel(activeOriginalBytes)
                      ? tMobile(language, 'mobile.media.viewOriginalWithSize', {
                          size: formatOriginalBytesLabel(activeOriginalBytes)!,
                        })
                      : tMobile(language, 'mobile.media.viewOriginal')}
                </Text>
              </Pressable>
            </View>
          ) : null}
        </View>
      ) : null}
    </GestureHandlerRootView>
  );

  if (embedded) {
    if (!isOpen) return null;
    return (
      <View
        style={styles.embeddedOverlay}
        onLayout={(e) => {
          const { width, height } = e.nativeEvent.layout;
          if (width > 0 && height > 0) {
            setEmbeddedSize((prev) =>
              prev && prev.width === width && prev.height === height ? prev : { width, height },
            );
          }
        }}
      >
        {renderStage()}
      </View>
    );
  }

  return (
    <SafeModal
      visible={isOpen}
      transparent
      animationType={reduceMotion ? 'none' : 'fade'}
      statusBarTranslucent
      onRequestClose={onClose}
    >
      {renderStage}
    </SafeModal>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  embeddedOverlay: {
    ...StyleSheet.absoluteFillObject,
    zIndex: 50,
    elevation: 20,
  },
  backdrop: {
    backgroundColor: MOBILE_OVERLAY_COLORS.cameraBackdrop,
  },
  page: {
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
  mediaStage: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  topBar: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 14,
    paddingBottom: 12,
    backgroundColor: MOBILE_OVERLAY_COLORS.cameraOverlaySurface,
  },
  circleBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: MOBILE_OVERLAY_COLORS.cameraControlBg,
    alignItems: 'center',
    justifyContent: 'center',
  },
  titleBlock: {
    flex: 1,
    minWidth: 0,
    alignItems: 'center',
    gap: 2,
  },
  counterText: {
    color: MOBILE_OVERLAY_COLORS.onCameraOverlay,
    fontSize: 12,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },
  fileNameText: {
    color: MOBILE_OVERLAY_COLORS.onCameraOverlay,
    fontSize: 13.5,
    fontWeight: '500',
  },
  topActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  captionBar: {
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
    paddingHorizontal: 20,
    paddingTop: 14,
    backgroundColor: MOBILE_OVERLAY_COLORS.cameraOverlayStrong,
  },
  captionText: {
    color: MOBILE_OVERLAY_COLORS.onCameraOverlay,
    fontSize: 13.5,
    lineHeight: 20,
    textAlign: 'center',
  },
  originalPillRow: {
    marginTop: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  originalPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 999,
    backgroundColor: MOBILE_OVERLAY_COLORS.cameraControlBg,
  },
  originalPillText: {
    color: MOBILE_OVERLAY_COLORS.onCameraOverlay,
    fontSize: 12.5,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },
  errorTitle: {
    color: MOBILE_OVERLAY_COLORS.onCameraOverlay,
    fontSize: 15,
    fontWeight: '600',
    marginTop: 12,
    paddingHorizontal: 28,
    textAlign: 'center',
  },
  errorSub: {
    color: MOBILE_OVERLAY_COLORS.onCameraOverlay,
    opacity: 0.78,
    fontSize: 13,
    marginTop: 6,
    paddingHorizontal: 28,
    textAlign: 'center',
  },
  retryBtn: {
    marginTop: 16,
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderRadius: 999,
    backgroundColor: MOBILE_OVERLAY_COLORS.cameraControlBg,
  },
  retryBtnText: {
    color: MOBILE_OVERLAY_COLORS.onCameraOverlay,
    fontSize: 13,
    fontWeight: '600',
  },
});
