import { useAvatarList } from '../../src/components/avatar/AvatarVisibility';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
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
import { type Href, useRouter } from 'expo-router';
import { useIsFocused } from '@react-navigation/native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useTabletShell } from '../../src/components/AdaptiveTabletShell';
import { BotEditorModal } from '../../src/components/BotEditorModal';
import { FLOATING_TAB_BAR_CLEARANCE } from '../../src/components/FloatingGlassTabBar';
import { GlobalSearchModal } from '../../src/components/GlobalSearchModal';
import { GroupCreateModal } from '../../src/components/GroupChatModals';
import { MobileGroupFilterBar } from '../../src/components/MobileGroupFilterBar';
import { formatMobileHostDisplayName, MobileRootTabHeader } from '../../src/components/MobileRootTabHeader';
import { PhoneArchivedEntityRow, PhoneBotRosterRow, PhoneGroupRosterRow } from '../../src/components/MobileRosterRows';
import { MobileWorkspaceToolsMenu } from '../../src/components/MobileWorkspaceToolsMenu';
import { Reicon } from '../../src/components/Reicon';
import { useAdaptiveLayout } from '../../src/components/ResponsiveLayout';
import {
  ManageGroupsAndSortModal,
  RosterCreateActionSheet,
  RosterRowActionSheet,
} from '../../src/components/RosterManagementModals';
import { StatusPill } from '../../src/components/StatusPill';
import { TabletEmptyDetailStage } from '../../src/components/TabletEmptyDetailStage';
import { UpdateReadyBanner } from '../../src/components/UpdateReadyBanner';
import type { MobilePinnedDockItem } from '../../src/features/groups/mobileListRedesignHelpers';
import type { MobileRosterEntry } from '../../src/features/groups/rosterLayout';
import { hasActiveModalKeyScope } from '../../src/features/keyboard/keyCommands';
import { useKeyCommand } from '../../src/features/keyboard/useKeyCommand';
import { MobileGuidedCreateSheet } from '../../src/features/onboarding/MobileGuidedCreateSheet';
import {
  PhoneRosterEmptyState,
  RosterModelReadinessStrip,
  RosterSectionChromeRow,
} from '../../src/features/roster/RosterSharedComponents';
import { resolveGlobalSearchNavigationHref, type BotsRosterFlatRow } from '../../src/features/roster/rosterHelpers';
import { useBotsRosterModel } from '../../src/features/roster/useBotsRosterModel';
import { getAclRoleLabel } from '../../src/features/security/aclPermissions';
import { createModalTransitionController } from '../../src/features/ui/modalTransition';
import { tMobile, translateMobile } from '../../src/i18n';
import { useMobileTheme } from '../../src/theme/ThemeProvider';

const flatRowKeyExtractor = (row: BotsRosterFlatRow) => row.key;

