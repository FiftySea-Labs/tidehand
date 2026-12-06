import { useMemo } from 'react';
import { Pressable, SectionList, Switch, Text, TextInput, View } from 'react-native';
import {
  formatRemoteScheduleHuman,
  type BotEventWaitPublic,
  type BotNotificationLevel,
  type InboundWebhookSummary,
  type ProactiveConfigPublic,
  type WebhookRelayStatusSummary,
} from '@tidehand/remote-protocol';
import {
  botInspectorActivityEntryKey,
  buildBotInspectorActivitySections,
  type BotInspectorActivityEntry,
} from '../../features/bots/bot-inspector-helpers';
import type { MobileFollowUpRecord } from '../../features/bots/controlAndInsightsStore';
import type { MobileScheduleSummary } from '../../features/flows/flowStore';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { WebhookSummarySection } from '../WebhookSummarySection';
import { botInspectorStyles as styles } from './botInspectorStyles';

export function BotInspectorActivityTab(props: {
  language: MobileLanguage;
  busy: boolean;
  canChat: boolean;
  canEditBot?: boolean;
  canCreateSchedule?: boolean;
  canManageSchedules?: boolean;
  proactiveSupported?: boolean;
  proactiveConfig: ProactiveConfigPublic | null;
  botNotifyLevel: BotNotificationLevel | 'inherit';
  botWebhooks: readonly InboundWebhookSummary[];
  webhookRelayStatus: WebhookRelayStatusSummary | null;
  canManageWebhooks: boolean;
  activeWaits: readonly BotEventWaitPublic[];
  openFollowUps: readonly MobileFollowUpRecord[];
  botSchedules: readonly MobileScheduleSummary[];
  replyTargetId: string | null;
  replyDraft: string;
  addScheduleTestID: string;
  viewAllSchedulesTestID: string;
  onChangeReplyDraft: (text: string) => void;
  onStartReply: (followUpId: string) => void;
  onCancelReply: () => void;
  onToggleProactive?: (nextEnabled: boolean) => void;
  onChangeBotNotifyLevel?: (level: BotNotificationLevel | 'inherit') => void;
  onToggleWebhookEnabled?: (id: string, enabled: boolean) => Promise<void>;
  onRotateWebhookUrl?: (id: string) => Promise<void>;
  onNotice: (message: string) => void;
  onCloseWait?: (waitId: string) => void;
  onCreateSchedule?: () => void;
  onViewAllSchedules?: () => void;
  onOpenScheduleDetail?: (rule: MobileScheduleSummary) => void;
  onEditSchedule?: (rule: MobileScheduleSummary) => void;
  onToggleSchedule?: (rule: MobileScheduleSummary) => void;
  onRespondFollowUp: (followUp: MobileFollowUpRecord, text: string) => void;
  onIgnoreFollowUp: (followUp: MobileFollowUpRecord) => void;
  onCloseFollowUp: (followUp: MobileFollowUpRecord) => void;
  onClose: () => void;
}) {
  const { theme } = useMobileTheme();
  const hasViewAllSchedules = Boolean(props.onViewAllSchedules);
  const sections = useMemo(
    () =>
      buildBotInspectorActivitySections({
        language: props.language,
        proactiveSupported: props.proactiveSupported,
        webhookCount: props.botWebhooks.length,
        activeWaits: props.activeWaits,
        openFollowUps: props.openFollowUps,
        botSchedules: props.botSchedules,
        canCreateSchedule: props.canCreateSchedule,
        hasViewAllSchedules,
      }),
    [
      props.language,
      props.proactiveSupported,
      props.botWebhooks.length,
      props.activeWaits,
      props.openFollowUps,
      props.botSchedules,
      props.canCreateSchedule,
      hasViewAllSchedules,
    ],
  );

  return (
    <SectionList<BotInspectorActivityEntry, { title: string; key: string }>
      style={{ maxHeight: 470 }}
      contentContainerStyle={{ padding: 16, gap: 8 }}
      keyboardShouldPersistTaps="handled"
      stickySectionHeadersEnabled={false}
      initialNumToRender={16}
      maxToRenderPerBatch={12}
      windowSize={7}
      sections={sections}
      keyExtractor={botInspectorActivityEntryKey}
      renderSectionHeader={({ section }) => (
        <Text
          style={{
            color: theme.colors.muted,
            fontSize: 12,
            fontWeight: '600',
            marginTop: section.key === 'proactive' ? 0 : 8,
          }}
        >
          {section.title}
        </Text>
      )}
      renderItem={({ item: entry }) => {
        if (entry.kind === 'proactive') {
          const enabled = Boolean(props.proactiveConfig?.enabled);
          const cadence = props.proactiveConfig?.cadence ?? '2h';
          return (
            <View
              style={[
                styles.memoryRow,
                { borderColor: theme.colors.border, backgroundColor: theme.colors.background, gap: 10 },
              ]}
            >
              <View style={styles.rowBetween}>
                <Text style={{ color: theme.colors.text, fontSize: 13.5, fontWeight: '600' }}>
                  {enabled
                    ? `${tMobile(props.language, 'mobile.bots.proactiveOn')} · ${cadence}`
                    : tMobile(props.language, 'mobile.bots.proactiveOff')}
                </Text>
                {props.canEditBot && props.onToggleProactive ? (
                  <Pressable
                    disabled={props.busy}
                    onPress={() => props.onToggleProactive?.(!enabled)}
                    style={[
                      styles.pillBtn,
                      {
                        backgroundColor: enabled ? theme.colors.selected : theme.colors.quiet,
                        borderColor: enabled ? theme.colors.accent : theme.colors.border,
                      },
                    ]}
                  >
                    <Text
                      style={{
                        color: enabled ? theme.colors.accent : theme.colors.textSecondary,
                        fontSize: 12,
                        fontWeight: '600',
                      }}
                    >
                      {tMobile(props.language, enabled ? 'common.state.on' : 'common.state.off')}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
              {props.canEditBot && props.onChangeBotNotifyLevel ? (
                <View style={{ gap: 6 }}>
                  <Text style={{ color: theme.colors.muted, fontSize: 11.5 }}>
                    {tMobile(props.language, 'mobile.bots.proactiveNotifyLevel')}
                  </Text>
                  <View style={{ flexDirection: 'row', gap: 6, flexWrap: 'wrap' }}>
                    {(
                      [
                        ['inherit', tMobile(props.language, 'mobile.bots.default')],
                        ['all', tMobile(props.language, 'mobile.inbox.all')],
                        ['needs_me', tMobile(props.language, 'mobile.settings.needsMe')],
                        ['muted', tMobile(props.language, 'common.state.off')],
                      ] as const
                    ).map(([lvl, label]) => {
                      const active = props.botNotifyLevel === lvl;
                      return (
                        <Pressable
                          key={lvl}
                          disabled={props.busy}
                          onPress={() => props.onChangeBotNotifyLevel?.(lvl)}
                          style={[
                            styles.pillBtn,
                            {
                              backgroundColor: active ? theme.colors.selected : theme.colors.quiet,
                              borderColor: active ? theme.colors.accent : theme.colors.border,
                            },
                          ]}
                        >
                          <Text
                            style={{
                              color: active ? theme.colors.accent : theme.colors.textSecondary,
                              fontSize: 11.5,
                              fontWeight: active ? '600' : '500',
                            }}
                          >
                            {label}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>
              ) : null}
            </View>
          );
        }
        if (entry.kind === 'webhooks') {
          return (
            <WebhookSummarySection
              language={props.language}
              webhooks={props.botWebhooks}
              relayStatus={props.webhookRelayStatus}
              canManage={props.canManageWebhooks}
              busy={props.busy}
              onToggleEnabled={props.onToggleWebhookEnabled}
              onRotateUrl={props.onRotateWebhookUrl}
              onNotice={props.onNotice}
            />
          );
        }
        if (entry.kind === 'wait') {
          const wait = entry.item;
          return (
            <View
              style={[styles.memoryRow, { borderColor: theme.colors.border, backgroundColor: theme.colors.background }]}
            >
              <View style={styles.rowBetween}>
                <Text style={{ color: theme.colors.text, fontSize: 13.5, fontWeight: '600', flex: 1 }}>
                  {wait.label}
                </Text>
                {props.canEditBot && props.onCloseWait ? (
                  <Pressable disabled={props.busy} onPress={() => props.onCloseWait?.(wait.id)} hitSlop={6}>
                    <Text style={{ color: theme.colors.muted, fontSize: 11.5 }}>
                      {tMobile(props.language, 'common.action.cancel')}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
              <Text style={{ color: theme.colors.muted, fontSize: 11.5 }}>{wait.sourceKind}</Text>
            </View>
          );
        }
        if (entry.kind === 'empty_followups') {
          return (
            <Text style={{ color: theme.colors.muted, fontSize: 13 }}>
              {tMobile(props.language, 'mobile.bots.noOpenFollowUps')}
            </Text>
          );
        }
        if (entry.kind === 'schedule_actions') {
          return (
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
              {props.canCreateSchedule && props.onCreateSchedule ? (
                <Pressable
                  onPress={() => {
                    props.onClose();
                    props.onCreateSchedule?.();
                  }}
                  testID={props.addScheduleTestID}
                  style={[styles.pillBtn, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 12.5, fontWeight: '600' }}>
                    + {tMobile(props.language, 'mobile.flows.newSchedule')}
                  </Text>
                </Pressable>
              ) : null}
              {props.onViewAllSchedules ? (
                <Pressable
                  onPress={() => {
                    props.onClose();
                    props.onViewAllSchedules?.();
                  }}
                  testID={props.viewAllSchedulesTestID}
                  style={[
                    styles.pillBtn,
                    { backgroundColor: theme.colors.background, borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ color: theme.colors.accent, fontSize: 12.5, fontWeight: '600' }}>
                    {tMobile(props.language, 'mobile.flows.scheduleViewAll')} ›
                  </Text>
                </Pressable>
              ) : null}
            </View>
          );
        }
        if (entry.kind === 'schedule') {
          const rule = entry.item;
          const deliveryTag = tMobile(
            props.language,
            rule.sessionId ? 'mobile.flows.scheduleDeliveryConversation' : 'mobile.flows.scheduleDeliveryBackground',
          );
          const handlePressRule = () => {
            if (props.onOpenScheduleDetail) {
              props.onClose();
              props.onOpenScheduleDetail(rule);
            } else if (props.onEditSchedule) {
              props.onClose();
              props.onEditSchedule(rule);
            }
          };
          return (
            <View
              style={[
                styles.memoryRow,
                styles.rowBetween,
                { borderColor: theme.colors.border, backgroundColor: theme.colors.background },
              ]}
            >
              <Pressable
                onPress={handlePressRule}
                disabled={!props.onOpenScheduleDetail && !props.onEditSchedule}
                style={{ flex: 1, minWidth: 0, gap: 3 }}
              >
                <Text
                  style={{
                    color: rule.enabled ? theme.colors.text : theme.colors.muted,
                    fontSize: 13.5,
                    fontWeight: '600',
                  }}
                  numberOfLines={1}
                >
                  {rule.name}
                </Text>
                <Text style={{ color: theme.colors.muted, fontSize: 12 }} numberOfLines={1}>
                  {`${formatRemoteScheduleHuman(rule, props.language)} · ${deliveryTag}`}
                </Text>
              </Pressable>
              {props.canManageSchedules && props.onToggleSchedule ? (
                <Switch
                  value={rule.enabled}
                  disabled={props.busy}
                  onValueChange={() => props.onToggleSchedule?.(rule)}
                  trackColor={{ false: theme.colors.quiet, true: theme.colors.action }}
                />
              ) : (
                <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
                  {rule.enabled
                    ? tMobile(props.language, 'mobile.bots.enabled')
                    : tMobile(props.language, 'common.state.paused')}
                </Text>
              )}
            </View>
          );
        }
        const fu = entry.item;
        return (
          <View
            style={[styles.memoryRow, { borderColor: theme.colors.border, backgroundColor: theme.colors.background }]}
          >
            <View style={styles.rowBetween}>
              <Text style={{ color: theme.colors.text, fontSize: 14, fontWeight: '600', flex: 1 }}>{fu.title}</Text>
              <Text style={{ color: theme.colors.accent, fontSize: 11.5, fontWeight: '600' }}>{fu.status}</Text>
            </View>
            {fu.reason ? (
              <Text style={{ color: theme.colors.textSecondary, fontSize: 12.5, lineHeight: 18 }}>{fu.reason}</Text>
            ) : null}

            {props.replyTargetId === fu.id ? (
              <View style={{ gap: 8, marginTop: 4 }}>
                <TextInput
                  autoFocus
                  value={props.replyDraft}
                  onChangeText={props.onChangeReplyDraft}
                  placeholder={tMobile(props.language, 'mobile.bots.typeReply')}
                  placeholderTextColor={theme.colors.muted}
                  style={[
                    styles.input,
                    {
                      backgroundColor: theme.colors.surface,
                      borderColor: theme.colors.accent,
                      color: theme.colors.text,
                    },
                  ]}
                />
                <View style={{ flexDirection: 'row', gap: 8 }}>
                  <Pressable
                    disabled={props.busy || !props.replyDraft.trim()}
                    onPress={() => props.onRespondFollowUp(fu, props.replyDraft.trim())}
                    style={[styles.pillBtn, { backgroundColor: theme.colors.action, borderColor: theme.colors.action }]}
                  >
                    <Text style={{ color: theme.colors.onAction, fontSize: 12.5, fontWeight: '600' }}>
                      {tMobile(props.language, 'mobile.bots.sendReply')}
                    </Text>
                  </Pressable>
                  <Pressable
                    onPress={props.onCancelReply}
                    style={[styles.pillBtn, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
                  >
                    <Text style={{ color: theme.colors.textSecondary, fontSize: 12.5 }}>
                      {tMobile(props.language, 'common.action.cancel')}
                    </Text>
                  </Pressable>
                </View>
              </View>
            ) : props.canChat ? (
              <View style={{ flexDirection: 'row', gap: 8, marginTop: 4 }}>
                {fu.status === 'awaiting' ? (
                  <Pressable
                    onPress={() => props.onStartReply(fu.id)}
                    style={[styles.pillBtn, { backgroundColor: theme.colors.action, borderColor: theme.colors.action }]}
                  >
                    <Text style={{ color: theme.colors.onAction, fontSize: 12, fontWeight: '600' }}>
                      {tMobile(props.language, 'mobile.inbox.respond')}
                    </Text>
                  </Pressable>
                ) : null}
                <Pressable
                  disabled={props.busy}
                  onPress={() => props.onIgnoreFollowUp(fu)}
                  style={[styles.pillBtn, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
                >
                  <Text style={{ color: theme.colors.textSecondary, fontSize: 12 }}>
                    {tMobile(props.language, 'mobile.inbox.ignore')}
                  </Text>
                </Pressable>
                <Pressable
                  disabled={props.busy}
                  onPress={() => props.onCloseFollowUp(fu)}
                  style={[styles.pillBtn, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
                >
                  <Text style={{ color: theme.colors.textSecondary, fontSize: 12 }}>
                    {tMobile(props.language, 'common.action.close')}
                  </Text>
                </Pressable>
              </View>
            ) : null}
          </View>
        );
      }}
    />
  );
}
