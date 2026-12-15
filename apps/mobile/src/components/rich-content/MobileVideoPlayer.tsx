import React, { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, AppState, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { requireOptionalNativeModule } from 'expo-modules-core';
import type { VideoViewProps } from 'expo-video';
import { isIosUnsupportedVideoFormat } from '../../features/media/nativeFileIo';
import { shareFileSafely } from '../../features/media/safeSharing';
import { tMobile, type MobileLanguage } from '../../i18n';
import { MOBILE_OVERLAY_COLORS } from '../../theme/tokens';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { Reicon } from '../Reicon';

interface ExpoVideoModuleShape {
  useVideoPlayer: typeof import('expo-video').useVideoPlayer;
  VideoView: React.ComponentType<VideoViewProps>;
}

function loadExpoVideoSafe(): ExpoVideoModuleShape | null {
  try {
    if (!requireOptionalNativeModule('ExpoVideo')) {
      return null;
    }
    // Lazy require avoids crashing older dev binaries that lack the native ExpoVideo module.
    const mod = require('expo-video') as Partial<ExpoVideoModuleShape>;
    if (typeof mod.useVideoPlayer === 'function' && mod.VideoView) {
      return mod as ExpoVideoModuleShape;
    }
    return null;
  } catch {
    // Gracefully fall back to Share notice if native module binding is unavailable.
    return null;
  }
}

function NativeExpoVideoStage(props: {
  expoVideo: ExpoVideoModuleShape;
  uri: string;
  name: string;
  mimeType?: string;
  language: MobileLanguage;
  compact?: boolean;
  onShare: () => void;
}) {
  const { expoVideo, uri, name, mimeType, language, compact = false, onShare } = props;
  const { theme } = useMobileTheme();
  const isIosUnsupported = Platform.OS === 'ios' && isIosUnsupportedVideoFormat(name || uri, mimeType);
  const [status, setStatus] = useState<'idle' | 'loading' | 'readyToPlay' | 'error'>('loading');
  const [showBuffering, setShowBuffering] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const player = expoVideo.useVideoPlayer(uri, (instance) => {
    instance.loop = false;
    instance.play();
  });

  // Reset error/status whenever the source URI changes so prior clip state never leaks.
  useEffect(() => {
    setErrorMessage(null);
    setStatus(player.status || 'loading');
  }, [player, uri]);

  useEffect(() => {
    const sub = player.addListener('statusChange', (payload) => {
      setStatus(payload.status);
      if (payload.status === 'error') {
        setErrorMessage(
          isIosUnsupported
            ? tMobile(language, 'mobile.media.videoUnsupportedFormatIos')
            : payload.error?.message || tMobile(language, 'mobile.media.videoLoadFailed'),
        );
      } else {
        setErrorMessage(null);
      }
    });
    // Sync initial status immediately in case the player became readyToPlay/error before the listener attached.
    if (player.status) {
      setStatus(player.status);
      if (player.status === 'error') {
        setErrorMessage(
          isIosUnsupported
            ? tMobile(language, 'mobile.media.videoUnsupportedFormatIos')
            : tMobile(language, 'mobile.media.videoLoadFailed'),
        );
      } else {
        setErrorMessage(null);
      }
    }
    return () => {
      sub.remove();
      try {
        player.pause();
      } catch {
        // Best-effort pause on unmount.
      }
    };
  }, [language, player]);

  // Auto-pause whenever the app moves out of active foreground state.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (nextState) => {
      if (nextState !== 'active') {
        try {
          player.pause();
        } catch {
          // Best-effort pause on background transition.
        }
      }
    });
    return () => sub.remove();
  }, [player]);

  // Delay buffering pill by 400ms so fast local cache loads never flash a spinner.
  useEffect(() => {
    if (status !== 'loading') {
      setShowBuffering(false);
      return;
    }
    const timer = setTimeout(() => setShowBuffering(true), 400);
    return () => clearTimeout(timer);
  }, [status]);

  const handleRetry = useCallback(() => {
    setErrorMessage(null);
    setStatus('loading');
    try {
      player.replace(uri);
      player.play();
    } catch {
      setErrorMessage(tMobile(language, 'mobile.media.videoLoadFailed'));
    }
  }, [language, player, uri]);

  if (status === 'error' || errorMessage) {
    return (
      <View style={[styles.fallbackStage, { backgroundColor: theme.colors.surfaceL2 }]}>
        <Reicon name="alertCircle" color={theme.colors.danger} size={30} boxSize={42} />
        <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '600', marginTop: 10 }} numberOfLines={2}>
          {name}
        </Text>
        <Text style={{ color: theme.colors.muted, fontSize: 13, marginTop: 6, textAlign: 'center' }}>
          {errorMessage ?? tMobile(language, 'mobile.media.videoLoadFailed')}
        </Text>
        <View style={styles.fallbackActions}>
          <Pressable
            onPress={handleRetry}
            style={[styles.pillBtn, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
          >
            <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '600' }}>
              {tMobile(language, 'common.action.retry')}
            </Text>
          </Pressable>
          <Pressable
            onPress={onShare}
            style={[styles.pillBtn, { backgroundColor: theme.colors.ctaNeutral, borderColor: theme.colors.ctaNeutral }]}
          >
            <Text style={{ color: theme.colors.onCtaNeutral, fontSize: 13, fontWeight: '600' }}>
              {tMobile(language, 'mobile.workspace.share')}
            </Text>
          </Pressable>
        </View>
      </View>
    );
  }

  const VideoViewComponent = expoVideo.VideoView;
  return (
    <View style={[styles.playerWrap, compact ? styles.compactPlayerWrap : styles.fullPlayerWrap]}>
      <VideoViewComponent
        player={player}
        style={styles.videoView}
        contentFit="contain"
        nativeControls
        allowsFullscreen
      />
      {showBuffering ? (
        <View style={styles.bufferingPill} pointerEvents="none">
          <ActivityIndicator size="small" color={MOBILE_OVERLAY_COLORS.onCameraOverlay} />
          <Text style={styles.bufferingText}>{tMobile(language, 'mobile.media.videoBuffering')}</Text>
        </View>
      ) : null}
    </View>
  );
}

