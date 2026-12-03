import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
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
import { useIsFocused } from '@react-navigation/native';
import Animated, { useAnimatedStyle, useSharedValue, withSpring } from 'react-native-reanimated';
import { SafeAreaView } from 'react-native-safe-area-context';
import { formatRemoteScheduleHuman } from '@tidehand/remote-protocol';
import { useTabletShell } from '../../src/components/AdaptiveTabletShell';
import { MobileFlowAvatar } from '../../src/components/EntityAvatar';
import { FLOATING_TAB_BAR_CLEARANCE } from '../../src/components/FloatingGlassTabBar';
import { FlowEditorModal } from '../../src/components/FlowEditorModal';
import { FlowRunInputSheet } from '../../src/components/FlowRunInputSheet';
import { ScheduleOccurrencesModal } from '../../src/components/FlowStructuredResult';
import { GlobalSearchModal } from '../../src/components/GlobalSearchModal';
import { Reicon } from '../../src/components/Reicon';
import { useAdaptiveLayout } from '../../src/components/ResponsiveLayout';
import { TabletEmptyDetailStage } from '../../src/components/TabletEmptyDetailStage';
import { hasActiveModalKeyScope } from '../../src/features/keyboard/keyCommands';
import { useKeyCommand } from '../../src/features/keyboard/useKeyCommand';
import { SafeModal } from '../../src/components/SafeModal';
import { ScheduleEditorModal } from '../../src/components/ScheduleEditorModal';
import { useRemoteActions } from '../../src/context/RemoteAppContext';
import type { MobileFlowSummary, MobileScheduleSummary } from '../../src/features/flows/flowStore';
import { createModalTransitionController } from '../../src/features/ui/modalTransition';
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
      metaSummary: string;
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
  metaSummary: string;
  isFirst: boolean;
  isLast: boolean;
  language: MobileLanguage;
  onOpen: (flowId: string) => void;
  onRun: (flow: MobileFlowSummary, needsInput: boolean) => void;
}) {
  const { theme } = useMobileTheme();
  const { flow, needsInput, runnable, isRunning, metaSummary, isFirst, isLast, language, onOpen, onRun } = props;

  return (
    <Pressable
      onPress={() => onOpen(flow.id)}
      style={({ pressed }) => [
        styles.row,
        {
          backgroundColor: pressed ? theme.colors.selected : theme.colors.surface,
          paddingHorizontal: 18,
          paddingVertical: 15,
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

      <View style={{ flex: 1, gap: 3 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          <Text
            style={{ color: theme.colors.text, fontSize: theme.typography.base + 1, fontWeight: '600', flexShrink: 1 }}
            numberOfLines={1}
          >
            {flow.name}
          </Text>
          {flow.paused ? (
            <Text style={{ color: theme.colors.warningFg, fontSize: 11, fontWeight: '600' }}>
              {tMobile(language, 'common.state.paused')}
            </Text>
          ) : null}
        </View>
        {flow.goal ? (
          <Text
            style={{ color: theme.colors.muted, fontSize: theme.typography.base - 0.5, lineHeight: 18 }}
            numberOfLines={1}
          >
            {flow.goal}
          </Text>
        ) : null}
        {metaSummary ? (
          <Text style={{ color: theme.colors.muted, fontSize: 11.5 }} numberOfLines={1}>
            {metaSummary}
          </Text>
        ) : null}
      </View>

      {runnable ? (
        <Pressable
          onPress={(e) => {
            e.stopPropagation();
            onRun(flow, needsInput);
          }}
          accessibilityLabel={tMobile(language, 'mobile.flows.run')}
          style={({ pressed }) => [
            styles.runCircleBtn,
            {
              backgroundColor: isRunning ? theme.colors.action : theme.colors.quiet,
              borderColor: isRunning ? theme.colors.action : theme.colors.border,
              opacity: pressed ? 0.78 : 1,
            },
          ]}
        >
          <Reicon name="play" color={isRunning ? theme.colors.onAction : theme.colors.text} size={14} boxSize={18} />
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
  isFirst: boolean;
  isLast: boolean;
  allowToggle: boolean;
  onSelect: (rule: MobileScheduleSummary) => void;
  onToggle: (rule: MobileScheduleSummary) => void;
}) {
  const { theme } = useMobileTheme();
  const { rule, humanLabel, metaLabel, isFirst, isLast, allowToggle, onSelect, onToggle } = props;

  return (
    <View
      style={[
        styles.row,
        {
          backgroundColor: theme.colors.surface,
          paddingHorizontal: 18,
          paddingVertical: 15,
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
      <Pressable onPress={() => onSelect(rule)} style={{ flex: 1, gap: 4 }}>
        <Text
          style={{
            color: rule.enabled ? theme.colors.text : theme.colors.muted,
            fontSize: theme.typography.base + 1,
            fontWeight: '600',
          }}
          numberOfLines={1}
        >
          {rule.name}
        </Text>
        <View style={styles.scheduleMeta}>
          <Reicon name="clock" color={theme.colors.muted} size={13} boxSize={16} />
          <Text style={{ color: theme.colors.muted, fontSize: 12.5 }} numberOfLines={1}>
            {humanLabel}
          </Text>
        </View>
        {metaLabel ? (
          <Text style={{ color: theme.colors.muted, fontSize: 11.5 }} numberOfLines={1}>
            {metaLabel}
          </Text>
        ) : null}
      </Pressable>

      {/* Single trailing Switch keeps narrow phone titles completely unobstructed */}
      <Switch
        value={rule.enabled}
        disabled={!allowToggle}
        onValueChange={() => onToggle(rule)}
        trackColor={{ false: theme.colors.quiet, true: theme.colors.action }}
      />
    </View>
  );
});

export default function FlowsTab() {
  const router = useRouter();
  const isFocused = useIsFocused();
  const adaptive = useAdaptiveLayout();
  const shell = useTabletShell();
  const { segment: segmentParam } = useLocalSearchParams<{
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
    uploadAttachment,
    refreshWorkspace,
  } = useRemoteActions();

  const [segment, setSegment] = useState<'flows' | 'schedules'>('flows');
  const [flowFilter, setFlowFilter] = useState<'active' | 'archived'>('active');
  const [segWidth, setSegWidth] = useState(0);
  const [runningId, setRunningId] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [runSheetFlow, setRunSheetFlow] = useState<MobileFlowSummary | null>(null);
  const [actionSchedule, setActionSchedule] = useState<MobileScheduleSummary | null>(null);
  const [occurrencesSchedule, setOccurrencesSchedule] = useState<MobileScheduleSummary | null>(null);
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

  useKeyCommand(
    'search',
    () => {
      if (hasActiveModalKeyScope()) return false;
      setShowGlobalSearch(true);
      return true;
    },
    isFocused && allowGlobalSearch && !showGlobalSearch,
  );

  const actionSheetTransitionRef = useRef(createModalTransitionController());
  useEffect(() => () => actionSheetTransitionRef.current.cancel(), []);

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
  const activeFlows = useMemo(() => safeFlows.filter((f) => !f.archived), [safeFlows]);
  const archivedFlows = useMemo(() => safeFlows.filter((f) => f.archived === true), [safeFlows]);
  const visibleFlows = flowFilter === 'archived' && archivedFlows.length > 0 ? archivedFlows : activeFlows;
  const safeSchedules = useMemo(() => (Array.isArray(schedules) ? schedules : []), [schedules]);

  const scheduleCountByFlow = useMemo(() => {
    const map = new Map<string, number>();
    for (const rule of safeSchedules) {
      if (rule.mode === 'flow' && rule.targetId) {
        map.set(rule.targetId, (map.get(rule.targetId) ?? 0) + 1);
      }
    }
    return map;
  }, [safeSchedules]);

  const listRows = useMemo<FlowsTabRow[]>(() => {
    if (segment === 'flows') {
      return visibleFlows.map((flow, idx) => {
        const stepsCount = flow.steps?.length ?? 0;
        const schedCount = scheduleCountByFlow.get(flow.id) ?? 0;
        const parts = [
          stepsCount > 0 ? tMobile(language, 'mobile.flows.stepsShort', { count: stepsCount }) : null,
          schedCount > 0 ? tMobile(language, 'mobile.flows.schedulesCount', { count: schedCount }) : null,
          flow.latestRunStatus ? flow.latestRunStatus : null,
        ].filter(Boolean);
        return {
          kind: 'flow',
          key: `flow:${flow.id}`,
          flow,
          needsInput: Boolean((flow.inputFields?.length ?? 0) > 0 || (flow.inputPresets?.length ?? 0) > 0),
          runnable: !flow.archived && canRunFlow(effectiveAcl, flow.id),
          metaSummary: parts.join(' · '),
          isFirst: idx === 0,
          isLast: idx === visibleFlows.length - 1,
        };
      });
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
  }, [effectiveAcl, language, visibleFlows, safeSchedules, scheduleCountByFlow, segment]);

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
        setRunSheetFlow(flow);
        return;
      }
      setRunningId(flow.id);
      try {
        const runId = await startFlow(flow.id, {});
        if (runId) {
          router.push(`/flows/${encodeURIComponent(flow.id)}/runs/${encodeURIComponent(runId)}`);
        }
      } catch (err) {
        setErrorBanner(formatRemoteErrorMessage(err, language));
      } finally {
        setRunningId(null);
      }
    },
    [language, router, startFlow],
  );

  const handleTrialSchedule = useCallback(
    async (rule: MobileScheduleSummary) => {
      setErrorBanner(null);
      if (Platform.OS === 'ios') {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
      }
      setRunningId(`sched:${rule.id}`);
      try {
        const runId = await runScheduleNow(rule.id);
        if (runId && rule.mode === 'flow' && rule.targetId) {
          router.push(`/flows/${encodeURIComponent(rule.targetId)}/runs/${encodeURIComponent(runId)}`);
        }
      } catch (err) {
        setErrorBanner(formatRemoteErrorMessage(err, language));
      } finally {
        setRunningId(null);
      }
    },
    [language, router, runScheduleNow],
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
            metaSummary={item.metaSummary}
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
          isFirst={item.isFirst}
          isLast={item.isLast}
          allowToggle={allowToggleSchedules}
          onSelect={setActionSchedule}
          onToggle={handleToggleSchedule}
        />
      );
    },
    [allowToggleSchedules, handleOpenFlow, handleRunFlow, handleToggleSchedule, language, runningId],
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

        {segment === 'flows' && archivedFlows.length > 0 ? (
          <View style={{ flexDirection: 'row', gap: 8 }}>
            {(
              [
                ['active', tMobile(language, 'mobile.flows.filterActive'), activeFlows.length],
                ['archived', tMobile(language, 'mobile.flows.filterArchived'), archivedFlows.length],
              ] as const
            ).map(([key, label, count]) => {
              const active = flowFilter === key;
              return (
                <Pressable
                  key={key}
                  onPress={() => setFlowFilter(key)}
                  style={{
                    paddingHorizontal: 12,
                    paddingVertical: 5,
                    borderRadius: 999,
                    backgroundColor: active ? theme.colors.selected : theme.colors.quiet,
                    borderWidth: StyleSheet.hairlineWidth,
                    borderColor: active ? theme.colors.accent : 'transparent',
                  }}
                >
                  <Text
                    style={{
                      color: active ? theme.colors.accent : theme.colors.muted,
                      fontSize: 12.5,
                      fontWeight: active ? '600' : '500',
                    }}
                  >
                    {`${label} (${count})`}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ) : null}

        {errorBanner ? (
          <View style={[styles.toast, { backgroundColor: theme.colors.dangerBg, borderRadius: 16, padding: 14 }]}>
            <Text style={{ color: theme.colors.dangerFg, fontSize: 13, fontWeight: '500', flex: 1 }}>
              {errorBanner}
            </Text>
          </View>
        ) : null}
      </View>
    ),
    [
      activeFlows.length,
      archivedFlows.length,
      errorBanner,
      flowFilter,
      halfWidth,
      handleSegLayout,
      language,
      segment,
      theme,
      thumbStyle,
    ],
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

  const hostConnectionState = useHostSessionStore((s) => s.connectionState);
  const hostOnline = hostConnectionState.kind === 'online';
  const activeHostName = useHostSessionStore((s) => s.activeHost?.hostName);

  return (
    <SafeAreaView
      style={[styles.screen, { backgroundColor: theme.colors.background }]}
      edges={['top']}
      testID="flows.screen"
    >
      {shell.showSplitEmptyStage ? (
        <TabletEmptyDetailStage
          domain="flows"
          language={language}
          hostLabel={activeHostName}
          isOnline={hostOnline}
          connectionState={hostConnectionState}
          showSidebarToggle={!shell.geometry.showDockedMaster}
          onToggleSidebar={shell.toggleSidebar}
        />
      ) : (
        <>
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
              style={{
                color: theme.colors.text,
                fontSize: 32,
                fontWeight: '700',
                letterSpacing: -0.7,
                paddingVertical: 4,
              }}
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
              paddingBottom: shell.geometry.showRail ? 28 : FLOATING_TAB_BAR_CLEARANCE + 16,
              width: '100%',
              maxWidth: adaptive.isWide ? adaptive.maxContentWidth : undefined,
              alignSelf: 'center',
            }}
            refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void handleRefresh()} />}
          />
        </>
      )}

      {/* Schedule Action Sheet (keep-mounted SafeModal to prevent iOS Fabric snapshot flash) */}
      <SafeModal
        visible={Boolean(actionSchedule)}
        transparent
        animationType="fade"
        onRequestClose={() => setActionSchedule(null)}
        onDismiss={() => actionSheetTransitionRef.current.notifyDismissed()}
      >
        {() =>
          actionSchedule ? (
            <Pressable
              style={[
                styles.backdrop,
                adaptive.useCenteredModal ? { justifyContent: 'center', alignItems: 'center' } : null,
              ]}
              onPress={() => setActionSchedule(null)}
            >
              <Pressable
                onPress={() => {}}
                style={[
                  styles.sheet,
                  {
                    backgroundColor: theme.colors.surface,
                    borderColor: theme.colors.border,
                    width: adaptive.useCenteredModal ? adaptive.modalCardWidth : '100%',
                  },
                ]}
              >
                <View style={[styles.sheetHead, { borderBottomColor: theme.colors.border }]}>
                  <View style={{ flex: 1, gap: 2 }}>
                    <Text style={{ color: theme.colors.text, fontSize: 15.5, fontWeight: '700' }} numberOfLines={1}>
                      {actionSchedule.name}
                    </Text>
                    <Text style={{ color: theme.colors.muted, fontSize: 12 }} numberOfLines={1}>
                      {`${tMobile(language, 'mobile.flows.scheduleActions')} · ${formatRemoteScheduleHuman(actionSchedule, language)}`}
                    </Text>
                  </View>
                  <Pressable onPress={() => setActionSchedule(null)} hitSlop={8}>
                    <Reicon name="x" color={theme.colors.muted} size={17} />
                  </Pressable>
                </View>

                {allowTrialSchedules ? (
                  <Pressable
                    onPress={() => {
                      const rule = actionSchedule;
                      setActionSchedule(null);
                      void handleTrialSchedule(rule);
                    }}
                    style={styles.sheetRow}
                  >
                    <Text style={{ color: theme.colors.accent, fontSize: 15, fontWeight: '600' }}>
                      {translateMobile(language, 'scheduleTrialNow')}
                    </Text>
                    <Reicon name="play" color={theme.colors.accent} size={15} boxSize={18} />
                  </Pressable>
                ) : null}

                {allowEditSchedules ? (
                  <Pressable
                    onPress={() => {
                      const rule = actionSchedule;
                      setActionSchedule(null);
                      setEditingSchedule(rule);
                      actionSheetTransitionRef.current.scheduleAfterDismiss(() => setShowScheduleEditor(true));
                    }}
                    style={[
                      styles.sheetRow,
                      { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border },
                    ]}
                  >
                    <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>
                      {tMobile(language, 'mobile.flows.editSchedule')}
                    </Text>
                    <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
                  </Pressable>
                ) : null}

                <Pressable
                  onPress={() => {
                    const rule = actionSchedule;
                    setActionSchedule(null);
                    actionSheetTransitionRef.current.scheduleAfterDismiss(() => setOccurrencesSchedule(rule));
                  }}
                  style={[
                    styles.sheetRow,
                    { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>
                    {tMobile(language, 'mobile.flows.recentTriggerHistory')}
                  </Text>
                  <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
                </Pressable>

                {allowEditSchedules ? (
                  <Pressable
                    onPress={() => {
                      const rule = actionSchedule;
                      setActionSchedule(null);
                      Alert.alert(tMobile(language, 'common.action.delete'), rule.name, [
                        { text: tMobile(language, 'common.action.cancel'), style: 'cancel' },
                        {
                          text: tMobile(language, 'common.action.delete'),
                          style: 'destructive',
                          onPress: () => {
                            void deleteSchedule(rule.id, rule.version).catch((err) =>
                              setErrorBanner(formatRemoteErrorMessage(err, language)),
                            );
                          },
                        },
                      ]);
                    }}
                    style={[
                      styles.sheetRow,
                      { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border },
                    ]}
                  >
                    <Text style={{ color: theme.colors.dangerFg, fontSize: 15, fontWeight: '500' }}>
                      {tMobile(language, 'common.action.delete')}
                    </Text>
                    <Reicon name="x" color={theme.colors.dangerFg} size={15} boxSize={18} />
                  </Pressable>
                ) : null}
              </Pressable>
            </Pressable>
          ) : null
        }
      </SafeModal>

      <FlowRunInputSheet
        visible={Boolean(runSheetFlow)}
        language={language}
        flow={runSheetFlow}
        onUploadAttachment={uploadAttachment}
        onStartFlow={startFlow}
        onStarted={(runId, fid) => {
          router.push(`/flows/${encodeURIComponent(fid)}/runs/${encodeURIComponent(runId)}`);
        }}
        onClose={() => setRunSheetFlow(null)}
      />

      <ScheduleOccurrencesModal
        rule={occurrencesSchedule}
        language={language}
        onLoadOccurrences={(scheduleId) => listScheduleOccurrences(scheduleId, 20)}
        onClose={() => setOccurrencesSchedule(null)}
      />

      <FlowEditorModal
        visible={showCreateFlow}
        language={language}
        mode="create"
        onLoadTemplates={listFlowTemplates}
        onSaveFlow={saveFlow}
        onSaved={(created) => router.push(`/flows/${encodeURIComponent(created.id)}`)}
        onClose={() => setShowCreateFlow(false)}
      />

      <ScheduleEditorModal
        visible={showScheduleEditor}
        language={language}
        rule={editingSchedule}
        bots={bots}
        flows={activeFlows}
        onPreview={previewSchedule}
        onSave={saveSchedule}
        onDelete={deleteSchedule}
        onClose={() => {
          setShowScheduleEditor(false);
          setEditingSchedule(null);
        }}
      />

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
  runCircleBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  scheduleMeta: { flexDirection: 'row', alignItems: 'center', gap: 5 },
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.36)',
    justifyContent: 'flex-end',
    padding: 16,
  },
  sheet: {
    borderRadius: 22,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  sheetHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 18,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  sheetRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 18,
    paddingVertical: 15,
  },
});
