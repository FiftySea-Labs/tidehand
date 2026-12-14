import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Linking, Pressable, StyleSheet, Text, View } from 'react-native';
import { Image as ExpoImage } from 'expo-image';
import { classifyLocalImageHref } from '@tidehand/composer-kit';
import { openMobileExternalLink } from '../../features/bots/mobileExternalLink';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useHostSessionStore } from '../../stores/remoteStores';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { classifyImageError, shouldAutoRetryImageOnReconnect, type ImageFailureKind } from './imageRetryPolicy';
import { SimpleMediaPreviewModal, type MobileArtifactPreviewPayload } from './SimpleMediaPreviewModal';
import { Reicon } from '../Reicon';

const SAFE_DATA_IMG_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif|svg\+xml|avif);base64,/i;

function extractSafeHttpsHost(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return null;
    return parsed.hostname;
  } catch {
    return null;
  }
}

export interface MobileResolvedLocalImage {
  uri: string;
  mimeType: string;
  name: string;
  text?: string;
}

/**
 * Renders Markdown images (`![alt](url)` and `[![alt](img)](href)`) on Mobile:
 * - `data:image/*` renders directly via `expo-image` with error/retry & lightbox;
 * - `https://` stays zero-egress behind a tap-to-load gate unless explicitly unlocked;
 * - Workspace-relative local image paths resolve via the read-only host RPC callback.
 */
