import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  FlatList,
  Platform,
  Pressable,
  RefreshControl,
  StyleSheet,
  Switch,
  Text,
  View,
  type LayoutChangeEvent,
  type ListRenderItemInfo,
} from 'react-native';
import * as Haptics from 'expo-haptics';
import { useLocalSearchParams, useRouter } from 'expo-router';
import Animated, { useAnimatedStyle, useSharedValue, withSpring } from 'react-native-reanimated';
import { SafeAreaView } from 'react-native-safe-area-context';
import { formatRemoteScheduleHuman } from '@tidehand/remote-protocol';
import { MobileFlowAvatar } from '../../src/components/EntityAvatar';
import { FLOATING_TAB_BAR_CLEARANCE } from '../../src/components/FloatingGlassTabBar';
import { FlowEditorModal } from '../../src/components/FlowEditorModal';
import { ScheduleOccurrencesModal } from '../../src/components/FlowStructuredResult';
import { GlobalSearchModal } from '../../src/components/GlobalSearchModal';
import { Reicon } from '../../src/components/Reicon';
import { useAdaptiveLayout } from '../../src/components/ResponsiveLayout';
import { ScheduleEditorModal } from '../../src/components/ScheduleEditorModal';
import { useRemoteActions } from '../../src/context/RemoteAppContext';
import type { MobileFlowSummary, MobileScheduleSummary } from '../../src/features/flows/flowStore';
import {
  canEditSchedulesOnHost,
  canGlobalSearchOnHost,
  canManageFlowsOnHost,
  canManageSchedules,
  canRunFlow,
  canTriggerScheduleTrial,
  formatRemoteErrorMessage,
} from '../../src/features/security/aclPermissions';
import { tMobile, translateMobile, type MobileLanguage } from '../../src/i18n';
import { useFlowStore, useHostSessionStore, useRosterStore } from '../../src/stores/remoteStores';
import { useMobileTheme } from '../../src/theme/ThemeProvider';

function formatNextAt(ts: number | undefined, language: 'en' | 'zh-CN'): string | null {
  if (!ts || !Number.isFinite(ts)) return null;
  try {
    return new Date(ts).toLocaleString(tMobile(language, 'mobile.flows.enUs'), {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return null;
  }
}

type FlowsTabRow =
  | {
      kind: 'flow';
      key: string;
      flow: MobileFlowSummary;
      needsInput: boolean;
      runnable: boolean;
      isFirst: boolean;
      isLast: boolean;
    }
  | {
      kind: 'schedule';
      key: string;
      rule: MobileScheduleSummary;
      humanLabel: string;
      metaLabel: string | null;
      isFirst: boolean;
      isLast: boolean;
    };

const FlowListRow = React.memo(function FlowListRow(props: {
  flow: MobileFlowSummary;
  needsInput: boolean;
  runnable: boolean;
  isRunning: boolean;
  isFirst: boolean;
  isLast: boolean;
  language: MobileLanguage;
  onOpen: (flowId: string) => void;
  onRun: (flow: MobileFlowSummary, needsInput: boolean) => void;
}) {
  const { theme } = useMobileTheme();
  const { flow, needsInput, runnable, isRunning, isFirst, isLast, language, onOpen, onRun } = props;

  return (
    <Pressable
      onPress={() => onOpen(flow.id)}
      style={({ pressed }) => [
        styles.row,
        {
          backgroundColor: pressed ? theme.colors.selected : theme.colors.surface,
          paddingHorizontal: 18,
          paddingVertical: 16,
          borderLeftWidth: StyleSheet.hairlineWidth,
          borderRightWidth: StyleSheet.hairlineWidth,
          borderColor: theme.colors.border,
          borderTopWidth: StyleSheet.hairlineWidth,
          borderBottomWidth: isLast ? StyleSheet.hairlineWidth : 0,
          borderTopLeftRadius: isFirst ? 22 : 0,
          borderTopRightRadius: isFirst ? 22 : 0,
          borderBottomLeftRadius: isLast ? 22 : 0,
          borderBottomRightRadius: isLast ? 22 : 0,
          borderCurve: 'continuous',
        },
      ]}
    >
      <MobileFlowAvatar
        flow={flow}
        size={40}
        state={flow.paused ? 'offline' : isRunning ? 'working' : 'idle'}
        cutoutColor={theme.colors.surface}
      />

      <View style={{ flex: 1, gap: 4 }}>
        <Text style={{ color: theme.colors.text, fontSize: theme.typography.base + 1.5, fontWeight: '600' }}>
          {flow.name}
        </Text>
        {flow.goal ? (
          <Text
            style={{ color: theme.colors.muted, fontSize: theme.typography.base - 0.5, lineHeight: 19 }}
            numberOfLines={2}
          >
            {flow.goal}
          </Text>
        ) : null}
      </View>

      {runnable ? (
        <Pressable
          onPress={(e) => {
            e.stopPropagation();
            onRun(flow, needsInput);
          }}
          style={({ pressed }) => [
            styles.runBtn,
            {
              backgroundColor: isRunning ? theme.colors.action : theme.colors.quiet,
              borderColor: isRunning ? theme.colors.action : theme.colors.border,
              opacity: pressed ? 0.8 : 1,
            },
          ]}
        >
          <Reicon name="play" color={isRunning ? theme.colors.onAction : theme.colors.text} size={13} boxSize={16} />
          <Text
            style={{
              color: isRunning ? theme.colors.onAction : theme.colors.text,
              fontSize: 12.5,
              fontWeight: '600',
            }}
          >
            {tMobile(language, 'mobile.flows.run')}
          </Text>
        </Pressable>
      ) : (
        <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '500' }}>
          {tMobile(language, 'mobile.flows.viewOnly')}
        </Text>
      )}
    </Pressable>
  );
});