export default function BotsTab() {
  const router = useRouter();
  const isFocused = useIsFocused();
  const adaptive = useAdaptiveLayout();
  const shell = useTabletShell();
  const { theme } = useMobileTheme();

  const model = useBotsRosterModel({
    includeArchivedSection: true,
    isFocused,
    pollModelReadiness: true,
  });

  const {
    actions,
    language,
    connectionState,
    hydrationState,
    activeHost,
    effectiveAcl,
    bots,
    botGroups,
    sidebarPrefs,
    isOnline,
    ownerAccess,
    allowCreateBot,
    allowGlobalSearch,
    allowLibrary,
    showPlusAction,
    pinSet,
    roster,
    pinnedRosterItems,
    filterPillGroups,
    effectiveGroupFilter,
    setActiveGroupFilter,
    entryByKey,
    flatRows,
    refreshing,
    handleRefresh,
    toggleGroupCollapsed,
    modelReadiness,
    setModelReadiness,
    toggleArchivedSection,
    handleRestoreArchivedBot,
    handleRestoreArchivedGroup,
    confirmDeleteArchivedBot,
    confirmDeleteArchivedGroup,
    resolvePreferredSessionId,
  } = model;

  const [actionEntry, setActionEntry] = useState<MobileRosterEntry | null>(null);
  const [showCreateSheet, setShowCreateSheet] = useState(false);
  const [showGuidedCreate, setShowGuidedCreate] = useState(false);
  const [showManageGroups, setShowManageGroups] = useState(false);
  const [showCreateGroupChat, setShowCreateGroupChat] = useState(false);
  const [showCreateBot, setShowCreateBot] = useState(false);
  const [showGlobalSearch, setShowGlobalSearch] = useState(false);
  const [showWorkspaceTools, setShowWorkspaceTools] = useState(false);

  const createMenuTransitionRef = useRef(createModalTransitionController());
  useEffect(() => {
    const controller = createMenuTransitionRef.current;
    return () => {
      controller.cancel();
    };
  }, []);

  useKeyCommand(
    'search',
    () => {
      if (hasActiveModalKeyScope()) return false;
      setShowGlobalSearch(true);
      return true;
    },
    isFocused && allowGlobalSearch && !showGlobalSearch,
  );

  const openEntryActions = useCallback((entry: MobileRosterEntry) => {
    if (Platform.OS === 'ios') {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {
        // Best-effort haptics
      });
    }
    setActionEntry(entry);
  }, []);

  const handlePressBot = useCallback(
    (botId: string, sessionId?: string) => {
      if (Platform.OS === 'ios') {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {
          // Best-effort haptics
        });
      }
      const targetSessionId = resolvePreferredSessionId('bot', botId, sessionId);
      if (targetSessionId) {
        router.push(`/bots/${encodeURIComponent(botId)}?sessionId=${encodeURIComponent(targetSessionId)}` as Href);
        return;
      }
      router.push(`/bots/${encodeURIComponent(botId)}`);
    },
    [resolvePreferredSessionId, router],
  );

  const handlePressGroup = useCallback(
    (groupId: string, sessionId?: string) => {
      if (Platform.OS === 'ios') {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {
          // Best-effort haptics
        });
      }
      const targetSessionId = resolvePreferredSessionId('group', groupId, sessionId);
      if (targetSessionId) {
        router.push(`/groups/${encodeURIComponent(groupId)}?sessionId=${encodeURIComponent(targetSessionId)}` as Href);
        return;
      }
      router.push(`/groups/${encodeURIComponent(groupId)}` as Href);
    },
    [resolvePreferredSessionId, router],
  );

  const handlePressPinnedItem = useCallback(
    (item: MobilePinnedDockItem) => {
      if (item.kind === 'group') handlePressGroup(item.id);
      else if (item.kind === 'bot') handlePressBot(item.id);
    },
    [handlePressBot, handlePressGroup],
  );

  const handleLongPressPinnedItem = useCallback(
    (item: MobilePinnedDockItem) => {
      const entry = entryByKey.get(`${item.kind}:${item.id}`);
      if (entry) openEntryActions(entry);
    },
    [entryByKey, openEntryActions],
  );

  const renderItem = useCallback(
    ({ item }: ListRenderItemInfo<BotsRosterFlatRow>) => {
      switch (item.kind) {
        case 'attentionHeader':
        case 'sectionLabel':
        case 'pinnedDock':
        case 'groupHeader':
          return (
            <RosterSectionChromeRow
              item={item}
              variant="phone-bots"
              language={language}
              theme={theme}
              pinnedDockTestIDPrefix="bots.pinnedDock"
              onPressPinnedItem={handlePressPinnedItem}
              onLongPressPinnedItem={handleLongPressPinnedItem}
              onToggleGroupCollapsed={toggleGroupCollapsed}
              onManageGroups={() => setShowManageGroups(true)}
            />
          );
        case 'bot':
          return (
            <PhoneBotRosterRow
              entry={item.entry}
              isFirst={item.isFirst}
              isLast={item.isLast}
              avatarState={item.avatarState}
              attention={item.attention}
              subtitle={item.subtitle}
              timeLabel={item.timeLabel}
              unreadCount={item.unreadCount}
              pinnedMark={item.pinnedMark}
              readOnly={item.readOnly}
              language={language}
              theme={theme}
              onPressBot={handlePressBot}
              onLongPressEntry={openEntryActions}
            />
          );
        case 'groupChat':
          return (
            <PhoneGroupRosterRow
              entry={item.entry}
              isFirst={item.isFirst}
              isLast={item.isLast}
              members={item.members}
              avatarState={item.avatarState}
              attention={item.attention}
              subtitle={item.subtitle}
              timeLabel={item.timeLabel}
              unreadCount={item.unreadCount}
              pinnedMark={item.pinnedMark}
              readOnly={item.readOnly}
              language={language}
              theme={theme}
              onPressGroup={handlePressGroup}
              onLongPressEntry={openEntryActions}
            />
          );
        case 'archivedToggle':
          return (
            <Pressable
              onPress={() => void toggleArchivedSection()}
              style={[styles.sectionHeader, styles.archivedHeader]}
            >
              <Reicon
                name={item.open ? 'chevronDown' : 'chevronRight'}
                color={theme.colors.muted}
                size={14}
                boxSize={16}
              />
              <Text style={[styles.sectionTitle, { color: theme.colors.muted }]}>
                {tMobile(language, 'mobile.bots.archivedBotsGroups')}
              </Text>
              {item.open && !item.loading ? (
                <Text style={{ color: theme.colors.muted, fontSize: 12 }}>{item.count}</Text>
              ) : null}
            </Pressable>
          );
        case 'archivedHint':
          return (
            <Text style={{ color: theme.colors.muted, fontSize: 13, paddingHorizontal: 8, marginBottom: 8 }}>
              {item.text}
            </Text>
          );
        case 'archivedBot':
          return (
            <PhoneArchivedEntityRow
              name={item.bot.name}
              subtitle="BOT"
              language={language}
              theme={theme}
              onRestore={() => handleRestoreArchivedBot(item.bot)}
              onDelete={() => confirmDeleteArchivedBot(item.bot)}
            />
          );
        case 'archivedGroup':
          return (
            <PhoneArchivedEntityRow
              name={item.groupChat.name}
              subtitle={tMobile(language, 'mobile.bots.groupMembers', { count: item.groupChat.memberBotIds.length })}
              language={language}
              theme={theme}
              onRestore={() => handleRestoreArchivedGroup(item.groupChat)}
              onDelete={() => confirmDeleteArchivedGroup(item.groupChat)}
            />
          );
      }
    },
    [
      confirmDeleteArchivedBot,
      confirmDeleteArchivedGroup,
      handleLongPressPinnedItem,
      handlePressBot,
      handlePressGroup,
      handlePressPinnedItem,
      handleRestoreArchivedBot,
      handleRestoreArchivedGroup,
      language,
      openEntryActions,
      theme,
      toggleArchivedSection,
      toggleGroupCollapsed,
    ],
  );

  const listContentContainerStyle = useMemo(
    () => ({
      paddingHorizontal: adaptive.horizontalPadding,
      paddingTop: 8,
      paddingBottom: shell.geometry.showRail ? 28 : FLOATING_TAB_BAR_CLEARANCE + 16,
      width: '100%' as const,
      maxWidth: adaptive.isWide ? adaptive.maxContentWidth : undefined,
      alignSelf: 'center' as const,
    }),
    [adaptive.horizontalPadding, adaptive.isWide, adaptive.maxContentWidth, shell.geometry.showRail],
  );

  const listHeader = useMemo(
    () => (
      <View style={styles.bannerStack}>
        <StatusPill
          state={connectionState}
          language={language}
          onRetry={() => void actions.refreshWorkspace()}
          onRepair={() => router.replace('/pair')}
        />

        <UpdateReadyBanner language={language} />

        <RosterModelReadinessStrip
          readiness={modelReadiness}
          language={language}
          ownerAccess={ownerAccess}
          hostName={formatMobileHostDisplayName(activeHost?.hostName)}
          connectHostFreeOpenCode={actions.connectHostFreeOpenCode}
          fetchModelReadiness={actions.fetchModelReadiness}
          openDesktopSettings={actions.openDesktopSettings}
          setModelReadiness={setModelReadiness}
        />

        {effectiveAcl && !ownerAccess ? (
          <View style={[styles.aclBanner, { backgroundColor: theme.colors.quiet }]}>
            <Reicon name="shieldCheck" color={theme.colors.textSecondary} size={15} boxSize={18} />
            <Text style={{ color: theme.colors.textSecondary, fontSize: 12.5, fontWeight: '500', flex: 1 }}>
              {getAclRoleLabel(effectiveAcl, language)}
            </Text>
          </View>
        ) : null}

        {roster.allEntries.length === 0 && (hydrationState !== 'empty' || connectionState.kind !== 'connecting') ? (
          <PhoneRosterEmptyState
            title={tMobile(language, 'mobile.onboarding.emptyBotsTitle')}
            subtitle={translateMobile(language, 'emptyBots')}
            canCreate={ownerAccess}
            language={language}
            theme={theme}
            onDescribeCreate={() => setShowGuidedCreate(true)}
            onManualCreate={() => setShowCreateBot(true)}
          />
        ) : null}
      </View>
    ),
    [
      actions,
      activeHost?.hostName,
      connectionState,
      effectiveAcl,
      hydrationState,
      language,
      modelReadiness,
      ownerAccess,
      roster.allEntries.length,
      router,
      setModelReadiness,
      theme,
    ],
  );

  const avatarList = useAvatarList<BotsRosterFlatRow>(renderItem);

  return (
    <SafeAreaView
      style={[styles.screen, { backgroundColor: theme.colors.background }]}
      edges={['top']}
      testID="bots.screen"
    >
      {shell.showSplitEmptyStage ? (
        <TabletEmptyDetailStage
          domain="bots"
          language={language}
          hostLabel={formatMobileHostDisplayName(activeHost?.hostName)}
          isOnline={isOnline}
          connectionState={connectionState}
          showSidebarToggle={!shell.geometry.showDockedMaster}
          onToggleSidebar={shell.toggleSidebar}
          canCreate={ownerAccess && roster.allEntries.length === 0}
          onDescribeCreate={() => setShowGuidedCreate(true)}
          onManualCreate={() => setShowCreateBot(true)}
        />
      ) : (
        <>
          <MobileRootTabHeader
            title={translateMobile(language, 'tabBots')}
            language={language}
            horizontalPadding={adaptive.horizontalPadding}
            maxContentWidth={adaptive.isWide ? adaptive.maxContentWidth : undefined}
            showRail={shell.geometry.showRail}
            testIDPrefix="bots"
            onOpenWorkspaceTools={() => setShowWorkspaceTools(true)}
            showSearch={allowGlobalSearch}
            onOpenSearch={() => setShowGlobalSearch(true)}
            primaryAction={{
              icon: showPlusAction ? 'plus' : 'sliders',
              iconSize: showPlusAction ? 17 : 16,
              accessibilityLabel: showPlusAction
                ? tMobile(language, 'mobile.bots.createBotGroupChatOr')
                : tMobile(language, 'mobile.bots.sortOptions'),
              testID: 'bots.headerActionButton',
              onPress: () => {
                if (showPlusAction) {
                  setShowCreateSheet(true);
                } else {
                  setShowManageGroups(true);
                }
              },
            }}
          />

          <MobileGroupFilterBar
            groups={filterPillGroups}
            activeGroupId={effectiveGroupFilter}
            onSelectGroup={setActiveGroupFilter}
            language={language}
            theme={theme}
            horizontalInset={adaptive.horizontalPadding}
            maxWidth={adaptive.isWide ? adaptive.maxContentWidth : undefined}
            testIDPrefix="bots.groupFilter"
          />

          <FlatList
            data={flatRows}
            keyExtractor={flatRowKeyExtractor}
            {...avatarList}
            ListHeaderComponent={listHeader}
            ListEmptyComponent={
              effectiveGroupFilter ? (
                <View style={styles.emptyWrap}>
                  <Text style={{ color: theme.colors.muted, fontSize: theme.typography.base, textAlign: 'center' }}>
                    {tMobile(language, 'common.list.emptyGroup')}
                  </Text>
                </View>
              ) : null
            }
            contentContainerStyle={listContentContainerStyle}
            contentInsetAdjustmentBehavior="automatic"
            scrollEventThrottle={32}
            initialNumToRender={14}
            maxToRenderPerBatch={10}
            windowSize={5}
            removeClippedSubviews={Platform.OS === 'android'}
            refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void handleRefresh()} />}
          />
        </>
      )}

      <RosterRowActionSheet
        entry={actionEntry}
        language={language}
        pinned={Boolean(actionEntry && pinSet.has(`${actionEntry.kind}:${actionEntry.id}`))}
        ownerAccess={ownerAccess}
        botGroups={botGroups}
        onTogglePin={actions.toggleSidebarPin}
        onAssignGroup={actions.assignBotGroup}
        onCreateGroupWithMember={async (name, member) => {
          await actions.createBotGroup(name, [member]);
        }}
        onClose={() => setActionEntry(null)}
      />

      <RosterCreateActionSheet
        visible={showCreateSheet}
        language={language}
        canCreateBot={allowCreateBot}
        canStartGroupChat={ownerAccess && bots.length > 0}
        onCreateBot={() => createMenuTransitionRef.current.scheduleAfterDismiss(() => setShowCreateBot(true))}
        onStartGroupChat={() =>
          createMenuTransitionRef.current.scheduleAfterDismiss(() => setShowCreateGroupChat(true))
        }
        onManageGroups={() => createMenuTransitionRef.current.scheduleAfterDismiss(() => setShowManageGroups(true))}
        onClose={() => setShowCreateSheet(false)}
        onDismiss={() => createMenuTransitionRef.current.notifyDismissed()}
      />

      <BotEditorModal
        visible={showCreateBot}
        language={language}
        mode="create"
        ownerAccess={ownerAccess}
        botGroups={botGroups}
        onSaveCreate={actions.createBot}
        onSaved={(created) => router.push(`/bots/${encodeURIComponent(created.id)}` as Href)}
        onClose={() => setShowCreateBot(false)}
      />

      <ManageGroupsAndSortModal
        visible={showManageGroups}
        language={language}
        ownerAccess={ownerAccess}
        botGroups={botGroups}
        sidebarPrefs={sidebarPrefs}
        pinnedItems={pinnedRosterItems}
        regularEntries={roster.regularEntries}
        onCreateGroup={async (name) => {
          await actions.createBotGroup(name);
        }}
        onRenameGroup={actions.renameBotGroup}
        onReorderGroups={actions.reorderBotGroups}
        onDeleteGroup={actions.deleteBotGroup}
        onSetSortMode={actions.setSidebarSortMode}
        onReorderItems={actions.reorderSidebarItems}
        onReorderPins={actions.reorderSidebarPins}
        onClose={() => setShowManageGroups(false)}
      />

      <GroupCreateModal
        visible={showCreateGroupChat}
        language={language}
        bots={bots}
        botGroups={botGroups}
        onCreateStandalone={actions.createGroupChat}
        onCreated={(gc) => router.push(`/groups/${encodeURIComponent(gc.id)}` as Href)}
        onClose={() => setShowCreateGroupChat(false)}
      />

      <MobileGuidedCreateSheet
        visible={showGuidedCreate}
        language={language}
        preferredKind="auto"
        onClose={() => setShowGuidedCreate(false)}
      />

      <GlobalSearchModal
        visible={showGlobalSearch}
        language={language}
        onSearch={actions.searchGlobal}
        onSelectHit={(hit) => {
          const href = resolveGlobalSearchNavigationHref(hit);
          if (href) router.push(href as Href);
        }}
        onClose={() => setShowGlobalSearch(false)}
      />

      {!shell.geometry.showRail ? (
        <MobileWorkspaceToolsMenu
          visible={showWorkspaceTools}
          language={language}
          allowLibrary={allowLibrary}
          rightOffset={adaptive.horizontalPadding}
          testID="bots.workspaceToolsMenu"
          onClose={() => setShowWorkspaceTools(false)}
        />
      ) : null}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  bannerStack: {
    gap: 12,
    marginBottom: 8,
  },
  aclBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderRadius: 14,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  emptyWrap: { alignItems: 'center', paddingVertical: 56 },
  sectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 4,
  },
  sectionTitle: {
    fontSize: 13,
    fontWeight: '600',
  },
  archivedHeader: {
    marginTop: 12,
    marginBottom: 8,
  },
});
