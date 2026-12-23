import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { formatRemoteScheduleHuman } from '@tidehand/remote-protocol';
import type { MobileScheduleSummary } from '../../features/flows/flowStore';
import { canEditScheduleRule, canToggleScheduleRule } from '../../features/security/aclPermissions';
import { tMobile, translateMobile, type MobileLanguage } from '../../i18n';
import { useHostSessionStore } from '../../stores/remoteStores';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { CompactSwitch } from '../CompactSwitch';
import { KeyboardAwareBottomSheet } from '../KeyboardAwareBottomSheet';
import { Reicon } from '../Reicon';
import { flowDetailStyles as styles } from './flowDetailStyles';

interface FlowSchedulesSheetProps {
  visible: boolean;
  language: MobileLanguage;
  bottomInset: number;
  schedules: readonly MobileScheduleSummary[];
  allowEditSchedule: boolean;
  allowToggleSchedule: boolean;
  isArchived?: boolean;
  canExecuteFlow?: boolean;
  onEditSchedule: (rule: MobileScheduleSummary) => void;
  onToggleSchedule: (rule: MobileScheduleSummary) => void;
  onAddSchedule: () => void;
  onClose: () => void;
  onDismiss: () => void;
}

export function FlowSchedulesSheet({
  visible,
  language,
  bottomInset,
  schedules,
  allowEditSchedule,
  allowToggleSchedule,
  isArchived,
  canExecuteFlow,
  onEditSchedule,
  onToggleSchedule,
  onAddSchedule,
  onClose,
  onDismiss,
}: FlowSchedulesSheetProps) {
  const { theme } = useMobileTheme();
  const effectiveAcl = useHostSessionStore((s) => s.effectiveAcl);
  const hostCapabilities = useHostSessionStore((s) => s.hostCapabilities);

  return (
    <KeyboardAwareBottomSheet visible={visible} onClose={onClose} onDismiss={onDismiss} maxHeightRatio={0.75}>
      <View style={[styles.sheetHead, { borderBottomColor: theme.colors.border }]}>
        <Text style={{ color: theme.colors.text, fontSize: 15.5, fontWeight: '700' }}>
          {tMobile(language, 'mobile.flows.flowSchedules')}
        </Text>
        <Pressable onPress={onClose} hitSlop={8}>
          <Reicon name="x" color={theme.colors.muted} size={17} />
        </Pressable>
      </View>
      <ScrollView style={{ flexShrink: 1 }} nestedScrollEnabled>
        {schedules.length === 0 ? (
          <View style={{ padding: 18 }}>
            <Text style={{ color: theme.colors.muted, fontSize: 13.5 }}>
              {translateMobile(language, 'emptySchedules')}
            </Text>
          </View>
        ) : (
          schedules.map((rule, idx) => {
            const ruleEditable =
              !isArchived &&
              (effectiveAcl?.isOwner || canExecuteFlow !== false) &&
              canEditScheduleRule(effectiveAcl, rule, hostCapabilities);
            const ruleToggleable = !isArchived && (allowToggleSchedule || canToggleScheduleRule(effectiveAcl, rule));
            return (
              <View
                key={rule.id}
                style={[
                  styles.sheetRow,
                  {
                    borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                    borderTopColor: theme.colors.border,
                  },
                ]}
              >
                <Pressable
                  style={{ flex: 1, gap: 3 }}
                  onPress={() => {
                    if (!ruleEditable) return;
                    onEditSchedule(rule);
                  }}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 14.5, fontWeight: '600' }}>{rule.name}</Text>
                  <Text style={{ color: theme.colors.muted, fontSize: 12.5 }}>
                    {formatRemoteScheduleHuman(rule, language)}
                  </Text>
                </Pressable>
                <CompactSwitch
                  size="sm"
                  accessibilityLabel={rule.name}
                  value={rule.enabled}
                  disabled={!ruleToggleable}
                  onValueChange={() => onToggleSchedule(rule)}
                />
              </View>
            );
          })
        )}
      </ScrollView>
      {allowEditSchedule ? (
        <View
          style={{
            padding: 14,
            paddingBottom: Math.max(bottomInset, 14),
            borderTopWidth: StyleSheet.hairlineWidth,
            borderTopColor: theme.colors.border,
          }}
        >
          <Pressable onPress={onAddSchedule} style={[styles.primarySheetBtn, { backgroundColor: theme.colors.action }]}>
            <Text style={{ color: theme.colors.onAction, fontSize: 14, fontWeight: '600' }}>
              + {tMobile(language, 'mobile.flows.addScheduleForThisFlow')}
            </Text>
          </Pressable>
        </View>
      ) : null}
    </KeyboardAwareBottomSheet>
  );
}
