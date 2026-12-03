import React, { useCallback, useMemo, useState } from 'react';
import {
  FlatList,
  Platform,
  Pressable,
  RefreshControl,
  StyleSheet,
  Switch,
  Text,
  View,
  type ListRenderItemInfo,
} from 'react-native';
import { formatRemoteScheduleHuman } from '@tidehand/remote-protocol';
import * as Haptics from 'expo-haptics';
import { type Href, useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useShallow } from 'zustand/react/shallow';
import { useRemoteActions } from '../context/RemoteAppContext';
import type { MobileFlowSummary, MobileScheduleSummary } from '../features/flows/flowStore';
import {
  canEditSchedulesOnHost,
  canGlobalSearchOnHost,
  canManageFlowsOnHost,
  canManageSchedules,
  canRunFlow,
} from '../features/security/aclPermissions';
import { tMobile, translateMobile } from '../i18n';
import { useFlowStore, useHostSessionStore, useRosterStore } from '../stores/remoteStores';
import { useMobileTheme } from '../theme/ThemeProvider';
import { MobileFlowAvatar } from './EntityAvatar';
import { FlowEditorModal } from './FlowEditorModal';
import { FlowRunInputSheet } from './FlowRunInputSheet';
import { GlobalSearchModal } from './GlobalSearchModal';
import { Reicon } from './Reicon';
import { ScheduleEditorModal } from './ScheduleEditorModal';

type MasterSegment = 'flows' | 'schedules';

type FlowMasterRow =
  | { kind: 'flow'; key: string; flow: MobileFlowSummary; needsInput: boolean; runnable: boolean; isRunning: boolean }
  | { kind: 'schedule'; key: string; rule: MobileScheduleSummary; humanLabel: string };

const rowKeyExtractor = (row: FlowMasterRow) => row.key;

/**
 * Unfrozen live Flows & Schedules sidebar list for the tablet Master column and
 * `medium` slide-over drawer. Rendered inside `AdaptiveTabletShell` outside `<Stack />`
 * so active flow run indicators remain live even when the Flows tab screen is frozen.
 */
