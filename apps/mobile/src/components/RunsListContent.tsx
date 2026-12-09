import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type ListRenderItemInfo,
} from 'react-native';
import * as Haptics from 'expo-haptics';
import { useIsFocused } from '@react-navigation/native';
import { useShallow } from 'zustand/react/shallow';
import { useRemoteActions } from '../context/RemoteAppContext';
import {
  canCancelMobileRun,
  filterMobileRuns,
  formatCompactRunDuration,
  formatCompactRunTime,
  formatMobileRunStatusLabel,
  formatMobileRunTriggerLabel,
  isActiveRunStatus,
  resolveRunStatusTone,
  shouldAutoUnfilterDeepLinkedRun,
  summarizeMobileRunExcerpt,
  useRunHistoryStore,
  type MobileRunFilterView,
  type MobileRunSummary,
} from '../features/runs/runHistoryStore';
import { formatRemoteErrorMessage } from '../features/security/aclPermissions';
import { tMobile } from '../i18n';
import {
  useAttentionStore,
  useFlowStore,
  useHostSessionStore,
  useRosterStore,
  useRunStreamStore,
} from '../stores/remoteStores';
import { useMobileTheme } from '../theme/ThemeProvider';
import { MobileBotAvatar, MobileFlowAvatar } from './EntityAvatar';
import { Reicon } from './Reicon';

const FILTER_VIEWS: readonly MobileRunFilterView[] = ['background', 'live', 'attention', 'all'];
const ACTIVE_POLL_INTERVAL_MS = 6_000;

const runKeyExtractor = (item: MobileRunSummary) => item.id;

export interface RunsListContentProps {
  variant: 'screen' | 'sidebar';
  activeRunId?: string | null;
  initialFilter?: MobileRunFilterView;
  scopedBotId?: string;
  scopedFlowId?: string;
  onClearScope?: () => void;
  onSelectRun: (run: MobileRunSummary) => void;
  onRunsLoaded?: (runs: MobileRunSummary[]) => void;
}

/**
 * Shared global Run History list backing both Phone `/runs` and iPad `TabletRunsMasterPane`.
 * Mirrors Desktop `DesktopRuns` filtering (`background | live | attention | all`), search,
 * deep-link auto-unfilter, calm hairline rows, and live status invalidation.
 */
