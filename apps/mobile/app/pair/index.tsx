import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  ActivityIndicator,
  BackHandler,
  Platform,
  Pressable,
  ScrollView,
  Text,
  View,
} from 'react-native';
import * as Haptics from 'expo-haptics';
import { useNavigation, usePathname, useRouter } from 'expo-router';
import { useIsFocused } from '@react-navigation/native';
import { SafeAreaView } from 'react-native-safe-area-context';
import type { PairUriPayload } from '@tidehand/remote-protocol';
import { useShallow } from 'zustand/react/shallow';
import { ClaspTideMark } from '../../src/components/ClaspTideMark';
import { PairCodeInputSheet } from '../../src/components/PairCodeInputSheet';
import { PairQrScanner } from '../../src/components/PairQrScanner';
import { useRemoteActions } from '../../src/context/RemoteAppContext';
import type { PairingProgressState } from '../../src/context/remote-app/types';
import { resolveTabReturnAction } from '../../src/features/navigation/tabletShell';
import {
  firstPage,
  pairingPage,
  resolvePairHardwareBackAction,
  TOUR_STORAGE_KEY,
  TOUR_VERSION,
  transition,
  type Tour,
} from '../../src/features/onboarding/voyage/model';
import { Voyage } from '../../src/features/onboarding/voyage/Voyage';
import { PairHelp } from '../../src/features/onboarding/voyage/PairHelp';
import { formatPairCountdown } from '../../src/features/pairing/pairCountdown';
import { LanguagePickerModal } from '../../src/features/settings/components/LanguagePickerModal';
import { formatMobileError, tMobile, translateMobile, type MobileLanguage } from '../../src/i18n';
import { useHostSessionStore } from '../../src/stores/remoteStores';
import { useMobileTheme } from '../../src/theme/ThemeProvider';
import {
  consumePendingPairPayload,
  peekPendingPairPayload,
  subscribePendingPair,
} from '../../src/transport/pairIntentStore';
import { getSharedMobilePrefsStorage } from '../../src/transport/persistentStorage';

const prefs = getSharedMobilePrefsStorage();
type Panel = 'scan' | 'code' | 'help' | 'language' | null;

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
      return tMobile(language, 'mobile.onboarding.voyage.pairFailure');
  }
}

