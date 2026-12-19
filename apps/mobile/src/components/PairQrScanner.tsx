import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, AppState, Linking, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { CameraView, useCameraPermissions, type BarcodeScanningResult } from 'expo-camera';
import * as Haptics from 'expo-haptics';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { parsePairUri, type PairUriPayload } from '@tidehand/remote-protocol';
import { tMobile, translateMobile, type MobileLanguage } from '../i18n';
import { MOBILE_OVERLAY_COLORS } from '../theme/tokens';
import { useMobileTheme } from '../theme/ThemeProvider';
import { Reicon } from './Reicon';
import { useAdaptiveLayout } from './ResponsiveLayout';

export interface PairQrScannerProps {
  language: MobileLanguage;
  onScanned: (payload: PairUriPayload) => void;
  onClose: () => void;
  onSwitchToPaste: () => void;
}

/**
 * Minimal in-app QR scanner backed by `expo-camera` (M04):
 * - Automatically requests camera permission on mount;
 * - Re-checks permission when returning from OS Settings (`AppState: active`);
 * - Debounces duplicate frames and validates `tidehand://pair?v=1...` URIs.
 */
export function PairQrScanner({ language, onScanned, onClose, onSwitchToPaste }: PairQrScannerProps) {
  const insets = useSafeAreaInsets();
  const adaptive = useAdaptiveLayout();
  const isIpad = Platform.OS === 'ios' && Boolean((Platform as { isPad?: boolean }).isPad);
  const { theme } = useMobileTheme();
  const [permission, requestPermission, getPermission] = useCameraPermissions();
  const [invalidHint, setInvalidHint] = useState<string | null>(null);
  const requestedOnceRef = useRef(false);
  const scanLockRef = useRef(false);
  const invalidTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    if (!permission) return;
    if (!permission.granted && permission.canAskAgain && !requestedOnceRef.current) {
      requestedOnceRef.current = true;
      void requestPermission();
    }
  }, [permission, requestPermission]);

  // Re-check camera permission when the user returns from iOS/Android System Settings.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (next) => {
      if (next === 'active' && permission && !permission.granted) {
        void getPermission();
      }
    });
    return () => {
      sub.remove();
      if (invalidTimerRef.current) clearTimeout(invalidTimerRef.current);
    };
  }, [permission, getPermission]);

  const handleBarcodeScanned = useCallback(
    (result: BarcodeScanningResult) => {
      if (scanLockRef.current) return;
      const raw = typeof result.data === 'string' ? result.data.trim() : '';
      if (!raw) return;

      const parsed = parsePairUri(raw);
      if (!parsed) {
        scanLockRef.current = true;
        setInvalidHint(translateMobile(language, 'pairInvalidQr'));
        if (Platform.OS === 'ios') {
          void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning).catch(() => {});
        }
        if (invalidTimerRef.current) clearTimeout(invalidTimerRef.current);
        invalidTimerRef.current = setTimeout(() => {
          scanLockRef.current = false;
          setInvalidHint(null);
        }, 1_600);
        return;
      }

      scanLockRef.current = true;
      if (Platform.OS === 'ios') {
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      }
      onScanned(parsed);
    },
    [language, onScanned],
  );

  if (!permission) {
    return (
      <View style={[styles.centerWrap, { backgroundColor: theme.colors.background }]}>
        <ActivityIndicator size="small" color={theme.colors.accent} />
      </View>
    );
  }

  if (!permission.granted) {
    return (
      <View
        style={[
          styles.permissionWrap,
          {
            backgroundColor: theme.colors.background,
            paddingTop: insets.top + 16,
            paddingBottom: Math.max(insets.bottom, 24),
          },
        ]}
      >
        <View style={styles.topBar}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={tMobile(language, 'common.action.back')}
            onPress={onClose}
            hitSlop={10}
            style={[styles.closeBtn, { backgroundColor: theme.colors.quiet }]}
          >
            <Reicon name="back" color={theme.colors.text} size={18} />
          </Pressable>
        </View>

        <View
          style={[
            styles.permissionContent,
            { width: '100%', maxWidth: adaptive.isWide ? 480 : undefined, alignSelf: 'center' },
          ]}
        >
          <Reicon name="lock" color={theme.colors.muted} size={28} boxSize={40} />
          <Text
            style={{ color: theme.colors.text, fontSize: 20, fontWeight: '700', textAlign: 'center', marginTop: 16 }}
          >
            {translateMobile(language, 'pairCameraDeniedTitle')}
          </Text>
          <Text style={{ color: theme.colors.muted, fontSize: 14, lineHeight: 22, textAlign: 'center', marginTop: 10 }}>
            {translateMobile(language, 'pairCameraDeniedBody')}
          </Text>

          <View style={styles.permissionActions}>
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                if (permission.canAskAgain) {
                  void requestPermission();
                } else {
                  void Linking.openSettings();
                }
              }}
              style={[styles.actionPill, { backgroundColor: theme.colors.action, borderRadius: theme.radius.pill }]}
            >
              <Text style={{ color: theme.colors.onAction, fontSize: 15, fontWeight: '600' }}>
                {translateMobile(language, 'pairOpenSettings')}
              </Text>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              onPress={onSwitchToPaste}
              style={[
                styles.actionPill,
                {
                  backgroundColor: theme.colors.surface,
                  borderColor: theme.colors.fieldBorder,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderRadius: theme.radius.pill,
                },
              ]}
            >
              <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>
                {tMobile(language, 'mobile.pair.enterCodeAction')}
              </Text>
            </Pressable>
          </View>
        </View>
      </View>
    );
  }

  return (
    <View style={styles.cameraRoot}>
      <CameraView
        style={StyleSheet.absoluteFill}
        facing="back"
        barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
        onBarcodeScanned={handleBarcodeScanned}
      />

      <View
        pointerEvents="box-none"
        style={[
          styles.overlay,
          {
            paddingTop: insets.top + 12,
            paddingBottom: Math.max(insets.bottom, 24) + 12,
          },
        ]}
      >
        <View style={styles.topBar}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={tMobile(language, 'common.action.back')}
            onPress={onClose}
            hitSlop={10}
            style={styles.cameraCloseBtn}
          >
            <Reicon name="back" color={MOBILE_OVERLAY_COLORS.onCameraOverlay} size={18} />
          </Pressable>
        </View>

        <View style={styles.reticleWrap} pointerEvents="none">
          <View style={styles.reticleFrame} />
        </View>

        <View style={styles.bottomGuide}>
          <Text style={styles.guideText}>{invalidHint ?? translateMobile(language, 'pairScanGuide')}</Text>
          {isIpad ? (
            <Text style={[styles.guideText, { fontSize: 12.5, opacity: 0.9 }]}>
              {translateMobile(language, 'pairMultitaskingHint')}
            </Text>
          ) : null}
          <Pressable accessibilityRole="button" onPress={onSwitchToPaste} style={styles.pasteFallbackBtn}>
            <Text style={styles.pasteFallbackText}>{tMobile(language, 'mobile.pair.enterCodeAction')}</Text>
          </Pressable>
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  centerWrap: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  permissionWrap: {
    flex: 1,
    paddingHorizontal: 24,
  },
  permissionContent: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 12,
  },
  permissionActions: {
    alignSelf: 'stretch',
    marginTop: 28,
    gap: 12,
  },
  actionPill: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 14,
  },
  cameraRoot: {
    flex: 1,
    backgroundColor: MOBILE_OVERLAY_COLORS.cameraBackdrop,
  },
  overlay: {
    flex: 1,
    justifyContent: 'space-between',
    paddingHorizontal: 20,
  },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  closeBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
  cameraCloseBtn: {
    width: 42,
    height: 42,
    borderRadius: 21,
    backgroundColor: MOBILE_OVERLAY_COLORS.cameraOverlaySurface,
    alignItems: 'center',
    justifyContent: 'center',
  },
  reticleWrap: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  reticleFrame: {
    width: 248,
    height: 248,
    borderRadius: 28,
    borderCurve: 'continuous',
    borderWidth: 2,
    borderColor: MOBILE_OVERLAY_COLORS.cameraFrameBorder,
    backgroundColor: 'transparent',
  },
  bottomGuide: {
    alignItems: 'center',
    gap: 16,
    paddingHorizontal: 12,
  },
  guideText: {
    color: MOBILE_OVERLAY_COLORS.onCameraOverlay,
    fontSize: 14,
    lineHeight: 20,
    textAlign: 'center',
    backgroundColor: MOBILE_OVERLAY_COLORS.cameraOverlayStrong,
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderRadius: 16,
    overflow: 'hidden',
  },
  pasteFallbackBtn: {
    paddingHorizontal: 18,
    paddingVertical: 10,
    borderRadius: 999,
    backgroundColor: MOBILE_OVERLAY_COLORS.cameraControlBg,
  },
  pasteFallbackText: {
    color: MOBILE_OVERLAY_COLORS.onCameraOverlay,
    fontSize: 13.5,
    fontWeight: '600',
  },
});
