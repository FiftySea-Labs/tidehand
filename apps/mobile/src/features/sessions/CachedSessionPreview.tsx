import { Pressable, ScrollView, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { SafeModal } from '../../components/SafeModal';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { tMobile } from '../../i18n';
import { useMobileLanguage } from '../../stores/remoteStores';
import type { MobilePreview } from './useCachedSessions';

export type PreviewProps = { data?: MobilePreview; close: () => void };
export function CachedSessionPreview({ data, close, inline }: PreviewProps & { inline?: boolean }) {
  const {
    theme: { colors },
  } = useMobileTheme();
  const lang = useMobileLanguage();
  if (!data) return null;
  const content = (
    <SafeAreaView style={{ flex: 1, backgroundColor: colors.surface, paddingHorizontal: 20 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
        <Text numberOfLines={1} style={{ flex: 1, fontSize: 17, fontWeight: '600', color: colors.text }}>
          {data.title}
        </Text>
        <Pressable accessibilityRole="button" onPress={close} style={{ paddingVertical: 14 }}>
          <Text style={{ color: colors.text }}>{tMobile(lang, 'common.action.close')}</Text>
        </Pressable>
      </View>
      <Text style={{ color: colors.muted }}>{tMobile(lang, 'mobile.sessions.cachePreview')}</Text>
      <ScrollView contentContainerStyle={{ paddingVertical: 20, gap: 22 }}>
        {data.messages.map((m) => (
          <View key={m.id} style={{ gap: 4 }}>
            <Text style={{ color: colors.muted }}>
              {m.label === 'user' ? tMobile(lang, 'mobile.sessions.cacheMe') : m.label}
            </Text>
            <Text selectable style={{ color: colors.text, fontSize: 16, lineHeight: 24 }}>
              {m.text}
            </Text>
          </View>
        ))}
      </ScrollView>
    </SafeAreaView>
  );
  return inline ? (
    content
  ) : (
    <SafeModal visible presentationStyle="pageSheet" onRequestClose={close}>
      {content}
    </SafeModal>
  );
}
