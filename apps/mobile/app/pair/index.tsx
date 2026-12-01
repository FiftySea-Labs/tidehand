import { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import * as Haptics from 'expo-haptics';
import { useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { parsePairUri, type PairUriPayload } from '@tidehand/remote-protocol';
import { PairQrScanner } from '../../src/components/PairQrScanner';
import { Reicon } from '../../src/components/Reicon';
import { useAdaptiveLayout } from '../../src/components/ResponsiveLayout';
import { UpdateReadyBanner } from '../../src/components/UpdateReadyBanner';
import { useShallow } from 'zustand/react/shallow';
import { useRemoteActions } from '../../src/context/RemoteAppContext';
import { useHostSessionStore } from '../../src/stores/remoteStores';
import { formatPairCountdown } from '../../src/features/pairing/pairCountdown';
import { translateMobile, type MobileLanguage } from '../../src/i18n';
import { useMobileTheme } from '../../src/theme/ThemeProvider';
import { consumePendingPairPayload, subscribePendingPair } from '../../src/transport/pairIntentStore';

const BRAND_ICON = require('../../assets/icons/app-icon.png');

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
    default:
      return errorCode;
  }
}

export default function PairScreen() {
  const router = useRouter();
  const adaptive = useAdaptiveLayout();
  const { theme } = useMobileTheme();
  const { language, pairingState } = useHostSessionStore(
    useShallow((s) => ({ language: s.language, pairingState: s.pairingState })),
  );
  const { pairWithPayload, cancelPairing } = useRemoteActions();
  const [scanOpen, setScanOpen] = useState(false);
  const [pasteMode, setPasteMode] = useState(false);
  const [uriInput, setUriInput] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const pastedPreview = pasteMode && uriInput.trim() ? parsePairUri(uriInput.trim()) : null;
  const activeExpiresAt = pairingState.expiresAt ?? pastedPreview?.expiresAt;
  const countdown = formatPairCountdown(activeExpiresAt, nowMs);

  useEffect(() => {
    if (!activeExpiresAt) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [activeExpiresAt]);

  const runPair = useCallback(
    async (payload: PairUriPayload) => {
      setLocalError(null);
      setScanOpen(false);
      const ok = await pairWithPayload(payload);
      if (ok) {
        if (Platform.OS === 'ios') {
          void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
        }
        router.replace('/(tabs)/bots');
      }
    },
    [pairWithPayload, router],
  );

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

  async function submitPastedUri() {
    setLocalError(null);
    const parsed = parsePairUri(uriInput.trim());
    if (!parsed) {
      setLocalError(language === 'zh-CN' ? '配对链接格式无效，请从 Mac 设置页重新复制。' : 'Invalid pairing link.');
      return;
    }
    await runPair(parsed);
  }

  const busy =
    pairingState.phase === 'submitting' ||
    pairingState.phase === 'awaiting_approval' ||
    pairingState.phase === 'connecting';

  if (scanOpen && !busy) {
    return (
      <PairQrScanner
        language={language}
        onScanned={(payload) => void runPair(payload)}
        onClose={() => setScanOpen(false)}
        onSwitchToPaste={() => {
          setScanOpen(false);
          setPasteMode(true);
        }}
      />
    );
  }

  const displayedError = localError ?? formatPairingError(language, pairingState.errorCode);

  return (
    <SafeAreaView style={[styles.root, { backgroundColor: theme.colors.background }]} testID="pair.screen">
      <ScrollView
        contentContainerStyle={[
          styles.scroll,
          {
            paddingHorizontal: adaptive.isWide ? 40 : 28,
            paddingVertical: 32,
            width: '100%',
            maxWidth: adaptive.isWide ? 560 : undefined,
            alignSelf: 'center',
          },
        ]}
      >
        <View style={[styles.brandShadow, { shadowColor: theme.colors.action }]}>
          <Image source={BRAND_ICON} style={styles.brandIcon} resizeMode="cover" />
        </View>

        <Text
          style={{
            color: theme.colors.text,
            fontSize: 30,
            fontWeight: '700',
            letterSpacing: -0.6,
            marginTop: 24,
          }}
        >
          {translateMobile(language, 'pairTitle')}
        </Text>

        <Text
          style={{
            color: theme.colors.muted,
            fontSize: 15,
            lineHeight: 23,
            marginTop: 10,
          }}
        >
          {language === 'zh-CN'
            ? '在 Mac 端打开「设置 → 远程与手机」生成配对二维码，扫码即可建立全链路端到端加密连接。'
            : 'Open Settings → Remote & mobile on your Mac and scan the QR code to establish an end-to-end encrypted link.'}
        </Text>

        {pairingState.verifyCode ? (
          <View
            style={[
              styles.verifySection,
              {
                backgroundColor: theme.colors.surface,
                borderColor: theme.colors.border,
                borderRadius: 24,
                paddingVertical: 24,
                paddingHorizontal: 20,
                marginTop: 28,
              },
            ]}
          >
            <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600', letterSpacing: 0.4 }}>
              {translateMobile(language, 'pairVerifyTitle')}
            </Text>
            <Text
              style={{
                color: theme.colors.text,
                fontSize: 36,
                fontWeight: '700',
                letterSpacing: 7,
                marginTop: 14,
                fontVariant: ['tabular-nums'],
              }}
            >
              {pairingState.verifyCode}
            </Text>
            <View style={[styles.statusRow, { marginTop: 16 }]}>
              {busy ? <ActivityIndicator size="small" color={theme.colors.accent} /> : null}
              <Text style={{ color: theme.colors.muted, fontSize: 13 }}>
                {pairingState.phase === 'awaiting_approval'
                  ? language === 'zh-CN'
                    ? '等待 Mac 端点击「允许」…'
                    : 'Waiting for approval on Mac…'
                  : pairingState.phase === 'connecting'
                    ? language === 'zh-CN'
                      ? '正在建立加密通道…'
                      : 'Establishing encrypted session…'
                    : (pairingState.hostHint ?? '')}
              </Text>
            </View>
            {countdown ? (
              <Text
                testID="pair.countdown"
                style={{
                  color: countdown.expired ? theme.colors.danger : theme.colors.muted,
                  fontSize: 12,
                  fontWeight: '600',
                  marginTop: 8,
                  fontVariant: ['tabular-nums'],
                }}
              >
                {countdown.expired
                  ? language === 'zh-CN'
                    ? '配对二维码已过期，请在 Mac 端刷新二维码'
                    : 'Pairing QR expired — refresh on Mac'
                  : language === 'zh-CN'
                    ? `二维码剩余有效时间 ${countdown.label}`
                    : `QR expires in ${countdown.label}`}
              </Text>
            ) : null}
            {busy ? (
              <Pressable onPress={cancelPairing} hitSlop={8} style={{ marginTop: 14 }}>
                <Text style={{ color: theme.colors.muted, fontSize: 13, fontWeight: '500' }}>
                  {translateMobile(language, 'pairCancel')}
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {displayedError ? (
          <Text style={{ color: theme.colors.danger, fontSize: 13, lineHeight: 19, marginTop: 14 }}>
            {displayedError}
          </Text>
        ) : null}

        <View style={{ marginTop: 28, gap: 12 }}>
          <UpdateReadyBanner language={language} />
          <Pressable
            testID="pair.scanButton"
            disabled={busy}
            onPress={() => {
              setLocalError(null);
              setScanOpen(true);
            }}
            style={({ pressed }) => [
              styles.primaryBtn,
              {
                backgroundColor: theme.colors.action,
                borderRadius: theme.radius.pill,
                paddingVertical: 15,
                opacity: busy ? 0.55 : pressed ? 0.88 : 1,
              },
            ]}
          >
            <Text style={{ color: theme.colors.onAction, fontSize: 15, fontWeight: '600' }}>
              {translateMobile(language, 'pairScanAction')}
            </Text>
          </Pressable>

          <Pressable
            testID="pair.pasteButton"
            disabled={busy}
            onPress={() => setPasteMode((v) => !v)}
            style={({ pressed }) => [
              styles.secondaryBtn,
              {
                backgroundColor: theme.colors.surface,
                borderColor: theme.colors.fieldBorder,
                borderRadius: theme.radius.pill,
                paddingVertical: 14,
                opacity: pressed ? 0.8 : 1,
              },
            ]}
          >
            <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>
              {translateMobile(language, 'pairPasteAction')}
            </Text>
          </Pressable>
        </View>

        {pasteMode ? (
          <View style={{ marginTop: 16, gap: 10 }}>
            <TextInput
              testID="pair.uriInput"
              value={uriInput}
              onChangeText={setUriInput}
              placeholder="tidehand://pair?v=1&..."
              placeholderTextColor={theme.colors.muted}
              autoCapitalize="none"
              autoCorrect={false}
              style={[
                styles.uriInput,
                {
                  backgroundColor: theme.colors.surface,
                  borderColor: theme.colors.fieldBorder,
                  borderRadius: 16,
                  color: theme.colors.text,
                  fontSize: theme.typography.code,
                },
              ]}
            />
            {countdown && !pairingState.verifyCode ? (
              <Text
                testID="pair.pasteCountdown"
                style={{
                  color: countdown.expired ? theme.colors.danger : theme.colors.muted,
                  fontSize: 12,
                  fontVariant: ['tabular-nums'],
                }}
              >
                {countdown.expired
                  ? language === 'zh-CN'
                    ? '此链接已过期，请从 Mac 端重新生成'
                    : 'This pairing link has expired — regenerate on Mac'
                  : language === 'zh-CN'
                    ? `链接有效倒计时 ${countdown.label}`
                    : `Link valid for ${countdown.label}`}
              </Text>
            ) : null}
            <Pressable
              testID="pair.connectButton"
              disabled={busy}
              onPress={() => void submitPastedUri()}
              style={[
                styles.primaryBtn,
                {
                  backgroundColor: theme.colors.action,
                  borderRadius: theme.radius.pill,
                  paddingVertical: 13,
                  opacity: busy ? 0.55 : 1,
                },
              ]}
            >
              <Text style={{ color: theme.colors.onAction, fontSize: 14, fontWeight: '600' }}>
                {language === 'zh-CN' ? '连接此 Mac' : 'Connect'}
              </Text>
            </Pressable>
          </View>
        ) : null}

        <View style={[styles.footerNote, { borderTopColor: theme.colors.border, marginTop: 36, paddingTop: 18 }]}>
          <Reicon name="lock" color={theme.colors.muted} size={14} boxSize={18} />
          <Text style={{ color: theme.colors.muted, fontSize: 12, lineHeight: 18, flex: 1 }}>
            {language === 'zh-CN'
              ? '免注册账号 · 局域网直连优先 · Ed25519 + X25519 + AES-256-GCM 端到端加密'
              : 'Accountless · LAN direct first · Ed25519 + X25519 + AES-256-GCM E2EE'}
          </Text>
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  scroll: { flexGrow: 1, justifyContent: 'center' },
  brandShadow: {
    width: 56,
    height: 56,
    borderRadius: 16,
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.2,
    shadowRadius: 16,
  },
  brandIcon: {
    width: 56,
    height: 56,
    borderRadius: 16,
    borderCurve: 'continuous',
  },
  verifySection: {
    borderWidth: StyleSheet.hairlineWidth,
    borderCurve: 'continuous',
    alignItems: 'center',
  },
  statusRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  primaryBtn: { alignItems: 'center', justifyContent: 'center' },
  secondaryBtn: { alignItems: 'center', justifyContent: 'center', borderWidth: StyleSheet.hairlineWidth },
  uriInput: { borderWidth: 1, paddingHorizontal: 14, paddingVertical: 12 },
  footerNote: { flexDirection: 'row', alignItems: 'flex-start', gap: 8, borderTopWidth: StyleSheet.hairlineWidth },
});
