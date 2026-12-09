import { useCallback, useMemo, useState } from 'react';
import {
  Alert,
  FlatList,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  View,
  type ListRenderItemInfo,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import {
  extractQueuedFlowRuns,
  filterFlowRuns,
  formatDuration,
  formatRunStatusLabel,
  formatTriggerLabel,
  hasMultipleFlowRunTriggers,
  summarizeInput,
  type FlowTriggerFilter,
  type RunFilter,
} from '../../features/flows/flow-detail-helpers';
import type {
  MobileFlowOptimizationView,
  MobileFlowRetrospectiveFailure,
} from '../../features/flows/flowRetrospective';
import type { MobileFlowRunRecord } from '../../features/flows/flowStore';
import { formatRemoteErrorMessage } from '../../features/security/aclPermissions';
import { tMobile, translateMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { Reicon } from '../Reicon';
import { flowDetailStyles as styles } from './flowDetailStyles';

interface FlowRunsTabProps {
  language: MobileLanguage;
  historyCount: number;
  allRuns?: readonly MobileFlowRunRecord[];
  filteredRuns: MobileFlowRunRecord[];
  runFilter: RunFilter;
  onChangeRunFilter: (filter: RunFilter) => void;
  pendingSuggestion: MobileFlowOptimizationView | null;
  retroRunning: boolean;
  lastRetroFailure?: MobileFlowRetrospectiveFailure | null;
  onOpenSuggestionSheet: () => void;
  onRetryRetrospective?: () => void;
  onResumePausedRun?: (runId: string) => Promise<void>;
  onCancelQueuedRun?: (runId: string) => Promise<void>;
  canManageQueuedRun?: (run: MobileFlowRunRecord) => boolean;
  historyError: string | null;
  refreshing: boolean;
  onRefresh: () => void;
  onOpenRunDetail: (runId: string) => void;
  wideContainerStyle: StyleProp<ViewStyle>;
}

const TRIGGER_FILTERS: readonly FlowTriggerFilter[] = ['all', 'flow_manual', 'schedule', 'object_call'];

export function FlowRunsTab({
  language,
  historyCount,
  allRuns,
  filteredRuns,
  runFilter,
  onChangeRunFilter,
  pendingSuggestion,
  retroRunning,
  lastRetroFailure,
  onOpenSuggestionSheet,
  onRetryRetrospective,
  onResumePausedRun,
  onCancelQueuedRun,
  canManageQueuedRun,
  historyError,
  refreshing,
  onRefresh,
  onOpenRunDetail,
  wideContainerStyle,
}: FlowRunsTabProps) {
  const { theme } = useMobileTheme();
  const [triggerFilter, setTriggerFilter] = useState<FlowTriggerFilter>('all');
  const [queueBusyId, setQueueBusyId] = useState<string | null>(null);

  const sourceRuns = allRuns ?? filteredRuns;
  const showTriggerFilter = useMemo(() => hasMultipleFlowRunTriggers(sourceRuns), [sourceRuns]);
  const queuedRuns = useMemo(() => extractQueuedFlowRuns(sourceRuns), [sourceRuns]);
  const displayedRuns = useMemo(
    () => (triggerFilter === 'all' ? filteredRuns : filterFlowRuns(filteredRuns, 'all', triggerFilter)),
    [filteredRuns, triggerFilter],
  );

  const handleQueueAction = useCallback(
    async (runId: string, action: (id: string) => Promise<void>) => {
      if (queueBusyId) return;
      setQueueBusyId(runId);
      try {
        await action(runId);
        onRefresh();
      } catch (err) {
        Alert.alert(tMobile(language, 'mobile.runs.title'), formatRemoteErrorMessage(err, language));
      } finally {
        setQueueBusyId(null);
      }
    },
    [language, onRefresh, queueBusyId],
  );

  const triggerChipLabel = useCallback(
    (kind: FlowTriggerFilter): string => {
      if (kind === 'all') return tMobile(language, 'mobile.flows.triggerFilterAll');
      if (kind === 'schedule') return tMobile(language, 'mobile.flows.triggerScheduled');
      if (kind === 'object_call') return tMobile(language, 'mobile.flows.triggerBotCall');
      return tMobile(language, 'mobile.flows.triggerManual');
    },
    [language],
  );

  const renderRunItem = useCallback(
    ({ item, index }: ListRenderItemInfo<MobileFlowRunRecord>) => {
      const isFirst = index === 0;
      const isLast = index === displayedRuns.length - 1;
      const dur = formatDuration(item.startedAt ?? item.createdAt, item.endedAt);
      const ver = typeof item.result?.definitionVersion === 'number' ? `v${item.result.definitionVersion}` : null;
      const inputPreview = summarizeInput(item.request?.input);
      const isPreRunSkipped = item.result?.preRunSkipped === true;
      const isNoUpdate = item.result?.noUpdate === true;
      const isRestorePaused = item.status === 'queued' && item.restorePaused === true;
      const statusColor =
        item.status === 'failed' || item.status === 'error'
          ? theme.colors.dangerFg
          : item.status === 'succeeded' || item.status === 'completed'
            ? theme.colors.successFg
            : item.status === 'waiting_approval' || item.status === 'waiting_input'
              ? theme.colors.warningFg
              : theme.colors.accent;
      return (
        <Pressable
          onPress={() => onOpenRunDetail(item.id)}
          style={({ pressed }) => [
            styles.runRow,
            {
              backgroundColor: pressed ? theme.colors.selected : theme.colors.surface,
              borderColor: theme.colors.border,
              borderLeftWidth: StyleSheet.hairlineWidth,
              borderRightWidth: StyleSheet.hairlineWidth,
              borderTopWidth: StyleSheet.hairlineWidth,
              borderBottomWidth: isLast ? StyleSheet.hairlineWidth : 0,
              borderTopLeftRadius: isFirst ? 18 : 0,
              borderTopRightRadius: isFirst ? 18 : 0,
              borderBottomLeftRadius: isLast ? 18 : 0,
              borderBottomRightRadius: isLast ? 18 : 0,
              borderCurve: 'continuous',
            },
          ]}
        >
          <View style={{ flex: 1, gap: 4 }}>
            <View style={styles.rowBetween}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flex: 1, flexWrap: 'wrap' }}>
                <Text style={{ color: statusColor, fontSize: 14, fontWeight: '600' }}>
                  {formatRunStatusLabel(item.status, language)}
                </Text>
                <Text style={{ color: theme.colors.muted, fontSize: 12.5 }}>
                  · {formatTriggerLabel(item.request?.trigger, language)}
                </Text>
                {isRestorePaused ? (
                  <Text
                    style={{
                      color: theme.colors.warningFg,
                      backgroundColor: theme.colors.warningBg,
                      fontSize: 11,
                      fontWeight: '500',
                      paddingHorizontal: 6,
                      paddingVertical: 1,
                      borderRadius: 6,
                      overflow: 'hidden',
                    }}
                  >
                    {tMobile(language, 'mobile.runs.pausedAfterRestart')}
                  </Text>
                ) : null}
                {isPreRunSkipped ? (
                  <Text
                    style={{
                      color: theme.colors.muted,
                      backgroundColor: theme.colors.quiet,
                      fontSize: 11,
                      fontWeight: '500',
                      paddingHorizontal: 6,
                      paddingVertical: 1,
                      borderRadius: 6,
                      overflow: 'hidden',
                    }}
                  >
                    {tMobile(language, 'mobile.runs.zeroTokenSkip')}
                  </Text>
                ) : null}
                {isNoUpdate ? (
                  <Text
                    style={{
                      color: theme.colors.muted,
                      backgroundColor: theme.colors.quiet,
                      fontSize: 11,
                      fontWeight: '500',
                      paddingHorizontal: 6,
                      paddingVertical: 1,
                      borderRadius: 6,
                      overflow: 'hidden',
                    }}
                  >
                    {tMobile(language, 'mobile.runs.noUpdate')}
                  </Text>
                ) : null}
              </View>
              {dur ? (
                <Text style={{ color: theme.colors.muted, fontSize: 12, fontVariant: ['tabular-nums'] }}>{dur}</Text>
              ) : null}
            </View>
            <Text style={{ color: theme.colors.muted, fontSize: 12 }} numberOfLines={1}>
              {[new Date(item.createdAt).toLocaleString(), ver, inputPreview].filter(Boolean).join(' · ')}
            </Text>
          </View>
          <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
        </Pressable>
      );
    },
    [displayedRuns.length, language, onOpenRunDetail, theme],
  );

  return (
    <FlatList
      data={displayedRuns}
      keyExtractor={(item) => item.id}
      renderItem={renderRunItem}
      ListHeaderComponent={
        <View style={{ gap: 10, marginBottom: 12 }}>
          {pendingSuggestion ? (
            <Pressable
              onPress={onOpenSuggestionSheet}
              style={[styles.retroStrip, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
            >
              <View style={[styles.retroDot, { backgroundColor: theme.colors.info }]} />
              <Text style={{ color: theme.colors.text, fontSize: 12.5, fontWeight: '500', flex: 1 }} numberOfLines={1}>
                {tMobile(language, 'mobile.flows.suggestionStrip', {
                  version: pendingSuggestion.baseFlowVersion,
                  title: pendingSuggestion.title,
                })}
              </Text>
              <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: '600' }}>
                {tMobile(language, 'mobile.flows.reviewSuggestion')}
              </Text>
            </Pressable>
          ) : retroRunning ? (
            <View
              style={[styles.retroStrip, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
            >
              <View style={[styles.retroDot, { backgroundColor: theme.colors.info }]} />
              <Text style={{ color: theme.colors.muted, fontSize: 12.5, flex: 1 }} numberOfLines={1}>
                {tMobile(language, 'mobile.flows.analyzingFailures')}
              </Text>
            </View>
          ) : lastRetroFailure ? (
            <View
              style={[styles.retroStrip, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
            >
              <View style={[styles.retroDot, { backgroundColor: theme.colors.danger }]} />
              <Text style={{ color: theme.colors.text, fontSize: 12.5, flex: 1 }} numberOfLines={1}>
                {tMobile(language, 'mobile.flows.analysisFailed')}
              </Text>
              {onRetryRetrospective ? (
                <Pressable onPress={onRetryRetrospective} hitSlop={8}>
                  <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: '600' }}>
                    {tMobile(language, 'mobile.flows.retryAnalysis')}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}

          {/* Queued runs management strip (mirrors Desktop FlowRunList) */}
          {queuedRuns.length > 0 && (onResumePausedRun || onCancelQueuedRun) ? (
            <View
              testID="flowRuns.queuedStrip"
              style={{
                borderRadius: 14,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surfaceL2,
                padding: 12,
                gap: 8,
              }}
            >
              <Text
                style={{ color: theme.colors.text, fontSize: 12.5, fontWeight: '600', fontVariant: ['tabular-nums'] }}
              >
                {tMobile(language, 'mobile.flows.queuedCount', { count: queuedRuns.length })}
              </Text>
              {queuedRuns.slice(0, 2).map((qRun, idx) => {
                const allowRowControl = canManageQueuedRun ? canManageQueuedRun(qRun) : true;
                return (
                  <View
                    key={qRun.id}
                    style={{
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: 8,
                      paddingTop: idx > 0 ? 6 : 0,
                      borderTopWidth: idx > 0 ? StyleSheet.hairlineWidth : 0,
                      borderTopColor: theme.colors.border,
                    }}
                  >
                    <Text style={{ color: theme.colors.textSecondary, fontSize: 12, flex: 1 }} numberOfLines={1}>
                      {qRun.restorePaused
                        ? tMobile(language, 'mobile.runs.pausedAfterRestart')
                        : formatTriggerLabel(qRun.request?.trigger, language)}
                    </Text>
                    {allowRowControl && qRun.restorePaused && onResumePausedRun ? (
                      <Pressable
                        testID={`flowRuns.resumeQueue.${qRun.id}`}
                        disabled={queueBusyId === qRun.id}
                        onPress={() => void handleQueueAction(qRun.id, onResumePausedRun)}
                        style={{
                          backgroundColor: theme.colors.ctaNeutral,
                          paddingHorizontal: 10,
                          paddingVertical: 4,
                          borderRadius: 999,
                          opacity: queueBusyId === qRun.id ? 0.55 : 1,
                        }}
                      >
                        <Text style={{ color: theme.colors.onCtaNeutral, fontSize: 11.5, fontWeight: '600' }}>
                          {tMobile(language, 'mobile.flows.resumePausedQueue')}
                        </Text>
                      </Pressable>
                    ) : null}
                    {allowRowControl && onCancelQueuedRun ? (
                      <Pressable
                        testID={`flowRuns.cancelQueue.${qRun.id}`}
                        disabled={queueBusyId === qRun.id}
                        onPress={() => void handleQueueAction(qRun.id, onCancelQueuedRun)}
                        hitSlop={6}
                      >
                        <Text style={{ color: theme.colors.dangerFg, fontSize: 12, fontWeight: '600' }}>
                          {tMobile(language, 'mobile.flows.cancelQueued')}
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>
                );
              })}
            </View>
          ) : null}

          {historyCount > 0 ? (
            <View style={{ gap: 8 }}>
              <View style={styles.metaChipRow}>
                {(['all', 'active', 'attention'] as const).map((f) => {
                  const active = runFilter === f;
                  const labelKey =
                    f === 'all'
                      ? 'mobile.flows.filterAll'
                      : f === 'active'
                        ? 'mobile.flows.filterActive'
                        : 'mobile.flows.filterAttention';
                  return (
                    <Pressable
                      key={f}
                      onPress={() => onChangeRunFilter(f)}
                      style={[
                        styles.metaChip,
                        {
                          backgroundColor: active ? theme.colors.selected : theme.colors.quiet,
                          borderColor: active ? theme.colors.accent : theme.colors.border,
                        },
                      ]}
                    >
                      <Text
                        style={{
                          color: active ? theme.colors.accent : theme.colors.textSecondary,
                          fontSize: 12.5,
                          fontWeight: active ? '600' : '500',
                        }}
                      >
                        {tMobile(language, labelKey)}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>

              {showTriggerFilter ? (
                <View style={styles.metaChipRow} testID="flowRuns.triggerFilterRow">
                  {TRIGGER_FILTERS.map((tf) => {
                    const active = triggerFilter === tf;
                    return (
                      <Pressable
                        key={tf}
                        testID={`flowRuns.trigger.${tf}`}
                        onPress={() => setTriggerFilter(tf)}
                        style={[
                          styles.metaChip,
                          {
                            backgroundColor: active ? theme.colors.ctaNeutral : theme.colors.quiet,
                            borderColor: active ? theme.colors.ctaNeutral : theme.colors.border,
                          },
                        ]}
                      >
                        <Text
                          style={{
                            color: active ? theme.colors.onCtaNeutral : theme.colors.textSecondary,
                            fontSize: 12,
                            fontWeight: active ? '600' : '500',
                          }}
                        >
                          {triggerChipLabel(tf)}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              ) : null}
            </View>
          ) : null}
        </View>
      }
      ListEmptyComponent={
        <View
          style={[
            styles.emptyCard,
            { backgroundColor: theme.colors.surface, borderColor: theme.colors.border, gap: 10 },
          ]}
        >
          <Text style={{ color: historyError ? theme.colors.dangerFg : theme.colors.muted, fontSize: 13.5 }}>
            {historyError ?? translateMobile(language, 'flowNoHistory')}
          </Text>
          {historyError ? (
            <Pressable
              onPress={onRefresh}
              style={[styles.modeChip, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
            >
              <Text style={{ color: theme.colors.text, fontSize: 12.5, fontWeight: '600' }}>
                {tMobile(language, 'common.action.retry')}
              </Text>
            </Pressable>
          ) : null}
        </View>
      }
      contentContainerStyle={[styles.scrollBody, wideContainerStyle]}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} />}
    />
  );
}
