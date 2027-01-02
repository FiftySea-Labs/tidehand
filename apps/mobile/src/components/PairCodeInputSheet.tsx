import { useEffect, useMemo, useRef, useState } from 'react';
import { Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import {
  formatPairCodeOrLinkInput,
  normalizeShortPairCode,
  parsePairUri,
  parseRelayConnectionInput,
  type PairUriPayload,
} from '@tidehand/remote-protocol';
import { formatPairCountdown } from '../features/pairing/pairCountdown';
import { tMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { getSharedMobilePrefsStorage } from '../transport/persistentStorage';
import { KeyboardAwareBottomSheet } from './KeyboardAwareBottomSheet';
import { Reicon } from './Reicon';

const CUSTOM_PAIR_ENDPOINT_STORAGE_KEY = 'tidehand.mobile.lastCustomPairEndpoint.v1';
const prefsStorage = getSharedMobilePrefsStorage();

/**
 * Strips any `#key=` host registration secret from custom relay endpoints before
 * persisting to local preferences or submitting short-code resolution requests,
 * ensuring access secrets never persist on mobile devices.
 */
export function sanitizeCustomPairEndpointForStorage(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.includes('#') || /^th-relay:\/\//i.test(trimmed)) {
    try {
      const parsed = parseRelayConnectionInput(trimmed);
      return parsed.spkiPin ? `${parsed.baseUrl}#pin=${parsed.spkiPin}` : parsed.baseUrl;
    } catch {
      const hashIdx = trimmed.indexOf('#');
      if (hashIdx >= 0) {
        const base = trimmed.slice(0, hashIdx).trim();
        const params = new URLSearchParams(trimmed.slice(hashIdx + 1));
        params.delete('key');
        const nextHash = params.toString();
        return nextHash ? `${base}#${nextHash}` : base;
      }
    }
  }
  return trimmed;
}

export interface PairCodeInputSheetProps {
  visible: boolean;
  language: MobileLanguage;
  busy: boolean;
  onClose: () => void;
  onSubmitShortCode: (shortCode: string, customEndpoint?: string) => Promise<void> | void;
  onSubmitPairUri: (payload: PairUriPayload) => Promise<void> | void;
}

/**
 * Unified manual pairing bottom sheet supporting both:
 * 1. 8-character Crockford Base32 short pairing codes (`XXXX-XXXX`), and
 * 2. Full `tidehand://pair?v=1...` pairing links (auto-detected on paste/input).
 *
 * Includes a collapsed optional custom relay / LAN address override for self-hosted
 * or pure-LAN deployments without cluttering the default official-relay experience.
 */
export function PairCodeInputSheet({
  visible,
  language,
  busy,
  onClose,
  onSubmitShortCode,
  onSubmitPairUri,
}: PairCodeInputSheetProps) {
  const { theme } = useMobileTheme();
  const inputRef = useRef<TextInput>(null);
  const inputSession = useRef(0);
  const submitting = useRef(false);
  const [rawInput, setRawInput] = useState('');
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [customEndpoint, setCustomEndpoint] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    inputSession.current++;
    if (!visible) {
      submitting.current = false;
      setRawInput('');
      setCustomEndpoint('');
      setAdvancedOpen(false);
      return;
    }
    setLocalError(null);
    const savedEndpoint = prefsStorage.getItemSync(CUSTOM_PAIR_ENDPOINT_STORAGE_KEY);
    setCustomEndpoint(savedEndpoint ?? '');
    const timer = setTimeout(() => {
      inputRef.current?.focus();
    }, 180);
    return () => clearTimeout(timer);
  }, [visible]);

  const trimmed = rawInput.trim();
  const isLinkCandidate = /^tidehand:\/\//i.test(trimmed) || trimmed.length > 16;
  const prevIsLinkCandidateRef = useRef(isLinkCandidate);

  // Preserve keyboard focus across iOS Fabric's single-line -> multiline TextInput remount.
  useEffect(() => {
    if (visible && prevIsLinkCandidateRef.current !== isLinkCandidate) {
      prevIsLinkCandidateRef.current = isLinkCandidate;
      const timer = setTimeout(() => {
        inputRef.current?.focus();
      }, 30);
      return () => clearTimeout(timer);
    }
    prevIsLinkCandidateRef.current = isLinkCandidate;
    return undefined;
  }, [isLinkCandidate, visible]);
  const parsedUri = useMemo(() => (isLinkCandidate ? parsePairUri(trimmed) : null), [isLinkCandidate, trimmed]);
  const normalizedShortCode = useMemo(
    () => (isLinkCandidate ? null : normalizeShortPairCode(trimmed)),
    [isLinkCandidate, trimmed],
  );
  const countdown = parsedUri?.expiresAt ? formatPairCountdown(parsedUri.expiresAt, nowMs) : null;

  useEffect(() => {
    if (!visible || !parsedUri?.expiresAt) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [parsedUri?.expiresAt, visible]);

  const canSubmit = !busy && (Boolean(normalizedShortCode) || (Boolean(parsedUri) && !countdown?.expired));

  function handleChangeText(text: string) {
    setLocalError(null);
    setRawInput(formatPairCodeOrLinkInput(text));
  }

  async function handlePasteClipboard() {
    const session = inputSession.current;
    setLocalError(null);
    try {
      const clip = (await Clipboard.getStringAsync()).trim();
      if (session !== inputSession.current) return;
      if (!clip) {
        setLocalError(tMobile(language, 'mobile.pair.clipboardEmpty'));
        return;
      }
      if (Platform.OS === 'ios') {
        void Haptics.selectionAsync().catch(() => {});
      }
      handleChangeText(clip);
    } catch {
      if (session !== inputSession.current) return;
      setLocalError(tMobile(language, 'mobile.pair.clipboardEmpty'));
    }
  }

  async function handleSubmit() {
    if (submitting.current || busy || !visible) return;
    setLocalError(null);
    if (parsedUri) {
      if (countdown?.expired) {
        setLocalError(tMobile(language, 'mobile.pair.thisPairingLinkHasExpired'));
        return;
      }
      submitting.current = true;
      try {
        await onSubmitPairUri(parsedUri);
      } finally {
        submitting.current = false;
      }
      return;
    }
    if (normalizedShortCode) {
      submitting.current = true;
      const endpoint = sanitizeCustomPairEndpointForStorage(customEndpoint);
      if (endpoint !== customEndpoint.trim()) {
        setCustomEndpoint(endpoint);
      }
      if (endpoint) {
        void Promise.resolve(prefsStorage.setItem(CUSTOM_PAIR_ENDPOINT_STORAGE_KEY, endpoint)).catch(() => {});
      } else {
        void Promise.resolve(prefsStorage.removeItem(CUSTOM_PAIR_ENDPOINT_STORAGE_KEY)).catch(() => {});
      }
      try {
        await onSubmitShortCode(normalizedShortCode, endpoint || undefined);
      } finally {
        submitting.current = false;
      }
      return;
    }
    setLocalError(
      isLinkCandidate
        ? tMobile(language, 'mobile.pair.invalidPairingLink')
        : tMobile(language, 'mobile.pair.invalidShortCodeFormat'),
    );
  }

  return (
    <KeyboardAwareBottomSheet
      alignRightOnExpanded
      visible={visible}
      onClose={onClose}
      maxHeightRatio={0.82}
      testID="pair.codeSheet"
    >
      <ScrollView
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        contentContainerStyle={styles.sheetBody}
      >
        <View style={styles.headerRow}>
          <View style={styles.headerTextCol}>
            <Text
              accessibilityRole="header"
              style={{
                color: theme.colors.text,
                fontFamily: theme.typography.fontSemiBold,
                fontSize: 18,
                letterSpacing: -0.3,
              }}
            >
              {tMobile(language, 'mobile.pair.enterCodeTitle')}
            </Text>
            <Text
              style={{
                color: theme.colors.muted,
                fontFamily: theme.typography.fontRegular,
                fontSize: 13,
                lineHeight: 18,
                marginTop: 4,
              }}
            >
              {tMobile(language, 'mobile.pair.enterCodeSubtitle')}
            </Text>
          </View>
          <Pressable
            testID="pair.codeSheetClose"
            accessibilityRole="button"
            accessibilityLabel={tMobile(language, 'common.action.dismiss')}
            onPress={onClose}
            hitSlop={10}
            style={[styles.closeBtn, { backgroundColor: theme.colors.quiet }]}
          >
            <Reicon name="x" color={theme.colors.text} size={15} boxSize={18} />
          </Pressable>
        </View>

        <View
          style={[
            styles.inputFrame,
            {
              backgroundColor: theme.colors.surfaceL2,
              borderColor: localError
                ? theme.colors.danger
                : normalizedShortCode || parsedUri
                  ? theme.colors.accent
                  : theme.colors.fieldBorder,
            },
          ]}
        >
          <TextInput
            ref={inputRef}
            testID="pair.uriInput"
            accessibilityLabel={tMobile(language, 'mobile.pair.enterCodeTitle')}
            value={rawInput}
            onChangeText={handleChangeText}
            placeholder="XXXX-XXXX"
            placeholderTextColor={theme.colors.muted}
            autoCapitalize={isLinkCandidate ? 'none' : 'characters'}
            autoCorrect={false}
            spellCheck={false}
            multiline={isLinkCandidate}
            submitBehavior="submit"
            returnKeyType="go"
            onSubmitEditing={() => {
              if (canSubmit) void handleSubmit();
            }}
            style={[
              styles.codeInput,
              isLinkCandidate
                ? {
                    fontSize: theme.typography.code,
                    letterSpacing: 0,
                    textAlign: 'left',
                    minHeight: 54,
                  }
                : {
                    fontSize: 22,
                    letterSpacing: 3,
                    textAlign: 'center',
                    minHeight: 48,
                  },
              {
                color: theme.colors.text,
                fontFamily: theme.typography.fontMono,
                fontVariant: ['tabular-nums'],
              },
            ]}
          />
          <View style={styles.inputAccessoryRow}>
            <View style={styles.detectedStatus}>
              {normalizedShortCode ? (
                <>
                  <Reicon name="check" color={theme.colors.success} size={13} boxSize={16} />
                  <Text style={{ color: theme.colors.success, fontSize: 12, fontFamily: theme.typography.fontMedium }}>
                    {tMobile(language, 'mobile.pair.shortCodeReady')}
                  </Text>
                </>
              ) : parsedUri ? (
                <>
                  <Reicon
                    name={countdown?.expired ? 'alertCircle' : 'check'}
                    color={countdown?.expired ? theme.colors.danger : theme.colors.success}
                    size={13}
                    boxSize={16}
                  />
                  <Text
                    testID="pair.pasteCountdown"
                    style={{
                      color: countdown?.expired ? theme.colors.danger : theme.colors.success,
                      fontSize: 12,
                      fontFamily: theme.typography.fontMedium,
                      fontVariant: ['tabular-nums'],
                    }}
                  >
                    {countdown
                      ? countdown.expired
                        ? tMobile(language, 'mobile.pair.thisPairingLinkHasExpired')
                        : tMobile(language, 'mobile.pair.linkValidFor', { label: countdown.label })
                      : tMobile(language, 'mobile.pair.pairingLinkDetected')}
                  </Text>
                </>
              ) : (
                <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
                  {tMobile(language, 'mobile.pair.codeOrLinkHint')}
                </Text>
              )}
            </View>
            <Pressable
              testID="pair.pasteClipboardBtn"
              accessibilityRole="button"
              onPress={() => void handlePasteClipboard()}
              hitSlop={8}
              style={({ pressed }) => [
                styles.pasteChip,
                {
                  backgroundColor: theme.colors.surface,
                  borderColor: theme.colors.border,
                  opacity: pressed ? 0.72 : 1,
                },
              ]}
            >
              <Text style={{ color: theme.colors.text, fontSize: 12, fontFamily: theme.typography.fontMedium }}>
                {tMobile(language, 'mobile.pair.pasteAction')}
              </Text>
            </Pressable>
          </View>
        </View>

        {!isLinkCandidate ? (
          <View style={styles.advancedWrap}>
            <Pressable
              testID="pair.advancedToggle"
              accessibilityRole="button"
              accessibilityState={{ expanded: advancedOpen }}
              onPress={() => setAdvancedOpen((v) => !v)}
              hitSlop={6}
              style={styles.advancedToggle}
            >
              <Text style={{ color: theme.colors.muted, fontSize: 12.5, fontFamily: theme.typography.fontMedium }}>
                {tMobile(language, 'mobile.pair.customServerToggle')}
              </Text>
              <Reicon
                name={advancedOpen ? 'chevronUp' : 'chevronDown'}
                color={theme.colors.muted}
                size={13}
                boxSize={16}
              />
            </Pressable>

            {advancedOpen ? (
              <View style={styles.advancedField}>
                <TextInput
                  testID="pair.customEndpointInput"
                  accessibilityLabel={tMobile(language, 'mobile.pair.customServerToggle')}
                  value={customEndpoint}
                  onChangeText={(next) => {
                    if (next.includes('#') && next.includes('key=')) {
                      setCustomEndpoint(sanitizeCustomPairEndpointForStorage(next));
                    } else {
                      setCustomEndpoint(next);
                    }
                  }}
                  placeholder={tMobile(language, 'mobile.pair.customServerPlaceholder')}
                  placeholderTextColor={theme.colors.muted}
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="url"
                  style={[
                    styles.endpointInput,
                    {
                      backgroundColor: theme.colors.surfaceL2,
                      borderColor: theme.colors.fieldBorder,
                      color: theme.colors.text,
                      fontFamily: theme.typography.fontMono,
                      fontSize: theme.typography.code,
                    },
                  ]}
                />
                <Text style={{ color: theme.colors.muted, fontSize: 11.5, lineHeight: 16 }}>
                  {tMobile(language, 'mobile.pair.customServerHint')}
                </Text>
              </View>
            ) : null}
          </View>
        ) : null}

        {localError ? (
          <View style={styles.errorRow}>
            <Reicon name="alertCircle" color={theme.colors.danger} size={14} boxSize={16} />
            <Text
              accessibilityRole="alert"
              style={{ color: theme.colors.danger, fontSize: 12.5, lineHeight: 18, flex: 1 }}
            >
              {localError}
            </Text>
          </View>
        ) : null}

        <Pressable
          testID="pair.connectButton"
          accessibilityRole="button"
          accessibilityState={{ disabled: !canSubmit }}
          disabled={!canSubmit}
          onPress={() => void handleSubmit()}
          style={({ pressed }) => [
            styles.submitBtn,
            {
              backgroundColor: theme.colors.action,
              borderRadius: theme.radius.pill,
              opacity: !canSubmit ? 0.45 : pressed ? 0.88 : 1,
            },
          ]}
        >
          <Text
            style={{
              color: theme.colors.onAction,
              fontFamily: theme.typography.fontSemiBold,
              fontSize: 15,
            }}
          >
            {tMobile(language, 'mobile.pair.connect')}
          </Text>
        </Pressable>
      </ScrollView>
    </KeyboardAwareBottomSheet>
  );
}

const styles = StyleSheet.create({
  sheetBody: {
    paddingHorizontal: 20,
    paddingTop: 4,
    paddingBottom: 16,
    gap: 16,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 12,
  },
  headerTextCol: {
    flex: 1,
    minWidth: 0,
  },
  closeBtn: {
    width: 30,
    height: 30,
    borderRadius: 15,
    alignItems: 'center',
    justifyContent: 'center',
  },
  inputFrame: {
    borderRadius: 16,
    borderCurve: 'continuous',
    borderWidth: 1,
    paddingHorizontal: 14,
    paddingTop: 12,
    paddingBottom: 10,
    gap: 10,
  },
  codeInput: {
    paddingVertical: 4,
  },
  inputAccessoryRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  detectedStatus: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  pasteChip: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 9999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  advancedWrap: {
    gap: 10,
  },
  advancedToggle: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    alignSelf: 'flex-start',
  },
  advancedField: {
    gap: 6,
  },
  endpointInput: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 12,
    borderCurve: 'continuous',
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  errorRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 6,
  },
  submitBtn: {
    height: 48,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