export const TabletFlowsMasterPane = React.memo(function TabletFlowsMasterPane(props: {
  activeFlowId: string | null;
  onSelectFlow: (flowId: string) => void;
  onSelectBot?: (botId: string, sessionId?: string) => void;
  onSelectGroup?: (groupId: string) => void;
  onCloseDrawer?: () => void;
}) {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { theme } = useMobileTheme();
  const { language, effectiveAcl, hostCapabilities } = useHostSessionStore(
    useShallow((s) => ({
      language: s.language,
      effectiveAcl: s.effectiveAcl,
      hostCapabilities: s.hostCapabilities,
    })),
  );
  const bots = useRosterStore((s) => s.bots);
  const { flows, schedules } = useFlowStore(
    useShallow((s) => ({
      flows: s.flows,
      schedules: s.schedules,
    })),
  );
  const {
    refreshWorkspace,
    startFlow,
    uploadAttachment,
    listFlowTemplates,
    saveFlow,
    previewSchedule,
    saveSchedule,
    deleteSchedule,
    toggleSchedule,
    searchGlobal,
  } = useRemoteActions();

  const [segment, setSegment] = useState<MasterSegment>('flows');
  const [refreshing, setRefreshing] = useState(false);
  const [runSheetFlow, setRunSheetFlow] = useState<MobileFlowSummary | null>(null);
  const [showCreateFlow, setShowCreateFlow] = useState(false);
  const [showScheduleEditor, setShowScheduleEditor] = useState(false);
  const [editingSchedule, setEditingSchedule] = useState<MobileScheduleSummary | null>(null);
  const [showGlobalSearch, setShowGlobalSearch] = useState(false);

  const allowCreateFlow = canManageFlowsOnHost(effectiveAcl, hostCapabilities);
  const allowEditSchedules = canEditSchedulesOnHost(effectiveAcl, hostCapabilities);
  const allowGlobalSearch = canGlobalSearchOnHost(hostCapabilities);
  const allowToggleSchedules = canManageSchedules(effectiveAcl);

  const activeFlows = useMemo(() => flows.filter((f) => !f.archived), [flows]);

  const rows = useMemo<FlowMasterRow[]>(() => {
    if (segment === 'flows') {
      return activeFlows.map((flow) => {
        const isRunning = flow.latestRunStatus === 'running' || flow.latestRunStatus === 'preparing';
        return {
          kind: 'flow',
          key: `flow:${flow.id}`,
          flow,
          needsInput: Boolean((flow.inputFields?.length ?? 0) > 0 || (flow.inputPresets?.length ?? 0) > 0),
          runnable: canRunFlow(effectiveAcl, flow.id),
          isRunning,
        };
      });
    }
    return schedules.map((rule) => ({
      kind: 'schedule',
      key: `sched:${rule.id}`,
      rule,
      humanLabel: formatRemoteScheduleHuman(rule, language),
    }));
  }, [activeFlows, effectiveAcl, language, schedules, segment]);

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await refreshWorkspace();
    } finally {
      setRefreshing(false);
    }
  }, [refreshWorkspace]);

  const handleQuickRun = useCallback(
    async (flow: MobileFlowSummary, needsInput: boolean) => {
      if (needsInput) {
        setRunSheetFlow(flow);
        return;
      }
      try {
        const runId = await startFlow(flow.id, {});
        if (runId) {
          props.onCloseDrawer?.();
          router.push(`/flows/${encodeURIComponent(flow.id)}/runs/${encodeURIComponent(runId)}` as Href);
        }
      } catch {
        // Flow detail screen surfaces full error context when opened.
        props.onSelectFlow(flow.id);
      }
    },
    [props, router, startFlow],
  );

  const renderRow = useCallback(
    ({ item }: ListRenderItemInfo<FlowMasterRow>) => {
      if (item.kind === 'schedule') {
        const rule = item.rule;
        return (
          <Pressable
            onPress={() => {
              if (allowEditSchedules) {
                setEditingSchedule(rule);
                setShowScheduleEditor(true);
              } else if (rule.mode === 'flow' && rule.targetId) {
                props.onSelectFlow(rule.targetId);
              }
            }}
            style={({ pressed }) => [styles.row, { backgroundColor: pressed ? theme.colors.quiet : 'transparent' }]}
          >
            <View style={styles.rowBody}>
              <Text style={[styles.rowTitle, { color: theme.colors.text }]} numberOfLines={1}>
                {rule.name}
              </Text>
              <Text style={[styles.rowSub, { color: theme.colors.muted }]} numberOfLines={1}>
                {item.humanLabel}
              </Text>
            </View>
            {allowToggleSchedules ? (
              <Switch
                value={rule.enabled}
                onValueChange={() => void toggleSchedule(rule)}
                trackColor={{ false: theme.colors.border, true: theme.colors.accent }}
              />
            ) : null}
          </Pressable>
        );
      }

      const { flow, needsInput, runnable, isRunning } = item;
      const selected = props.activeFlowId === flow.id;
      const stepCount = flow.steps?.length ?? 0;

      return (
        <Pressable
          testID={`tabletMaster.flow.${flow.id}`}
          onPress={() => {
            if (Platform.OS === 'ios') {
              void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
            }
            props.onSelectFlow(flow.id);
          }}
          style={({ pressed }) => [
            styles.row,
            {
              backgroundColor: selected ? theme.colors.selected : pressed ? theme.colors.quiet : 'transparent',
            },
          ]}
        >
          <View style={[styles.activeDot, { backgroundColor: selected ? theme.colors.accent : 'transparent' }]} />
          <MobileFlowAvatar flow={flow} size={32} state={isRunning ? 'working' : 'idle'} />
          <View style={styles.rowBody}>
            <Text
              style={[styles.rowTitle, { color: theme.colors.text, fontWeight: selected ? '600' : '500' }]}
              numberOfLines={1}
            >
              {flow.name}
            </Text>
            <Text style={[styles.rowSub, { color: theme.colors.muted }]} numberOfLines={1}>
              {`v${flow.version} · ${tMobile(language, 'mobile.flows.stepsShort', { count: stepCount })}`}
            </Text>
          </View>
          {runnable ? (
            <Pressable
              onPress={() => void handleQuickRun(flow, needsInput)}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel={tMobile(language, 'mobile.flows.run')}
              style={({ pressed }) => [
                styles.runMiniBtn,
                { backgroundColor: pressed ? theme.colors.border : theme.colors.quiet },
              ]}
            >
              <Reicon name="play" color={theme.colors.accent} size={13} boxSize={16} />
            </Pressable>
          ) : null}
        </Pressable>
      );
    },
    [allowEditSchedules, allowToggleSchedules, handleQuickRun, language, props, theme.colors, toggleSchedule],
  );

  const canCreate = segment === 'flows' ? allowCreateFlow : allowEditSchedules;

  return (
    <View
      testID="tablet.flowsMasterPane"
      style={[
        styles.container,
        {
          backgroundColor: theme.colors.surface,
          paddingTop: Math.max(insets.top, 12) + 4,
        },
      ]}
    >
      <View style={[styles.header, { borderBottomColor: theme.colors.border }]}>
        <View style={[styles.segmentBar, { backgroundColor: theme.colors.quiet }]}>
          <Pressable
            onPress={() => setSegment('flows')}
            style={[styles.segmentBtn, segment === 'flows' ? { backgroundColor: theme.colors.surface } : null]}
          >
            <Text
              style={[
                styles.segmentText,
                {
                  color: segment === 'flows' ? theme.colors.text : theme.colors.muted,
                  fontWeight: segment === 'flows' ? '600' : '500',
                },
              ]}
              numberOfLines={1}
            >
              {translateMobile(language, 'tabFlows')}
            </Text>
          </Pressable>
          <Pressable
            onPress={() => setSegment('schedules')}
            style={[styles.segmentBtn, segment === 'schedules' ? { backgroundColor: theme.colors.surface } : null]}
          >
            <Text
              style={[
                styles.segmentText,
                {
                  color: segment === 'schedules' ? theme.colors.text : theme.colors.muted,
                  fontWeight: segment === 'schedules' ? '600' : '500',
                },
              ]}
              numberOfLines={1}
            >
              {translateMobile(language, 'flowsSegmentSchedules')}
            </Text>
          </Pressable>
        </View>

        <View style={styles.headerActions}>
          {allowGlobalSearch ? (
            <Pressable
              onPress={() => setShowGlobalSearch(true)}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel={tMobile(language, 'mobile.bots.globalSearch')}
              style={({ pressed }) => [
                styles.iconBtn,
                { backgroundColor: pressed ? theme.colors.selected : 'transparent' },
              ]}
            >
              <Reicon name="search" color={theme.colors.textSecondary} size={17} />
            </Pressable>
          ) : null}
          {canCreate ? (
            <Pressable
              onPress={() => {
                if (segment === 'flows') {
                  setShowCreateFlow(true);
                } else {
                  setEditingSchedule(null);
                  setShowScheduleEditor(true);
                }
              }}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel={
                segment === 'flows'
                  ? tMobile(language, 'mobile.flows.newFlow')
                  : tMobile(language, 'mobile.flows.newSchedule')
              }
              style={({ pressed }) => [
                styles.iconBtn,
                { backgroundColor: pressed ? theme.colors.selected : 'transparent' },
              ]}
            >
              <Reicon name="plus" color={theme.colors.textSecondary} size={18} />
            </Pressable>
          ) : null}
          {props.onCloseDrawer ? (
            <Pressable
              onPress={props.onCloseDrawer}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel={tMobile(language, 'common.action.close')}
              style={({ pressed }) => [
                styles.iconBtn,
                { backgroundColor: pressed ? theme.colors.selected : 'transparent' },
              ]}
            >
              <Reicon name="x" color={theme.colors.muted} size={16} />
            </Pressable>
          ) : null}
        </View>
      </View>

      <FlatList
        data={rows}
        keyExtractor={rowKeyExtractor}
        renderItem={renderRow}
        contentContainerStyle={[styles.listContent, { paddingBottom: Math.max(insets.bottom, 16) + 8 }]}
        showsVerticalScrollIndicator={false}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void handleRefresh()} />}
        ListEmptyComponent={
          <View style={styles.emptyWrap}>
            <Text style={[styles.emptyText, { color: theme.colors.muted }]}>
              {segment === 'flows'
                ? translateMobile(language, 'emptyFlows')
                : translateMobile(language, 'emptySchedules')}
            </Text>
          </View>
        }
      />

      <FlowRunInputSheet
        visible={Boolean(runSheetFlow)}
        language={language}
        flow={runSheetFlow}
        onUploadAttachment={uploadAttachment}
        onStartFlow={startFlow}
        onStarted={(runId, fid) => {
          props.onCloseDrawer?.();
          router.push(`/flows/${encodeURIComponent(fid)}/runs/${encodeURIComponent(runId)}` as Href);
        }}
        onClose={() => setRunSheetFlow(null)}
      />

      <FlowEditorModal
        visible={showCreateFlow}
        language={language}
        mode="create"
        onLoadTemplates={listFlowTemplates}
        onSaveFlow={saveFlow}
        onSaved={(created) => props.onSelectFlow(created.id)}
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
          if (hit.kind === 'flow') {
            props.onSelectFlow(hit.id);
          } else if (hit.kind === 'schedule') {
            setSegment('schedules');
          } else if (hit.kind === 'group_chat' && (hit.groupChatId || hit.id)) {
            if (props.onSelectGroup) {
              props.onSelectGroup(hit.groupChatId ?? hit.id);
            } else {
              router.push(`/groups/${encodeURIComponent(hit.groupChatId ?? hit.id)}` as Href);
            }
          } else if (hit.botId) {
            if (props.onSelectBot) {
              props.onSelectBot(hit.botId, hit.sessionId);
            } else {
              router.push(
                (hit.sessionId
                  ? `/bots/${encodeURIComponent(hit.botId)}?sessionId=${encodeURIComponent(hit.sessionId)}`
                  : `/bots/${encodeURIComponent(hit.botId)}`) as Href,
              );
            }
          }
        }}
        onClose={() => setShowGlobalSearch(false)}
      />
    </View>
  );
});

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 6,
    paddingHorizontal: 10,
    paddingBottom: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  segmentBar: {
    flex: 1,
    flexDirection: 'row',
    padding: 3,
    borderRadius: 10,
    gap: 2,
  },
  segmentBtn: {
    flex: 1,
    paddingVertical: 5,
    paddingHorizontal: 6,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  segmentText: {
    fontSize: 12,
  },
  headerActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
    flexShrink: 0,
  },
  iconBtn: {
    width: 30,
    height: 30,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
  },
  listContent: {
    paddingHorizontal: 8,
    paddingTop: 8,
    gap: 2,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 9,
    paddingHorizontal: 8,
    borderRadius: 12,
    borderCurve: 'continuous',
  },
  activeDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    flexShrink: 0,
  },
  rowBody: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  rowTitle: {
    fontSize: 14,
  },
  rowSub: {
    fontSize: 12,
  },
  runMiniBtn: {
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  emptyWrap: {
    paddingVertical: 40,
    paddingHorizontal: 16,
    alignItems: 'center',
  },
  emptyText: {
    fontSize: 13,
    textAlign: 'center',
  },
});