const ScheduleListRow = React.memo(function ScheduleListRow(props: {
  rule: MobileScheduleSummary;
  humanLabel: string;
  metaLabel: string | null;
  isTrialing: boolean;
  isFirst: boolean;
  isLast: boolean;
  allowEdit: boolean;
  allowTrial: boolean;
  allowToggle: boolean;
  language: MobileLanguage;
  onSelect: (rule: MobileScheduleSummary) => void;
  onEdit: (rule: MobileScheduleSummary) => void;
  onTrial: (rule: MobileScheduleSummary) => void;
  onToggle: (rule: MobileScheduleSummary) => void;
}) {
  const { theme } = useMobileTheme();
  const {
    rule,
    humanLabel,
    metaLabel,
    isTrialing,
    isFirst,
    isLast,
    allowEdit,
    allowTrial,
    allowToggle,
    language,
    onSelect,
    onEdit,
    onTrial,
    onToggle,
  } = props;

  return (
    <View
      style={[
        styles.row,
        {
          backgroundColor: theme.colors.surface,
          paddingHorizontal: 18,
          paddingVertical: 16,
          borderLeftWidth: StyleSheet.hairlineWidth,
          borderRightWidth: StyleSheet.hairlineWidth,
          borderColor: theme.colors.border,
          borderTopWidth: StyleSheet.hairlineWidth,
          borderBottomWidth: isLast ? StyleSheet.hairlineWidth : 0,
          borderTopLeftRadius: isFirst ? 22 : 0,
          borderTopRightRadius: isFirst ? 22 : 0,
          borderBottomLeftRadius: isLast ? 22 : 0,
          borderBottomRightRadius: isLast ? 22 : 0,
          borderCurve: 'continuous',
        },
      ]}
    >
      <Pressable onPress={() => onSelect(rule)} style={{ flex: 1, gap: 5 }}>
        <Text style={{ color: theme.colors.text, fontSize: theme.typography.base + 1.5, fontWeight: '600' }}>
          {rule.name}
        </Text>
        <View style={styles.scheduleMeta}>
          <Reicon name="clock" color={theme.colors.muted} size={13} boxSize={16} />
          <Text style={{ color: theme.colors.muted, fontSize: 13 }}>{humanLabel}</Text>
        </View>
        {metaLabel ? <Text style={{ color: theme.colors.muted, fontSize: 11.5 }}>{metaLabel}</Text> : null}
      </Pressable>

      <View style={styles.scheduleRight}>
        {allowEdit ? (
          <Pressable
            onPress={() => onEdit(rule)}
            hitSlop={6}
            style={[styles.trialBtn, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
          >
            <Text style={{ color: theme.colors.textSecondary, fontSize: 11.5, fontWeight: '600' }}>
              {tMobile(language, 'common.action.edit')}
            </Text>
          </Pressable>
        ) : null}
        {allowTrial ? (
          <Pressable
            disabled={isTrialing}
            onPress={() => onTrial(rule)}
            style={[styles.trialBtn, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
          >
            <Text style={{ color: theme.colors.text, fontSize: 11.5, fontWeight: '600' }}>
              {translateMobile(language, 'scheduleTrialNow')}
            </Text>
          </Pressable>
        ) : null}

        <Switch
          value={rule.enabled}
          disabled={!allowToggle}
          onValueChange={() => onToggle(rule)}
          trackColor={{ false: theme.colors.quiet, true: theme.colors.action }}
        />
      </View>
    </View>
  );
});

export default function FlowsTab() {
  const router = useRouter();
  const adaptive = useAdaptiveLayout();
  const { runId: linkedRunId, segment: segmentParam } = useLocalSearchParams<{
    runId?: string;
    segment?: string;
  }>();
  const { theme } = useMobileTheme();
  const language = useHostSessionStore((s) => s.language);
  const effectiveAcl = useHostSessionStore((s) => s.effectiveAcl);
  const hostCapabilities = useHostSessionStore((s) => s.hostCapabilities);
  const bots = useRosterStore((s) => s.bots);
  const flows = useFlowStore((s) => s.flows);
  const schedules = useFlowStore((s) => s.schedules);
  const {
    startFlow,
    toggleSchedule,
    runScheduleNow,
    listScheduleOccurrences,
    listFlowTemplates,
    saveFlow,
    previewSchedule,
    saveSchedule,
    deleteSchedule,
    searchGlobal,
    refreshWorkspace,
  } = useRemoteActions();

  const [segment, setSegment] = useState<'flows' | 'schedules'>('flows');
  const [segWidth, setSegWidth] = useState(0);
  const [runningId, setRunningId] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [lastStarted, setLastStarted] = useState<{ flowId?: string; runId: string } | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [selectedSchedule, setSelectedSchedule] = useState<MobileScheduleSummary | null>(null);
  const [showCreateFlow, setShowCreateFlow] = useState(false);
  const [showScheduleEditor, setShowScheduleEditor] = useState(false);
  const [editingSchedule, setEditingSchedule] = useState<MobileScheduleSummary | null>(null);
  const [showGlobalSearch, setShowGlobalSearch] = useState(false);
  const segIndex = useSharedValue(0);

  const allowCreateFlow = canManageFlowsOnHost(effectiveAcl, hostCapabilities);
  const allowEditSchedules = canEditSchedulesOnHost(effectiveAcl, hostCapabilities);
  const allowGlobalSearch = canGlobalSearchOnHost(hostCapabilities);
  const allowTrialSchedules = canTriggerScheduleTrial(effectiveAcl);
  const allowToggleSchedules = canManageSchedules(effectiveAcl);

  useEffect(() => {
    if (linkedRunId) {
      setLastStarted({ runId: linkedRunId });
    }
  }, [linkedRunId]);

  useEffect(() => {
    if (segmentParam === 'schedules') {
      setSegment('schedules');
    } else if (segmentParam === 'flows') {
      setSegment('flows');
    }
  }, [segmentParam]);

  useEffect(() => {
    segIndex.value = withSpring(segment === 'flows' ? 0 : 1, {
      damping: 22,
      stiffness: 260,
      mass: 0.75,
    });
  }, [segIndex, segment]);

  const halfWidth = segWidth > 0 ? segWidth / 2 : 0;
  const thumbStyle = useAnimatedStyle(() => ({
    width: halfWidth,
    transform: [{ translateX: segIndex.value * halfWidth }],
  }));

  const handleSegLayout = useCallback((e: LayoutChangeEvent) => {
    setSegWidth(e.nativeEvent.layout.width);
  }, []);

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await refreshWorkspace();
    } finally {
      setRefreshing(false);
    }
  }, [refreshWorkspace]);

  const safeFlows = useMemo(() => (Array.isArray(flows) ? flows : []), [flows]);
  const safeSchedules = useMemo(() => (Array.isArray(schedules) ? schedules : []), [schedules]);

  const listRows = useMemo<FlowsTabRow[]>(() => {
    if (segment === 'flows') {
      return safeFlows.map((flow, idx) => ({
        kind: 'flow',
        key: `flow:${flow.id}`,
        flow,
        needsInput: Boolean(flow.inputFields?.some((f) => f.required)),
        runnable: canRunFlow(effectiveAcl, flow.id),
        isFirst: idx === 0,
        isLast: idx === safeFlows.length - 1,
      }));
    }
    const nextRunPrefix = translateMobile(language, 'scheduleNextRun');
    return safeSchedules.map((rule, idx) => {
      const nextLabel = formatNextAt(rule.nextAt, language);
      const parts = [nextLabel ? `${nextRunPrefix}: ${nextLabel}` : null, rule.lastOutcome ?? null].filter(Boolean);
      return {
        kind: 'schedule',
        key: `sched:${rule.id}`,
        rule,
        humanLabel: formatRemoteScheduleHuman(rule, language),
        metaLabel: parts.length > 0 ? parts.join(' · ') : null,
        isFirst: idx === 0,
        isLast: idx === safeSchedules.length - 1,
      };
    });
  }, [effectiveAcl, language, safeFlows, safeSchedules, segment]);

  const handleOpenFlow = useCallback(
    (flowId: string) => {
      router.push(`/flows/${encodeURIComponent(flowId)}`);
    },
    [router],
  );

  const handleRunFlow = useCallback(
    async (flow: MobileFlowSummary, needsInput: boolean) => {
      setErrorBanner(null);
      if (Platform.OS === 'ios') {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
      }
      if (needsInput) {
        router.push(`/flows/${encodeURIComponent(flow.id)}`);
        return;
      }
      setRunningId(flow.id);
      try {
        const runId = await startFlow(flow.id, {});
        if (runId) setLastStarted({ flowId: flow.id, runId });
      } catch (err) {
        setErrorBanner(formatRemoteErrorMessage(err, language));
      } finally {
        setRunningId(null);
      }
    },
    [language, router, startFlow],
  );

  const handleEditSchedule = useCallback((rule: MobileScheduleSummary) => {
    setEditingSchedule(rule);
    setShowScheduleEditor(true);
  }, []);

  const handleTrialSchedule = useCallback(
    async (rule: MobileScheduleSummary) => {
      setErrorBanner(null);
      if (Platform.OS === 'ios') {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
      }
      setRunningId(`sched:${rule.id}`);
      try {
        const runId = await runScheduleNow(rule.id);
        if (runId) setLastStarted({ runId });
      } catch (err) {
        setErrorBanner(formatRemoteErrorMessage(err, language));
      } finally {
        setRunningId(null);
      }
    },
    [language, runScheduleNow],
  );

  const handleToggleSchedule = useCallback(
    (rule: MobileScheduleSummary) => {
      setErrorBanner(null);
      if (Platform.OS === 'ios') {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
      }
      void toggleSchedule(rule).catch((err) => {
        setErrorBanner(formatRemoteErrorMessage(err, language));
      });
    },
    [language, toggleSchedule],
  );

  const renderRow = useCallback(
    ({ item }: ListRenderItemInfo<FlowsTabRow>) => {
      if (item.kind === 'flow') {
        return (
          <FlowListRow
            flow={item.flow}
            needsInput={item.needsInput}
            runnable={item.runnable}
            isRunning={runningId === item.flow.id}
            isFirst={item.isFirst}
            isLast={item.isLast}
            language={language}
            onOpen={handleOpenFlow}
            onRun={(f, needs) => void handleRunFlow(f, needs)}
          />
        );
      }
      return (
        <ScheduleListRow
          rule={item.rule}
          humanLabel={item.humanLabel}
          metaLabel={item.metaLabel}
          isTrialing={runningId === `sched:${item.rule.id}`}
          isFirst={item.isFirst}
          isLast={item.isLast}
          allowEdit={allowEditSchedules}
          allowTrial={allowTrialSchedules}
          allowToggle={allowToggleSchedules}
          language={language}
          onSelect={setSelectedSchedule}
          onEdit={handleEditSchedule}
          onTrial={(r) => void handleTrialSchedule(r)}
          onToggle={handleToggleSchedule}
        />
      );
    },
    [
      allowEditSchedules,
      allowToggleSchedules,
      allowTrialSchedules,
      handleEditSchedule,
      handleOpenFlow,
      handleRunFlow,
      handleToggleSchedule,
      handleTrialSchedule,
      language,
      runningId,
    ],
  );

  const keyExtractor = useCallback((item: FlowsTabRow) => item.key, []);

  const listHeader = useMemo(
    () => (
      <View style={{ gap: theme.space.lg + 2, marginBottom: theme.space.lg + 2 }}>
        <View
          style={[
            styles.segmentedOuter,
            { backgroundColor: theme.colors.quiet, borderRadius: theme.radius.pill, padding: 4 },
          ]}
        >
          <View style={styles.segmentedTrack} onLayout={handleSegLayout}>
            {halfWidth > 0 ? (
              <Animated.View
                pointerEvents="none"
                style={[
                  styles.segThumb,
                  {
                    backgroundColor: theme.colors.surface,
                    shadowColor: '#000',
                    shadowOpacity: theme.scheme === 'dark' ? 0.35 : 0.06,
                  },
                  thumbStyle,
                ]}
              />
            ) : null}
            {(['flows', 'schedules'] as const).map((key) => {
              const active = segment === key;
              return (
                <Pressable
                  key={key}
                  onPress={() => {
                    if (Platform.OS === 'ios') {
                      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
                    }
                    setSegment(key);
                  }}
                  style={styles.segBtn}
                >
                  <Text
                    style={{
                      color: active ? theme.colors.text : theme.colors.muted,
                      fontSize: 13.5,
                      fontWeight: active ? '600' : '500',
                    }}
                  >
                    {translateMobile(language, key === 'flows' ? 'flowsSegmentFlows' : 'flowsSegmentSchedules')}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>

        {errorBanner ? (
          <View style={[styles.toast, { backgroundColor: theme.colors.dangerBg, borderRadius: 16, padding: 14 }]}>
            <Text style={{ color: theme.colors.dangerFg, fontSize: 13, fontWeight: '500', flex: 1 }}>
              {errorBanner}
            </Text>
          </View>
        ) : null}

        {lastStarted ? (
          <Pressable
            onPress={() => {
              if (lastStarted.flowId) {
                router.push(
                  `/flows/${encodeURIComponent(lastStarted.flowId)}?runId=${encodeURIComponent(lastStarted.runId)}`,
                );
              }
            }}
            style={[styles.toast, { backgroundColor: theme.colors.successBg, borderRadius: 16, padding: 14 }]}
          >
            <Reicon name="check" color={theme.colors.successFg} size={15} boxSize={18} />
            <Text style={{ color: theme.colors.successFg, fontSize: 13, fontWeight: '600', flex: 1 }}>
              {tMobile(language, 'mobile.flows.run2', { runId: lastStarted.runId })}
            </Text>
          </Pressable>
        ) : null}
      </View>
    ),
    [errorBanner, halfWidth, handleSegLayout, language, lastStarted, router, segment, theme, thumbStyle],
  );

  const listEmpty = useMemo(
    () => (
      <View style={styles.emptyWrap}>
        <Text style={{ color: theme.colors.muted, fontSize: theme.typography.base }}>
          {translateMobile(language, segment === 'flows' ? 'emptyFlows' : 'emptySchedules')}
        </Text>
      </View>
    ),
    [language, segment, theme.colors.muted, theme.typography.base],
  );

  return (
    <SafeAreaView
      style={[styles.screen, { backgroundColor: theme.colors.background }]}
      edges={['top']}
      testID="flows.screen"
    >
      {/* Keep header controls outside scroll so scrolling never drags live blur/glass surfaces. */}
      <View
        style={[
          styles.topRow,
          {
            paddingHorizontal: adaptive.horizontalPadding,
            paddingTop: 12,
            paddingBottom: 10,
            width: '100%',
            maxWidth: adaptive.isWide ? adaptive.maxContentWidth : undefined,
            alignSelf: 'center',
          },
        ]}
      >
        <Text
          style={{ color: theme.colors.text, fontSize: 32, fontWeight: '700', letterSpacing: -0.7, paddingVertical: 4 }}
        >
          {translateMobile(language, 'tabFlows')}
        </Text>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          {allowGlobalSearch ? (
            <Pressable
              onPress={() => setShowGlobalSearch(true)}
              hitSlop={6}
              accessibilityLabel={tMobile(language, 'mobile.bots.globalSearch')}
              testID="flows.headerSearchButton"
              style={({ pressed }) => [
                styles.iconActionBtn,
                {
                  backgroundColor: pressed ? theme.colors.selected : theme.colors.surface,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <Reicon name="search" color={theme.colors.text} size={16} boxSize={20} />
            </Pressable>
          ) : null}
          {(segment === 'flows' && allowCreateFlow) || (segment === 'schedules' && allowEditSchedules) ? (
            <Pressable
              onPress={() => {
                if (Platform.OS === 'ios') {
                  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
                }
                if (segment === 'flows') {
                  setShowCreateFlow(true);
                } else {
                  setEditingSchedule(null);
                  setShowScheduleEditor(true);
                }
              }}
              hitSlop={6}
              accessibilityLabel={
                segment === 'flows'
                  ? tMobile(language, 'mobile.flows.newFlow')
                  : tMobile(language, 'mobile.flows.newSchedule')
              }
              testID="flows.headerCreateButton"
              style={({ pressed }) => [
                styles.iconActionBtn,
                {
                  backgroundColor: pressed ? theme.colors.selected : theme.colors.surface,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <Reicon name="plus" color={theme.colors.text} size={17} boxSize={20} />
            </Pressable>
          ) : null}
        </View>
      </View>

      <FlatList
        data={listRows}
        keyExtractor={keyExtractor}
        renderItem={renderRow}
        ListHeaderComponent={listHeader}
        ListEmptyComponent={listEmpty}
        initialNumToRender={12}
        maxToRenderPerBatch={10}
        windowSize={7}
        removeClippedSubviews={Platform.OS === 'android'}
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{
          paddingHorizontal: adaptive.horizontalPadding,
          paddingTop: 4,
          paddingBottom: FLOATING_TAB_BAR_CLEARANCE + 16,
          width: '100%',
          maxWidth: adaptive.isWide ? adaptive.maxContentWidth : undefined,
          alignSelf: 'center',
        }}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void handleRefresh()} />}
      />

      {selectedSchedule ? (
        <ScheduleOccurrencesModal
          rule={selectedSchedule}
          language={language}
          onLoadOccurrences={(scheduleId) => listScheduleOccurrences(scheduleId, 20)}
          onClose={() => setSelectedSchedule(null)}
        />
      ) : null}
      {showCreateFlow ? (
        <FlowEditorModal
          visible={showCreateFlow}
          language={language}
          mode="create"
          onLoadTemplates={listFlowTemplates}
          onSaveFlow={saveFlow}
          onSaved={(created) => router.push(`/flows/${encodeURIComponent(created.id)}`)}
          onClose={() => setShowCreateFlow(false)}
        />
      ) : null}
      {showScheduleEditor ? (
        <ScheduleEditorModal
          visible={showScheduleEditor}
          language={language}
          rule={editingSchedule}
          bots={bots}
          flows={safeFlows}
          onPreview={previewSchedule}
          onSave={saveSchedule}
          onDelete={deleteSchedule}
          onClose={() => {
            setShowScheduleEditor(false);
            setEditingSchedule(null);
          }}
        />
      ) : null}
      {showGlobalSearch ? (
        <GlobalSearchModal
          visible={showGlobalSearch}
          language={language}
          onSearch={searchGlobal}
          onSelectHit={(hit) => {
            if (hit.kind === 'group_chat' && (hit.groupChatId || hit.id)) {
              router.push(`/groups/${encodeURIComponent(hit.groupChatId ?? hit.id)}`);
            } else if (hit.kind === 'flow') {
              router.push(`/flows/${encodeURIComponent(hit.id)}`);
            } else if (hit.kind === 'schedule') {
              setSegment('schedules');
            } else if (hit.botId) {
              router.push(
                hit.sessionId
                  ? `/bots/${encodeURIComponent(hit.botId)}?sessionId=${encodeURIComponent(hit.sessionId)}`
                  : `/bots/${encodeURIComponent(hit.botId)}`,
              );
            }
          }}
          onClose={() => setShowGlobalSearch(false)}
        />
      ) : null}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  topRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  iconActionBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  segmentedOuter: {},
  segmentedTrack: { flexDirection: 'row', alignItems: 'center', height: 36, position: 'relative' },
  segThumb: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    left: 0,
    borderRadius: 999,
    shadowOffset: { width: 0, height: 2 },
    shadowRadius: 6,
  },
  segBtn: { flex: 1, height: '100%', alignItems: 'center', justifyContent: 'center' },
  toast: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  emptyWrap: { alignItems: 'center', paddingVertical: 56 },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 14 },
  runBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 13,
    paddingVertical: 8,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  scheduleMeta: { flexDirection: 'row', alignItems: 'center', gap: 5 },
  scheduleRight: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  trialBtn: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
});
