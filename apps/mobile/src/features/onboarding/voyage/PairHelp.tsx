import { Pressable, ScrollView, Text, View } from 'react-native';
import { KeyboardAwareBottomSheet } from '../../../components/KeyboardAwareBottomSheet';
import { Reicon } from '../../../components/Reicon';
import { tMobile, translateMobile, type MobileLanguage } from '../../../i18n';
import { useMobileTheme } from '../../../theme/ThemeProvider';

export function PairHelp({
  visible,
  language,
  onClose,
  onDismiss,
  onSelect,
}: {
  visible: boolean;
  language: MobileLanguage;
  onClose: () => void;
  onDismiss: () => void;
  onSelect: (action: 'scan' | 'code') => void;
}) {
  const {
    theme: { colors: c, typography: f },
  } = useMobileTheme();
  return (
    <KeyboardAwareBottomSheet
      visible={visible}
      onClose={onClose}
      onDismiss={onDismiss}
      alignRightOnExpanded
      testID="pair.helpSheet"
    >
      <ScrollView contentContainerStyle={{ padding: 22, gap: 18 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
          <Text accessibilityRole="header" style={{ flex: 1, fontFamily: f.fontSemiBold, fontSize: 21, color: c.text }}>
            {tMobile(language, 'mobile.onboarding.voyage.helpTitle')}
          </Text>
          <Pressable
            onPress={onClose}
            accessibilityRole="button"
            accessibilityLabel={tMobile(language, 'common.action.dismiss')}
            hitSlop={12}
          >
            <Reicon name="x" color={c.text} size={20} />
          </Pressable>
        </View>
        {(
          [
            'mobile.onboarding.voyage.helpOpen',
            'mobile.onboarding.voyage.helpEnable',
            'mobile.onboarding.voyage.helpPair',
          ] as const
        ).map((key, i) => (
          <View key={key} style={{ flexDirection: 'row', gap: 12 }}>
            <Text style={{ fontFamily: f.fontBold, color: c.textSecondary, fontSize: 16, lineHeight: 23 }}>
              {i + 1}
            </Text>
            <Text style={{ flex: 1, fontFamily: f.fontRegular, color: c.text, fontSize: 16, lineHeight: 23 }}>
              {tMobile(language, key)}
            </Text>
          </View>
        ))}
        <Text style={{ fontFamily: f.fontRegular, color: c.textSecondary, fontSize: 13 }}>
          {tMobile(language, 'mobile.onboarding.voyage.privacy')}
        </Text>
        <Pressable
          onPress={() => onSelect('scan')}
          testID="pair.helpScan"
          accessibilityRole="button"
          style={{ backgroundColor: c.action, padding: 14, borderRadius: 30 }}
        >
          <Text style={{ fontFamily: f.fontSemiBold, color: c.onAction, textAlign: 'center', fontSize: 16 }}>
            {translateMobile(language, 'pairScanAction')}
          </Text>
        </Pressable>
        <Pressable
          onPress={() => onSelect('code')}
          testID="pair.helpCode"
          accessibilityRole="button"
          style={{ minHeight: 44, justifyContent: 'center' }}
        >
          <Text style={{ fontFamily: f.fontMedium, color: c.text, textAlign: 'center', fontSize: 16 }}>
            {tMobile(language, 'mobile.pair.enterCodeAction')}
          </Text>
        </Pressable>
      </ScrollView>
    </KeyboardAwareBottomSheet>
  );
}
