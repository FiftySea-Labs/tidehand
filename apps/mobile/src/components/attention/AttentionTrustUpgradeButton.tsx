import { useCallback, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text } from 'react-native';
import { formatRemoteErrorMessage } from '../../features/security/aclPermissions';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';

/**
 * Shared submission lock and localized error state for AttentionCard primary and
 * secondary approval actions so concurrent clicks are prevented and rejected
 * requests surface cleanly inline instead of triggering unhandled rejections.
 */
export function useAttentionActionGuard(language: MobileLanguage) {
  const [submitting, setSubmitting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const inFlightRef = useRef(false);
  const clearActionError = useCallback(() => setActionError(null), []);
  const runGuarded = useCallback(
    async (fn: () => Promise<void>) => {
      if (inFlightRef.current) return;
      inFlightRef.current = true;
      setSubmitting(true);
      setActionError(null);
      try {
        await fn();
      } catch (err) {
        setActionError(formatRemoteErrorMessage(err, language));
      } finally {
        inFlightRef.current = false;
        setSubmitting(false);
      }
    },
    [language],
  );
  return { submitting, setSubmitting, actionError, clearActionError, runGuarded };
}

/**
 * Secondary approval action pills rendered below primary Deny / Allow buttons:
 * session-scoped remember and one-tap Owner "Trust & allow" elevation.
 */
export function AttentionSecondaryApprovalPills(props: {
  language: MobileLanguage;
  disabled: boolean;
  errorText?: string | null;
  runRememberLabel?: string;
  onRememberForRun?: () => void;
  sessionRememberLabel?: string;
  onRememberForSession?: () => void;
  onUpgradeTrusted?: () => void;
}) {
  const { theme } = useMobileTheme();
  return (
    <>
      {props.runRememberLabel && props.onRememberForRun ? (
        <Pressable
          disabled={props.disabled}
          onPress={props.onRememberForRun}
          style={[styles.button, { borderColor: theme.colors.fieldBorder, borderRadius: theme.radius.pill }]}
        >
          <Text style={[styles.label, { color: theme.colors.textSecondary }]} numberOfLines={1}>
            {props.runRememberLabel}
          </Text>
        </Pressable>
      ) : null}
      {props.sessionRememberLabel && props.onRememberForSession ? (
        <Pressable
          disabled={props.disabled}
          onPress={props.onRememberForSession}
          style={[styles.button, { borderColor: theme.colors.fieldBorder, borderRadius: theme.radius.pill }]}
        >
          <Text style={[styles.label, { color: theme.colors.textSecondary }]} numberOfLines={1}>
            {props.sessionRememberLabel}
          </Text>
        </Pressable>
      ) : null}
      {props.onUpgradeTrusted ? (
        <Pressable
          disabled={props.disabled}
          onPress={props.onUpgradeTrusted}
          testID="attentionCard.trustAndAllowButton"
          style={[styles.button, { borderColor: theme.colors.fieldBorder, borderRadius: theme.radius.pill }]}
        >
          <Text style={[styles.label, { color: theme.colors.textSecondary }]} numberOfLines={1}>
            {tMobile(props.language, 'mobile.bots.trustAndAllow')}
          </Text>
        </Pressable>
      ) : null}
      {props.errorText ? (
        <Text style={[styles.errorText, { color: theme.colors.dangerFg }]}>{props.errorText}</Text>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  button: {
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 7,
    alignItems: 'center',
    justifyContent: 'center',
  },
  label: {
    fontSize: 12.5,
    fontWeight: '500',
  },
  errorText: {
    fontSize: 12,
    lineHeight: 17,
  },
});