export const RunsListContent = React.memo(function RunsListContent(props: RunsListContentProps) {
  const { variant, activeRunId, scopedBotId, scopedFlowId, onClearScope, onSelectRun, onRunsLoaded } = props;
  const { theme } = useMobileTheme();
  const isFocused = useIsFocused();

  const { language, effectiveAcl, connectionState, activeHostId } = useHostSessionStore(
    useShallow((s) => ({
      language: s.language,
      effectiveAcl: s.effectiveAcl,
      connectionState: s.connectionState,
      activeHostId: s.activeHost?.hostId ?? '',
    })),
  );
  const isOnline = connectionState.kind === 'online';

  const bots = useRosterStore((s) => s.bots);
  const flows = useFlowStore((s) => s.flows);
  const activeEntityRuns = useRunStreamStore((s) => s.activeEntityRuns);
  const activeRunByFlow = useRunStreamStore((s) => s.activeRunByFlow);
  const inboxRevision = useAttentionStore((s) => (s.unifiedInbox?.items.length ?? 0) + s.attentions.length);

  const { listRuns, cancelRun } = useRemoteActions();

  const [view, setView] = useState<MobileRunFilterView>(props.initialFilter ?? 'background');
  const [query, setQuery] = useState('');
  const [runs, setRuns] = useState<MobileRunSummary[]>(() =>
    !scopedBotId && !scopedFlowId && activeHostId ? (useRunHistoryStore.getState().runsByHost[activeHostId] ?? []) : [],
  );
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [cancellingIds, setCancellingIds] = useState<Record<string, boolean>>({});
  const anchoredRunRef = useRef<string | null>(null);
  const fetchTokenRef = useRef(0);

  useEffect(() => {
    if (props.initialFilter) {
      setView(props.initialFilter);
    }
  }, [props.initialFilter]);

  // Reset local runs immediately on host or entity scope change to prevent stale cross-host rows.
  useEffect(() => {
    const cached =
      !scopedBotId && !scopedFlowId && activeHostId
        ? (useRunHistoryStore.getState().runsByHost[activeHostId] ?? [])
        : [];
    setRuns(cached);
    setErrorText(null);
  }, [activeHostId, scopedBotId, scopedFlowId]);

  const botsById = useMemo(() => new Map((Array.isArray(bots) ? bots : []).map((b) => [b.id, b])), [bots]);
  const flowsById = useMemo(() => new Map((Array.isArray(flows) ? flows : []).map((f) => [f.id, f])), [flows]);

  const resolveExecutorName = useCallback(
    (run: MobileRunSummary): string => {
      const kind = run.request?.executor?.kind;
      const id = run.request?.executor?.id ?? '';
      if (kind === 'flow') return flowsById.get(id)?.name ?? (id || 'Flow');
      return botsById.get(id)?.name ?? (id || 'BOT');
    },
    [botsById, flowsById],
  );

  const loadRuns = useCallback(
    async (mode: 'initial' | 'refresh' | 'silent') => {
      if (!isOnline) {
        if (!scopedBotId && !scopedFlowId && activeHostId) {
          setRuns(useRunHistoryStore.getState().runsByHost[activeHostId] ?? []);
        } else {
          setRuns([]);
        }
        return;
      }
      const token = ++fetchTokenRef.current;
      if (mode === 'initial') setLoading(true);
      if (mode === 'refresh') setRefreshing(true);
      setErrorText(null);
      try {
        const list = await listRuns({
          ...(scopedBotId ? { botId: scopedBotId } : {}),
          ...(scopedFlowId ? { flowId: scopedFlowId } : {}),
          limit: 120,
        });
        if (fetchTokenRef.current !== token) return;
        setRuns(list);
        onRunsLoaded?.(list);
      } catch (err) {
        if (fetchTokenRef.current !== token) return;
        setErrorText(formatRemoteErrorMessage(err, language));
      } finally {
        if (fetchTokenRef.current === token) {
          if (mode === 'initial') setLoading(false);
          if (mode === 'refresh') setRefreshing(false);
        }
      }
    },
    [activeHostId, isOnline, language, listRuns, onRunsLoaded, scopedBotId, scopedFlowId],
  );

  // Initial load & host/scope changes.
  useEffect(() => {
    void loadRuns('initial');
  }, [activeHostId, isOnline, scopedBotId, scopedFlowId, loadRuns]);

  // Debounced refresh on coarse host stream / inbox invalidations while focused.
  const liveSignalKey = useMemo(() => {
    const entityKeys = Object.keys(activeEntityRuns).sort().join(',');
    const flowKeys = Object.entries(activeRunByFlow)
      .map(([k, v]) => `${k}:${v}`)
      .sort()
      .join(',');
    return `${entityKeys}|${flowKeys}|${inboxRevision}`;
  }, [activeEntityRuns, activeRunByFlow, inboxRevision]);

  const initialSignalRef = useRef(liveSignalKey);
  useEffect(() => {
    if (initialSignalRef.current === liveSignalKey) return;
    initialSignalRef.current = liveSignalKey;
    if (!isFocused || !isOnline) return;
    const timer = setTimeout(() => {
      void loadRuns('silent');
    }, 400);
    return () => clearTimeout(timer);
  }, [isFocused, isOnline, liveSignalKey, loadRuns]);

  // Focus-aware lightweight poll ONLY while active runs exist.
  const liveCount = useMemo(() => runs.filter((r) => isActiveRunStatus(r.status)).length, [runs]);
  useEffect(() => {
    if (!isFocused || !isOnline || liveCount === 0) return;
    const timer = setInterval(() => {
      void loadRuns('silent');
    }, ACTIVE_POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [isFocused, isOnline, liveCount, loadRuns]);

  // Deep-link auto-unfilter: reveal chat/memory runs when deep-linked while in `background` view.
  useEffect(() => {
    if (!activeRunId) {
      anchoredRunRef.current = null;
      return;
    }
    if (anchoredRunRef.current === activeRunId) return;
    const matched = runs.find((r) => r.id === activeRunId);
    if (!matched) return;
    anchoredRunRef.current = activeRunId;
    if (shouldAutoUnfilterDeepLinkedRun(matched, view)) {
      setView('all');
    }
  }, [activeRunId, runs, view]);

  const visibleRuns = useMemo(
    () =>
      filterMobileRuns(runs, {
        view,
        query,
        botId: scopedBotId,
        flowId: scopedFlowId,
        resolveExecutorName,
        language,
      }),
    [language, query, resolveExecutorName, runs, scopedBotId, scopedFlowId, view],
  );

  const scopeLabel = useMemo(() => {
    if (scopedBotId) return botsById.get(scopedBotId)?.name ?? scopedBotId;
    if (scopedFlowId) return flowsById.get(scopedFlowId)?.name ?? scopedFlowId;
    return null;
  }, [botsById, flowsById, scopedBotId, scopedFlowId]);

  const handleStopRun = useCallback(
    (run: MobileRunSummary) => {
      if (cancellingIds[run.id]) return;
      if (Platform.OS === 'ios') {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {
          // Best-effort haptic feedback
        });
      }
      setCancellingIds((prev) => ({ ...prev, [run.id]: true }));
      void cancelRun(run.id)
        .then(() => loadRuns('silent'))
        .catch((err) => {
          Alert.alert(tMobile(language, 'mobile.runs.title'), formatRemoteErrorMessage(err, language));
        })
        .finally(() => {
          setCancellingIds((prev) => {
            const next = { ...prev };
            delete next[run.id];
            return next;
          });
        });
    },
    [cancelRun, cancellingIds, language, loadRuns],
  );

  const dotColorForTone = useCallback(
    (tone: ReturnType<typeof resolveRunStatusTone>): string => {
      if (tone === 'success') return theme.colors.success;
      if (tone === 'danger') return theme.colors.danger;
      if (tone === 'warning') return theme.colors.warning;
      if (tone === 'live') return theme.colors.accent;
      return theme.colors.muted;
    },
    [theme.colors.accent, theme.colors.danger, theme.colors.muted, theme.colors.success, theme.colors.warning],
  );

  const filterLabel = useCallback(
    (item: MobileRunFilterView): string => {
      if (item === 'background') return tMobile(language, 'mobile.runs.filterBackground');
      if (item === 'live') {
        const base = tMobile(language, 'mobile.runs.filterLive');
        return liveCount > 0 ? `${base} · ${liveCount}` : base;
      }
      if (item === 'attention') return tMobile(language, 'mobile.runs.filterAttention');
      return tMobile(language, 'mobile.runs.filterAll');
    },
    [language, liveCount],
  );

  const renderRow = useCallback(
    ({ item, index }: ListRenderItemInfo<MobileRunSummary>) => {
      const isSelected = Boolean(activeRunId && activeRunId === item.id);
      const isFlow = item.request?.executor?.kind === 'flow';
      const execId = item.request?.executor?.id ?? '';
      const execName = resolveExecutorName(item);
      const tone = resolveRunStatusTone(item.status);
      const dotColor = dotColorForTone(tone);
      const triggerLabel = formatMobileRunTriggerLabel(item.request?.trigger, language);
      const statusLabel = formatMobileRunStatusLabel(item.status, language);
      const timeLabel = formatCompactRunTime(item.startedAt ?? item.createdAt, language);
      const durationLabel = formatCompactRunDuration(item.timing?.durationMs, item.startedAt, item.endedAt);
      const tokenLabel =
        typeof item.usage?.totalTokens === 'number' && item.usage.totalTokens > 0
          ? item.usage.totalTokens >= 1000
            ? `${(item.usage.totalTokens / 1000).toFixed(1)}K tok`
            : `${item.usage.totalTokens} tok`
          : null;
      const excerpt = summarizeMobileRunExcerpt(item, language);
      const canStop = canCancelMobileRun(item, effectiveAcl, isOnline);
      const stopping = Boolean(cancellingIds[item.id]);
      const botObj = !isFlow ? botsById.get(execId) : undefined;
      const flowObj = isFlow ? flowsById.get(execId) : undefined;
      const avatarSize = variant === 'sidebar' ? 28 : 34;

      const metaParts = [statusLabel, durationLabel, tokenLabel].filter(Boolean).join(' · ');

      return (
        <Pressable
          testID={`runs.row.${item.id}`}
          onPress={() => {
            if (Platform.OS === 'ios') {
              void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {
                // Best-effort haptic feedback
              });
            }
            onSelectRun(item);
          }}
          style={({ pressed }) => [
            styles.row,
            variant === 'sidebar' && styles.rowSidebar,
            {
              borderTopWidth: index === 0 ? 0 : StyleSheet.hairlineWidth,
              borderTopColor: theme.colors.border,
              backgroundColor: isSelected ? theme.colors.selected : pressed ? theme.colors.quiet : 'transparent',
            },
          ]}
        >
          <View style={styles.avatarWrap}>
            {isFlow ? (
              <MobileFlowAvatar
                flow={flowObj ?? { id: execId || item.id, name: execName }}
                size={avatarSize}
                cutoutColor={isSelected ? theme.colors.selected : theme.colors.surface}
              />
            ) : (
              <MobileBotAvatar
                bot={botObj ?? { id: execId || item.id, name: execName }}
                size={avatarSize}
                cutoutColor={isSelected ? theme.colors.selected : theme.colors.surface}
              />
            )}
          </View>

          <View style={styles.rowBody}>
            <View style={styles.rowTopLine}>
              <View style={[styles.statusDot, { backgroundColor: dotColor }]} />
              <Text style={[styles.execName, { color: theme.colors.text }]} numberOfLines={1}>
                {execName}
              </Text>
              <Text style={[styles.triggerText, { color: theme.colors.muted }]} numberOfLines={1}>
                · {triggerLabel}
              </Text>
              <Text style={[styles.timeText, { color: theme.colors.muted }]} numberOfLines={1}>
                {timeLabel}
              </Text>
            </View>

            <View style={styles.metaLine}>
              <Text style={[styles.metaText, { color: theme.colors.textSecondary }]} numberOfLines={1}>
                {metaParts}
              </Text>
              {item.status === 'queued' && item.restorePaused ? (
                <Text
                  style={[styles.quietTag, { color: theme.colors.warningFg, backgroundColor: theme.colors.warningBg }]}
                >
                  {tMobile(language, 'mobile.runs.pausedAfterRestart')}
                </Text>
              ) : null}
              {item.result?.preRunSkipped ? (
                <Text style={[styles.quietTag, { color: theme.colors.muted, backgroundColor: theme.colors.quiet }]}>
                  {tMobile(language, 'mobile.runs.zeroTokenSkip')}
                </Text>
              ) : null}
              {item.result?.noUpdate ? (
                <Text style={[styles.quietTag, { color: theme.colors.muted, backgroundColor: theme.colors.quiet }]}>
                  {tMobile(language, 'mobile.runs.noUpdate')}
                </Text>
              ) : null}
            </View>

            {excerpt.text ? (
              <Text
                style={[
                  styles.excerptText,
                  {
                    color:
                      excerpt.tone === 'danger'
                        ? theme.colors.dangerFg
                        : excerpt.tone === 'muted'
                          ? theme.colors.muted
                          : theme.colors.textSecondary,
                  },
                ]}
                numberOfLines={variant === 'sidebar' ? 1 : 2}
              >
                {excerpt.text}
              </Text>
            ) : null}
          </View>

          {canStop ? (
            <Pressable
              testID={`runs.stop.${item.id}`}
              onPress={(e) => {
                e.stopPropagation();
                handleStopRun(item);
              }}
              disabled={stopping}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={tMobile(language, 'mobile.runs.stopRun')}
              style={[
                styles.stopBtn,
                {
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface,
                  opacity: stopping ? 0.5 : 1,
                },
              ]}
            >
              <Reicon name="stop" color={theme.colors.dangerFg} size={13} boxSize={16} />
            </Pressable>
          ) : null}
        </Pressable>
      );
    },
    [
      activeRunId,
      botsById,
      cancellingIds,
      dotColorForTone,
      effectiveAcl,
      flowsById,
      handleStopRun,
      isOnline,
      language,
      onSelectRun,
      resolveExecutorName,
      theme.colors,
      variant,
    ],
  );

  return (
    <View style={styles.container}>
      {/* Search + Filter Controls */}
      <View style={[styles.controlsWrap, variant === 'sidebar' && styles.controlsWrapSidebar]}>
        <View style={[styles.searchBox, { backgroundColor: theme.colors.quiet, borderRadius: theme.radius.pill }]}>
          <Reicon name="search" color={theme.colors.muted} size={15} boxSize={18} />
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder={tMobile(language, 'mobile.runs.searchPlaceholder')}
            placeholderTextColor={theme.colors.muted}
            returnKeyType="search"
            autoCorrect={false}
            style={[styles.searchInput, { color: theme.colors.text }]}
            testID="runs.search.input"
          />
          {query.length > 0 ? (
            <Pressable onPress={() => setQuery('')} hitSlop={8} accessibilityRole="button">
              <Reicon name="x" color={theme.colors.muted} size={13} boxSize={16} />
            </Pressable>
          ) : null}
        </View>

        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.filterRow}
          style={styles.filterScroll}
        >
          {FILTER_VIEWS.map((item) => {
            const active = view === item;
            return (
              <Pressable
                key={item}
                testID={`runs.filter.${item}`}
                onPress={() => setView(item)}
                style={[
                  styles.filterChip,
                  {
                    backgroundColor: active ? theme.colors.ctaNeutral : theme.colors.quiet,
                    borderRadius: theme.radius.pill,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.filterChipText,
                    { color: active ? theme.colors.onCtaNeutral : theme.colors.textSecondary },
                  ]}
                >
                  {filterLabel(item)}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>

        {scopeLabel ? (
          <View
            style={[styles.noticeBar, { backgroundColor: theme.colors.surfaceL2, borderColor: theme.colors.border }]}
          >
            <Text style={[styles.noticeText, { color: theme.colors.textSecondary }]} numberOfLines={1}>
              {tMobile(language, 'mobile.runs.scopedTo', { name: scopeLabel })}
            </Text>
            {onClearScope ? (
              <Pressable onPress={onClearScope} hitSlop={8}>
                <Text style={{ color: theme.colors.accent, fontSize: 12.5, fontWeight: '600' }}>
                  {tMobile(language, 'mobile.runs.clearScope')}
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {!isOnline ? (
          <View
            style={[styles.noticeBar, { backgroundColor: theme.colors.surfaceL2, borderColor: theme.colors.border }]}
          >
            <Text style={[styles.noticeText, { color: theme.colors.muted }]}>
              {tMobile(language, 'mobile.runs.offlineCacheHint')}
            </Text>
          </View>
        ) : null}

        {errorText ? (
          <View
            style={[styles.noticeBar, { backgroundColor: theme.colors.surfaceL2, borderColor: theme.colors.border }]}
          >
            <Text style={[styles.noticeText, { color: theme.colors.dangerFg }]} numberOfLines={2}>
              {errorText}
            </Text>
            <Pressable onPress={() => void loadRuns('initial')} hitSlop={8}>
              <Text style={{ color: theme.colors.accent, fontSize: 12.5, fontWeight: '600' }}>
                {tMobile(language, 'common.action.retry')}
              </Text>
            </Pressable>
          </View>
        ) : null}
      </View>

      {loading && runs.length === 0 ? (
        <View style={styles.centerState}>
          <ActivityIndicator color={theme.colors.accent} />
        </View>
      ) : (
        <FlatList
          data={visibleRuns}
          keyExtractor={runKeyExtractor}
          renderItem={renderRow}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={visibleRuns.length === 0 ? styles.emptyContainer : styles.listContent}
          refreshControl={
            <RefreshControl
              refreshing={refreshing}
              onRefresh={() => void loadRuns('refresh')}
              tintColor={theme.colors.accent}
            />
          }
          ListEmptyComponent={
            <View style={styles.centerState}>
              <Reicon name="activity" color={theme.colors.muted} size={24} boxSize={32} />
              <Text style={{ color: theme.colors.muted, fontSize: 14, marginTop: 8 }}>
                {runs.length > 0
                  ? tMobile(language, 'mobile.runs.emptyFiltered')
                  : tMobile(language, 'mobile.runs.empty')}
              </Text>
            </View>
          }
        />
      )}
    </View>
  );
});

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  controlsWrap: {
    paddingHorizontal: 16,
    paddingTop: 8,
    paddingBottom: 10,
    gap: 10,
  },
  controlsWrapSidebar: {
    paddingHorizontal: 12,
    paddingTop: 8,
    paddingBottom: 8,
    gap: 8,
  },
  searchBox: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    minHeight: 38,
    gap: 8,
  },
  searchInput: {
    flex: 1,
    fontSize: 14,
    paddingVertical: 7,
  },
  filterScroll: {
    flexGrow: 0,
  },
  filterRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  filterChip: {
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  filterChipText: {
    fontSize: 12.5,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },
  noticeBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
  },
  noticeText: {
    flex: 1,
    fontSize: 12.5,
    lineHeight: 17,
  },
  listContent: {
    paddingBottom: 32,
  },
  emptyContainer: {
    flexGrow: 1,
  },
  centerState: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 24,
    paddingVertical: 48,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    paddingHorizontal: 16,
    paddingVertical: 12,
    gap: 12,
  },
  rowSidebar: {
    paddingHorizontal: 12,
    paddingVertical: 10,
    gap: 10,
  },
  avatarWrap: {
    paddingTop: 2,
  },
  rowBody: {
    flex: 1,
    minWidth: 0,
    gap: 4,
  },
  rowTopLine: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  statusDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    flexShrink: 0,
  },
  execName: {
    fontSize: 14,
    fontWeight: '600',
    flexShrink: 1,
  },
  triggerText: {
    fontSize: 12,
    flexShrink: 1,
  },
  timeText: {
    fontSize: 11.5,
    fontVariant: ['tabular-nums'],
    marginLeft: 'auto',
    flexShrink: 0,
  },
  metaLine: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
  },
  metaText: {
    fontSize: 12,
    fontVariant: ['tabular-nums'],
  },
  quietTag: {
    fontSize: 11,
    fontWeight: '500',
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 6,
    overflow: 'hidden',
  },
  excerptText: {
    fontSize: 13,
    lineHeight: 18,
  },
  stopBtn: {
    width: 30,
    height: 30,
    borderRadius: 15,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
    alignSelf: 'center',
  },
});
