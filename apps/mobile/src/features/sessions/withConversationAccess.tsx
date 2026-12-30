import { useRouter } from 'expo-router';
import { Pressable, Text, View } from 'react-native';
import type { ComponentType } from 'react';
import { useRemoteActions } from '../../context/RemoteAppContext';
import { useHostSessionStore, useMobileLanguage } from '../../stores/remoteStores';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { tMobile } from '../../i18n';

function ReconnectConversation() {
  const language = useMobileLanguage();
  const {
    theme: { colors },
  } = useMobileTheme();
  const router = useRouter();
  const { refreshWorkspace } = useRemoteActions();
  return (
    <View
      style={{ flex: 1, backgroundColor: colors.surface, alignItems: 'center', justifyContent: 'center', padding: 24 }}
    >
      <Text style={{ color: colors.muted }}>{tMobile(language, 'mobile.sessions.statusOffline')}</Text>
      <Pressable
        accessibilityRole="button"
        onPress={() => void refreshWorkspace().catch(() => {})}
        style={{ padding: 14 }}
      >
        <Text style={{ color: colors.text }}>{tMobile(language, 'common.action.retry')}</Text>
      </Pressable>
      {router.canGoBack() && (
        <Pressable accessibilityRole="button" onPress={() => router.back()} style={{ padding: 14 }}>
          <Text style={{ color: colors.text }}>{tMobile(language, 'common.action.close')}</Text>
        </Pressable>
      )}
    </View>
  );
}

// Do not leave an already-mounted shared transcript behind the connection warning.
export function withConversationAccess<P extends object>(Content: ComponentType<P>) {
  return function ScopedConversation(props: P) {
    const blocked = useHostSessionStore(
      (s) => !!s.activeHost && !s.demoMode && !s.effectiveAcl?.isOwner && s.connectionState.kind !== 'online',
    );
    const key = useHostSessionStore((s) =>
      JSON.stringify([s.activeHost?.hostId, s.effectiveAcl?.principalId, s.effectiveAcl?.aclVersion]),
    );
    return blocked ? <ReconnectConversation /> : <Content {...props} key={key} />;
  };
}