function PairProgress({
  state,
  language,
  onCancel,
}: {
  state: PairingProgressState;
  language: MobileLanguage;
  onCancel: () => void;
}) {
  const {
    theme: { colors: c, typography: f },
  } = useMobileTheme();
  const [now, setNow] = useState(Date.now);
  const { phase, expiresAt } = state;
  useEffect(() => {
    if (!expiresAt) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [expiresAt]);
  const countdown = formatPairCountdown(expiresAt, now);
  const code = phase === 'awaiting_approval' ? state.verifyCode : undefined;
  const cleanCode = code ? code.replace(/\s+/g, '') : undefined;
  const status =
    phase === 'resolving'
      ? 'mobile.pair.resolvingShortCode'
      : phase === 'handshaking'
        ? 'mobile.pair.handshakingWithMac'
        : phase === 'awaiting_approval'
          ? 'mobile.pair.waitingForApprovalOnMac'
          : phase === 'connecting' || phase === 'connected'
            ? 'mobile.pair.establishingEncryptedSession'
            : 'mobile.pair.connectingToMac';
  const lastAnnouncedRef = useRef<string | null>(null);
  useEffect(() => {
    const key = cleanCode ? `code:${cleanCode}` : `phase:${phase}`;
    if (lastAnnouncedRef.current === key) return;
    lastAnnouncedRef.current = key;
    const announcement = cleanCode
      ? `${translateMobile(language, 'pairVerifyTitle')}. ${cleanCode.split('').join(' ')}. ${tMobile(language, 'mobile.onboarding.voyage.verify')}`
      : tMobile(language, status);
    AccessibilityInfo.announceForAccessibility(announcement);
  }, [cleanCode, language, phase, status]);
  return (
    <ScrollView contentContainerStyle={{ flexGrow: 1, justifyContent: 'center', padding: 24, alignItems: 'center' }}>
      <ClaspTideMark size={64} />
      <View
        testID="pair.activeCard"
        style={{
          maxWidth: 440,
          width: '100%',
          padding: 22,
          borderRadius: 20,
          alignItems: 'center',
          marginTop: 22,
          gap: 16,
          backgroundColor: c.surfaceL3,
          borderColor: c.fieldBorder,
          borderWidth: 1,
        }}
      >
        <Text
          accessibilityRole="header"
          accessibilityLiveRegion="polite"
          style={{ textAlign: 'center', fontFamily: f.fontSemiBold, fontSize: 19, color: c.text }}
        >
          {code ? translateMobile(language, 'pairVerifyTitle') : tMobile(language, status)}
        </Text>
        {cleanCode && code ? (
          <Text
            accessible
            accessibilityLabel={cleanCode.split('').join(' ')}
            style={{
              fontFamily: f.fontBold,
              fontSize: 36,
              letterSpacing: 3,
              color: c.text,
              fontVariant: ['tabular-nums'],
            }}
          >
            {formatVerifyCodeSpaced(code)}
          </Text>
        ) : (
          <ActivityIndicator color={c.accent} size="large" />
        )}
        <Text style={{ textAlign: 'center', fontFamily: f.fontRegular, fontSize: 15, color: c.textSecondary }}>
          {code
            ? tMobile(language, 'mobile.onboarding.voyage.verify')
            : tMobile(language, 'mobile.pair.verifyingSecureChannel')}
        </Text>
        {countdown && (
          <Text
            testID="pair.countdown"
            style={{
              textAlign: 'center',
              fontFamily: f.fontMedium,
              fontVariant: ['tabular-nums'],
              color: countdown.expired ? c.danger : c.muted,
            }}
          >
            {countdown.expired
              ? translateMobile(language, 'pairExpired')
              : tMobile(language, 'mobile.pair.qrExpiresIn', { label: countdown.label })}
          </Text>
        )}
        {phase !== 'connecting' && phase !== 'connected' && (
          <Pressable
            accessibilityRole="button"
            testID="pair.cancelButton"
            style={{ minHeight: 44, justifyContent: 'center', paddingHorizontal: 16 }}
            onPress={onCancel}
          >
            <Text style={{ fontFamily: f.fontMedium, fontSize: 16, color: c.textSecondary }}>
              {translateMobile(language, 'pairCancel')}
            </Text>
          </Pressable>
        )}
      </View>
    </ScrollView>
  );
}

export default function PairScreen() {
  const router = useRouter();
  const navigation = useNavigation();
  const pathname = usePathname();
  const isFocused = useIsFocused();
  const { theme } = useMobileTheme();
  const { language, pairingState, hostPoolEntries, demoMode } = useHostSessionStore(
    useShallow((s) => ({
      language: s.language,
      pairingState: s.pairingState,
      hostPoolEntries: s.hostPoolEntries,
      demoMode: s.demoMode,
    })),
  );
  const { pairWithPayload, pairWithShortCode, cancelPairing, enterDemoMode, setLanguage } = useRemoteActions();

  const direct = demoMode || hostPoolEntries.length > 0;
  const [tour, setTour] = useState<Tour | null>(() => {
    if (direct || peekPendingPairPayload()) return pairingPage;
    const seen = prefs.getItemSync(TOUR_STORAGE_KEY);
    return seen === null && !prefs.isNativeMmkvActive() ? null : firstPage(seen, false);
  });
  const [panel, setPanel] = useState<Panel>(null);
  const pendingAction = useRef<Panel>(null);
  const mountedRef = useRef(true);
  const pairingPhaseRef = useRef(pairingState.phase);
  pairingPhaseRef.current = pairingState.phase;
  const cancelPairingRef = useRef(cancelPairing);
  cancelPairingRef.current = cancelPairing;
  const busy = pairingState.phase !== 'idle' && pairingState.phase !== 'error';

  // Clear stale terminal pairing state on entry/re-focus and abort any in-flight pairing on unmount.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      pendingAction.current = null;
      if (pairingPhaseRef.current !== 'idle') {
        cancelPairingRef.current();
      }
    };
  }, []);

  useEffect(() => {
    if (!isFocused) return;
    if (pairingPhaseRef.current === 'error' || pairingPhaseRef.current === 'connected') {
      cancelPairingRef.current();
    }
  }, [isFocused]);

  useEffect(() => {
    navigation.setOptions({ gestureEnabled: !busy && panel !== 'scan' });
  }, [busy, navigation, panel]);

  useEffect(() => {
    if (tour) return;
    let cancelled = false;
    void Promise.resolve(prefs.getItem(TOUR_STORAGE_KEY))
      .catch(() => null)
      .then((value) => {
        if (!cancelled) setTour((current) => current ?? firstPage(value, direct));
      });
    return () => {
      cancelled = true;
    };
  }, [tour, direct]);

  const remember = useCallback(() => {
    void Promise.resolve(prefs.setItem(TOUR_STORAGE_KEY, TOUR_VERSION)).catch(() => {});
  }, []);
  const showPage = useCallback(
    (next: Tour) => {
      setTour(next);
      if (next.page === 'pair') remember();
      if (pairingPhaseRef.current === 'error') cancelPairing();
    },
    [cancelPairing, remember],
  );
  const navigateToWorkspace = useCallback(() => {
    if (!mountedRef.current) return;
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
      pendingAction.current = null;
      setPanel(null);

      const ok = await pairWithPayload(payload, { method });
      if (ok && mountedRef.current) {
        navigateToWorkspace();
      }
    },
    [navigateToWorkspace, pairWithPayload],
  );

  const runShortCodePair = useCallback(
    async (shortCode: string, customEndpoint?: string) => {
      pendingAction.current = null;
      setPanel(null);
      const ok = await pairWithShortCode(shortCode, { customEndpoint });
      if (ok && mountedRef.current) {
        navigateToWorkspace();
      }
    },
    [navigateToWorkspace, pairWithShortCode],
  );

  const handleEnterDemo = useCallback(() => {
    pendingAction.current = null;
    setPanel(null);
    if (pairingPhaseRef.current !== 'idle') cancelPairing();
    if (Platform.OS === 'ios') {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    }
    remember();
    enterDemoMode();
    router.replace('/(tabs)/bots');
  }, [cancelPairing, enterDemoMode, remember, router]);

  const handleBackPress = useCallback(() => {
    pendingAction.current = null;
    setPanel(null);
    if (pairingPhaseRef.current !== 'idle') cancelPairing();
    if (router.canGoBack()) {
      router.back();
    } else {
      router.replace('/(tabs)/bots');
    }
  }, [cancelPairing, router]);

  const openPanel = useCallback(
    (next: Panel) => {
      if ((next === 'scan' || next === 'code') && pairingPhaseRef.current === 'error') {
        cancelPairing();
      }
      setPanel(next);
    },
    [cancelPairing],
  );

  useEffect(() => {
    function claimLink() {
      const next = consumePendingPairPayload();
      if (!next) return;
      setTour(pairingPage);
      void runPair(next);
    }
    claimLink();
    return subscribePendingPair(claimLink);
  }, [runPair]);

  const close = useCallback(() => {
    setPanel(null);
  }, []);
  const onHelpDismiss = useCallback(() => {
    if (pendingAction.current) openPanel(pendingAction.current);
    pendingAction.current = null;
  }, [openPanel]);
  const scan = panel === 'scan' && !busy;

  useEffect(() => {
    if (Platform.OS !== 'android') return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      const action = resolvePairHardwareBackAction({
        scanOpen: scan,
        pairingPhase: pairingPhaseRef.current,
        direct,
        tourPage: tour?.page ?? null,
      });
      if (action === 'close_scan') {
        close();
        return true;
      }
      if (action === 'cancel_pairing') {
        cancelPairing();
        return true;
      }
      if (action === 'consume') {
        return true;
      }
      if (action === 'step_back' && tour) {
        showPage(transition(tour, { type: 'step', by: -1 }));
        return true;
      }
      return false;
    });
    return () => sub.remove();
  }, [cancelPairing, close, direct, scan, showPage, tour]);

  return (
    <SafeAreaView
      style={{ flex: 1, backgroundColor: theme.colors.background }}
      edges={scan ? [] : ['left', 'right', 'top', 'bottom']}
      testID="pair.screen"
    >
      {busy ? (
        <PairProgress state={pairingState} language={language} onCancel={cancelPairing} />
      ) : scan ? (
        <PairQrScanner
          language={language}
          onScanned={(payload) => void runPair(payload)}
          onClose={close}
          onSwitchToPaste={() => openPanel('code')}
        />
      ) : tour ? (
        <Voyage
          tour={direct ? pairingPage : tour}
          language={language}
          direct={direct}
          backToDemo={demoMode}
          active={!panel}
          error={formatPairingError(language, pairingState.errorCode)}
          onChange={showPage}
          onBack={handleBackPress}
          onOpen={openPanel}
          onDemo={handleEnterDemo}
        />
      ) : null}
      <PairHelp
        visible={panel === 'help'}
        language={language}
        onClose={close}
        onDismiss={onHelpDismiss}
        onSelect={(action) => {
          pendingAction.current = action;
          close();
        }}
      />
      <LanguagePickerModal visible={panel === 'language'} language={language} onSelect={setLanguage} onClose={close} />
      <PairCodeInputSheet
        visible={panel === 'code'}
        language={language}
        busy={busy}
        onClose={close}
        onSubmitPairUri={(payload) => runPair(payload, 'manual')}
        onSubmitShortCode={runShortCodePair}
      />
    </SafeAreaView>
  );
}
