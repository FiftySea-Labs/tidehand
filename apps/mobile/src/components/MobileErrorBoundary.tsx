import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { captureMobileException } from '../features/telemetry/runtime';
import { tMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';

interface MobileErrorBoundaryProps {
  language: MobileLanguage;
  children: React.ReactNode;
}

interface MobileErrorBoundaryState {
  hasError: boolean;
}

function RecoveryFallback(props: { language: MobileLanguage; onReset: () => void }) {
  const { theme } = useMobileTheme();
  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <Text style={[styles.title, { color: theme.colors.text }]}>
        {tMobile(props.language, 'mobile.settings.crashRecoveryTitle')}
      </Text>
      <Text style={[styles.desc, { color: theme.colors.textSecondary }]}>
        {tMobile(props.language, 'mobile.settings.crashRecoveryDesc')}
      </Text>
      <Pressable onPress={props.onReset} style={[styles.button, { backgroundColor: theme.colors.action }]}>
        <Text style={[styles.buttonText, { color: theme.colors.onAction }]}>
          {tMobile(props.language, 'mobile.settings.crashRecoveryReload')}
        </Text>
      </Pressable>
    </View>
  );
}

export class MobileErrorBoundary extends React.Component<MobileErrorBoundaryProps, MobileErrorBoundaryState> {
  override state: MobileErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): MobileErrorBoundaryState {
    return { hasError: true };
  }

  override componentDidCatch(error: Error): void {
    void captureMobileException(error, {
      mechanism: 'mobile.error_boundary',
      handled: false,
      level: 'fatal',
      errRef: 'mobile/ERROR_BOUNDARY',
    });
  }

  override render(): React.ReactNode {
    if (this.state.hasError) {
      return <RecoveryFallback language={this.props.language} onReset={() => this.setState({ hasError: false })} />;
    }
    return this.props.children;
  }
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 32,
    gap: 12,
  },
  title: {
    fontSize: 18,
    fontWeight: '600',
    textAlign: 'center',
  },
  desc: {
    fontSize: 14,
    lineHeight: 20,
    textAlign: 'center',
    maxWidth: 320,
  },
  button: {
    marginTop: 8,
    paddingHorizontal: 20,
    paddingVertical: 11,
    borderRadius: 999,
  },
  buttonText: {
    fontSize: 14,
    fontWeight: '600',
  },
});
