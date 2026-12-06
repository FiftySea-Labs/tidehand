import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import type { FlowStepKindShared } from '@tidehand/remote-protocol';
import { STEP_KIND_CHOICES, stepKindLabel } from '../../features/flows/flow-detail-helpers';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { KeyboardAwareBottomSheet } from '../KeyboardAwareBottomSheet';
import { Reicon } from '../Reicon';
import { flowDetailStyles as styles } from './flowDetailStyles';

interface FlowAddStepSheetProps {
  visible: boolean;
  language: MobileLanguage;
  bottomInset: number;
  onSelectKind: (kind: FlowStepKindShared) => void;
  onClose: () => void;
  onDismiss: () => void;
}

export function FlowAddStepSheet({
  visible,
  language,
  bottomInset,
  onSelectKind,
  onClose,
  onDismiss,
}: FlowAddStepSheetProps) {
  const { theme } = useMobileTheme();

  return (
    <KeyboardAwareBottomSheet visible={visible} onClose={onClose} onDismiss={onDismiss} maxHeightRatio={0.75}>
      <View style={[styles.sheetHead, { borderBottomColor: theme.colors.border }]}>
        <Text style={{ color: theme.colors.text, fontSize: 15.5, fontWeight: '700' }}>
          {tMobile(language, 'mobile.flows.chooseStepKind')}
        </Text>
        <Pressable onPress={onClose} hitSlop={8}>
          <Reicon name="x" color={theme.colors.muted} size={17} />
        </Pressable>
      </View>
      <ScrollView
        style={{ flexShrink: 1 }}
        contentContainerStyle={{ paddingBottom: Math.max(bottomInset, 12) }}
        nestedScrollEnabled
      >
        {STEP_KIND_CHOICES.map((kind, idx) => (
          <Pressable
            key={kind}
            onPress={() => onSelectKind(kind)}
            style={[
              styles.sheetRow,
              {
                borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                borderTopColor: theme.colors.border,
              },
            ]}
          >
            <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>
              {stepKindLabel(kind, language)}
            </Text>
            <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
          </Pressable>
        ))}
      </ScrollView>
    </KeyboardAwareBottomSheet>
  );
}
