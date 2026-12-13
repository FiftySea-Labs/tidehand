import { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  AppState,
  Image,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';
import * as Haptics from 'expo-haptics';
import { useLocalSearchParams, usePathname, useRouter } from 'expo-router';
import Animated, {
  cancelAnimation,
  Easing,
  FadeIn,
  FadeOut,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withSequence,
  withTiming,
} from 'react-native-reanimated';
import { SafeAreaView } from 'react-native-safe-area-context';
import type { PairUriPayload } from '@tidehand/remote-protocol';
import { useShallow } from 'zustand/react/shallow';
import { ClaspTideMark } from '../../src/components/ClaspTideMark';
import { PairAmbientBackdrop } from '../../src/components/PairAmbientBackdrop';
import { PairCodeInputSheet } from '../../src/components/PairCodeInputSheet';
import { PairOnboardingStepsCard } from '../../src/components/PairOnboardingStepsCard';
import { PairQrScanner } from '../../src/components/PairQrScanner';
import { Reicon } from '../../src/components/Reicon';
import { useAdaptiveLayout } from '../../src/components/ResponsiveLayout';
import { useRemoteActions } from '../../src/context/RemoteAppContext';
import { resolveTabReturnAction } from '../../src/features/navigation/tabletShell';
import { formatPairCountdown } from '../../src/features/pairing/pairCountdown';
import { formatMobileError, tMobile, translateMobile, type MobileLanguage } from '../../src/i18n';
import { useHostSessionStore } from '../../src/stores/remoteStores';
import { MOBILE_OVERLAY_COLORS } from '../../src/theme/tokens';
import { useMobileTheme } from '../../src/theme/ThemeProvider';
import { consumePendingPairPayload, subscribePendingPair } from '../../src/transport/pairIntentStore';

const HERO_LIGHT = require('../../assets/onboarding/pair-hero-light.png');
const HERO_DARK = require('../../assets/onboarding/pair-hero-dark.png');

function formatVerifyCodeSpaced(code: string): string {
  const clean = code.replace(/\s+/g, '');
  if (clean.length === 6) {
    return `${clean.slice(0, 3)} ${clean.slice(3)}`;
  }
  return code;
}

function formatPairingError(language: MobileLanguage, errorCode?: string): string | null {
  if (!errorCode) return null;
  switch (errorCode) {
    case 'PAIR_EXPIRED':
      return translateMobile(language, 'pairExpired');
    case 'PAIR_REJECTED':
      return translateMobile(language, 'pairRejected');
    case 'PAIR_HOST_MISMATCH':
      return translateMobile(language, 'pairHostMismatch');
    case 'PAIR_CODE_INVALID':
    case 'PAIR_PROOF_MISMATCH':
      return translateMobile(language, 'pairCodeInvalid');
    case 'PAIR_ENDPOINT_UNREACHABLE':
      return translateMobile(language, 'pairUnreachable');
    case 'PAIR_HOST_OFFLINE':
      return tMobile(language, 'mobile.pair.errorHostOffline');
    case 'INVALID_RELAY_URL':
      return tMobile(language, 'mobile.pair.errorInvalidCustomEndpoint');
    case 'RATE_LIMITED':
      return tMobile(language, 'mobile.pair.errorRateLimited');
    case 'SHORT_CODE_UNAVAILABLE':
      return tMobile(language, 'mobile.pair.errorShortCodeUnavailable');
    case 'PINNED_TRANSPORT_UNAVAILABLE':
    case 'INVALID_RELAY_PIN':
    case 'RELAY_TLS_PIN_MISMATCH':
      return formatMobileError(language, errorCode).message;
    default:
      return errorCode;
  }
}

export default function PairScreen() {
  const router = useRouter();
  const pathname = usePathname();
  const { from } = useLocalSearchParams<{ from?: string }>();
  const adaptive = useAdaptiveLayout();
  const { height: windowHeight } = useWindowDimensions();
  const { theme, presetId } = useMobileTheme();
  const { language, pairingState, hostPoolEntries, demoMode } = useHostSessionStore(
    useShallow((s) => ({
      language: s.language,
      pairingState: s.pairingState,
      hostPoolEntries: s.hostPoolEntries,
      demoMode: s.demoMode,
    })),
  );
  const { pairWithPayload, pairWithShortCode, cancelPairing, enterDemoMode } = useRemoteActions();
  const [scanOpen, setScanOpen] = useState(false);
  const [codeSheetOpen, setCodeSheetOpen] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [appActive, setAppActive] = useState(() => AppState.currentState === 'active');

  useEffect(() => {
    const sub = AppState.addEventListener('change', (nextState) => {
      setAppActive(nextState === 'active');
    });
    return () => sub.remove();
  }, []);

  const compact = windowHeight < 700;
  const fromDemo = from === 'demo' && demoMode;
  const canNavigateBack = fromDemo || hostPoolEntries.length > 0;
  const showDemoEntry = !fromDemo && hostPoolEntries.length === 0;
  const useVectorHero = presetId === 'high-contrast';

  // Gentle vertical floating motion for the sculptural hero medallion; pauses in background or scanner view.
  const heroFloatY = useSharedValue(0);
  useEffect(() => {
    if (theme.reduceMotion || !appActive || scanOpen) {
      cancelAnimation(heroFloatY);
      heroFloatY.value = 0;
      return;
    }
    heroFloatY.value = withRepeat(
      withSequence(
        withTiming(-3.5, { duration: 2400, easing: Easing.inOut(Easing.sin) }),
        withTiming(3.5, { duration: 2400, easing: Easing.inOut(Easing.sin) }),
      ),
      -1,
      true,
    );
    return () => {
      cancelAnimation(heroFloatY);
    };
  }, [appActive, heroFloatY, scanOpen, theme.reduceMotion]);

  const heroFloatStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: heroFloatY.value }],
  }));

  const activeExpiresAt = pairingState.expiresAt;
  const countdown = formatPairCountdown(activeExpiresAt, nowMs);

  useEffect(() => {
    if (!activeExpiresAt) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [activeExpiresAt]);

  const navigateToWorkspace = useCallback(() => {
    if (Platform.OS === 'ios') {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
    }
    const navAction = resolveTabReturnAction(pathname, router.canDismiss());
    if (navAction === 'dismissTo') {
      router.dismissTo('/(tabs)/bots');
    } else if (navAction === 'replace') {
      router.replace('/(tabs)/bots');
    } else {
      router.navigate('/(tabs)/bots');
    }
  }, [pathname, router]);

  const runPair = useCallback(
    async (payload: PairUriPayload, method: 'qr' | 'manual' = 'qr') => {
      setLocalError(null);
      setScanOpen(false);
      setCodeSheetOpen(false);
      const ok = await pairWithPayload(payload, { method });
      if (ok) {
        navigateToWorkspace();
      }
    },
    [navigateToWorkspace, pairWithPayload],
  );

  const runShortCodePair = useCallback(
    async (shortCode: string, customEndpoint?: string) => {
      setLocalError(null);
      setCodeSheetOpen(false);
      const ok = await pairWithShortCode(shortCode, { customEndpoint });
      if (ok) {
        navigateToWorkspace();
      }
    },
    [navigateToWorkspace, pairWithShortCode],
  );

  const handleEnterDemo = useCallback(() => {
    if (Platform.OS === 'ios') {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    }
    enterDemoMode();
    router.replace('/(tabs)/bots');
  }, [enterDemoMode, router]);

  const handleBackPress = useCallback(() => {
    if (router.canGoBack()) {
      router.back();
    } else {
      router.replace('/(tabs)/bots');
    }
  }, [router]);

  useEffect(() => {
    const existing = consumePendingPairPayload();
    if (existing) {
      void runPair(existing);
    }

    return subscribePendingPair(() => {
      const next = consumePendingPairPayload();
      if (next) void runPair(next);
    });
  }, [runPair]);

  const busy =
    pairingState.phase === 'resolving' ||
    pairingState.phase === 'submitting' ||
    pairingState.phase === 'handshaking' ||
    pairingState.phase === 'awaiting_approval' ||
    pairingState.phase === 'connecting';

  if (scanOpen && !busy) {
    return (
      <PairQrScanner
        language={language}
        onScanned={(payload) => void runPair(payload, 'qr')}
        onClose={() => setScanOpen(false)}
        onSwitchToPaste={() => {
          setScanOpen(false);
          setCodeSheetOpen(true);
        }}
      />
    );
  }

  const displayedError = localError ?? formatPairingError(language, pairingState.errorCode);
  const heroSize = compact ? 72 : 82;
  const heroRadius = compact ? 20 : 24;

  return (
    <SafeAreaView style={[styles.root, { backgroundColor: theme.colors.background }]} testID="pair.screen">
      <PairAmbientBackdrop active={busy} focalRatio={compact ? 0.16 : 0.19} />

      {canNavigateBack ? (
        <View style={[styles.topBar, { paddingHorizontal: adaptive.isWide ? 28 : 16 }]}>
          <Pressable
            testID="pair.backButton"
            onPress={handleBackPress}
            hitSlop={8}
            style={({ pressed }) => [
              styles.backPill,
              {
                backgroundColor: theme.colors.surfaceL2,
                borderColor: theme.colors.border,
                opacity: pressed ? 0.72 : 1,
              },
            ]}
          >
            <Reicon name="back" color={theme.colors.text} size={14} boxSize={16} />
            <Text
              style={{
                color: theme.colors.text,
                fontFamily: theme.typography.fontMedium,
                fontSize: 13.5,
              }}
            >
              {fromDemo ? tMobile(language, 'mobile.pair.backToDemo') : tMobile(language, 'common.action.back')}
            </Text>
          </Pressable>
        </View>
      ) : null}

      <ScrollView
        showsVerticalScrollIndicator={false}
        contentContainerStyle={[
          styles.scroll,
          {
            paddingHorizontal: adaptive.isWide ? 40 : 22,
            paddingTop: canNavigateBack ? (compact ? 6 : 12) : compact ? 12 : 18,
            paddingBottom: compact ? 12 : 16,
            width: '100%',
            maxWidth: adaptive.isWide ? 520 : undefined,
            alignSelf: 'center',
          },
        ]}
      >
        {/* Sculptural Hero Centerpiece */}
        <View style={styles.heroHeader}>
          <Animated.View
            style={[
              styles.heroFrame,
              heroFloatStyle,
              {
                width: heroSize,
                height: heroSize,
                borderRadius: heroRadius,
                backgroundColor: theme.colors.surfaceL3,
                borderColor: theme.colors.fieldBorder,
                shadowColor: MOBILE_OVERLAY_COLORS.shadow,
              },
            ]}
          >
            {useVectorHero ? (
              <ClaspTideMark size={heroSize * 0.56} />
            ) : (
              <Image
                source={theme.scheme === 'dark' ? HERO_DARK : HERO_LIGHT}
                style={{
                  width: heroSize - 2,
                  height: heroSize - 2,
                  borderRadius: heroRadius - 1,
                }}
                resizeMode="cover"
              />
            )}
          </Animated.View>

          <Text
            style={[
              styles.headline,
              {
                color: theme.colors.text,
                fontFamily: theme.typography.fontBold,
                fontSize: compact ? 24 : 28,
                marginTop: compact ? 12 : 16,
              },
            ]}
          >
            {translateMobile(language, 'pairTitle')}
          </Text>

          <Text
            style={[
              styles.subtitle,
              {
                color: theme.colors.muted,
                fontFamily: theme.typography.fontRegular,
                fontSize: compact ? 13.5 : 14.5,
                lineHeight: compact ? 20 : 21,
                marginTop: 7,
              },
            ]}
          >
            {tMobile(language, 'mobile.pair.heroSubtitle')}
          </Text>
        </View>

        {/* Active Pairing Handshake / Verification L3 Card */}
        {busy || pairingState.verifyCode ? (
          <Animated.View
            entering={theme.reduceMotion ? undefined : FadeIn.duration(220)}
            exiting={theme.reduceMotion ? undefined : FadeOut.duration(140)}
            testID="pair.activeCard"
            style={[
              styles.verifyCard,
              {
                backgroundColor: theme.colors.surfaceL3,
                borderColor: theme.colors.fieldBorder,
                shadowColor: MOBILE_OVERLAY_COLORS.shadow,
                marginTop: compact ? 20 : 26,
              },
            ]}
          >
            {pairingState.verifyCode ? (
              <>
                {pairingState.method === 'short_code' ? (
                  <View style={styles.verifyMethodRow}>
                    <View style={[styles.statusDot, { backgroundColor: theme.colors.success }]} />
                    <Text
                      style={{
                        color: theme.colors.textSecondary,
                        fontFamily: theme.typography.fontMedium,
                        fontSize: 12,
                      }}
                    >
                      {tMobile(language, 'mobile.pair.shortCodeHandshakeReady')}
                    </Text>
                  </View>
                ) : null}

                <Text
                  style={{
                    color: theme.colors.muted,
                    fontFamily: theme.typography.fontSemiBold,
                    fontSize: 12,
                    letterSpacing: 0.4,
                    marginTop: pairingState.method === 'short_code' ? 10 : 0,
                  }}
                >
                  {translateMobile(language, 'pairVerifyTitle')}
                </Text>

                <Text
                  selectable
                  style={{
                    color: theme.colors.text,
                    fontFamily: theme.typography.fontBold,
                    fontSize: 38,
                    letterSpacing: 6,
                    marginTop: 12,
                    fontVariant: ['tabular-nums'],
                  }}
                >
                  {formatVerifyCodeSpaced(pairingState.verifyCode)}
                </Text>

                <View style={[styles.statusRow, { marginTop: 16 }]}>
                  {busy ? <ActivityIndicator size="small" color={theme.colors.accent} /> : null}
                  <Text
                    style={{
                      color: theme.colors.textSecondary,
                      fontFamily: theme.typography.fontMedium,
                      fontSize: 13.5,
                    }}
                  >
                    {pairingState.phase === 'awaiting_approval'
                      ? tMobile(language, 'mobile.pair.waitingForApprovalOnMac')
                      : pairingState.phase === 'connecting'
                        ? tMobile(language, 'mobile.pair.establishingEncryptedSession')
                        : (pairingState.hostHint ?? '')}
                  </Text>
                </View>

                {countdown ? (
                  <Text
                    testID="pair.countdown"
                    style={{
                      color: countdown.expired ? theme.colors.danger : theme.colors.muted,
                      fontFamily: theme.typography.fontMedium,
                      fontSize: 12,
                      marginTop: 8,
                      fontVariant: ['tabular-nums'],
                    }}
                  >
                    {countdown.expired
                      ? tMobile(language, 'mobile.pair.pairingQrExpiredRefreshOn')
                      : tMobile(language, 'mobile.pair.qrExpiresIn', { label: countdown.label })}
                  </Text>
                ) : null}
              </>
            ) : (
              <View style={styles.resolvingWrap}>
                <ActivityIndicator size="large" color={theme.colors.accent} />
                <Text
                  style={{
                    color: theme.colors.text,
                    fontFamily: theme.typography.fontSemiBold,
                    fontSize: 16,
                    marginTop: 16,
                  }}
                >
                  {pairingState.phase === 'resolving'
                    ? tMobile(language, 'mobile.pair.resolvingShortCode')
                    : pairingState.phase === 'handshaking'
                      ? tMobile(language, 'mobile.pair.handshakingWithMac')
                      : tMobile(language, 'mobile.pair.connectingToMac')}
                </Text>
                <Text
                  style={{
                    color: theme.colors.muted,
                    fontFamily: theme.typography.fontRegular,
                    fontSize: 13,
                    textAlign: 'center',
                    marginTop: 6,
                    lineHeight: 19,
                  }}
                >
                  {tMobile(language, 'mobile.pair.verifyingSecureChannel')}
                </Text>
              </View>
            )}

            {busy ? (
              <Pressable
                testID="pair.cancelButton"
                onPress={cancelPairing}
                hitSlop={8}
                style={({ pressed }) => [
                  styles.cancelPill,
                  {
                    backgroundColor: theme.colors.quiet,
                    borderColor: theme.colors.border,
                    opacity: pressed ? 0.72 : 1,
                    marginTop: 18,
                  },
                ]}
              >
                <Text
                  style={{
                    color: theme.colors.textSecondary,
                    fontFamily: theme.typography.fontMedium,
                    fontSize: 13.5,
                  }}
                >
                  {translateMobile(language, 'pairCancel')}
                </Text>
              </Pressable>
            ) : null}
          </Animated.View>
        ) : (
          /* Idle Onboarding Flow: 3-Step Guide + Primary/Secondary CTAs + Demo Entry */
          <Animated.View
            entering={theme.reduceMotion ? undefined : FadeIn.duration(200)}
            style={{ marginTop: compact ? 14 : 18 }}
          >
            <PairOnboardingStepsCard language={language} compact={compact} />

            {displayedError ? (
              <View
                testID="pair.errorBanner"
                style={[
                  styles.errorCard,
                  {
                    backgroundColor: theme.colors.surfaceL2,
                    borderColor: theme.colors.border,
                    marginTop: 14,
                  },
                ]}
              >
                <Reicon name="alertCircle" color={theme.colors.danger} size={16} boxSize={20} />
                <Text
                  style={{
                    color: theme.colors.text,
                    fontFamily: theme.typography.fontRegular,
                    fontSize: 13,
                    lineHeight: 19,
                    flex: 1,
                  }}
                >
                  {displayedError}
                </Text>
              </View>
            ) : null}

            <View style={{ marginTop: compact ? 14 : 18, gap: 10 }}>
              <Pressable
                testID="pair.scanButton"
                onPress={() => {
                  if (Platform.OS === 'ios') {
                    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
                  }
                  setLocalError(null);
                  setScanOpen(true);
                }}
                style={({ pressed }) => [
                  styles.primaryBtn,
                  {
                    backgroundColor: theme.colors.action,
                    borderRadius: theme.radius.pill,
                    opacity: pressed ? 0.88 : 1,
                    transform: [{ scale: pressed ? 0.988 : 1 }],
                  },
                ]}
              >
                <Reicon name="qrCode" color={theme.colors.onAction} size={17} boxSize={20} />
                <Text
                  style={{
                    color: theme.colors.onAction,
                    fontFamily: theme.typography.fontSemiBold,
                    fontSize: 15.5,
                  }}
                >
                  {translateMobile(language, 'pairScanAction')}
                </Text>
              </Pressable>

              <Pressable
                testID="pair.pasteButton"
                onPress={() => {
                  if (Platform.OS === 'ios') {
                    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
                  }
                  setLocalError(null);
                  setCodeSheetOpen(true);
                }}
                style={({ pressed }) => [
                  styles.secondaryBtn,
                  {
                    backgroundColor: theme.colors.surfaceL2,
                    borderColor: theme.colors.fieldBorder,
                    borderRadius: theme.radius.pill,
                    opacity: pressed ? 0.8 : 1,
                    transform: [{ scale: pressed ? 0.99 : 1 }],
                  },
                ]}
              >
                <Reicon name="keyboard" color={theme.colors.text} size={16} boxSize={20} />
                <Text
                  style={{
                    color: theme.colors.text,
                    fontFamily: theme.typography.fontMedium,
                    fontSize: 15,
                  }}
                >
                  {tMobile(language, 'mobile.pair.enterCodeAction')}
                </Text>
              </Pressable>
            </View>

            {showDemoEntry ? (
              <Pressable
                testID="pair.demoButton"
                onPress={handleEnterDemo}
                hitSlop={10}
                style={({ pressed }) => [
                  styles.demoEntryBtn,
                  {
                    marginTop: compact ? 10 : 12,
                    opacity: pressed ? 0.65 : 1,
                  },
                ]}
              >
                <Reicon name="sparkles" color={theme.colors.accent} size={15} boxSize={18} />
                <Text
                  style={{
                    color: theme.colors.accent,
                    fontFamily: theme.typography.fontMedium,
                    fontSize: 14,
                  }}
                >
                  {tMobile(language, 'mobile.pair.tryDemoMode')}
                </Text>
              </Pressable>
            ) : null}
          </Animated.View>
        )}

        {/* Quiet End-to-End Privacy Footnote */}
        <View
          style={[
            styles.footerNote,
            {
              borderTopColor: theme.colors.border,
              marginTop: compact ? 14 : 18,
              paddingTop: compact ? 12 : 14,
            },
          ]}
        >
          <Reicon name="lock" color={theme.colors.muted} size={13} boxSize={16} />
          <Text
            style={{
              color: theme.colors.muted,
              fontFamily: theme.typography.fontRegular,
              fontSize: 12,
              lineHeight: 17.5,
              flex: 1,
            }}
          >
            {tMobile(language, 'mobile.pair.accountlessLanDirectFirstEd25519')}
          </Text>
        </View>
      </ScrollView>

      <PairCodeInputSheet
        visible={codeSheetOpen}
        language={language}
        busy={busy}
        onClose={() => setCodeSheetOpen(false)}
        onSubmitShortCode={(code, endpoint) => void runShortCodePair(code, endpoint)}
        onSubmitPairUri={(payload) => void runPair(payload, 'manual')}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  topBar: {
    paddingTop: 6,
    paddingBottom: 2,
    flexDirection: 'row',
    alignItems: 'center',
  },
  backPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 9999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  scroll: {
    flexGrow: 1,
    justifyContent: 'center',
  },
  heroHeader: {
    alignItems: 'center',
  },
  heroFrame: {
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: StyleSheet.hairlineWidth,
    borderCurve: 'continuous',
    shadowOffset: { width: 0, height: 10 },
    shadowOpacity: 0.14,
    shadowRadius: 22,
    elevation: 4,
    overflow: 'hidden',
  },
  headline: {
    textAlign: 'center',
    letterSpacing: -0.6,
  },
  subtitle: {
    textAlign: 'center',
    maxWidth: 320,
  },
  verifyCard: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 22,
    borderCurve: 'continuous',
    paddingVertical: 24,
    paddingHorizontal: 22,
    alignItems: 'center',
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.08,
    shadowRadius: 18,
    elevation: 3,
  },
  verifyMethodRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  statusDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  statusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  resolvingWrap: {
    alignItems: 'center',
    paddingVertical: 10,
    paddingHorizontal: 8,
  },
  cancelPill: {
    paddingHorizontal: 18,
    paddingVertical: 9,
    borderRadius: 9999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  errorCard: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    borderRadius: 14,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  primaryBtn: {
    minHeight: 52,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingHorizontal: 20,
  },
  secondaryBtn: {
    minHeight: 50,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingHorizontal: 20,
    borderWidth: StyleSheet.hairlineWidth,
  },
  demoEntryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingVertical: 8,
    alignSelf: 'center',
  },
  footerNote: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
});
