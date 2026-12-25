import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import * as Haptics from 'expo-haptics';
import { type Href, useRouter } from 'expo-router';
import { formatRemoteScheduleHuman } from '@tidehand/remote-protocol';
import { useRemoteActions } from '../context/RemoteAppContext';
import type { MobileScheduleOccurrence, MobileScheduleSummary } from '../features/flows/flowStore';
import {
  buildScheduleTargetHref,
  formatScheduleNextTime,
  formatScheduleOccurrenceSubtitle,
  resolveScheduleArchivedReasonKey,
  resolveScheduleIssueBadge,
  resolveScheduleOccurrenceTone,
  type ScheduleTargetResolution,
} from '../features/schedules/schedulePresentation';
import {
  mergeScheduleHistoryWithTrials,
  type MobileScheduleHistoryItem,
} from '../features/schedules/scheduleReadiness';
import { formatRemoteErrorMessage } from '../features/security/aclPermissions';
import { tMobile, translateMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { CompactSwitch } from './CompactSwitch';
import { MobileBotAvatar, MobileFlowAvatar } from './EntityAvatar';
import { Reicon } from './Reicon';
import { MobileScheduleReadinessBanner } from './schedules/MobileScheduleReadinessBanner';
import { ScheduleDeliveryReceiptsRow } from './schedules/ScheduleExternalDeliverySection';

function occurrenceToneColor(
  occ: Pick<MobileScheduleHistoryItem, 'status' | 'runStatus'>,
  colors: { success: string; danger: string; warning: string; accent: string; muted: string },
): string {
  const tone = resolveScheduleOccurrenceTone(occ as MobileScheduleOccurrence);
  return colors[tone];
}

/**
 * Shared calm Schedule detail view rendered inside `/schedules/[scheduleId]` on Phone
 * and in the right-hand Detail stage on iPad (`expanded >= 960pt`).
 */
export const ScheduleDetailView = React.memo(function ScheduleDetailView(props: {
  rule: MobileScheduleSummary;
  target: ScheduleTargetResolution;
  language: MobileLanguage;
  allowToggle: boolean;
  allowTrial: boolean;
  allowEdit: boolean;
  onLoadOccurrences: (scheduleId: string, limit?: number) => Promise<MobileScheduleOccurrence[]>;
  onLoadBotSessions?: (botId: string) => Promise<unknown>;
  isOnline?: boolean;
  onToggle: (rule: MobileScheduleSummary) => Promise<void>;
  onTrialRun: (rule: MobileScheduleSummary) => Promise<{ runId?: string; sessionId?: string } | undefined>;
  onEdit: (rule: MobileScheduleSummary) => void;
  onArchive?: (rule: MobileScheduleSummary) => Promise<void>;
  onUnarchive?: (rule: MobileScheduleSummary) => Promise<void>;
  onDuplicate?: (rule: MobileScheduleSummary) => void;
  onDelete: (rule: MobileScheduleSummary) => Promise<void>;
  onRefreshWorkspace?: () => Promise<void>;
}) {
  const router = useRouter();
  const { theme } = useMobileTheme();
  const { listRuns } = useRemoteActions();
  const {
    rule,
    target,
    language,
    allowToggle,
    allowTrial,
    allowEdit,
    onLoadOccurrences,
    onLoadBotSessions,
    isOnline = true,
    onToggle,
    onTrialRun,
    onEdit,
    onArchive,
    onUnarchive,
    onDuplicate,
    onDelete,
    onRefreshWorkspace,
  } = props;

  const [historyItems, setHistoryItems] = useState<MobileScheduleHistoryItem[]>([]);
  const [loadingOccurrences, setLoadingOccurrences] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [busyToggle, setBusyToggle] = useState(false);
  const busyToggleRef = useRef(false);
  const [busyTrial, setBusyTrial] = useState(false);
  const [promptExpanded, setPromptExpanded] = useState(false);
  const [notice, setNotice] = useState<{ text: string; actionHref?: string; actionLabel?: string } | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const loadSeqRef = useRef(0);

  const loadHistory = useCallback(
    async (silent = false) => {
      const seq = ++loadSeqRef.current;
      if (!silent) setLoadingOccurrences(true);
      try {
        const [list, runs] = await Promise.all([
          onLoadOccurrences(rule.id, 20),
          target.targetId
            ? listRuns(
                target.mode === 'bot' ? { botId: target.targetId, limit: 60 } : { flowId: target.targetId, limit: 60 },
              ).catch(() => [])
            : Promise.resolve([]),
        ]);
        if (seq !== loadSeqRef.current) return;
        setHistoryItems(mergeScheduleHistoryWithTrials(rule.id, Array.isArray(list) ? list : [], runs));
        setErrorText(null);
      } catch (err) {
        if (seq !== loadSeqRef.current) return;
        setErrorText(formatRemoteErrorMessage(err, language));
      } finally {
        if (!silent && seq === loadSeqRef.current) setLoadingOccurrences(false);
      }
    },
    [language, listRuns, onLoadOccurrences, rule.id, target.mode, target.targetId],
  );

  useEffect(() => {
    setNotice(null);
    setErrorText(null);
    setPromptExpanded(false);
    void loadHistory(false);
    return () => {
      loadSeqRef.current += 1;
    };
  }, [loadHistory, rule.id]);

  const lastOccFingerprint = `${rule.lastOccurrence?.runId ?? ''}:${rule.lastOccurrence?.runStatus ?? ''}:${rule.lastOccurrence?.status ?? ''}:${rule.lastOccurrence?.nominalLocal ?? ''}`;
  const prevOccFingerprintRef = useRef<{ ruleId: string; key: string }>({
    ruleId: rule.id,
    key: lastOccFingerprint,
  });

  useEffect(() => {
    const prev = prevOccFingerprintRef.current;
    prevOccFingerprintRef.current = { ruleId: rule.id, key: lastOccFingerprint };
    // Silently reload history when a `schedule.changed` overview update advances
    // this rule's latest occurrence (e.g. manual trial starting or settling).
    if (prev.ruleId === rule.id && prev.key !== lastOccFingerprint) {
      void loadHistory(true);
    }
  }, [lastOccFingerprint, loadHistory, rule.id]);

  // Hydrate the bound BOT's sessions on demand once online so conversation titles and
  // dedicated background sessions resolve accurately even on cold launch before visiting chat.
  useEffect(() => {
    if (!isOnline || target.mode !== 'bot' || !target.targetId || target.missing || !onLoadBotSessions) return;
    void onLoadBotSessions(target.targetId).catch(() => {});
  }, [isOnline, onLoadBotSessions, rule.id, target.missing, target.mode, target.targetId]);

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await Promise.all([
        onRefreshWorkspace?.(),
        loadHistory(true),
        target.mode === 'bot' && target.targetId && !target.missing && onLoadBotSessions
          ? onLoadBotSessions(target.targetId).catch(() => {})
          : Promise.resolve(),
      ]);
    } finally {
      setRefreshing(false);
    }
  }, [loadHistory, onLoadBotSessions, onRefreshWorkspace, target.missing, target.mode, target.targetId]);

  const targetHref = useMemo(() => buildScheduleTargetHref(target), [target]);
  const humanLabel = useMemo(() => formatRemoteScheduleHuman(rule, language), [language, rule]);
  const nextLabel = useMemo(
    () => (rule.enabled ? formatScheduleNextTime(rule.nextAt, language) : null),
    [language, rule.enabled, rule.nextAt],
  );
  const issue = useMemo(() => resolveScheduleIssueBadge(rule), [rule]);

  const inputEntries = useMemo(() => {
    if (target.mode !== 'flow' || !rule.input || typeof rule.input !== 'object') return [];
    return Object.entries(rule.input).filter(
      ([, val]) => val !== undefined && val !== null && String(val).trim() !== '',
    );
  }, [rule.input, target.mode]);

  const promptText = rule.instruction?.trim() || '';
  const promptCollapsible = promptText.length > 140 || promptText.split('\n').length > 4;

  const handleTrial = useCallback(async () => {
    if (busyTrial) return;
    setErrorText(null);
    setNotice(null);
    if (Platform.OS === 'ios') {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
    }
    setBusyTrial(true);
    try {
      const res = await onTrialRun(rule);
      if (target.mode === 'flow' && target.targetId && res?.runId) {
        router.push(`/flows/${encodeURIComponent(target.targetId)}/runs/${encodeURIComponent(res.runId)}` as Href);
        return;
      }
      if (target.mode === 'bot' && target.targetId) {
        const destSession = res?.sessionId ?? target.sessionId;
        const botHref = destSession
          ? `/bots/${encodeURIComponent(target.targetId)}?sessionId=${encodeURIComponent(destSession)}`
          : `/bots/${encodeURIComponent(target.targetId)}`;
        setNotice({
          text: tMobile(language, 'mobile.flows.scheduleTrialStarted'),
          actionHref: botHref,
          actionLabel: tMobile(language, 'mobile.flows.scheduleOpenConversation'),
        });
      } else {
        setNotice({ text: tMobile(language, 'mobile.flows.scheduleTrialStarted') });
      }
      void loadHistory(true);
    } catch (err) {
      setErrorText(formatRemoteErrorMessage(err, language));
    } finally {
      setBusyTrial(false);
    }
  }, [busyTrial, language, loadHistory, onTrialRun, router, rule, target.mode, target.sessionId, target.targetId]);

  const handleConfirmDelete = useCallback(() => {
    Alert.alert(tMobile(language, 'common.action.delete'), rule.name, [
      { text: tMobile(language, 'common.action.cancel'), style: 'cancel' },
      {
        text: tMobile(language, 'common.action.delete'),
        style: 'destructive',
        onPress: () => {
          void onDelete(rule).catch((err) => setErrorText(formatRemoteErrorMessage(err, language)));
        },
      },
    ]);
  }, [language, onDelete, rule]);

  const deliveryDesc =
    target.mode === 'bot'
      ? target.deliveryMode === 'conversation'
        ? target.sessionTitle || tMobile(language, 'mobile.flows.scheduleDeliveryConversation')
        : tMobile(language, 'mobile.flows.scheduleDeliveryDedicatedSession')
      : null;

  return (
    <ScrollView
      contentContainerStyle={styles.content}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void handleRefresh()} />}
      showsVerticalScrollIndicator={false}
    >
      {/* Title & Status Bar */}
      <View style={styles.heroBlock}>
        <View style={styles.heroTitleRow}>
          <Text style={[styles.heroTitle, { color: theme.colors.text }]}>{rule.name}</Text>
          {allowToggle ? (
            <CompactSwitch
              size="md"
              accessibilityLabel={rule.name}
              value={rule.enabled}
              disabled={busyToggle}
              onValueChange={() => {
                if (busyToggleRef.current) return;
                busyToggleRef.current = true;
                if (Platform.OS === 'ios') {
                  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
                }
                setBusyToggle(true);
                void onToggle(rule)
                  .catch((err) => setErrorText(formatRemoteErrorMessage(err, language)))
                  .finally(() => {
                    busyToggleRef.current = false;
                    setBusyToggle(false);
                  });
              }}
            />
          ) : null}
        </View>
        <View style={styles.statusRow}>
          <View
            style={[
              styles.statusDot,
              {
                backgroundColor: !rule.enabled
                  ? theme.colors.muted
                  : issue?.tone === 'danger'
                    ? theme.colors.danger
                    : issue?.tone === 'warning'
                      ? theme.colors.warning
                      : theme.colors.success,
              },
            ]}
          />
          <Text style={{ color: theme.colors.textSecondary, fontSize: 13, fontWeight: '500' }}>
            {rule.archived
              ? `${tMobile(language, 'mobile.flows.scheduleTabArchived')} · ${tMobile(language, resolveScheduleArchivedReasonKey(rule))}`
              : rule.enabled
                ? tMobile(language, 'mobile.bots.enabled')
                : tMobile(language, 'common.state.paused')}
          </Text>
          {typeof rule.maxRuns === 'number' ? (
            <Text style={{ color: theme.colors.muted, fontSize: 12.5, fontVariant: ['tabular-nums'] }}>
              ·{' '}
              {tMobile(language, 'mobile.flows.scheduleRunsProgress', {
                completed: rule.completedRuns ?? 0,
                max: rule.maxRuns,
              })}
            </Text>
          ) : null}
          {issue ? (
            <Text
              style={{
                color: issue.tone === 'danger' ? theme.colors.dangerFg : theme.colors.warningFg,
                fontSize: 12.5,
                fontWeight: '600',
              }}
            >
              · {tMobile(language, issue.labelKey)}
            </Text>
          ) : null}
        </View>

        {/* Primary & Secondary Actions */}
        {allowTrial || allowEdit ? (
          <View style={styles.actionsRow}>
            {allowTrial && !target.missing ? (
              <Pressable
                disabled={busyTrial}
                onPress={() => void handleTrial()}
                testID="scheduleDetail.runNowButton"
                style={({ pressed }) => [
                  styles.primaryBtn,
                  {
                    backgroundColor: theme.colors.ctaNeutral,
                    opacity: busyTrial ? 0.6 : pressed ? 0.85 : 1,
                  },
                ]}
              >
                <Reicon name="play" color={theme.colors.onCtaNeutral} size={14} boxSize={16} />
                <Text style={{ color: theme.colors.onCtaNeutral, fontSize: 13.5, fontWeight: '600' }}>
                  {rule.terminalIssue
                    ? tMobile(language, 'mobile.flows.scheduleRerunNow')
                    : translateMobile(language, 'scheduleTrialNow')}
                </Text>
              </Pressable>
            ) : null}
            {allowEdit && rule.archived && onDuplicate ? (
              <Pressable
                onPress={() => onDuplicate(rule)}
                testID="scheduleDetail.duplicateButton"
                style={({ pressed }) => [
                  styles.secondaryBtn,
                  {
                    backgroundColor: pressed ? theme.colors.selected : theme.colors.surface,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <Text style={{ color: theme.colors.text, fontSize: 13.5, fontWeight: '500' }}>
                  {tMobile(language, 'mobile.flows.scheduleDuplicate')}
                </Text>
              </Pressable>
            ) : null}
            {allowEdit ? (
              <Pressable
                onPress={() => onEdit(rule)}
                testID="scheduleDetail.editButton"
                style={({ pressed }) => [
                  styles.secondaryBtn,
                  {
                    backgroundColor: pressed ? theme.colors.selected : theme.colors.surface,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <Text style={{ color: theme.colors.text, fontSize: 13.5, fontWeight: '500' }}>
                  {rule.archived || rule.terminalIssue
                    ? tMobile(language, 'mobile.flows.scheduleReschedule')
                    : tMobile(language, 'common.action.edit')}
                </Text>
              </Pressable>
            ) : null}
            {allowEdit && !rule.archived && onArchive ? (
              <Pressable
                onPress={() =>
                  void onArchive(rule)
                    .then(() => setNotice({ text: tMobile(language, 'mobile.flows.scheduleArchivedToast') }))
                    .catch((err) => setErrorText(formatRemoteErrorMessage(err, language)))
                }
                testID="scheduleDetail.archiveButton"
                style={({ pressed }) => [
                  styles.secondaryBtn,
                  {
                    backgroundColor: pressed ? theme.colors.selected : theme.colors.surface,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <Text style={{ color: theme.colors.text, fontSize: 13.5, fontWeight: '500' }}>
                  {tMobile(language, 'mobile.flows.scheduleArchive')}
                </Text>
              </Pressable>
            ) : null}
            {allowEdit && rule.archived && onUnarchive ? (
              <Pressable
                onPress={() =>
                  void onUnarchive(rule)
                    .then(() => setNotice({ text: tMobile(language, 'mobile.flows.scheduleUnarchivedToast') }))
                    .catch((err) => setErrorText(formatRemoteErrorMessage(err, language)))
                }
                testID="scheduleDetail.unarchiveButton"
                style={({ pressed }) => [
                  styles.secondaryBtn,
                  {
                    backgroundColor: pressed ? theme.colors.selected : theme.colors.surface,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <Text style={{ color: theme.colors.text, fontSize: 13.5, fontWeight: '500' }}>
                  {tMobile(language, 'mobile.flows.scheduleUnarchive')}
                </Text>
              </Pressable>
            ) : null}
            {allowEdit ? (
              <Pressable
                onPress={handleConfirmDelete}
                testID="scheduleDetail.deleteButton"
                style={({ pressed }) => [
                  styles.secondaryBtn,
                  {
                    backgroundColor: pressed ? theme.colors.dangerBg : theme.colors.surface,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <Text style={{ color: theme.colors.dangerFg, fontSize: 13.5, fontWeight: '500' }}>
                  {tMobile(language, 'common.action.delete')}
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}
      </View>

      {errorText ? (
        <View style={[styles.banner, { backgroundColor: theme.colors.dangerBg }]}>
          <Text style={{ color: theme.colors.dangerFg, fontSize: 13, flex: 1 }}>{errorText}</Text>
        </View>
      ) : null}

      {notice ? (
        <View
          style={[
            styles.banner,
            {
              backgroundColor: theme.colors.quiet,
              borderColor: theme.colors.border,
              borderWidth: StyleSheet.hairlineWidth,
            },
          ]}
        >
          <Text style={{ color: theme.colors.text, fontSize: 13, flex: 1 }}>{notice.text}</Text>
          {notice.actionHref && notice.actionLabel ? (
            <Pressable onPress={() => router.push(notice.actionHref as Href)} hitSlop={6}>
              <Text style={{ color: theme.colors.accent, fontSize: 13, fontWeight: '600' }}>{notice.actionLabel}</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {!target.missing && target.targetId ? (
        <MobileScheduleReadinessBanner
          target={{ kind: target.mode, id: target.targetId }}
          language={language}
          showWhenReady
          onUpgraded={() => void handleRefresh()}
        />
      ) : null}

      {/* Executor Section (Clickable direct jump to bound BOT or Flow) */}
      <View style={styles.section}>
        <Text style={[styles.sectionTitle, { color: theme.colors.muted }]}>
          {tMobile(language, 'mobile.flows.scheduleExecutor')}
        </Text>
        <Pressable
          disabled={!targetHref}
          onPress={() => {
            if (targetHref) router.push(targetHref as Href);
          }}
          testID="scheduleDetail.executorCard"
          style={({ pressed }) => [
            styles.l2Card,
            styles.executorRow,
            {
              backgroundColor: pressed && targetHref ? theme.colors.selected : theme.colors.surface,
              borderColor: theme.colors.border,
              opacity: target.missing ? 0.72 : 1,
            },
          ]}
        >
          {rule.frequency === 'once' && rule.catchUp ? (
            <View
              style={[styles.kvRow, { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border }]}
            >
              <Text style={{ color: theme.colors.muted, fontSize: 13 }}>
                {tMobile(language, 'mobile.flows.scheduleCatchUp')}
              </Text>
              <Text style={{ color: theme.colors.textSecondary, fontSize: 13 }}>
                {tMobile(language, 'mobile.bots.enabled')}
              </Text>
            </View>
          ) : null}

          {rule.modelOverride ? (
            <View
              style={[styles.kvRow, { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border }]}
            >
              <Text style={{ color: theme.colors.muted, fontSize: 13 }}>
                {tMobile(language, 'mobile.flows.scheduleModelOverride')}
              </Text>
              <Text style={{ color: theme.colors.textSecondary, fontSize: 13 }} numberOfLines={1}>
                {typeof rule.modelOverride.modelId === 'string'
                  ? rule.modelOverride.modelId
                  : typeof rule.modelOverride.routeId === 'string'
                    ? rule.modelOverride.routeId
                    : String(rule.modelOverride.kind ?? '')}
              </Text>
            </View>
          ) : null}

          {target.mode === 'bot' ? (
            <MobileBotAvatar bot={target.bot ?? { id: target.targetId }} size={40} />
          ) : (
            <MobileFlowAvatar
              flow={target.flow ?? { id: target.targetId }}
              size={40}
              state={target.flowPaused ? 'offline' : 'idle'}
            />
          )}

          <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
            <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '600' }} numberOfLines={1}>
              {target.missing ? tMobile(language, 'mobile.flows.scheduleTargetMissing') : target.targetName}
            </Text>
            <Text style={{ color: theme.colors.muted, fontSize: 12.5 }} numberOfLines={1}>
              {[
                tMobile(
                  language,
                  target.mode === 'bot' ? 'mobile.flows.scheduleFilterBot' : 'mobile.flows.scheduleFilterFlow',
                ),
                deliveryDesc,
                target.flowPaused ? tMobile(language, 'mobile.flows.scheduleFlowPaused') : null,
              ]
                .filter(Boolean)
                .join(' · ')}
            </Text>
          </View>

          {targetHref ? (
            <View style={styles.executorTrailing}>
              <Text style={{ color: theme.colors.accent, fontSize: 13, fontWeight: '600' }}>
                {tMobile(
                  language,
                  target.mode === 'bot' ? 'mobile.flows.scheduleOpenBot' : 'mobile.flows.scheduleOpenFlow',
                )}
              </Text>
              <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
            </View>
          ) : null}
        </Pressable>
      </View>

      {/* Schedule Timing & Prompt / Inputs */}
      <View style={styles.section}>
        <Text style={[styles.sectionTitle, { color: theme.colors.muted }]}>
          {tMobile(language, 'mobile.flows.scheduleRuleSection')}
        </Text>
        <View style={[styles.l2Card, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}>
          <View style={styles.kvRow}>
            <Text style={{ color: theme.colors.muted, fontSize: 13 }}>
              {tMobile(language, 'mobile.flows.frequency')}
            </Text>
            <Text
              style={{ color: theme.colors.text, fontSize: 13.5, fontWeight: '500', flexShrink: 1, textAlign: 'right' }}
            >
              {humanLabel}
            </Text>
          </View>

          <View
            style={[styles.kvRow, { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border }]}
          >
            <Text style={{ color: theme.colors.muted, fontSize: 13 }}>
              {translateMobile(language, 'scheduleNextRun')}
            </Text>
            <Text
              style={{
                color: rule.enabled ? theme.colors.text : theme.colors.muted,
                fontSize: 13.5,
                fontWeight: '500',
                fontVariant: ['tabular-nums'],
              }}
            >
              {rule.enabled && nextLabel ? nextLabel : '—'}
            </Text>
          </View>

          {rule.timeZone ? (
            <View
              style={[styles.kvRow, { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border }]}
            >
              <Text style={{ color: theme.colors.muted, fontSize: 13 }}>
                {tMobile(language, 'mobile.flows.scheduleTimezone')}
              </Text>
              <Text style={{ color: theme.colors.textSecondary, fontSize: 13 }}>{rule.timeZone}</Text>
            </View>
          ) : null}

          {rule.frequency === 'once' && rule.catchUp ? (
            <View
              style={[styles.kvRow, { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border }]}
            >
              <Text style={{ color: theme.colors.muted, fontSize: 13 }}>
                {tMobile(language, 'mobile.flows.scheduleCatchUp')}
              </Text>
              <Text style={{ color: theme.colors.textSecondary, fontSize: 13 }}>
                {tMobile(language, 'mobile.bots.enabled')}
              </Text>
            </View>
          ) : null}

          {rule.modelOverride ? (
            <View
              style={[styles.kvRow, { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border }]}
            >
              <Text style={{ color: theme.colors.muted, fontSize: 13 }}>
                {tMobile(language, 'mobile.flows.scheduleModelOverride')}
              </Text>
              <Text style={{ color: theme.colors.textSecondary, fontSize: 13 }} numberOfLines={1}>
                {typeof rule.modelOverride.modelId === 'string'
                  ? rule.modelOverride.modelId
                  : typeof rule.modelOverride.routeId === 'string'
                    ? rule.modelOverride.routeId
                    : String(rule.modelOverride.kind ?? '')}
              </Text>
            </View>
          ) : null}

          {target.mode === 'bot' ? (
            <View
              testID="scheduleDetail.resultDeliveryRow"
              style={[styles.kvRow, { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border }]}
            >
              <Text style={{ color: theme.colors.muted, fontSize: 13 }}>
                {tMobile(language, 'mobile.flows.resultDelivery')}
              </Text>
              <Text
                style={{
                  color: theme.colors.text,
                  fontSize: 13.5,
                  fontWeight: '500',
                  flexShrink: 1,
                  textAlign: 'right',
                }}
                numberOfLines={1}
              >
                {target.deliveryMode === 'conversation'
                  ? target.sessionTitle
                    ? `${tMobile(language, 'mobile.flows.conversation')} · ${target.sessionTitle}`
                    : tMobile(language, 'mobile.flows.conversation')
                  : tMobile(language, 'mobile.flows.scheduleDeliveryDedicatedSession')}
              </Text>
            </View>
          ) : null}

          {target.mode === 'bot' && promptText ? (
            <View
              style={[
                styles.promptBlock,
                { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border },
              ]}
            >
              <Text style={{ color: theme.colors.muted, fontSize: 12.5, fontWeight: '600' }}>
                {tMobile(language, 'mobile.flows.schedulePromptLabel')}
              </Text>
              <Text
                style={{ color: theme.colors.text, fontSize: 13.5, lineHeight: 20 }}
                numberOfLines={promptExpanded || !promptCollapsible ? undefined : 4}
              >
                {promptText}
              </Text>
              {promptCollapsible ? (
                <Pressable onPress={() => setPromptExpanded((v) => !v)} hitSlop={6} style={{ alignSelf: 'flex-start' }}>
                  <Text style={{ color: theme.colors.accent, fontSize: 12.5, fontWeight: '600' }}>
                    {tMobile(
                      language,
                      promptExpanded ? 'mobile.flows.scheduleShowLess' : 'mobile.flows.scheduleShowMore',
                    )}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}

          {target.mode === 'flow' && inputEntries.length > 0 ? (
            <View
              style={[
                styles.promptBlock,
                { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border },
              ]}
            >
              <Text style={{ color: theme.colors.muted, fontSize: 12.5, fontWeight: '600' }}>
                {tMobile(language, 'mobile.flows.scheduleInputsLabel')}
              </Text>
              {inputEntries.slice(0, 6).map(([k, v]) => (
                <Text key={k} style={{ color: theme.colors.textSecondary, fontSize: 13 }} numberOfLines={2}>
                  {`${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`}
                </Text>
              ))}
            </View>
          ) : null}
        </View>
      </View>

      {/* Recent Trigger History */}
      <View style={styles.section}>
        <Text style={[styles.sectionTitle, { color: theme.colors.muted }]}>
          {tMobile(language, 'mobile.flows.recentTriggerHistory')}
        </Text>
        <View style={[styles.l2Card, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}>
          {loadingOccurrences ? (
            <View style={styles.centerPad}>
              <ActivityIndicator color={theme.colors.accent} />
            </View>
          ) : historyItems.length === 0 ? (
            <View style={styles.centerPad}>
              <Text style={{ color: theme.colors.muted, fontSize: 13 }}>
                {tMobile(language, 'mobile.flows.noTriggerRecordsYet')}
              </Text>
            </View>
          ) : (
            historyItems.map((occ, idx) => {
              const canOpenFlowRun = Boolean(target.mode === 'flow' && target.targetId && occ.runId);
              const canOpenBotRun = Boolean(target.mode === 'bot' && occ.runId);
              const resolvedBotOccHref =
                target.mode === 'bot' && target.targetId && !target.missing
                  ? target.sessionId
                    ? `/bots/${encodeURIComponent(target.targetId)}?sessionId=${encodeURIComponent(target.sessionId)}`
                    : target.dedicatedSessionId
                      ? `/bots/${encodeURIComponent(target.targetId)}?sessionId=${encodeURIComponent(target.dedicatedSessionId)}`
                      : targetHref
                  : null;
              const canOpenBot = Boolean(resolvedBotOccHref);
              const pressable = canOpenFlowRun || canOpenBotRun || canOpenBot;
              const timeText = occ.nominalLocal
                ? occ.nominalLocal.replace('T', ' ')
                : occ.timestampMs
                  ? new Date(occ.timestampMs).toLocaleString()
                  : '—';
              return (
                <Pressable
                  key={occ.id}
                  disabled={!pressable}
                  onPress={() => {
                    if (canOpenFlowRun && occ.runId) {
                      router.push(
                        `/flows/${encodeURIComponent(target.targetId)}/runs/${encodeURIComponent(occ.runId)}` as Href,
                      );
                    } else if (canOpenBotRun && occ.runId) {
                      router.push(`/runs/${encodeURIComponent(occ.runId)}` as Href);
                    } else if (resolvedBotOccHref) {
                      router.push(resolvedBotOccHref as Href);
                    }
                  }}
                  style={({ pressed }) => [
                    styles.occRow,
                    {
                      borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                      borderTopColor: theme.colors.border,
                      backgroundColor: pressed && pressable ? theme.colors.selected : 'transparent',
                    },
                  ]}
                >
                  <View
                    style={[
                      styles.statusDot,
                      {
                        backgroundColor: occurrenceToneColor(occ, {
                          success: theme.colors.success,
                          danger: theme.colors.danger,
                          warning: theme.colors.warning,
                          accent: theme.colors.accent,
                          muted: theme.colors.muted,
                        }),
                      },
                    ]}
                  />
                  <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                      <Text
                        style={{
                          color: theme.colors.text,
                          fontSize: 13.5,
                          fontWeight: '500',
                          fontVariant: ['tabular-nums'],
                          flexShrink: 1,
                        }}
                        numberOfLines={1}
                      >
                        {timeText}
                      </Text>
                      {occ.isTrial ? (
                        <View
                          style={{
                            paddingHorizontal: 6,
                            paddingVertical: 1.5,
                            borderRadius: 999,
                            backgroundColor: theme.colors.quiet,
                          }}
                        >
                          <Text style={{ color: theme.colors.textSecondary, fontSize: 10.5, fontWeight: '600' }}>
                            {tMobile(language, 'mobile.flows.scheduleTrialPill')}
                          </Text>
                        </View>
                      ) : null}
                    </View>
                    <Text style={{ color: theme.colors.muted, fontSize: 12 }} numberOfLines={2}>
                      {formatScheduleOccurrenceSubtitle(occ, language)}
                    </Text>
                    <ScheduleDeliveryReceiptsRow language={language} deliveries={occ.channelDeliveries} />
                  </View>
                  {canOpenFlowRun || canOpenBotRun ? (
                    <Text style={{ color: theme.colors.accent, fontSize: 12.5, fontWeight: '600' }}>
                      {tMobile(language, 'mobile.flows.scheduleViewRun')}
                    </Text>
                  ) : null}
                </Pressable>
              );
            })
          )}
        </View>
      </View>
    </ScrollView>
  );
});

const styles = StyleSheet.create({
  content: {
    paddingHorizontal: 16,
    paddingTop: 8,
    paddingBottom: 40,
    gap: 20,
  },
  heroBlock: {
    gap: 10,
  },
  heroTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  heroTitle: {
    flex: 1,
    fontSize: 22,
    fontWeight: '700',
    letterSpacing: -0.3,
  },
  statusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  statusDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
    flexShrink: 0,
  },
  actionsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginTop: 4,
  },
  primaryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderRadius: 999,
  },
  secondaryBtn: {
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  banner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 11,
    borderRadius: 14,
  },
  section: {
    gap: 8,
  },
  sectionTitle: {
    fontSize: 12.5,
    fontWeight: '600',
    paddingHorizontal: 4,
  },
  l2Card: {
    borderRadius: 14,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  executorRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 13,
  },
  executorTrailing: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
    flexShrink: 0,
  },
  kvRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  promptBlock: {
    paddingHorizontal: 14,
    paddingVertical: 12,
    gap: 6,
  },
  centerPad: {
    paddingVertical: 24,
    paddingHorizontal: 14,
    alignItems: 'center',
  },
  occRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
});