export const MobileMarkdownImage = React.memo(function MobileMarkdownImage(props: {
  alt: string;
  url: string;
  linkHref?: string;
  language: MobileLanguage;
  remoteImagesEnabled?: boolean;
  onResolveLocalImage?: (path: string) => Promise<MobileResolvedLocalImage | null>;
}) {
  const { theme } = useMobileTheme();
  const isDataUri = useMemo(() => SAFE_DATA_IMG_RE.test(props.url), [props.url]);
  const httpsHost = useMemo(() => extractSafeHttpsHost(props.url), [props.url]);
  const localRef = useMemo(
    () => (!isDataUri && !httpsHost ? classifyLocalImageHref(props.url) : null),
    [httpsHost, isDataUri, props.url],
  );

  const [remoteAllowed, setRemoteAllowed] = useState(Boolean(props.remoteImagesEnabled));
  const [localResolved, setLocalResolved] = useState<MobileResolvedLocalImage | null>(null);
  const [localLoading, setLocalLoading] = useState(false);
  const [localFailed, setLocalFailed] = useState(false);
  const [decodeFailed, setDecodeFailed] = useState(false);
  const [failureKind, setFailureKind] = useState<ImageFailureKind | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const [lightbox, setLightbox] = useState<MobileArtifactPreviewPayload | null>(null);

  const hostOnlineEpoch = useHostSessionStore((s) => s.hostOnlineEpoch);
  const lastOnlineEpochRef = useRef(hostOnlineEpoch);
  const autoRetryCountRef = useRef(0);

  useEffect(() => {
    setRemoteAllowed(Boolean(props.remoteImagesEnabled));
    setLocalResolved(null);
    setLocalFailed(false);
    setDecodeFailed(false);
    setFailureKind(null);
    autoRetryCountRef.current = 0;
  }, [props.url, props.remoteImagesEnabled]);

  // Automatically retry transport-failed images (bounded) once the host transitions back online.
  useEffect(() => {
    const prevEpoch = lastOnlineEpochRef.current;
    lastOnlineEpochRef.current = hostOnlineEpoch;
    if (
      shouldAutoRetryImageOnReconnect({
        failed: localFailed || decodeFailed,
        failureKind,
        autoRetryCount: autoRetryCountRef.current,
        maxAutoRetries: 2,
        prevOnlineEpoch: prevEpoch,
        nextOnlineEpoch: hostOnlineEpoch,
      })
    ) {
      autoRetryCountRef.current += 1;
      setLocalFailed(false);
      setDecodeFailed(false);
      setFailureKind(null);
      setRetryNonce((n) => n + 1);
    }
  }, [decodeFailed, failureKind, hostOnlineEpoch, localFailed]);

  useEffect(() => {
    if (!localRef || !props.onResolveLocalImage) return;
    let cancelled = false;
    setLocalLoading(true);
    setLocalFailed(false);
    void props
      .onResolveLocalImage(localRef.path)
      .then((res) => {
        if (cancelled) return;
        if (res) {
          setLocalResolved(res);
          setFailureKind(null);
          autoRetryCountRef.current = 0;
        } else {
          setLocalFailed(true);
          setFailureKind('transport');
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setLocalFailed(true);
          setFailureKind(classifyImageError(err));
        }
      })
      .finally(() => {
        if (!cancelled) setLocalLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [localRef, props.onResolveLocalImage, retryNonce]);

  const activeUri = isDataUri ? props.url : httpsHost && remoteAllowed ? props.url : localResolved?.uri;

  const displayTitle = props.alt || localRef?.name || httpsHost || 'Image';

  const handlePressImage = () => {
    if (props.linkHref && /^https?:\/\//i.test(props.linkHref)) {
      void openMobileExternalLink(props.linkHref, (u) => Linking.openURL(u));
      return;
    }
    if (!activeUri) return;
    setLightbox({
      name: localResolved?.name ?? displayTitle,
      mimeType: localResolved?.mimeType ?? (props.url.startsWith('data:image/svg') ? 'image/svg+xml' : 'image/png'),
      kind: 'image',
      localUri: activeUri,
      text: localResolved?.text,
    });
  };

  // Remote HTTPS image behind zero-egress gate
  if (httpsHost && !remoteAllowed) {
    return (
      <Pressable
        onPress={() => setRemoteAllowed(true)}
        style={[styles.gateCard, { backgroundColor: theme.colors.surfaceL2, borderColor: theme.colors.border }]}
      >
        <Reicon name="image" color={theme.colors.muted} size={16} boxSize={20} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '500' }} numberOfLines={1}>
            {displayTitle}
          </Text>
          <Text style={{ color: theme.colors.muted, fontSize: 11.5 }} numberOfLines={1}>
            {httpsHost}
          </Text>
        </View>
        <View style={[styles.loadPill, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}>
          <Text style={{ color: theme.colors.text, fontSize: 12, fontWeight: '600' }}>
            {tMobile(props.language, 'common.media.loadRemoteImage')}
          </Text>
        </View>
      </Pressable>
    );
  }

  // Local workspace image loading or unavailable
  if (localRef && !localResolved) {
    return (
      <View style={[styles.gateCard, { backgroundColor: theme.colors.surfaceL2, borderColor: theme.colors.border }]}>
        <Reicon
          name={localFailed ? 'alertCircle' : 'image'}
          color={localFailed ? theme.colors.danger : theme.colors.muted}
          size={16}
          boxSize={20}
        />
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '500' }} numberOfLines={1}>
            {displayTitle}
          </Text>
          <Text style={{ color: theme.colors.muted, fontSize: 11.5 }} numberOfLines={1}>
            {localLoading
              ? tMobile(props.language, 'common.media.loadingImage')
              : localFailed
                ? tMobile(props.language, 'common.media.imageDecodeFailed')
                : localRef.name}
          </Text>
        </View>
        {localFailed && props.onResolveLocalImage ? (
          <Pressable
            onPress={() => {
              autoRetryCountRef.current = 0;
              setFailureKind(null);
              setRetryNonce((n) => n + 1);
            }}
            style={[styles.loadPill, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
          >
            <Text style={{ color: theme.colors.text, fontSize: 12, fontWeight: '600' }}>
              {tMobile(props.language, 'common.action.retry')}
            </Text>
          </Pressable>
        ) : null}
      </View>
    );
  }

  // Unsupported URL scheme (e.g. plaintext http:// or invalid URI)
  if (!activeUri) {
    return (
      <View style={[styles.gateCard, { backgroundColor: theme.colors.surfaceL2, borderColor: theme.colors.border }]}>
        <Reicon name="image" color={theme.colors.muted} size={15} boxSize={18} />
        <Text style={{ color: theme.colors.muted, fontSize: 12.5, flex: 1 }} numberOfLines={1}>
          {displayTitle}
        </Text>
      </View>
    );
  }

  if (decodeFailed) {
    return (
      <View style={[styles.gateCard, { backgroundColor: theme.colors.surfaceL2, borderColor: theme.colors.border }]}>
        <Reicon name="alertCircle" color={theme.colors.danger} size={16} boxSize={20} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '500' }} numberOfLines={1}>
            {displayTitle}
          </Text>
          <Text style={{ color: theme.colors.muted, fontSize: 11.5 }}>
            {tMobile(props.language, 'common.media.imageDecodeFailed')}
          </Text>
        </View>
        <Pressable
          onPress={() => {
            autoRetryCountRef.current = 0;
            setDecodeFailed(false);
            setFailureKind(null);
            setRetryNonce((n) => n + 1);
          }}
          style={[styles.loadPill, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
        >
          <Text style={{ color: theme.colors.text, fontSize: 12, fontWeight: '600' }}>
            {tMobile(props.language, 'common.action.retry')}
          </Text>
        </Pressable>
      </View>
    );
  }

  return (
    <>
      <View style={styles.figureWrap}>
        <Pressable
          onPress={handlePressImage}
          style={[styles.imageFrame, { backgroundColor: theme.colors.surfaceL2, borderColor: theme.colors.border }]}
        >
          <ExpoImage
            key={`${activeUri}:${retryNonce}`}
            source={{ uri: activeUri }}
            style={styles.image}
            contentFit="contain"
            cachePolicy="memory-disk"
            onError={(ev) => {
              setDecodeFailed(true);
              setFailureKind(classifyImageError(ev?.error));
            }}
          />
        </Pressable>
        {props.alt ? (
          <Text style={{ color: theme.colors.muted, fontSize: 12, paddingHorizontal: 2 }} numberOfLines={2}>
            {props.alt}
          </Text>
        ) : null}
      </View>
      <SimpleMediaPreviewModal payload={lightbox} language={props.language} onClose={() => setLightbox(null)} />
    </>
  );
});

const styles = StyleSheet.create({
  figureWrap: { gap: 4 },
  imageFrame: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
    width: '100%',
    minHeight: 160,
    maxHeight: 320,
    alignItems: 'center',
    justifyContent: 'center',
  },
  image: {
    width: '100%',
    height: 240,
  },
  gateCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
  },
  loadPill: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
});
