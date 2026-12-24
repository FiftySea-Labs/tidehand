import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, AppState, Linking, Platform, Pressable, Text, TextInput, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import { encodeLocationAttentionAnswer, type MobileLocationPrecision } from '@tidehand/remote-protocol';
import { readCurrentDeviceLocation } from '../../features/location/locationClient';
import {
  isSessionCityLocationAllowed,
  setSessionCityLocationAllowed,
  useLocationPreferences,
} from '../../features/location/locationPreferences';
import { tMobile, translateMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { Reicon } from '../Reicon';
import { attentionCardStyles as styles } from '../attention-card/styles';

export interface AttentionLocationBodyProps {
  itemId: string;
  language: MobileLanguage;
  sourceBotId?: string;
  sourceSessionId?: string;
  submitting: boolean;
  actionError?: string | null;
  runGuarded: (fn: () => Promise<void>) => Promise<void>;
  onRespondAllow: (answer: string) => Promise<void>;
  onDeny: () => Promise<void>;
}

/**
 * Location sharing decision body for `device_location` attention cards:
 * supports one-tap city/precise sharing, foreground session auto-share opt-in,
 * permission-blocked fallback alerts, and manual place text entry.
 */
export const AttentionLocationBody = React.memo(function AttentionLocationBody(props: AttentionLocationBodyProps) {
  const {
    itemId,
    language,
    sourceBotId,
    sourceSessionId,
    submitting,
    actionError,
    runGuarded,
    onRespondAllow,
    onDeny,
  } = props;
  const { theme } = useMobileTheme();
  const [locating, setLocating] = useState(false);
  const [locationError, setLocationError] = useState<string | null>(null);
  const [manualLocationMode, setManualLocationMode] = useState(false);
  const [rememberCityForSession, setRememberCityForSession] = useState(false);
  const [manualDraft, setManualDraft] = useState('');
  const autoSharedRef = useRef<string | null>(null);
  const locationPrefs = useLocationPreferences();

  useEffect(() => {
    setManualDraft('');
    setLocationError(null);
    setManualLocationMode(false);
    setRememberCityForSession(false);
  }, [itemId]);

  const handleShareLocation = useCallback(
    async (precision: MobileLocationPrecision, automatic = false) => {
      if (submitting || locating) return;
      setLocationError(null);
      setLocating(true);
      try {
        const reading = await readCurrentDeviceLocation({
          precision,
          mayAskPermission: !automatic,
        });
        if (reading.status === 'found') {
          await runGuarded(async () => {
            if (!automatic && Platform.OS === 'ios') {
              void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {
                // Best-effort haptics
              });
            }
            const encoded = encodeLocationAttentionAnswer(reading.snapshot);
            await onRespondAllow(encoded);
            if (precision === 'city' && rememberCityForSession && sourceBotId && sourceSessionId) {
              setSessionCityLocationAllowed({ botId: sourceBotId, sessionId: sourceSessionId }, true);
            }
          });
          return;
        }
        if (automatic) return;
        if (Platform.OS === 'ios') {
          void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning).catch(() => {
            // Best-effort haptics
          });
        }
        if (reading.status === 'disabled') {
          setManualLocationMode(true);
          setLocationError(tMobile(language, 'mobile.bots.locationDisabledInSettings'));
          return;
        }
        if (reading.status === 'blocked') {
          Alert.alert(
            tMobile(language, 'mobile.inbox.locationBlockedTitle'),
            tMobile(language, 'mobile.inbox.locationBlockedMessage'),
            [
              { text: tMobile(language, 'mobile.inbox.decline'), style: 'cancel' },
              {
                text: tMobile(language, 'mobile.inbox.locationOpenSettings'),
                onPress: () =>
                  void Linking.openSettings().catch(() => {
                    // Best-effort OS settings deep link
                  }),
              },
            ],
          );
          setManualLocationMode(true);
          return;
        }
        setLocationError(tMobile(language, 'mobile.inbox.locationUnavailable'));
      } finally {
        setLocating(false);
      }
    },
    [language, locating, onRespondAllow, rememberCityForSession, runGuarded, sourceBotId, sourceSessionId, submitting],
  );

  // Foreground-only automatic city-level share when the user opted in for this session.
  useEffect(() => {
    if (!locationPrefs.enabled || !sourceBotId || !sourceSessionId) return;
    if (AppState.currentState !== 'active') return;
    if (autoSharedRef.current === itemId) return;
    if (!isSessionCityLocationAllowed({ botId: sourceBotId, sessionId: sourceSessionId })) return;
    autoSharedRef.current = itemId;
    void handleShareLocation('city', true);
  }, [handleShareLocation, itemId, locationPrefs.enabled, sourceBotId, sourceSessionId]);

  const submitManualLocation = useCallback(async () => {
    const trimmed = manualDraft.trim();
    if (!trimmed || submitting) return;
    await runGuarded(async () => {
      if (Platform.OS === 'ios') {
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {
          // Best-effort haptics
        });
      }
      await onRespondAllow(trimmed);
    });
  }, [manualDraft, onRespondAllow, runGuarded, submitting]);

  const visibleError = locationError ?? actionError;

  return (
    <View style={{ gap: 10 }}>
      <Text style={{ color: theme.colors.textSecondary, fontSize: 12, lineHeight: 17 }}>
        {locating
          ? tMobile(language, 'mobile.inbox.locationLocating')
          : tMobile(language, 'mobile.inbox.locationPrivacyNote')}
      </Text>

      {visibleError ? (
        <Text style={{ color: theme.colors.dangerFg, fontSize: 12, lineHeight: 17 }}>{visibleError}</Text>
      ) : null}

      {!manualLocationMode && locationPrefs.enabled ? (
        <>
          <Pressable
            disabled={submitting || locating}
            onPress={() => void handleShareLocation('city', false)}
            style={[
              styles.btn,
              {
                backgroundColor: theme.colors.ctaNeutral,
                borderRadius: theme.radius.pill,
                opacity: submitting || locating ? 0.55 : 1,
              },
            ]}
          >
            <Text style={{ color: theme.colors.onCtaNeutral, fontSize: 13.5, fontWeight: '600' }}>
              {tMobile(language, 'mobile.inbox.locationShareCity')}
            </Text>
          </Pressable>

          <View style={styles.actions}>
            <Pressable
              disabled={submitting || locating}
              onPress={() => void handleShareLocation('precise', false)}
              style={[
                styles.btn,
                {
                  backgroundColor: theme.colors.quiet,
                  borderRadius: theme.radius.pill,
                  flex: 1,
                  opacity: submitting || locating ? 0.55 : 1,
                },
              ]}
            >
              <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '600' }}>
                {tMobile(language, 'mobile.inbox.locationSharePrecise')}
              </Text>
            </Pressable>

            <Pressable
              disabled={submitting || locating}
              onPress={() => void onDeny()}
              style={[styles.btn, { backgroundColor: theme.colors.quiet, borderRadius: theme.radius.pill }]}
            >
              <Text style={{ color: theme.colors.textSecondary, fontSize: 13, fontWeight: '600' }}>
                {tMobile(language, 'mobile.inbox.locationDeclined')}
              </Text>
            </Pressable>
          </View>

          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            {sourceBotId && sourceSessionId ? (
              <Pressable
                onPress={() => setRememberCityForSession((v) => !v)}
                hitSlop={6}
                style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}
              >
                <View
                  style={{
                    width: 15,
                    height: 15,
                    borderRadius: 4,
                    borderWidth: 1.5,
                    borderColor: rememberCityForSession ? theme.colors.accent : theme.colors.border,
                    backgroundColor: rememberCityForSession ? theme.colors.accent : 'transparent',
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}
                >
                  {rememberCityForSession ? (
                    <Reicon name="check" color={theme.colors.onAction} size={10} boxSize={12} />
                  ) : null}
                </View>
                <Text style={{ color: theme.colors.textSecondary, fontSize: 12 }}>
                  {tMobile(language, 'mobile.inbox.locationRememberCitySession')}
                </Text>
              </Pressable>
            ) : (
              <View />
            )}

            <Pressable onPress={() => setManualLocationMode(true)} hitSlop={6}>
              <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: '500' }}>
                {tMobile(language, 'mobile.inbox.locationEnterManually')}
              </Text>
            </Pressable>
          </View>
        </>
      ) : (
        <>
          <TextInput
            value={manualDraft}
            onChangeText={setManualDraft}
            placeholder={tMobile(language, 'mobile.inbox.locationManualPlaceholder')}
            placeholderTextColor={theme.colors.muted}
            style={[
              styles.inputBox,
              {
                backgroundColor: theme.colors.background,
                borderColor: theme.colors.fieldBorder,
                color: theme.colors.text,
                fontSize: theme.typography.base,
              },
            ]}
          />
          <View style={styles.actions}>
            <Pressable
              disabled={submitting}
              onPress={() => void onDeny()}
              style={[styles.btn, { backgroundColor: theme.colors.quiet, borderRadius: theme.radius.pill }]}
            >
              <Text style={{ color: theme.colors.text, fontSize: 13.5, fontWeight: '600' }}>
                {translateMobile(language, 'attentionDeny')}
              </Text>
            </Pressable>
            <Pressable
              disabled={submitting || !manualDraft.trim()}
              onPress={() => void submitManualLocation()}
              style={[
                styles.btn,
                {
                  backgroundColor: theme.colors.ctaNeutral,
                  borderRadius: theme.radius.pill,
                  flex: 1,
                  opacity: submitting || !manualDraft.trim() ? 0.45 : 1,
                },
              ]}
            >
              <Text style={{ color: theme.colors.onCtaNeutral, fontSize: 13.5, fontWeight: '600' }}>
                {tMobile(language, 'mobile.inbox.respond')}
              </Text>
            </Pressable>
          </View>
        </>
      )}
    </View>
  );
});
