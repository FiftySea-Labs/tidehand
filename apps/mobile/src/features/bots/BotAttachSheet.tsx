import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import type { MobileLocationPrecision } from '@tidehand/remote-protocol';
import { KeyboardAwareBottomSheet } from '../../components/KeyboardAwareBottomSheet';
import { Reicon } from '../../components/Reicon';
import { tMobile, translateMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { botChatScreenStyles as styles } from './botChatScreenStyles';

export type MobileAttachSourceKind = 'camera' | 'library' | 'clipboard' | 'file';

export interface BotAttachSheetProps {
  visible: boolean;
  language: MobileLanguage;
  locationEnabled: boolean;
  onClose: () => void;
  onPickAttachment: (kind: MobileAttachSourceKind) => void;
  onAttachLocation: (precision: MobileLocationPrecision) => void;
}

export function BotAttachSheet(props: BotAttachSheetProps) {
  const { theme } = useMobileTheme();
  const rowBorderStyle = { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border };

  const items: ReadonlyArray<readonly [MobileAttachSourceKind, string]> = [
    ['camera', translateMobile(props.language, 'chatAttachCamera')],
    ['library', translateMobile(props.language, 'chatAttachLibrary')],
    ['clipboard', tMobile(props.language, 'mobile.bots.pasteImageFromClipboard')],
    ['file', translateMobile(props.language, 'chatAttachFile')],
  ];

  return (
    <KeyboardAwareBottomSheet visible={props.visible} onClose={props.onClose} maxWidth={460} maxHeightRatio={0.7}>
      <ScrollView style={{ flexShrink: 1 }} nestedScrollEnabled>
        {items.map(([kind, label], idx) => (
          <Pressable
            key={kind}
            onPress={() => props.onPickAttachment(kind)}
            style={[
              styles.sheetRow,
              {
                borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                borderTopColor: theme.colors.border,
              },
            ]}
          >
            <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>{label}</Text>
            <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
          </Pressable>
        ))}
        {props.locationEnabled ? (
          <>
            <Pressable onPress={() => props.onAttachLocation('city')} style={[styles.sheetRow, rowBorderStyle]}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                <Reicon name="mapPin" color={theme.colors.accent} size={16} boxSize={18} />
                <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>
                  {tMobile(props.language, 'mobile.bots.locationShareCity')}
                </Text>
              </View>
              <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
            </Pressable>
            <Pressable onPress={() => props.onAttachLocation('precise')} style={[styles.sheetRow, rowBorderStyle]}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                <Reicon name="mapPin" color={theme.colors.textSecondary} size={16} boxSize={18} />
                <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>
                  {tMobile(props.language, 'mobile.bots.locationSharePrecise')}
                </Text>
              </View>
              <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
            </Pressable>
          </>
        ) : null}
      </ScrollView>
    </KeyboardAwareBottomSheet>
  );
}
