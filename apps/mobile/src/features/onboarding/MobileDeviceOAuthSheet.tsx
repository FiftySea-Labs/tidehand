import { useEffect, useRef, useState } from 'react';
import { AppState, Linking, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { KeyboardAwareBottomSheet } from '../../components/KeyboardAwareBottomSheet';
import { Reicon } from '../../components/Reicon';
import { useRemoteActions } from '../../context/RemoteAppContext';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { formatRemoteErrorMessage } from '../security/aclPermissions';
import {
  deviceOAuthProvidersForLocale,
  type MobileDeviceOAuthProvider,
  type MobileDeviceOAuthStatus,
} from './onboardingTypes';

/**
 * Mobile Owner remote RFC 8628 Device Code sign-in sheet.
 * Authorizes subscription providers in the phone's system browser while the paired
 * desktop host polls and encrypts tokens strictly inside host OS secure storage
 * (zero tokens ever touch mobile storage or RPC payloads).
 */
export function MobileDeviceOAuthSheet(props: {
  visible: boolean;
  language: MobileLanguage;
  hostLabel: string;
  onClose: () => void;
  onConnected?: (providerName: string) => void;
}) {
  const { theme } = useMobileTheme();
  const { startRemoteDeviceOAuth, getRemoteOAuthStatus, cancelRemoteOAuth, commitRemoteOAuth } = useRemoteActions();

  const [selectedProvider, setSelectedProvider] = useState<MobileDeviceOAuthProvider | null>(null);
  const [session, setSession] = useState<MobileDeviceOAuthStatus | null>(null);
  const [starting, setStarting] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [copied, setCopied] = useState(false);
  const [poolMode, setPoolMode] = useState<'pooled' | 'standalone'>('pooled');
  const [errorText, setErrorText] = useState<string | null>(null);

  const activeSessionIdRef = useRef<string | null>(null);
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const committingRef = useRef(false);
  const mountedRef = useRef(true);

  const providers = deviceOAuthProvidersForLocale(props.language);

  function clearPolling() {
    if (pollTimerRef.current) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearPolling();
      const activeId = activeSessionIdRef.current;
      if (activeId) {
        activeSessionIdRef.current = null;
        void cancelRemoteOAuth(activeId);
      }
    };
  }, [cancelRemoteOAuth]);

  useEffect(() => {
    if (!props.visible) {
      clearPolling();
      const activeId = activeSessionIdRef.current;
      if (activeId) {
        activeSessionIdRef.current = null;
        void cancelRemoteOAuth(activeId);
      }
      setSelectedProvider(null);
      setSession(null);
      setStarting(false);
      committingRef.current = false;
      setCommitting(false);
      setCopied(false);
      setErrorText(null);
    }
  }, [props.visible, cancelRemoteOAuth]);

  async function finalizeCommit(sessionId: string, mode: 'pooled' | 'standalone', providerName: string) {
    if (committingRef.current) return;
    committingRef.current = true;
    setCommitting(true);
    setErrorText(null);
    try {
      await commitRemoteOAuth(sessionId, mode);
      activeSessionIdRef.current = null;
      if (!mountedRef.current) return;
      props.onConnected?.(providerName);
      props.onClose();
    } catch (err) {
      if (mountedRef.current) {
        setErrorText(formatRemoteErrorMessage(err, props.language));
      }
    } finally {
      committingRef.current = false;
      if (mountedRef.current) setCommitting(false);
    }
  }

  function schedulePoll(sessionId: string, providerName: string) {
    clearPolling();
    pollTimerRef.current = setTimeout(() => {
      void pollOnce(sessionId, providerName);
    }, 2_000);
  }

  async function pollOnce(sessionId: string, providerName: string) {
    if (!mountedRef.current || activeSessionIdRef.current !== sessionId) return;
    try {
      const next = await getRemoteOAuthStatus(sessionId);
      if (!mountedRef.current || activeSessionIdRef.current !== sessionId || !next) return;
      setSession(next);
      if (next.phase === 'pending' || next.phase === 'device-code') {
        schedulePoll(sessionId, providerName);
      } else if (next.phase === 'authorized') {
        clearPolling();
        if (!next.hasExistingPoolPeers) {
          void finalizeCommit(next.sessionId, 'pooled', providerName);
        }
      } else if (next.phase === 'failed') {
        clearPolling();
        activeSessionIdRef.current = null;
        setErrorText(formatRemoteErrorMessage(next.error ?? 'MODEL_AUTH_FAILED', props.language));
      } else if (next.phase === 'cancelled') {
        clearPolling();
        activeSessionIdRef.current = null;
      }
    } catch (err) {
      if (mountedRef.current) {
        clearPolling();
        setErrorText(formatRemoteErrorMessage(err, props.language));
      }
    }
  }

  // Re-check immediately when user returns from the mobile system browser.
  useEffect(() => {
    if (!props.visible || !session || !selectedProvider) return;
    if (session.phase !== 'device-code' && session.phase !== 'pending') return;
    const sub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active' && activeSessionIdRef.current === session.sessionId) {
        clearPolling();
        void pollOnce(session.sessionId, selectedProvider.name);
      }
    });
    return () => sub.remove();
  }, [props.visible, session?.sessionId, session?.phase, selectedProvider?.name]);

  async function handleSelectProvider(provider: MobileDeviceOAuthProvider) {
    if (starting) return;
    clearPolling();
    if (activeSessionIdRef.current) {
      void cancelRemoteOAuth(activeSessionIdRef.current);
      activeSessionIdRef.current = null;
    }
    setSelectedProvider(provider);
    setStarting(true);
    setCopied(false);
    setErrorText(null);
    setPoolMode('pooled');
    try {
      const started = await startRemoteDeviceOAuth(provider.presetId);
      if (!mountedRef.current) return;
      if (!started) {
        setErrorText(formatRemoteErrorMessage('MODEL_AUTH_FLOW_UNAVAILABLE', props.language));
        return;
      }
      activeSessionIdRef.current = started.sessionId;
      setSession(started);
      if (started.phase === 'pending' || started.phase === 'device-code') {
        schedulePoll(started.sessionId, provider.name);
      }
    } catch (err) {
      if (mountedRef.current) {
        setErrorText(formatRemoteErrorMessage(err, props.language));
        setSelectedProvider(null);
      }
    } finally {
      if (mountedRef.current) setStarting(false);
    }
  }

  function handleBackToProviders() {
    clearPolling();
    if (activeSessionIdRef.current) {
      void cancelRemoteOAuth(activeSessionIdRef.current);
      activeSessionIdRef.current = null;
    }
    setSelectedProvider(null);
    setSession(null);
    setErrorText(null);
    setCopied(false);
  }

  async function handleCopyCode() {
    const code = session?.userCode;
    if (!code) return;
    await Clipboard.setStringAsync(code);
    setCopied(true);
  }

  function handleOpenVerificationUrl() {
    const url = session?.verificationUrl;
    if (!url) return;
    void Linking.openURL(url).catch(() => {});
  }

  return (
    <KeyboardAwareBottomSheet visible={props.visible} onClose={props.onClose}>
      <View style={styles.sheetHead}>
        <Text style={[styles.sheetTitle, { color: theme.colors.text }]}>
          {tMobile(props.language, 'mobile.onboarding.deviceOAuthTitle', { host: props.hostLabel })}
        </Text>
        <Pressable onPress={props.onClose} hitSlop={8}>
          <Reicon name="x" color={theme.colors.textSecondary} size={18} />
        </Pressable>
      </View>

      <ScrollView contentContainerStyle={styles.body} keyboardShouldPersistTaps="handled">
        <Text style={[styles.subtitle, { color: theme.colors.textSecondary }]}>
          {tMobile(props.language, 'mobile.onboarding.deviceOAuthSubtitle')}
        </Text>

        {errorText ? <Text style={[styles.error, { color: theme.colors.danger }]}>{errorText}</Text> : null}

        {!session ? (
          <View style={styles.providerList}>
            {providers.map((provider) => (
              <Pressable
                key={provider.presetId}
                disabled={starting}
                onPress={() => void handleSelectProvider(provider)}
                style={[
                  styles.providerRow,
                  {
                    backgroundColor: theme.colors.surface,
                    borderColor: theme.colors.border,
                    opacity: starting && selectedProvider?.presetId !== provider.presetId ? 0.5 : 1,
                  },
                ]}
              >
                <View style={styles.providerCopy}>
                  <Text style={[styles.providerName, { color: theme.colors.text }]}>{provider.name}</Text>
                  <Text style={[styles.providerSub, { color: theme.colors.textSecondary }]}>
                    {tMobile(props.language, provider.subtitleKey)}
                  </Text>
                </View>
                <Reicon name="chevronRight" color={theme.colors.muted} size={16} />
              </Pressable>
            ))}
          </View>
        ) : session.phase === 'device-code' || session.phase === 'pending' ? (
          <View style={styles.codeStage}>
            <Text style={[styles.sectionLabel, { color: theme.colors.textSecondary }]}>
              {selectedProvider?.name} · {tMobile(props.language, 'mobile.onboarding.deviceOAuthCodeLabel')}
            </Text>

            {session.userCode ? (
              <View style={[styles.codeBox, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}>
                <Text selectable style={[styles.codeText, { color: theme.colors.text }]}>
                  {session.userCode}
                </Text>
                <Pressable
                  onPress={() => void handleCopyCode()}
                  style={[styles.copyPill, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
                >
                  <Text style={[styles.copyPillText, { color: theme.colors.text }]}>
                    {copied
                      ? tMobile(props.language, 'mobile.onboarding.deviceOAuthCopied')
                      : tMobile(props.language, 'mobile.onboarding.deviceOAuthCopyCode')}
                  </Text>
                </Pressable>
              </View>
            ) : null}

            <Text style={[styles.waitingText, { color: theme.colors.textSecondary }]}>
              {tMobile(props.language, 'mobile.onboarding.deviceOAuthWaiting')}
            </Text>

            <View style={styles.actionStack}>
              {session.verificationUrl ? (
                <Pressable
                  onPress={handleOpenVerificationUrl}
                  style={[styles.primaryBtn, { backgroundColor: theme.colors.action }]}
                >
                  <Text style={[styles.primaryBtnText, { color: theme.colors.onAction }]}>
                    {tMobile(props.language, 'mobile.onboarding.deviceOAuthOpenBrowser')}
                  </Text>
                </Pressable>
              ) : null}
              <Pressable
                onPress={handleBackToProviders}
                style={[styles.secondaryBtn, { borderColor: theme.colors.border }]}
              >
                <Text style={[styles.secondaryBtnText, { color: theme.colors.text }]}>
                  {tMobile(props.language, 'mobile.onboarding.deviceOAuthBackBtn')}
                </Text>
              </Pressable>
            </View>
          </View>
        ) : session.phase === 'authorized' ? (
          <View style={styles.codeStage}>
            {session.hasExistingPoolPeers ? (
              <>
                <Text style={[styles.sectionLabel, { color: theme.colors.text }]}>
                  {tMobile(props.language, 'mobile.onboarding.deviceOAuthPoolHint')}
                </Text>
                <View style={styles.poolChoices}>
                  {(['pooled', 'standalone'] as const).map((mode) => {
                    const active = poolMode === mode;
                    return (
                      <Pressable
                        key={mode}
                        onPress={() => setPoolMode(mode)}
                        style={[
                          styles.poolOption,
                          {
                            backgroundColor: active ? theme.colors.accentWash : theme.colors.surface,
                            borderColor: active ? theme.colors.accent : theme.colors.border,
                          },
                        ]}
                      >
                        <Text
                          style={{
                            color: active ? theme.colors.accent : theme.colors.text,
                            fontSize: 13.5,
                            fontWeight: active ? '600' : '500',
                          }}
                        >
                          {mode === 'pooled'
                            ? tMobile(props.language, 'mobile.onboarding.deviceOAuthPoolShared')
                            : tMobile(props.language, 'mobile.onboarding.deviceOAuthPoolStandalone')}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
                <Pressable
                  disabled={committing}
                  onPress={() =>
                    void finalizeCommit(session.sessionId, poolMode, selectedProvider?.name ?? session.presetId)
                  }
                  style={[styles.primaryBtn, { backgroundColor: theme.colors.action, opacity: committing ? 0.5 : 1 }]}
                >
                  <Text style={[styles.primaryBtnText, { color: theme.colors.onAction }]}>
                    {tMobile(props.language, 'mobile.onboarding.deviceOAuthSaveBtn')}
                  </Text>
                </Pressable>
              </>
            ) : (
              <Text style={[styles.waitingText, { color: theme.colors.textSecondary }]}>
                {tMobile(props.language, 'mobile.onboarding.deviceOAuthAuthorized')}
              </Text>
            )}
          </View>
        ) : null}
      </ScrollView>
    </KeyboardAwareBottomSheet>
  );
}

const styles = StyleSheet.create({
  sheetHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 20,
    paddingTop: 14,
    paddingBottom: 10,
  },
  sheetTitle: {
    fontSize: 16.5,
    fontWeight: '600',
    flex: 1,
    marginRight: 12,
  },
  body: {
    paddingHorizontal: 20,
    paddingBottom: 28,
    gap: 14,
  },
  subtitle: {
    fontSize: 13,
    lineHeight: 19,
  },
  error: {
    fontSize: 13,
    lineHeight: 18,
  },
  providerList: {
    gap: 10,
  },
  providerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderRadius: 14,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
  },
  providerCopy: {
    flex: 1,
    gap: 2,
    marginRight: 10,
  },
  providerName: {
    fontSize: 14.5,
    fontWeight: '600',
  },
  providerSub: {
    fontSize: 12.5,
  },
  codeStage: {
    gap: 14,
  },
  sectionLabel: {
    fontSize: 13.5,
    fontWeight: '500',
  },
  codeBox: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 14,
    borderRadius: 14,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
  },
  codeText: {
    fontSize: 22,
    fontWeight: '700',
    letterSpacing: 2,
  },
  copyPill: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  copyPillText: {
    fontSize: 12.5,
    fontWeight: '500',
  },
  waitingText: {
    fontSize: 13,
    lineHeight: 19,
  },
  actionStack: {
    gap: 10,
  },
  primaryBtn: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 12,
    borderRadius: 999,
  },
  primaryBtnText: {
    fontSize: 14.5,
    fontWeight: '600',
  },
  secondaryBtn: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 11,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  secondaryBtnText: {
    fontSize: 14,
    fontWeight: '500',
  },
  poolChoices: {
    gap: 8,
  },
  poolOption: {
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderRadius: 12,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
  },
});
