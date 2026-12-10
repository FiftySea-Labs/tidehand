import { ActivityIndicator, Pressable, StyleSheet, Switch, Text, View } from 'react-native';
import {
  isAutoCreateScheduleSession,
  type ScheduleDeliveryMode,
  type VisibleDeliverySessionOption,
} from '../../features/schedules/scheduleDelivery';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { Reicon } from '../Reicon';

/**
 * Cohesive BOT schedule result delivery picker ("Send to conversation" vs "Background")
 * with on-demand conversation loading, unavailable-binding notice, and zero-friction
 * automatic conversation creation when no active chat exists.
 */
export function ScheduleDeliverySection(props: {
  language: MobileLanguage;
  deliveryMode: ScheduleDeliveryMode;
  sessionId: string;
  visibleOptions: readonly VisibleDeliverySessionOption[];
  activeChatSessionCount: number;
  isLoadingSessions: boolean;
  sessionsLoaded: boolean;
  sessionsError?: string;
  boundSessionConfirmedUnavailable: boolean;
  canRetryLoad: boolean;
  silentByDefault?: boolean;
  onChangeSilentByDefault?: (next: boolean) => void;
  onChangeDeliveryMode: (next: ScheduleDeliveryMode) => void;
  onSelectSessionId: (next: string) => void;
  onRetryLoad: () => void;
}) {
  const { theme } = useMobileTheme();
  const {
    language,
    deliveryMode,
    sessionId,
    visibleOptions,
    activeChatSessionCount,
    isLoadingSessions,
    sessionsLoaded,
    sessionsError,
    boundSessionConfirmedUnavailable,
    canRetryLoad,
    silentByDefault,
    onChangeSilentByDefault,
    onChangeDeliveryMode,
    onSelectSessionId,
    onRetryLoad,
  } = props;

  return (
    <View style={{ gap: 8 }} testID="scheduleEditor.resultDeliverySection">
      <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
        {tMobile(language, 'mobile.flows.resultDelivery')}
      </Text>
      <View style={[styles.segTrack, { backgroundColor: theme.colors.quiet }]}>
        {(
          [
            ['conversation', tMobile(language, 'mobile.flows.conversation')],
            ['background', tMobile(language, 'mobile.flows.background')],
          ] as const
        ).map(([dm, label]) => {
          const active = deliveryMode === dm;
          return (
            <Pressable
              key={dm}
              testID={`scheduleEditor.delivery.${dm}`}
              onPress={() => onChangeDeliveryMode(dm)}
              style={[styles.segBtn, { backgroundColor: active ? theme.colors.surface : 'transparent' }]}
            >
              <Text
                style={{
                  color: active ? theme.colors.text : theme.colors.muted,
                  fontSize: 13,
                  fontWeight: active ? '600' : '500',
                }}
              >
                {label}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {deliveryMode === 'conversation' ? (
        <View style={{ gap: 8 }} testID="scheduleEditor.targetConversationSection">
          <View style={styles.rowBetween}>
            <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
              {tMobile(language, 'mobile.flows.targetConversation')}
            </Text>
            {isLoadingSessions && visibleOptions.length > 0 ? (
              <ActivityIndicator size="small" color={theme.colors.muted} />
            ) : null}
          </View>

          {isLoadingSessions && visibleOptions.length === 0 ? (
            <View style={styles.inlineStatusRow} testID="scheduleEditor.sessionsLoading">
              <ActivityIndicator size="small" color={theme.colors.accent} />
              <Text style={{ color: theme.colors.muted, fontSize: 12.5 }}>
                {tMobile(language, 'mobile.flows.loadingConversations')}
              </Text>
            </View>
          ) : visibleOptions.length > 0 ? (
            <View style={{ gap: 6 }}>
              <View style={styles.chipRow}>
                {visibleOptions.map((opt) => {
                  const active = sessionId === opt.id;
                  const isAutoCreate = opt.kind === 'auto_create';
                  const isWarningChip = opt.kind === 'unavailable' || opt.kind === 'archived_or_other';
                  const chipLabel = isAutoCreate
                    ? tMobile(language, 'mobile.flows.autoCreateConversation')
                    : opt.kind === 'archived_or_other'
                      ? opt.title
                        ? `${opt.title} · ${tMobile(language, 'mobile.flows.unavailableConversation')}`
                        : tMobile(language, 'mobile.flows.unavailableConversation')
                      : opt.title ||
                        (opt.kind === 'pending'
                          ? tMobile(language, 'mobile.flows.currentBoundConversation')
                          : tMobile(language, 'mobile.flows.unavailableConversation'));
                  const chipBg = isWarningChip
                    ? active
                      ? theme.colors.warningBg
                      : theme.colors.quiet
                    : active
                      ? theme.colors.selected
                      : theme.colors.quiet;
                  const chipBorder = isWarningChip
                    ? active
                      ? theme.colors.warning
                      : theme.colors.border
                    : active
                      ? theme.colors.accent
                      : 'transparent';
                  const chipTextColor = isWarningChip
                    ? active
                      ? theme.colors.warningFg
                      : theme.colors.muted
                    : active
                      ? theme.colors.accent
                      : theme.colors.text;
                  return (
                    <Pressable
                      key={opt.id}
                      testID={isAutoCreate ? 'scheduleEditor.autoCreateConversationChip' : undefined}
                      onPress={() => onSelectSessionId(opt.id)}
                      style={[
                        styles.chip,
                        isAutoCreate ? styles.iconChip : null,
                        {
                          backgroundColor: chipBg,
                          borderColor: chipBorder,
                        },
                      ]}
                    >
                      {isAutoCreate ? (
                        <Reicon name="plus" size={13} color={active ? theme.colors.accent : theme.colors.muted} />
                      ) : null}
                      <Text
                        style={{
                          color: chipTextColor,
                          fontSize: 12,
                        }}
                        numberOfLines={1}
                      >
                        {chipLabel}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
              {boundSessionConfirmedUnavailable && isAutoCreateScheduleSession(sessionId) ? (
                <Text
                  style={{ color: theme.colors.muted, fontSize: 12, lineHeight: 17 }}
                  testID="scheduleEditor.unavailableAutoCreateHint"
                >
                  {tMobile(language, 'mobile.flows.unavailableConversationAutoCreate')}
                </Text>
              ) : boundSessionConfirmedUnavailable &&
                !visibleOptions.some((opt) => opt.kind === 'active' && opt.id === sessionId) ? (
                <Text
                  style={{ color: theme.colors.muted, fontSize: 12, lineHeight: 17 }}
                  testID="scheduleEditor.unavailablePickAnotherHint"
                >
                  {tMobile(language, 'mobile.flows.unavailableConversationPickAnother')}
                </Text>
              ) : activeChatSessionCount === 0 &&
                sessionsLoaded &&
                !sessionsError &&
                isAutoCreateScheduleSession(sessionId) ? (
                <Text
                  style={{ color: theme.colors.muted, fontSize: 12, lineHeight: 17 }}
                  testID="scheduleEditor.sessionsEmptyHint"
                >
                  {tMobile(language, 'mobile.flows.noActiveConversationYet')}
                </Text>
              ) : null}
            </View>
          ) : null}

          {sessionsError ? (
            <View style={styles.inlineStatusRow} testID="scheduleEditor.sessionsErrorRow">
              <Text style={{ color: theme.colors.dangerFg, fontSize: 12, flex: 1 }}>{sessionsError}</Text>
              {canRetryLoad ? (
                <Pressable onPress={onRetryLoad} hitSlop={8}>
                  <Text style={{ color: theme.colors.accent, fontSize: 12.5, fontWeight: '600' }}>
                    {tMobile(language, 'common.action.retry')}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}
        </View>
      ) : null}

      {onChangeSilentByDefault ? (
        <View
          testID="scheduleEditor.silentWhenNoUpdateCard"
          style={[styles.silentCard, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
        >
          <View style={{ flex: 1, gap: 2 }}>
            <Text style={{ color: theme.colors.text, fontSize: 13.5, fontWeight: '500' }}>
              {tMobile(language, 'mobile.flows.scheduleSilentWhenNoUpdate')}
            </Text>
            <Text style={{ color: theme.colors.muted, fontSize: 11.5 }}>
              {tMobile(language, 'mobile.flows.scheduleSilentWhenNoUpdateDesc')}
            </Text>
          </View>
          <Switch
            value={silentByDefault === true}
            onValueChange={onChangeSilentByDefault}
            trackColor={{ false: theme.colors.quiet, true: theme.colors.action }}
          />
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  segTrack: {
    flexDirection: 'row',
    padding: 3,
    borderRadius: 999,
  },
  segBtn: {
    flex: 1,
    paddingVertical: 7,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
  },
  rowBetween: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  inlineStatusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 4,
  },
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  chip: {
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: 1,
  },
  iconChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  silentCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
});