/**
 * Cross-platform mobile video player powered by `expo-video`, with delayed buffering
 * feedback, automatic pause on dismiss/background, Retry + Share error recovery, and
 * graceful degradation on older binaries lacking the native `ExpoVideo` module.
 */
export function MobileVideoPlayer(props: {
  uri: string;
  name: string;
  mimeType?: string;
  language: MobileLanguage;
  compact?: boolean;
}) {
  const { uri, name, mimeType, language, compact = false } = props;
  const { theme } = useMobileTheme();
  const [sharing, setSharing] = useState(false);
  const expoVideo = loadExpoVideoSafe();

  const handleShare = useCallback(async () => {
    if (sharing) return;
    setSharing(true);
    try {
      await shareFileSafely(uri, {
        mimeType: mimeType || 'video/mp4',
        dialogTitle: name,
      });
    } catch {
      // Best-effort share fallback.
    } finally {
      setSharing(false);
    }
  }, [mimeType, name, sharing, uri]);

  if (!expoVideo) {
    return (
      <View style={[styles.fallbackStage, { backgroundColor: theme.colors.surfaceL2 }]}>
        <Reicon name="film" color={theme.colors.muted} size={30} boxSize={42} />
        <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '600', marginTop: 10 }} numberOfLines={2}>
          {name}
        </Text>
        <Text style={{ color: theme.colors.muted, fontSize: 13, marginTop: 6, textAlign: 'center', lineHeight: 19 }}>
          {tMobile(language, 'mobile.media.videoNativeModuleUnavailable')}
        </Text>
        <Pressable
          disabled={sharing}
          onPress={() => void handleShare()}
          style={[
            styles.pillBtn,
            { marginTop: 14, backgroundColor: theme.colors.ctaNeutral, borderColor: theme.colors.ctaNeutral },
          ]}
        >
          <Text style={{ color: theme.colors.onCtaNeutral, fontSize: 13, fontWeight: '600' }}>
            {tMobile(language, 'mobile.workspace.share')}
          </Text>
        </Pressable>
      </View>
    );
  }

  return (
    <NativeExpoVideoStage
      expoVideo={expoVideo}
      uri={uri}
      name={name}
      mimeType={mimeType}
      language={language}
      compact={compact}
      onShare={() => void handleShare()}
    />
  );
}

const styles = StyleSheet.create({
  playerWrap: {
    width: '100%',
    backgroundColor: MOBILE_OVERLAY_COLORS.cameraBackdrop,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
    position: 'relative',
  },
  fullPlayerWrap: {
    flex: 1,
  },
  compactPlayerWrap: {
    height: 240,
    borderRadius: 12,
  },
  videoView: {
    width: '100%',
    height: '100%',
  },
  bufferingPill: {
    position: 'absolute',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 999,
    backgroundColor: MOBILE_OVERLAY_COLORS.cameraOverlayStrong,
  },
  bufferingText: {
    color: MOBILE_OVERLAY_COLORS.onCameraOverlay,
    fontSize: 12.5,
    fontWeight: '500',
  },
  fallbackStage: {
    flex: 1,
    minHeight: 220,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  fallbackActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginTop: 16,
  },
  pillBtn: {
    paddingHorizontal: 16,
    paddingVertical: 9,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
});
