import React, { useRef, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { Image as ExpoImage } from 'expo-image';
import { resolveLinkFaviconTarget, type ClassifiedInlineLink } from '@tidehand/composer-kit';
import {
  applyMobileFaviconError,
  applyMobileFaviconLoadResult,
  resolveMobileFaviconRenderState,
  type MobileFaviconLoadState,
} from '../features/bots/mobileLinkFaviconCache';

export interface InlineLinkFaviconProps {
  classified: ClassifiedInlineLink;
  /** Render the local fallback icon directly without attempting a favicon request (e.g. copied check or active streaming tail). */
  disabled?: boolean;
  /** Icon visual size in dp inside the fixed `boxSize × boxSize` slot. */
  size: number;
  /** Outer fixed square slot size in dp to keep inline text metrics completely stable. */
  boxSize?: number;
  /** Optional light neutral pill backing behind loaded favicons in dark mode (WCAG >= 4.5:1 for #000000). */
  darkBackingColor?: string;
  fallback: React.ReactNode;
}

/**
 * Renders a website's root `/favicon.ico` via `expo-image` overlaid on top of TideHand's
 * local brand/semantic fallback icon. Keeps the fallback visible until this mounted image
 * instance confirms `onLoad` for the current URL, hides the image (`opacity: 0`) until
 * loaded to avoid ghosting, isolates recycled cells with `key` + `recyclingKey`, and
 * caches failed origins in memory so 404 hosts are not retried repeatedly.
 */
export const InlineLinkFavicon = React.memo(function InlineLinkFavicon({
  classified,
  disabled = false,
  size,
  boxSize = 13,
  darkBackingColor,
  fallback,
}: InlineLinkFaviconProps) {
  const target = disabled ? null : resolveLinkFaviconTarget(classified);
  const origin = target?.origin ?? null;
  const faviconUrl = target?.url ?? null;

  const activeUrlRef = useRef<string | null>(faviconUrl);
  activeUrlRef.current = faviconUrl;

  const [loadState, setLoadState] = useState<MobileFaviconLoadState | null>(null);
  const { shouldRenderImage, isLoaded } = resolveMobileFaviconRenderState({
    origin,
    faviconUrl,
    loadState,
  });

  const useDarkPill = Boolean(darkBackingColor && darkBackingColor !== 'transparent' && isLoaded);
  const imageSize = useDarkPill ? Math.max(9, size - 2) : size;
  const wrapSize = useDarkPill ? Math.min(boxSize, size + 1) : size;

  return (
    <View
      pointerEvents="none"
      accessible={false}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[styles.slot, { width: boxSize, height: boxSize }]}
    >
      {isLoaded ? null : fallback}
      {shouldRenderImage && origin && faviconUrl ? (
        <View
          style={[
            styles.imageWrap,
            {
              width: wrapSize,
              height: wrapSize,
              borderRadius: useDarkPill ? 3 : 2.5,
              opacity: isLoaded ? 1 : 0,
            },
            useDarkPill ? { backgroundColor: darkBackingColor } : null,
          ]}
        >
          <ExpoImage
            key={faviconUrl}
            recyclingKey={faviconUrl}
            source={{ uri: faviconUrl }}
            contentFit="contain"
            cachePolicy="memory-disk"
            transition={0}
            style={{ width: imageSize, height: imageSize, borderRadius: useDarkPill ? 2 : 2.5 }}
            onLoad={(event) => {
              const source = event?.source;
              setLoadState((prev) =>
                applyMobileFaviconLoadResult({
                  prev,
                  activeUrl: activeUrlRef.current,
                  callbackOrigin: origin,
                  callbackUrl: faviconUrl,
                  width: source?.width,
                  height: source?.height,
                }),
              );
            }}
            onError={() => {
              setLoadState((prev) =>
                applyMobileFaviconError({
                  prev,
                  activeUrl: activeUrlRef.current,
                  callbackOrigin: origin,
                  callbackUrl: faviconUrl,
                }),
              );
            }}
          />
        </View>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  slot: {
    alignItems: 'center',
    justifyContent: 'center',
    position: 'relative',
  },
  imageWrap: {
    position: 'absolute',
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
});
