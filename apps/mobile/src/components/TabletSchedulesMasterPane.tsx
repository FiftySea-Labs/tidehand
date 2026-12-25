import React, { useCallback, useMemo, useRef, useState } from 'react';
import {
  Alert,
  FlatList,
  Platform,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  View,
  type ListRenderItemInfo,
} from 'react-native';
import * as Haptics from 'expo-haptics';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useShallow } from 'zustand/react/shallow';
import { useRemoteActions } from '../context/RemoteAppContext';
import type { MobileScheduleSummary } from '../features/flows/flowStore';
import {
  countSchedulesByMode,
  filterMobileSchedules,
  resolveScheduleTargetMeta,
  type ScheduleModeFilter,
  type ScheduleTargetResolution,
} from '../features/schedules/schedulePresentation';
import {
  canEditSchedulesOnHost,
  canGlobalSearchOnHost,
  canToggleScheduleRule,
  formatRemoteErrorMessage,
} from '../features/security/aclPermissions';
import { tMobile, translateMobile } from '../i18n';
import { useChatStore, useFlowStore, useHostSessionStore, useRosterStore } from '../stores/remoteStores';
import { useMobileTheme } from '../theme/ThemeProvider';
import { Reicon } from './Reicon';
import { ScheduleRowCard } from './ScheduleRowCard';

interface ScheduleMasterRow {
  rule: MobileScheduleSummary;
  target: ScheduleTargetResolution;
}

const rowKeyExtractor = (row: ScheduleMasterRow) => row.rule.id;

/**
 * Dedicated Schedules Master sidebar for the tablet Master column and `medium`
 * slide-over drawer. Mirrors `TabletBotsMasterPane` / `TabletFlowsMasterPane`
 * top-bar actions (`[Search] [+]`) and keeps all modals hosted in `TabletShellModals`.
 */
