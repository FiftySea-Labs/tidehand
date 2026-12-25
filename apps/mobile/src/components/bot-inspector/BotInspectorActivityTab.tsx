import { useMemo } from 'react';
import { Pressable, SectionList, Text, TextInput, View } from 'react-native';
import {
  cadenceToRhythm,
  formatRemoteScheduleHuman,
  type BotEventWaitPublic,
  type BotNotificationLevel,
  type InboundWebhookSummary,
  type ProactiveConfigPublic,
  type ProactiveRhythm,
  type WebhookRelayStatusSummary,
} from '@tidehand/remote-protocol';
import {
  botInspectorActivityEntryKey,
  buildBotInspectorActivitySections,
  type BotInspectorActivityEntry,
} from '../../features/bots/bot-inspector-helpers';
import type { MobileFollowUpRecord } from '../../features/bots/controlAndInsightsStore';
import type { MobileScheduleSummary } from '../../features/flows/flowStore';
import {
  resolveScheduleArchivedReasonKey,
  resolveScheduleIssueBadge,
  sortMobileSchedules,
} from '../../features/schedules/schedulePresentation';
import { canToggleScheduleRule } from '../../features/security/aclPermissions';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useHostSessionStore } from '../../stores/remoteStores';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { CompactSwitch } from '../CompactSwitch';
import { Reicon } from '../Reicon';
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
  onOpenProactiveDetail?: () => void;
  onToggleProactive?: (nextEnabled: boolean) => void;
  onChangeProactiveRhythm?: (rhythm: ProactiveRhythm) => void;
  onBootstrapProactive?: () => void;
  onRunProactiveCheckNow?: () => void;
  onDismissProactiveLoop?: (loopId: string) => void;
  onChangeBotNotifyLevel?: (level: BotNotificationLevel | 'inherit') => void;
  onToggleWebhookEnabled?: (id: string, enabled: boolean) => Promise<void>;
  onRotateWebhookUrl?: (id: string) => Promise<void>;
  onNotice: (message: string) => void;
  onCloseWait?: (waitId: string) => void;
  onCreateSchedule?: () => void;
  onViewAllSchedules?: () => void;
  onOpenRecentRuns?: () => void;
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
  const hasRecentRunsLink = Boolean(props.onOpenRecentRuns);
  const sections = useMemo(
    () =>
      buildBotInspectorActivitySections({
        language: props.language,
        proactiveSupported: props.proactiveSupported,
        webhookCount: props.botWebhooks.length,
        activeWaits: props.activeWaits,
        openFollowUps: props.openFollowUps,
        botSchedules: sortMobileSchedules(props.botSchedules),
        canCreateSchedule: props.canCreateSchedule,
        hasViewAllSchedules,
        hasRecentRunsLink,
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
      hasRecentRunsLink,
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
            marginTop: section.key === 'runs' || section.key === 'proactive' ? 0 : 8,
          }}
        >
          {section.title}
        </Text>
      )}
      renderItem={({ item: entry }) => {
        if (entry.kind === 'runs_link') {
          return (
            <Pressable
              testID="botInspector.openRecentRuns"
              onPress={() => {
                props.onOpenRecentRuns?.();
              }}
              style={({ pressed }) => [
                styles.panel,
                styles.actionRow,
                {
                  borderColor: theme.colors.border,
                  backgroundColor: pressed ? theme.colors.quiet : theme.colors.surface,
                },
              ]}
            >
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, flex: 1, minWidth: 0 }}>
                <Reicon name="activity" color={theme.colors.textSecondary} size={16} boxSize={20} />
                <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                  <Text style={{ color: theme.colors.text, fontSize: 14, fontWeight: '600' }} numberOfLines={1}>
                    {tMobile(props.language, 'mobile.runs.recentRuns')}
                  </Text>
                  <Text style={{ color: theme.colors.muted, fontSize: 12 }} numberOfLines={1}>
                    {tMobile(props.language, 'mobile.runs.recentRunsSubtitle')}
                  </Text>
                </View>
              </View>
              <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
            </Pressable>
          );
        }
        if (entry.kind === 'proactive') {
          const cfg = props.proactiveConfig;
          const enabled = Boolean(cfg?.enabled);
          const rhythm: ProactiveRhythm = cfg?.rhythm ?? cadenceToRhythm(cfg?.cadence);
          const activeFocusItems = (cfg?.checklistItems ?? []).filter((item) => item.enabled);
          const openLoops = (cfg?.openLoops ?? []).filter((loop) => loop.status === 'open');
          const totalFocus = activeFocusItems.length + openLoops.length;
          const readiness = cfg?.readinessState;
          const isBootstrapping = readiness === 'bootstrapping' || cfg?.bootstrapStatus === 'running';

          const rhythmLabel = (r: ProactiveRhythm) =>
            r === 'light'
              ? tMobile(props.language, 'mobile.bots.proactiveRhythmLight')
              : r === 'frequent'
                ? tMobile(props.language, 'mobile.bots.proactiveRhythmFrequent')
                : tMobile(props.language, 'mobile.bots.proactiveRhythmBalanced');

          const statusHeadline = !enabled
            ? tMobile(props.language, 'mobile.bots.proactiveOff')
            : isBootstrapping
              ? tMobile(props.language, 'mobile.bots.proactiveBootstrapping')
              : readiness === 'waiting_for_focus' || totalFocus === 0
                ? tMobile(props.language, 'mobile.bots.proactiveWaitingForFocus')
                : readiness === 'paused_budget' || readiness === 'paused_cap'
                  ? tMobile(props.language, 'mobile.bots.proactivePausedLimit')
                  : readiness === 'quiet_hours'
                    ? `${tMobile(props.language, 'mobile.bots.proactiveQuietHours')} · ${rhythmLabel(rhythm)}`
                    : `${rhythmLabel(rhythm)} · ${tMobile(props.language, 'mobile.bots.proactiveFocusCount', { count: totalFocus })}`;

          const statusColor = !enabled
            ? theme.colors.text
            : readiness === 'waiting_for_focus' || (enabled && !isBootstrapping && totalFocus === 0)
              ? theme.colors.warning
              : theme.colors.text;

          return (
            <View
              style={[
                styles.memoryRow,
                { borderColor: theme.colors.border, backgroundColor: theme.colors.background, gap: 10 },
              ]}
            >
              <View style={styles.rowBetween}>
                <Text style={{ color: statusColor, fontSize: 13.5, fontWeight: '600', flex: 1 }}>{statusHeadline}</Text>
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

              {props.canEditBot && props.onChangeProactiveRhythm ? (
                <View style={{ flexDirection: 'row', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                  {(['light', 'balanced', 'frequent'] as const).map((r) => {
                    const active = rhythm === r;
                    return (
                      <Pressable
                        key={r}
                        disabled={props.busy}
                        onPress={() => props.onChangeProactiveRhythm?.(r)}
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
                          {rhythmLabel(r)}
                        </Text>
                      </Pressable>
                    );
                  })}
                  {totalFocus === 0 && props.onBootstrapProactive ? (
                    <Pressable
                      disabled={props.busy || isBootstrapping}
                      onPress={props.onBootstrapProactive}
                      style={[
                        styles.pillBtn,
                        {
                          backgroundColor: theme.colors.ctaNeutral,
                          borderColor: theme.colors.ctaNeutral,
                        },
                      ]}
                    >
                      <Text style={{ color: theme.colors.onCtaNeutral, fontSize: 11.5, fontWeight: '600' }}>
                        {tMobile(props.language, 'mobile.bots.proactiveSuggestFocus')}
                      </Text>
                    </Pressable>
                  ) : totalFocus > 0 && props.onRunProactiveCheckNow ? (
                    <Pressable
                      disabled={props.busy || isBootstrapping}
                      onPress={props.onRunProactiveCheckNow}
                      style={[
                        styles.pillBtn,
                        {
                          backgroundColor: theme.colors.quiet,
                          borderColor: theme.colors.border,
                        },
                      ]}
                    >
                      <Text style={{ color: theme.colors.text, fontSize: 11.5, fontWeight: '500' }}>
                        {tMobile(props.language, 'mobile.bots.proactiveRunNow')}
                      </Text>
                    </Pressable>
                  ) : null}
                  {props.onOpenProactiveDetail ? (
                    <Pressable
                      disabled={props.busy}
                      onPress={props.onOpenProactiveDetail}
                      style={[
                        styles.pillBtn,
                        {
                          backgroundColor: theme.colors.quiet,
                          borderColor: theme.colors.border,
                          marginLeft: 'auto',
                        },
                      ]}
                    >
                      <Text style={{ color: theme.colors.accent, fontSize: 11.5, fontWeight: '600' }}>
                        {tMobile(props.language, 'mobile.bots.proactiveManage')} ›
                      </Text>
                    </Pressable>
                  ) : null}
                </View>
              ) : null}

              {activeFocusItems.length > 0 ? (
                <View style={{ gap: 4 }}>
                  <Text style={{ color: theme.colors.muted, fontSize: 11.5 }}>
                    {tMobile(props.language, 'mobile.bots.proactiveFocusItems')}
                  </Text>
                  {activeFocusItems.slice(0, 4).map((item) => (
                    <Text key={item.id} numberOfLines={2} style={{ color: theme.colors.textSecondary, fontSize: 12.5 }}>
                      · {item.text}
                      {item.origin === 'bootstrap'
                        ? ` (${tMobile(props.language, 'mobile.bots.proactiveSuggestedTag')})`
                        : ''}
                    </Text>
                  ))}
                </View>
              ) : null}

              {openLoops.length > 0 ? (
                <View style={{ gap: 4 }}>
                  <Text style={{ color: theme.colors.muted, fontSize: 11.5 }}>
                    {tMobile(props.language, 'mobile.bots.proactiveOpenLoops')}
                  </Text>
                  {openLoops.slice(0, 4).map((loop) => (
                    <View key={loop.id} style={styles.rowBetween}>
                      <Text
                        numberOfLines={1}
                        style={{ color: theme.colors.textSecondary, fontSize: 12.5, flex: 1, marginRight: 8 }}
                      >
                        · {loop.title}
                      </Text>
                      {props.canEditBot && props.onDismissProactiveLoop ? (
                        <Pressable disabled={props.busy} onPress={() => props.onDismissProactiveLoop?.(loop.id)}>
                          <Text style={{ color: theme.colors.muted, fontSize: 11.5 }}>
                            {tMobile(props.language, 'mobile.bots.proactiveDismiss')}
                          </Text>
                        </Pressable>
                      ) : null}
                    </View>
                  ))}
                </View>
              ) : null}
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
          const issue = resolveScheduleIssueBadge(rule);
          const canSwitch =
            !rule.archived &&
            !rule.terminalIssue &&
            (props.canManageSchedules || canToggleScheduleRule(useHostSessionStore.getState().effectiveAcl, rule)) &&
            Boolean(props.onToggleSchedule);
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
                {
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.background,
                  opacity: rule.archived ? 0.72 : 1,
                },
              ]}
            >
              <Pressable
                onPress={handlePressRule}
                disabled={!props.onOpenScheduleDetail && !props.onEditSchedule}
                style={{ flex: 1, minWidth: 0, gap: 3 }}
              >
                <Text
                  style={{
                    color: rule.enabled && !rule.archived ? theme.colors.text : theme.colors.muted,
                    fontSize: 13.5,
                    fontWeight: '600',
                  }}
                  numberOfLines={1}
                >
                  {rule.name}
                </Text>
                <Text style={{ color: theme.colors.muted, fontSize: 12 }} numberOfLines={1}>
                  {[
                    formatRemoteScheduleHuman(rule, props.language),
                    deliveryTag,
                    rule.archived ? tMobile(props.language, resolveScheduleArchivedReasonKey(rule)) : null,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </Text>
              </Pressable>
              {canSwitch ? (
                <CompactSwitch
                  size="sm"
                  accessibilityLabel={rule.name}
                  value={rule.enabled}
                  disabled={props.busy}
                  onValueChange={() => props.onToggleSchedule?.(rule)}
                />
              ) : rule.terminalIssue && issue ? (
                <Text
                  style={{
                    color: issue.tone === 'danger' ? theme.colors.dangerFg : theme.colors.warningFg,
                    fontSize: 12,
                    fontWeight: '600',
                  }}
                >
                  {tMobile(props.language, issue.labelKey)}
                </Text>
              ) : (
                <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
                  {rule.archived
                    ? tMobile(props.language, 'mobile.flows.scheduleTabArchived')
                    : rule.enabled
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
