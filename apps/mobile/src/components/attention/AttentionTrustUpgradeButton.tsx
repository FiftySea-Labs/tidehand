import { useState } from 'react';
import { Pressable, StyleSheet, Text } from 'react-native';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';

/**
 * Secondary approval action pills rendered below primary Deny / Allow buttons:
 * session-scoped remember and one-tap Owner "Trust & allow" elevation.
 */
export function AttentionSecondaryApprovalPills(props: {
  language: MobileLanguage;
  disabled: boolean;
  sessionRememberLabel?: string;
  onRememberForSession?: () => void;
  onUpgradeTrusted?: () => Promise<void>;
}) {
  const { theme } = useMobileTheme();
  const [upgrading, setUpgrading] = useState(false);
  const busy = props.disabled || upgrading;
  async function handleUpgrade() {
    if (busy || !props.onUpgradeTrusted) return;
    setUpgrading(true);
    try {
      await props.onUpgradeTrusted();
    } finally {
      setUpgrading(false);
    }
  }
  return (
    <>
      {props.sessionRememberLabel && props.onRememberForSession ? (
        <Pressable
          disabled={busy}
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
          disabled={busy}
          onPress={() => void handleUpgrade()}
          testID="attentionCard.trustAndAllowButton"
          style={[styles.button, { borderColor: theme.colors.fieldBorder, borderRadius: theme.radius.pill }]}
        >
          <Text style={[styles.label, { color: theme.colors.textSecondary }]} numberOfLines={1}>
            {tMobile(props.language, 'mobile.bots.trustAndAllow')}
          </Text>
        </Pressable>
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
});
