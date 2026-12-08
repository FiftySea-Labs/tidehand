import { useCallback } from 'react';
import {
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
  formatDuration,
  formatRunStatusLabel,
  formatTriggerLabel,
  summarizeInput,
  type RunFilter,
} from '../../features/flows/flow-detail-helpers';
import type {
  MobileFlowOptimizationView,
  MobileFlowRetrospectiveFailure,
} from '../../features/flows/flowRetrospective';
import type { MobileFlowRunRecord } from '../../features/flows/flowStore';
import { tMobile, translateMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { Reicon } from '../Reicon';
import { flowDetailStyles as styles } from './flowDetailStyles';

interface FlowRunsTabProps {
  language: MobileLanguage;
  historyCount: number;
  filteredRuns: MobileFlowRunRecord[];
  runFilter: RunFilter;
  onChangeRunFilter: (filter: RunFilter) => void;
  pendingSuggestion: MobileFlowOptimizationView | null;
  retroRunning: boolean;
  lastRetroFailure?: MobileFlowRetrospectiveFailure | null;
  onOpenSuggestionSheet: () => void;
  onRetryRetrospective?: () => void;
  historyError: string | null;
  refreshing: boolean;
  onRefresh: () => void;
  onOpenRunDetail: (runId: string) => void;
  wideContainerStyle: StyleProp<ViewStyle>;
}

export function FlowRunsTab({
  language,
  historyCount,
  filteredRuns,
  runFilter,
  onChangeRunFilter,
  pendingSuggestion,
  retroRunning,
  lastRetroFailure,
  onOpenSuggestionSheet,
  onRetryRetrospective,
  historyError,
  refreshing,
  onRefresh,
  onOpenRunDetail,
  wideContainerStyle,
}: FlowRunsTabProps) {
  const { theme } = useMobileTheme();

  const renderRunItem = useCallback(
    ({ item, index }: ListRenderItemInfo<MobileFlowRunRecord>) => {
      const isFirst = index === 0;
      const isLast = index === filteredRuns.length - 1;
      const dur = formatDuration(item.startedAt ?? item.createdAt, item.endedAt);
      const ver = typeof item.result?.definitionVersion === 'number' ? `v${item.result.definitionVersion}` : null;
      const inputPreview = summarizeInput(item.request?.input);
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
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flex: 1 }}>
                <Text style={{ color: statusColor, fontSize: 14, fontWeight: '600' }}>
                  {formatRunStatusLabel(item.status, language)}
                </Text>
                <Text style={{ color: theme.colors.muted, fontSize: 12.5 }}>
                  · {formatTriggerLabel(item.request?.trigger, language)}
                </Text>
              </View>
              {dur ? <Text style={{ color: theme.colors.muted, fontSize: 12 }}>{dur}</Text> : null}
            </View>
            <Text style={{ color: theme.colors.muted, fontSize: 12 }} numberOfLines={1}>
              {[new Date(item.createdAt).toLocaleString(), ver, inputPreview].filter(Boolean).join(' · ')}
            </Text>
          </View>
          <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
        </Pressable>
      );
    },
    [filteredRuns.length, language, onOpenRunDetail, theme],
  );

  return (
    <FlatList
      data={filteredRuns}
      keyExtractor={(item) => item.id}
      renderItem={renderRunItem}
      ListHeaderComponent={
        <View style={{ gap: 12, marginBottom: 12 }}>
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
          {historyCount > 0 ? (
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
