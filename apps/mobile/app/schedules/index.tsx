import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  FlatList,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type ListRenderItemInfo,
} from 'react-native';
import * as Haptics from 'expo-haptics';
import { type Href, useLocalSearchParams, useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { formatRemoteScheduleHuman } from '@tidehand/remote-protocol';
import { useTabletShell } from '../../src/components/AdaptiveTabletShell';
import { KeyboardAwareBottomSheet } from '../../src/components/KeyboardAwareBottomSheet';
import { Reicon } from '../../src/components/Reicon';
import { useAdaptiveLayout } from '../../src/components/ResponsiveLayout';
import { useRetainedModalValue } from '../../src/components/SafeModal';
import { ScheduleEditorModal } from '../../src/components/ScheduleEditorModal';
import { ScheduleRowCard } from '../../src/components/ScheduleRowCard';
import { TabletEmptyDetailStage } from '../../src/components/TabletEmptyDetailStage';
import { useRemoteActions } from '../../src/context/RemoteAppContext';
import type { MobileScheduleSummary } from '../../src/features/flows/flowStore';
import {
  buildScheduleTargetHref,
  countSchedulesByMode,
  filterMobileSchedules,
  resolveScheduleTargetMeta,
  type ScheduleModeFilter,
  type ScheduleTargetResolution,
} from '../../src/features/schedules/schedulePresentation';
import {
  canEditScheduleRule,
  canEditSchedulesOnHost,
  canToggleScheduleRule,
  canTrialScheduleRule,
  formatRemoteErrorMessage,
} from '../../src/features/security/aclPermissions';
import { createModalTransitionController } from '../../src/features/ui/modalTransition';
import { tMobile, translateMobile } from '../../src/i18n';
import { useChatStore, useFlowStore, useHostSessionStore, useRosterStore } from '../../src/stores/remoteStores';
import { useMobileTheme } from '../../src/theme/ThemeProvider';

interface ScheduleListRowData {
  rule: MobileScheduleSummary;
  target: ScheduleTargetResolution;
}

const keyExtractor = (item: ScheduleListRowData) => item.rule.id;

export default function SchedulesScreen() {
  const router = useRouter();
  const params = useLocalSearchParams<{ mode?: string; scheduleId?: string }>();
  const adaptive = useAdaptiveLayout();
  const shell = useTabletShell();
  const { theme } = useMobileTheme();

  const language = useHostSessionStore((s) => s.language);
  const effectiveAcl = useHostSessionStore((s) => s.effectiveAcl);
  const hostCapabilities = useHostSessionStore((s) => s.hostCapabilities);
  const hostConnectionState = useHostSessionStore((s) => s.connectionState);
  const activeHostName = useHostSessionStore((s) => s.activeHost?.hostName);
  const bots = useRosterStore((s) => s.bots);
  const flows = useFlowStore((s) => s.flows);
  const schedules = useFlowStore((s) => s.schedules);
  const sessionsByBot = useChatStore((s) => s.conversationsByBot);

  const {
    refreshWorkspace,
    listBotConversations,
    toggleSchedule,
    triggerScheduleNow,
    previewSchedule,
    saveSchedule,
    archiveSchedule,
    unarchiveSchedule,
    deleteSchedule,
  } = useRemoteActions();

  const [archiveTab, setArchiveTab] = useState<'active' | 'archived'>('active');
  const [modeFilter, setModeFilter] = useState<ScheduleModeFilter>(() =>
    params.mode === 'bot' || params.mode === 'flow' ? params.mode : 'all',
  );
  const [refreshing, setRefreshing] = useState(false);
  const [togglingIds, setTogglingIds] = useState<ReadonlySet<string>>(() => new Set());
  const togglingIdsRef = useRef<Set<string>>(new Set());
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [actionSchedule, setActionSchedule] = useState<MobileScheduleSummary | null>(null);
  const [retainedAction, clearRetainedAction] = useRetainedModalValue(actionSchedule);
  const [showEditor, setShowEditor] = useState(false);
  const [editingRule, setEditingRule] = useState<MobileScheduleSummary | null>(null);
  const [duplicatingRule, setDuplicatingRule] = useState<MobileScheduleSummary | null>(null);

  const actionTransitionRef = useRef(createModalTransitionController());
  useEffect(() => () => actionTransitionRef.current.cancel(), []);

  useEffect(() => {
    if (params.mode === 'bot' || params.mode === 'flow' || params.mode === 'all') {
      setModeFilter(params.mode);
    }
  }, [params.mode]);

  useEffect(() => {
    if (params.scheduleId) {
      router.replace(`/schedules/${encodeURIComponent(params.scheduleId)}` as Href);
    }
  }, [params.scheduleId, router]);

  const allowEditSchedules = canEditSchedulesOnHost(effectiveAcl, hostCapabilities);

  const safeSchedules = useMemo(() => (Array.isArray(schedules) ? schedules : []), [schedules]);
  const activeSchedules = useMemo(() => safeSchedules.filter((s) => s.archived !== true), [safeSchedules]);
  const archivedSchedules = useMemo(() => safeSchedules.filter((s) => s.archived === true), [safeSchedules]);
  const scopedSchedules = archiveTab === 'archived' ? archivedSchedules : activeSchedules;
  const activeFlows = useMemo(() => (Array.isArray(flows) ? flows.filter((f) => !f.archived) : []), [flows]);
  const activeBots = useMemo(() => (Array.isArray(bots) ? bots.filter((b) => !b.archived) : []), [bots]);

  const botsById = useMemo(() => new Map((Array.isArray(bots) ? bots : []).map((b) => [b.id, b])), [bots]);
  const flowsById = useMemo(() => new Map((Array.isArray(flows) ? flows : []).map((f) => [f.id, f])), [flows]);

  const counts = useMemo(() => countSchedulesByMode(scopedSchedules), [scopedSchedules]);
  const filteredRows = useMemo<ScheduleListRowData[]>(() => {
    const sorted = filterMobileSchedules(scopedSchedules, modeFilter);
    return sorted.map((rule) => ({
      rule,
      target: resolveScheduleTargetMeta(rule, botsById, flowsById, sessionsByBot),
    }));
  }, [botsById, flowsById, modeFilter, scopedSchedules, sessionsByBot]);

  const defaultCreateTarget = useMemo(() => {
    if (modeFilter === 'bot' && activeBots[0]) {
      return { mode: 'bot' as const, targetId: activeBots[0].id };
    }
    if (modeFilter === 'flow' && activeFlows[0]) {
      return { mode: 'flow' as const, targetId: activeFlows[0].id };
    }
    return undefined;
  }, [activeBots, activeFlows, modeFilter]);

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await refreshWorkspace();
    } finally {
      setRefreshing(false);
    }
  }, [refreshWorkspace]);

  const handleOpenSchedule = useCallback(
    (rule: MobileScheduleSummary) => {
      router.push(`/schedules/${encodeURIComponent(rule.id)}` as Href);
    },
    [router],
  );

  const handleToggle = useCallback(
    (rule: MobileScheduleSummary) => {
      if (togglingIdsRef.current.has(rule.id)) return;
      togglingIdsRef.current.add(rule.id);
      setErrorBanner(null);
      if (Platform.OS === 'ios') {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
      }
      setTogglingIds(new Set(togglingIdsRef.current));
      void (async () => {
        try {
          await toggleSchedule(rule).catch((err) => setErrorBanner(formatRemoteErrorMessage(err, language)));
        } finally {
          togglingIdsRef.current.delete(rule.id);
          setTogglingIds(new Set(togglingIdsRef.current));
        }
      })();
    },
    [language, toggleSchedule],
  );

  const handleTrial = useCallback(
    async (rule: MobileScheduleSummary) => {
      setErrorBanner(null);
      if (Platform.OS === 'ios') {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
      }
      try {
        const res = await triggerScheduleNow(rule.id, rule.version);
        const target = resolveScheduleTargetMeta(rule, botsById, flowsById, sessionsByBot);
        if (target.mode === 'flow' && target.targetId && res?.runId) {
          router.push(`/flows/${encodeURIComponent(target.targetId)}/runs/${encodeURIComponent(res.runId)}` as Href);
        } else if (target.mode === 'bot' && target.targetId) {
          const destSession = res?.sessionId ?? target.sessionId;
          router.push(
            (destSession
              ? `/bots/${encodeURIComponent(target.targetId)}?sessionId=${encodeURIComponent(destSession)}`
              : `/bots/${encodeURIComponent(target.targetId)}`) as Href,
          );
        }
      } catch (err) {
        setErrorBanner(formatRemoteErrorMessage(err, language));
      }
    },
    [botsById, flowsById, language, router, sessionsByBot, triggerScheduleNow],
  );

  const handleCreate = useCallback(() => {
    if (Platform.OS === 'ios') {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    }
    setEditingRule(null);
    setShowEditor(true);
  }, []);

  const renderItem = useCallback(
    ({ item, index }: ListRenderItemInfo<ScheduleListRowData>) => (
      <ScheduleRowCard
        rule={item.rule}
        target={item.target}
        language={language}
        variant="card"
        isFirst={index === 0}
        isLast={index === filteredRows.length - 1}
        allowToggle={canToggleScheduleRule(effectiveAcl, item.rule)}
        toggleDisabled={togglingIds.has(item.rule.id)}
        onPress={handleOpenSchedule}
        onLongPress={setActionSchedule}
        onToggle={handleToggle}
      />
    ),
    [effectiveAcl, filteredRows.length, handleOpenSchedule, handleToggle, language, togglingIds],
  );

  const retainedTarget = useMemo(
    () => (retainedAction ? resolveScheduleTargetMeta(retainedAction, botsById, flowsById, sessionsByBot) : null),
    [botsById, flowsById, retainedAction, sessionsByBot],
  );
  const retainedTargetHref = useMemo(
    () => (retainedTarget ? buildScheduleTargetHref(retainedTarget) : null),
    [retainedTarget],
  );

  const editorSessions = useMemo(() => {
    const out = [];
    for (const list of Object.values(sessionsByBot)) {
      if (Array.isArray(list)) out.push(...list);
    }
    return out;
  }, [sessionsByBot]);

  const listHeader = useMemo(
    () => (
      <View style={styles.headerBlock}>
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
                testID={`schedules.tab.${key}`}
                onPress={() => {
                  if (Platform.OS === 'ios') {
                    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
                  }
                  setArchiveTab(key);
                }}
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
                    fontSize: 13,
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
                testID={`schedules.filter.${key}`}
                onPress={() => {
                  if (Platform.OS === 'ios') {
                    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
                  }
                  setModeFilter(key);
                }}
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
                    fontSize: 13,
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

        {errorBanner ? (
          <View style={[styles.errorBanner, { backgroundColor: theme.colors.dangerBg }]}>
            <Text style={{ color: theme.colors.dangerFg, fontSize: 13, flex: 1 }}>{errorBanner}</Text>
          </View>
        ) : null}
      </View>
    ),
    [
      activeSchedules.length,
      archiveTab,
      archivedSchedules.length,
      counts.all,
      counts.bot,
      counts.flow,
      errorBanner,
      language,
      modeFilter,
      theme.colors.accent,
      theme.colors.dangerBg,
      theme.colors.dangerFg,
      theme.colors.muted,
      theme.colors.quiet,
      theme.colors.selected,
    ],
  );

  const listEmpty = useMemo(() => {
    const emptyText =
      archiveTab === 'archived'
        ? tMobile(language, 'mobile.flows.scheduleNoArchived')
        : modeFilter === 'bot'
          ? tMobile(language, 'mobile.flows.scheduleEmptyBot')
          : modeFilter === 'flow'
            ? tMobile(language, 'mobile.flows.scheduleEmptyFlow')
            : translateMobile(language, 'emptySchedules');
    const createCtaLabel =
      modeFilter === 'bot'
        ? tMobile(language, 'mobile.flows.scheduleNewBot')
        : modeFilter === 'flow'
          ? tMobile(language, 'mobile.flows.scheduleNewFlow')
          : tMobile(language, 'mobile.flows.newSchedule');
    return (
      <View style={styles.emptyWrap}>
        <Reicon name="clock" color={theme.colors.muted} size={28} boxSize={40} />
        <Text style={{ color: theme.colors.muted, fontSize: theme.typography.base, textAlign: 'center' }}>
          {emptyText}
        </Text>
        {archiveTab !== 'archived' && allowEditSchedules && (activeBots.length > 0 || activeFlows.length > 0) ? (
          <Pressable
            onPress={handleCreate}
            testID="schedules.emptyCreateButton"
            style={[styles.emptyCta, { backgroundColor: theme.colors.action }]}
          >
            <Text style={{ color: theme.colors.onAction, fontSize: 13.5, fontWeight: '600' }}>{createCtaLabel}</Text>
          </Pressable>
        ) : null}
      </View>
    );
  }, [
    activeBots.length,
    activeFlows.length,
    allowEditSchedules,
    archiveTab,
    handleCreate,
    language,
    modeFilter,
    theme.colors.action,
    theme.colors.muted,
    theme.colors.onAction,
    theme.typography.base,
  ]);

  return (
    <SafeAreaView
      style={[styles.screen, { backgroundColor: theme.colors.background }]}
      edges={['top']}
      testID="schedules.screen"
    >
      {shell.showSplitEmptyStage ? (
        <TabletEmptyDetailStage
          domain="schedules"
          language={language}
          hostLabel={activeHostName}
          isOnline={hostConnectionState.kind === 'online'}
          connectionState={hostConnectionState}
          showSidebarToggle={!shell.geometry.showDockedMaster}
          onToggleSidebar={shell.toggleSidebar}
          canCreate={
            allowEditSchedules && safeSchedules.length === 0 && (activeBots.length > 0 || activeFlows.length > 0)
          }
          onManualCreate={handleCreate}
        />
      ) : (
        <>
          <View
            style={[
              styles.topBar,
              {
                paddingHorizontal: adaptive.horizontalPadding,
                maxWidth: adaptive.isWide ? adaptive.maxContentWidth : undefined,
              },
            ]}
          >
            <View style={styles.topBarLeft}>
              {!shell.geometry.showRail ? (
                <Pressable
                  onPress={() => {
                    if (router.canGoBack()) {
                      router.back();
                    } else {
                      router.replace('/(tabs)/bots' as Href);
                    }
                  }}
                  hitSlop={8}
                  accessibilityRole="button"
                  accessibilityLabel={tMobile(language, 'common.action.back')}
                  testID="schedules.backButton"
                  style={({ pressed }) => [
                    styles.iconBtn,
                    {
                      backgroundColor: pressed ? theme.colors.selected : theme.colors.surface,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  <Reicon name="back" color={theme.colors.text} size={17} boxSize={20} />
                </Pressable>
              ) : shell.geometry.canUseOverlayDrawer ? (
                <Pressable
                  onPress={shell.toggleSidebar}
                  hitSlop={8}
                  accessibilityRole="button"
                  accessibilityLabel={tMobile(language, 'mobile.base.tabletToggleSidebar')}
                  style={({ pressed }) => [
                    styles.iconBtn,
                    {
                      backgroundColor: pressed ? theme.colors.selected : theme.colors.surface,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  <Reicon name="sidebar" color={theme.colors.text} size={17} boxSize={20} />
                </Pressable>
              ) : null}
              <Text style={[styles.title, { color: theme.colors.text }]} numberOfLines={1}>
                {tMobile(language, 'mobile.flows.schedulesTitle')}
              </Text>
            </View>

            {allowEditSchedules ? (
              <Pressable
                onPress={handleCreate}
                hitSlop={6}
                accessibilityRole="button"
                accessibilityLabel={tMobile(language, 'mobile.flows.newSchedule')}
                testID="schedules.headerCreateButton"
                style={({ pressed }) => [
                  styles.iconBtn,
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

          <FlatList
            data={filteredRows}
            keyExtractor={keyExtractor}
            renderItem={renderItem}
            ListHeaderComponent={listHeader}
            ListEmptyComponent={listEmpty}
            contentContainerStyle={{
              paddingHorizontal: adaptive.horizontalPadding,
              paddingTop: 4,
              paddingBottom: 40,
              width: '100%',
              maxWidth: adaptive.isWide ? adaptive.maxContentWidth : undefined,
              alignSelf: 'center',
            }}
            refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void handleRefresh()} />}
          />
        </>
      )}

      {/* Long-press quick action sheet */}
      <KeyboardAwareBottomSheet
        visible={Boolean(actionSchedule)}
        onClose={() => setActionSchedule(null)}
        onDismiss={() => {
          clearRetainedAction();
          actionTransitionRef.current.notifyDismissed();
        }}
        maxHeightRatio={0.65}
      >
        {retainedAction && retainedTarget ? (
          <ScrollView style={{ flexShrink: 1 }} nestedScrollEnabled>
            <View style={[styles.sheetHead, { borderBottomColor: theme.colors.border }]}>
              <View style={{ flex: 1, gap: 2 }}>
                <Text style={{ color: theme.colors.text, fontSize: 15.5, fontWeight: '700' }} numberOfLines={1}>
                  {retainedAction.name}
                </Text>
                <Text style={{ color: theme.colors.muted, fontSize: 12 }} numberOfLines={1}>
                  {`${tMobile(language, retainedTarget.mode === 'bot' ? 'mobile.flows.scheduleFilterBot' : 'mobile.flows.scheduleFilterFlow')} · ${retainedTarget.targetName} · ${formatRemoteScheduleHuman(retainedAction, language)}`}
                </Text>
              </View>
              <Pressable onPress={() => setActionSchedule(null)} hitSlop={8}>
                <Reicon name="x" color={theme.colors.muted} size={17} />
              </Pressable>
            </View>

            {canTrialScheduleRule(effectiveAcl, retainedAction) && !retainedTarget.missing ? (
              <Pressable
                onPress={() => {
                  const rule = retainedAction;
                  setActionSchedule(null);
                  void handleTrial(rule);
                }}
                style={styles.sheetRow}
              >
                <Text style={{ color: theme.colors.accent, fontSize: 15, fontWeight: '600' }}>
                  {translateMobile(language, 'scheduleTrialNow')}
                </Text>
                <Reicon name="play" color={theme.colors.accent} size={15} boxSize={18} />
              </Pressable>
            ) : null}

            {retainedTargetHref ? (
              <Pressable
                onPress={() => {
                  const dest = retainedTargetHref;
                  setActionSchedule(null);
                  router.push(dest as Href);
                }}
                style={[
                  styles.sheetRow,
                  { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border },
                ]}
              >
                <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>
                  {tMobile(
                    language,
                    retainedTarget.mode === 'bot' ? 'mobile.flows.scheduleOpenBot' : 'mobile.flows.scheduleOpenFlow',
                  )}
                </Text>
                <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
              </Pressable>
            ) : null}

            {canEditScheduleRule(effectiveAcl, retainedAction, hostCapabilities) &&
            hostCapabilities.has('schedule-archive-v1') ? (
              <Pressable
                onPress={() => {
                  const rule = retainedAction;
                  setActionSchedule(null);
                  void (
                    rule.archived
                      ? unarchiveSchedule(rule.id, rule.version, false)
                      : archiveSchedule(rule.id, rule.version)
                  ).catch((err) => setErrorBanner(formatRemoteErrorMessage(err, language)));
                }}
                style={[
                  styles.sheetRow,
                  { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border },
                ]}
              >
                <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>
                  {tMobile(
                    language,
                    retainedAction.archived ? 'mobile.flows.scheduleUnarchive' : 'mobile.flows.scheduleArchive',
                  )}
                </Text>
                <Reicon name="archive" color={theme.colors.muted} size={15} boxSize={18} />
              </Pressable>
            ) : null}

            {canEditScheduleRule(effectiveAcl, retainedAction, hostCapabilities) ? (
              <Pressable
                onPress={() => {
                  const rule = retainedAction;
                  setActionSchedule(null);
                  setEditingRule(null);
                  setDuplicatingRule(rule);
                  actionTransitionRef.current.scheduleAfterDismiss(() => setShowEditor(true));
                }}
                style={[
                  styles.sheetRow,
                  { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border },
                ]}
              >
                <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>
                  {tMobile(language, 'mobile.flows.scheduleDuplicate')}
                </Text>
                <Reicon name="copy" color={theme.colors.muted} size={15} boxSize={18} />
              </Pressable>
            ) : null}

            {canEditScheduleRule(effectiveAcl, retainedAction, hostCapabilities) ? (
              <Pressable
                onPress={() => {
                  const rule = retainedAction;
                  setActionSchedule(null);
                  setDuplicatingRule(null);
                  setEditingRule(rule);
                  actionTransitionRef.current.scheduleAfterDismiss(() => setShowEditor(true));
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

            {canEditScheduleRule(effectiveAcl, retainedAction, hostCapabilities) ? (
              <Pressable
                onPress={() => {
                  const rule = retainedAction;
                  setActionSchedule(null);
                  actionTransitionRef.current.scheduleAfterDismiss(() => {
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
                  });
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
          </ScrollView>
        ) : null}
      </KeyboardAwareBottomSheet>

      <ScheduleEditorModal
        visible={showEditor}
        language={language}
        rule={editingRule}
        duplicateFrom={duplicatingRule}
        bots={activeBots}
        flows={activeFlows}
        sessions={editorSessions}
        onLoadBotSessions={listBotConversations}
        defaultTarget={editingRule || duplicatingRule ? undefined : defaultCreateTarget}
        onPreview={previewSchedule}
        onSave={saveSchedule}
        onDelete={deleteSchedule}
        onClose={() => {
          setShowEditor(false);
          setEditingRule(null);
          setDuplicatingRule(null);
        }}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  topBar: {
    width: '100%',
    alignSelf: 'center',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    paddingTop: 10,
    paddingBottom: 10,
  },
  topBarLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    flex: 1,
    minWidth: 0,
  },
  title: {
    fontSize: 26,
    fontWeight: '700',
    letterSpacing: -0.5,
    flexShrink: 1,
  },
  iconBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerBlock: {
    gap: 12,
    marginBottom: 14,
  },
  filterRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  filterPill: {
    paddingHorizontal: 13,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  errorBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 12,
    borderRadius: 14,
  },
  emptyWrap: {
    alignItems: 'center',
    gap: 12,
    paddingVertical: 64,
    paddingHorizontal: 24,
  },
  emptyCta: {
    marginTop: 4,
    paddingHorizontal: 18,
    paddingVertical: 10,
    borderRadius: 999,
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