export const TabletSchedulesMasterPane = React.memo(function TabletSchedulesMasterPane(props: {
  activeScheduleId: string | null;
  onSelectSchedule: (scheduleId: string) => void;
  onOpenSearch: () => void;
  onOpenCreateSchedule: (defaultMode?: 'bot' | 'flow') => void;
  onCloseDrawer?: () => void;
}) {
  const { activeScheduleId, onSelectSchedule, onOpenSearch, onOpenCreateSchedule, onCloseDrawer } = props;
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
  const sessionsByBot = useChatStore((s) => s.conversationsByBot);
  const { refreshWorkspace, toggleSchedule } = useRemoteActions();

  const [archiveTab, setArchiveTab] = useState<'active' | 'archived'>('active');
  const [modeFilter, setModeFilter] = useState<ScheduleModeFilter>('all');
  const [refreshing, setRefreshing] = useState(false);
  const [togglingIds, setTogglingIds] = useState<ReadonlySet<string>>(() => new Set());
  const togglingIdsRef = useRef<Set<string>>(new Set());

  const allowEditSchedules = canEditSchedulesOnHost(effectiveAcl, hostCapabilities);
  const allowGlobalSearch = canGlobalSearchOnHost(hostCapabilities);

  const safeSchedules = useMemo(() => (Array.isArray(schedules) ? schedules : []), [schedules]);
  const activeSchedules = useMemo(() => safeSchedules.filter((s) => s.archived !== true), [safeSchedules]);
  const archivedSchedules = useMemo(() => safeSchedules.filter((s) => s.archived === true), [safeSchedules]);
  const scopedSchedules = archiveTab === 'archived' ? archivedSchedules : activeSchedules;
  const botsById = useMemo(() => new Map((Array.isArray(bots) ? bots : []).map((b) => [b.id, b])), [bots]);
  const flowsById = useMemo(() => new Map((Array.isArray(flows) ? flows : []).map((f) => [f.id, f])), [flows]);

  const counts = useMemo(() => countSchedulesByMode(scopedSchedules), [scopedSchedules]);
  const rows = useMemo<ScheduleMasterRow[]>(() => {
    return filterMobileSchedules(scopedSchedules, modeFilter).map((rule) => ({
      rule,
      target: resolveScheduleTargetMeta(rule, botsById, flowsById, sessionsByBot),
    }));
  }, [botsById, flowsById, modeFilter, scopedSchedules, sessionsByBot]);

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await refreshWorkspace();
    } finally {
      setRefreshing(false);
    }
  }, [refreshWorkspace]);

  const handleSelect = useCallback(
    (rule: MobileScheduleSummary) => {
      if (Platform.OS === 'ios') {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
      }
      onSelectSchedule(rule.id);
    },
    [onSelectSchedule],
  );

  const handleToggle = useCallback(
    (rule: MobileScheduleSummary) => {
      if (togglingIdsRef.current.has(rule.id)) return;
      togglingIdsRef.current.add(rule.id);
      setTogglingIds(new Set(togglingIdsRef.current));
      void (async () => {
        try {
          await toggleSchedule(rule).catch((err) => {
            Alert.alert(tMobile(language, 'mobile.flows.schedulesTitle'), formatRemoteErrorMessage(err, language));
          });
        } finally {
          togglingIdsRef.current.delete(rule.id);
          setTogglingIds(new Set(togglingIdsRef.current));
        }
      })();
    },
    [language, toggleSchedule],
  );

  const renderRow = useCallback(
    ({ item }: ListRenderItemInfo<ScheduleMasterRow>) => (
      <ScheduleRowCard
        rule={item.rule}
        target={item.target}
        language={language}
        variant="sidebar"
        selected={activeScheduleId === item.rule.id}
        allowToggle={canToggleScheduleRule(effectiveAcl, item.rule)}
        toggleDisabled={togglingIds.has(item.rule.id)}
        onPress={handleSelect}
        onToggle={handleToggle}
      />
    ),
    [activeScheduleId, effectiveAcl, handleSelect, handleToggle, language, togglingIds],
  );

  const emptyMessage =
    archiveTab === 'archived'
      ? tMobile(language, 'mobile.flows.scheduleNoArchived')
      : modeFilter === 'bot'
        ? tMobile(language, 'mobile.flows.scheduleEmptyBot')
        : modeFilter === 'flow'
          ? tMobile(language, 'mobile.flows.scheduleEmptyFlow')
          : translateMobile(language, 'emptySchedules');

  return (
    <View
      testID="tablet.schedulesMasterPane"
      style={[
        styles.container,
        {
          backgroundColor: theme.colors.surface,
          paddingTop: Math.max(insets.top, 12) + 4,
        },
      ]}
    >
      <View style={[styles.header, { borderBottomColor: theme.colors.border }]}>
        <Text style={[styles.headerTitle, { color: theme.colors.text }]} numberOfLines={1}>
          {tMobile(language, 'mobile.flows.schedulesTitle')}
        </Text>

        <View style={styles.headerActions}>
          {allowGlobalSearch ? (
            <Pressable
              onPress={onOpenSearch}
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
          {allowEditSchedules ? (
            <Pressable
              onPress={() => onOpenCreateSchedule(modeFilter === 'all' ? undefined : modeFilter)}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel={tMobile(language, 'mobile.flows.newSchedule')}
              style={({ pressed }) => [
                styles.iconBtn,
                { backgroundColor: pressed ? theme.colors.selected : 'transparent' },
              ]}
            >
              <Reicon name="plus" color={theme.colors.textSecondary} size={18} />
            </Pressable>
          ) : null}
          {onCloseDrawer ? (
            <Pressable
              onPress={onCloseDrawer}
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

      <View style={styles.filterRow}>
        {(
          [
            ['active', tMobile(language, 'mobile.flows.scheduleTabActive'), activeSchedules.length],
            ['archived', tMobile(language, 'mobile.flows.scheduleTabArchived'), archivedSchedules.length],
          ] as const
        ).map(([key, label, count]) => {
          const active = archiveTab === key;
          return (
            <Pressable
              key={key}
              testID={`tabletSchedules.tab.${key}`}
              onPress={() => setArchiveTab(key)}
              style={[
                styles.filterPill,
                {
                  backgroundColor: active ? theme.colors.selected : theme.colors.quiet,
                  borderColor: active ? theme.colors.accent : 'transparent',
                },
              ]}
            >
              <Text
                style={{
                  color: active ? theme.colors.accent : theme.colors.muted,
                  fontSize: 12,
                  fontWeight: active ? '600' : '500',
                  fontVariant: ['tabular-nums'],
                }}
              >
                {`${label} ${count}`}
              </Text>
            </Pressable>
          );
        })}
      </View>

      <View style={styles.filterRow}>
        {(
          [
            ['all', tMobile(language, 'mobile.flows.scheduleFilterAll'), counts.all],
            ['bot', tMobile(language, 'mobile.flows.scheduleFilterBot'), counts.bot],
            ['flow', tMobile(language, 'mobile.flows.scheduleFilterFlow'), counts.flow],
          ] as const
        ).map(([key, label, count]) => {
          const active = modeFilter === key;
          return (
            <Pressable
              key={key}
              testID={`tabletSchedules.filter.${key}`}
              onPress={() => setModeFilter(key)}
              style={[
                styles.filterPill,
                {
                  backgroundColor: active ? theme.colors.selected : theme.colors.quiet,
                  borderColor: active ? theme.colors.accent : 'transparent',
                },
              ]}
            >
              <Text
                style={{
                  color: active ? theme.colors.accent : theme.colors.muted,
                  fontSize: 12,
                  fontWeight: active ? '600' : '500',
                  fontVariant: ['tabular-nums'],
                }}
                numberOfLines={1}
              >
                {`${label} ${count}`}
              </Text>
            </Pressable>
          );
        })}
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
            <Text style={[styles.emptyText, { color: theme.colors.muted }]}>{emptyMessage}</Text>
          </View>
        }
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
    paddingHorizontal: 12,
    paddingBottom: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerTitle: {
    fontSize: 16,
    fontWeight: '700',
    flex: 1,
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
  filterRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    paddingHorizontal: 10,
    paddingTop: 10,
    paddingBottom: 6,
  },
  filterPill: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  listContent: {
    paddingHorizontal: 8,
    paddingTop: 4,
    gap: 2,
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
