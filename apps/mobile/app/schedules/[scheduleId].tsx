import { useCallback, useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { type Href, useLocalSearchParams, useNavigationContainerRef, useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useSplitDetailRoot, useTabletShell } from '../../src/components/AdaptiveTabletShell';
import { Reicon } from '../../src/components/Reicon';
import { useAdaptiveLayout } from '../../src/components/ResponsiveLayout';
import { ScheduleDetailView } from '../../src/components/ScheduleDetailView';
import { ScheduleEditorModal } from '../../src/components/ScheduleEditorModal';
import { useRemoteActions } from '../../src/context/RemoteAppContext';
import type { MobileScheduleSummary } from '../../src/features/flows/flowStore';
import { readRootStackDepth } from '../../src/features/navigation/tabletShell';
import { resolveScheduleTargetMeta } from '../../src/features/schedules/schedulePresentation';
import {
  canEditScheduleRule,
  canToggleScheduleRule,
  canTrialScheduleRule,
} from '../../src/features/security/aclPermissions';
import { tMobile } from '../../src/i18n';
import { useChatStore, useFlowStore, useHostSessionStore, useRosterStore } from '../../src/stores/remoteStores';
import { useMobileTheme } from '../../src/theme/ThemeProvider';

export default function ScheduleDetailScreen() {
  const { isCrossDomainPush } = useSplitDetailRoot();
  const router = useRouter();
  const navContainerRef = useNavigationContainerRef();
  const { scheduleId } = useLocalSearchParams<{ scheduleId: string }>();
  const adaptive = useAdaptiveLayout();
  const shell = useTabletShell();
  const { theme } = useMobileTheme();

  const language = useHostSessionStore((s) => s.language);
  const isOnline = useHostSessionStore((s) => s.connectionState.kind === 'online');
  const effectiveAcl = useHostSessionStore((s) => s.effectiveAcl);
  const hostCapabilities = useHostSessionStore((s) => s.hostCapabilities);
  const bots = useRosterStore((s) => s.bots);
  const flows = useFlowStore((s) => s.flows);
  const schedules = useFlowStore((s) => s.schedules);
  const sessionsByBot = useChatStore((s) => s.conversationsByBot);

  const {
    refreshWorkspace,
    listBotConversations,
    toggleSchedule,
    triggerScheduleNow,
    listScheduleOccurrences,
    previewSchedule,
    saveSchedule,
    archiveSchedule,
    unarchiveSchedule,
    deleteSchedule,
  } = useRemoteActions();

  const [editingRule, setEditingRule] = useState<MobileScheduleSummary | null>(null);
  const [duplicatingRule, setDuplicatingRule] = useState<MobileScheduleSummary | null>(null);

  const rule = useMemo(
    () => (Array.isArray(schedules) ? schedules.find((item) => item.id === scheduleId) : undefined),
    [scheduleId, schedules],
  );
  const botsById = useMemo(() => new Map((Array.isArray(bots) ? bots : []).map((b) => [b.id, b])), [bots]);
  const flowsById = useMemo(() => new Map((Array.isArray(flows) ? flows : []).map((f) => [f.id, f])), [flows]);
  const target = useMemo(
    () => (rule ? resolveScheduleTargetMeta(rule, botsById, flowsById, sessionsByBot) : null),
    [botsById, flowsById, rule, sessionsByBot],
  );

  const activeFlows = useMemo(() => (Array.isArray(flows) ? flows.filter((f) => !f.archived) : []), [flows]);
  const activeBots = useMemo(() => (Array.isArray(bots) ? bots.filter((b) => !b.archived) : []), [bots]);
  const editorSessions = useMemo(() => {
    const out = [];
    for (const list of Object.values(sessionsByBot)) {
      if (Array.isArray(list)) out.push(...list);
    }
    return out;
  }, [sessionsByBot]);

  const exitAfterDelete = useCallback(() => {
    const rootStackDepth = readRootStackDepth(navContainerRef.getRootState());
    if (shell.geometry.showDockedMaster) {
      if (typeof rootStackDepth === 'number' && rootStackDepth >= 3 && router.canDismiss()) {
        router.dismiss(1);
      }
      router.replace('/schedules' as Href);
      return;
    }
    if (router.canGoBack()) {
      router.back();
    } else {
      router.replace('/schedules' as Href);
    }
  }, [navContainerRef, router, shell.geometry.showDockedMaster]);

  const handleDelete = useCallback(
    async (item: MobileScheduleSummary) => {
      await deleteSchedule(item.id, item.version);
      exitAfterDelete();
    },
    [deleteSchedule, exitAfterDelete],
  );

  const showSidebarToggle =
    !isCrossDomainPush &&
    (shell.geometry.canUseOverlayDrawer || (shell.geometry.canDockMaster && !shell.geometry.showDockedMaster));
  const showBackButton = !shell.geometry.showRail || isCrossDomainPush;

  return (
    <SafeAreaView
      style={[styles.screen, { backgroundColor: theme.colors.background }]}
      edges={['top']}
      testID="scheduleDetail.screen"
    >
      <View
        style={[
          styles.topBar,
          {
            paddingHorizontal: adaptive.horizontalPadding,
            maxWidth: adaptive.isWide ? adaptive.maxContentWidth : undefined,
          },
        ]}
      >
        {showBackButton ? (
          <Pressable
            onPress={() => {
              if (router.canGoBack()) {
                router.back();
              } else {
                router.replace('/schedules' as Href);
              }
            }}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel={tMobile(language, 'common.action.back')}
            testID="scheduleDetail.backButton"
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
        ) : showSidebarToggle ? (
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

        <Text style={[styles.barTitle, { color: theme.colors.muted }]} numberOfLines={1}>
          {tMobile(language, 'mobile.flows.schedulesTitle')}
        </Text>
      </View>

      <View
        style={[
          styles.stageWrap,
          {
            maxWidth: adaptive.isWide ? adaptive.maxContentWidth : undefined,
          },
        ]}
      >
        {rule && target ? (
          <ScheduleDetailView
            rule={rule}
            target={target}
            language={language}
            allowToggle={canToggleScheduleRule(effectiveAcl, rule)}
            allowTrial={canTrialScheduleRule(effectiveAcl, rule)}
            allowEdit={canEditScheduleRule(effectiveAcl, rule, hostCapabilities)}
            onLoadOccurrences={listScheduleOccurrences}
            onLoadBotSessions={listBotConversations}
            isOnline={isOnline}
            onToggle={toggleSchedule}
            onTrialRun={(item) => triggerScheduleNow(item.id, item.version)}
            onEdit={(item) => {
              setDuplicatingRule(null);
              setEditingRule(item);
            }}
            onArchive={
              hostCapabilities.has('schedule-archive-v1') ? (item) => archiveSchedule(item.id, item.version) : undefined
            }
            onUnarchive={
              hostCapabilities.has('schedule-archive-v1')
                ? (item) => unarchiveSchedule(item.id, item.version, false)
                : undefined
            }
            onDuplicate={(item) => {
              setEditingRule(null);
              setDuplicatingRule(item);
            }}
            onDelete={handleDelete}
            onRefreshWorkspace={refreshWorkspace}
          />
        ) : (
          <View style={styles.emptyWrap}>
            <Reicon name="clock" color={theme.colors.muted} size={28} boxSize={40} />
            <Text style={{ color: theme.colors.muted, fontSize: 14, textAlign: 'center' }}>
              {tMobile(language, 'mobile.flows.scheduleNotFound')}
            </Text>
          </View>
        )}
      </View>

      <ScheduleEditorModal
        visible={Boolean(editingRule || duplicatingRule)}
        language={language}
        rule={editingRule}
        duplicateFrom={duplicatingRule}
        bots={activeBots}
        flows={activeFlows}
        sessions={editorSessions}
        onLoadBotSessions={listBotConversations}
        onPreview={previewSchedule}
        onSave={saveSchedule}
        onDelete={async (id, expectedVersion) => {
          await deleteSchedule(id, expectedVersion);
          setEditingRule(null);
          setDuplicatingRule(null);
          exitAfterDelete();
        }}
        onClose={() => {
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
    gap: 10,
    paddingTop: 10,
    paddingBottom: 8,
  },
  iconBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  barTitle: {
    fontSize: 14,
    fontWeight: '600',
    flex: 1,
  },
  stageWrap: {
    flex: 1,
    width: '100%',
    alignSelf: 'center',
  },
  emptyWrap: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 12,
    paddingHorizontal: 32,
  },
});
