import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Alert,
  FlatList,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type ListRenderItemInfo,
} from 'react-native';
import * as Haptics from 'expo-haptics';
import type { ConversationRuntimeState, SessionFilterTab } from '@tidehand/composer-kit';
import { KeyboardAwareBottomSheet } from '../../components/KeyboardAwareBottomSheet';
import { Reicon } from '../../components/Reicon';
import { tMobile, translateMobile, type MobileLanguage } from '../../i18n';
import type { MobileTheme } from '../../theme/tokens';
import { formatRemoteErrorMessage } from '../security/aclPermissions';
import type { MobileProjectConversationSummary } from './projectClient';
import { partitionAndFilterProjectConversations, resolveProjectConversationState } from './projectConversationHelpers';

export interface MobileProjectConversationsListProps {
  theme: MobileTheme;
  language: MobileLanguage;
  conversations: readonly MobileProjectConversationSummary[];
  boundMembers?: ReadonlyArray<{ kind: 'bot' | 'group'; id: string; name: string }>;
  activeSessionId?: string;
  draftSessionId?: string;
  canManageSessions?: boolean;
  /** Read-only members can still export Markdown when online (matches BOT SessionSwitcherModal). */
  canExportSessions?: boolean;
  /** True when rendered inside the bottom sheet (caps FlatList height); false in iPad full-height rail. */
  inSheet?: boolean;
  /** Reset local search/filter/menu state when this value flips from true -> false. */
  active?: boolean;
  onSelectConversation: (conv: MobileProjectConversationSummary) => void;
  onStop?: (conv: MobileProjectConversationSummary) => Promise<void> | void;
  onTogglePin?: (conv: MobileProjectConversationSummary, nextPinned: boolean) => Promise<void> | void;
  onRename?: (conv: MobileProjectConversationSummary, title: string) => Promise<void> | void;
  onCompact?: (conv: MobileProjectConversationSummary) => Promise<void> | void;
  onExport?: (conv: MobileProjectConversationSummary) => Promise<void> | void;
  onArchive?: (conv: MobileProjectConversationSummary) => Promise<void> | void;
  onRestore?: (conv: MobileProjectConversationSummary) => Promise<void> | void;
  onDelete?: (conv: MobileProjectConversationSummary) => Promise<void> | void;
}

/**
 * Shared project conversation list body with 100% parity to BOT `SessionSwitcherModal`:
 * search bar, 4-way status filter pills (`All | Running | Needs you | Archived`),
 * optional member filter when a project has multiple bound members, collapsible
 * `Automation & source records (N)` folding, and inline row actions.
 */
export function MobileProjectConversationsList(props: MobileProjectConversationsListProps) {
  const { theme, language } = props;
  const [query, setQuery] = useState('');
  const [filterTab, setFilterTab] = useState<SessionFilterTab>('all');
  const [entityFilter, setEntityFilter] = useState<string>('all');
  const [showSystem, setShowSystem] = useState(false);
  const [menuSessionId, setMenuSessionId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);

  useEffect(() => {
    if (props.active === false) {
      setQuery('');
      setFilterTab('all');
      setEntityFilter('all');
      setShowSystem(false);
      setMenuSessionId(null);
      setEditingId(null);
      setEditTitle('');
      setBusyId(null);
      setErrorText(null);
    }
  }, [props.active]);

  const showMemberFilters = (props.boundMembers?.length ?? 0) > 1;

  const partitioned = useMemo(
    () =>
      partitionAndFilterProjectConversations({
        conversations: props.conversations,
        filterTab,
        query,
        entityFilter: showMemberFilters ? entityFilter : 'all',
        draftSessionId: props.draftSessionId,
      }),
    [entityFilter, filterTab, props.conversations, props.draftSessionId, query, showMemberFilters],
  );

  const primaryList = useMemo(
    () => (filterTab === 'archived' ? partitioned.visibleArchivedConversations : partitioned.visibleChatConversations),
    [filterTab, partitioned.visibleArchivedConversations, partitioned.visibleChatConversations],
  );

  const hasSearchQuery = query.trim().length > 0;
  const systemSectionExpanded = showSystem || (hasSearchQuery && partitioned.visibleSystemConversations.length > 0);

  const runRowTask = useCallback(
    async (sessionId: string, task: () => Promise<void> | void) => {
      setBusyId(sessionId);
      setErrorText(null);
      try {
        await task();
      } catch (err) {
        setErrorText(formatRemoteErrorMessage(err, language));
      } finally {
        setBusyId(null);
      }
    },
    [language],
  );

  const commitRename = useCallback(
    async (conv: MobileProjectConversationSummary) => {
      const trimmed = editTitle.trim();
      if (!trimmed) {
        setEditingId(null);
        return;
      }
      await runRowTask(conv.sessionId, async () => {
        await props.onRename?.(conv, trimmed);
        setEditingId(null);
      });
    },
    [editTitle, props, runRowTask],
  );

  const stateDotColor = useCallback(
    (state: ConversationRuntimeState): string | null => {
      if (state === 'awaiting') return theme.colors.warning;
      if (state === 'error') return theme.colors.danger;
      if (state === 'running') return theme.colors.accent;
      if (state === 'unread_done') return theme.colors.success;
      return null;
    },
    [theme.colors],
  );

  const canManage = props.canManageSessions !== false;
  const canExport = props.canExportSessions !== false;

  const renderConversationRow = useCallback(
    (conv: MobileProjectConversationSummary, idx: number, forceTopBorder = false) => {
      const active = conv.sessionId === props.activeSessionId;
      const isEditing = editingId === conv.sessionId;
      const isMenuOpen = menuSessionId === conv.sessionId;
      const isBusy = busyId === conv.sessionId;
      const isSystem = Boolean(conv.purpose && conv.purpose !== 'chat');
      const st = resolveProjectConversationState(conv, props.draftSessionId);
      const dotColor = stateDotColor(st);
      const queuedCount = conv.runtimeSummary?.queuedCount ?? 0;
      const ctxPct = conv.runtimeSummary?.contextPercent;
      const sourceTag =
        conv.purpose === 'schedule'
          ? tMobile(language, 'mobile.bots.schedule')
          : conv.purpose === 'call'
            ? tMobile(language, 'mobile.bots.delegation')
            : conv.purpose === 'channel'
              ? tMobile(language, 'mobile.bots.channel')
              : null;

      const metaParts: string[] = [];
      if (showMemberFilters || conv.kind === 'group') {
        metaParts.push(conv.entityName);
      }
      if (conv.hasHandoffSummary) {
        metaParts.push(tMobile(language, 'mobile.projects.rolloverShort'));
      }

      const showExportAction = canExport && conv.kind === 'bot' && Boolean(props.onExport);
      const hasManageActions =
        canManage &&
        Boolean(
          (st === 'running' && props.onStop) ||
            (!isSystem && !conv.archived && props.onTogglePin) ||
            (!isSystem && !conv.archived && props.onRename) ||
            (!isSystem && !conv.archived && conv.kind === 'bot' && props.onCompact) ||
            (conv.archived && props.onRestore) ||
            (!conv.archived && props.onArchive) ||
            props.onDelete,
        );
      const hasRowActions = showExportAction || hasManageActions;

      return (
        <View
          key={conv.sessionId}
          style={{
            borderTopWidth: idx === 0 && !forceTopBorder ? 0 : StyleSheet.hairlineWidth,
            borderTopColor: theme.colors.border,
            opacity: isBusy ? 0.6 : 1,
          }}
        >
          <View
            style={[
              isEditing ? styles.row : styles.sessionRowContainer,
              { backgroundColor: active ? theme.colors.selected : 'transparent' },
            ]}
          >
            {isEditing ? (
              <View style={{ flex: 1, flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                <TextInput
                  testID="projectHistory.renameInput"
                  autoFocus
                  editable={!isBusy}
                  value={editTitle}
                  onChangeText={setEditTitle}
                  returnKeyType="done"
                  onSubmitEditing={() => void commitRename(conv)}
                  style={[
                    styles.renameInput,
                    {
                      backgroundColor: theme.colors.background,
                      borderColor: theme.colors.accent,
                      color: theme.colors.text,
                    },
                  ]}
                />
                <Pressable
                  testID="projectHistory.renameConfirm"
                  disabled={isBusy}
                  onPress={() => void commitRename(conv)}
                  hitSlop={8}
                >
                  <Reicon name="check" color={theme.colors.accent} size={16} boxSize={20} />
                </Pressable>
                <Pressable
                  disabled={isBusy}
                  onPress={() => {
                    setEditingId(null);
                    setErrorText(null);
                  }}
                  hitSlop={8}
                >
                  <Reicon name="x" color={theme.colors.muted} size={15} boxSize={18} />
                </Pressable>
              </View>
            ) : (
              <>
                <Pressable
                  testID={`projectHistory.row.${conv.sessionId}`}
                  accessibilityRole="button"
                  disabled={isBusy}
                  onPress={() => props.onSelectConversation(conv)}
                  onLongPress={
                    hasRowActions
                      ? () => {
                          void Haptics.selectionAsync().catch(() => {});
                          setMenuSessionId((cur) => (cur === conv.sessionId ? null : conv.sessionId));
                        }
                      : undefined
                  }
                  style={({ pressed }) => [
                    styles.sessionRowMainPress,
                    pressed && !active ? { backgroundColor: theme.colors.quiet } : null,
                  ]}
                >
                  {dotColor ? <View style={[styles.stateDot, { backgroundColor: dotColor }]} /> : null}
                  <View style={styles.rowTitleCol}>
                    <Text
                      style={{
                        color: theme.colors.text,
                        fontSize: 14.5,
                        fontWeight: active ? '600' : '400',
                      }}
                      numberOfLines={1}
                    >
                      {sourceTag ? `[${sourceTag}] ` : ''}
                      {conv.title || conv.sessionId}
                    </Text>
                    {metaParts.length > 0 ? (
                      <Text style={{ color: theme.colors.muted, fontSize: 11.5 }} numberOfLines={1}>
                        {metaParts.join(' · ')}
                      </Text>
                    ) : null}
                  </View>
                  {conv.pinned && !conv.archived ? (
                    <View style={[styles.metaPill, { backgroundColor: theme.colors.quiet }]}>
                      <Text style={{ color: theme.colors.muted, fontSize: 10.5, fontWeight: '600' }}>
                        {tMobile(language, 'common.session.groupPinned')}
                      </Text>
                    </View>
                  ) : null}
                  {st === 'awaiting' ? (
                    <View style={[styles.metaPill, { backgroundColor: theme.colors.warningBg }]}>
                      <Text style={{ color: theme.colors.warningFg, fontSize: 10.5, fontWeight: '600' }}>
                        {tMobile(language, 'common.session.statusAwaiting')}
                      </Text>
                    </View>
                  ) : st === 'running' && queuedCount > 0 ? (
                    <View style={[styles.metaPill, { backgroundColor: theme.colors.accentWash }]}>
                      <Text style={{ color: theme.colors.accent, fontSize: 10.5, fontWeight: '600' }}>
                        +{queuedCount}
                      </Text>
                    </View>
                  ) : typeof ctxPct === 'number' && ctxPct >= 60 ? (
                    <Text style={{ color: theme.colors.muted, fontSize: 11 }}>{ctxPct}%</Text>
                  ) : null}
                  {active ? <Reicon name="check" color={theme.colors.accent} size={15} boxSize={18} /> : null}
                </Pressable>

                {hasRowActions ? (
                  <View style={styles.sessionRowActions}>
                    <Pressable
                      testID={`projectHistory.more.${conv.sessionId}`}
                      accessibilityLabel={tMobile(language, 'common.action.moreActions')}
                      onPress={() => {
                        void Haptics.selectionAsync().catch(() => {});
                        setMenuSessionId((cur) => (cur === conv.sessionId ? null : conv.sessionId));
                      }}
                      hitSlop={6}
                      style={styles.moreRowBtn}
                    >
                      <Reicon name="moreHorizontal" color={theme.colors.muted} size={16} boxSize={22} />
                    </Pressable>
                  </View>
                ) : null}
              </>
            )}
          </View>

          {isMenuOpen && !isEditing && hasRowActions ? (
            <View
              style={[
                styles.inlineActionTray,
                { backgroundColor: theme.colors.quiet, borderTopColor: theme.colors.border },
              ]}
            >
              {canManage && st === 'running' && props.onStop ? (
                <Pressable
                  onPress={() => {
                    setMenuSessionId(null);
                    void runRowTask(conv.sessionId, () => props.onStop?.(conv));
                  }}
                  style={[styles.trayActionPill, { backgroundColor: theme.colors.dangerBg }]}
                >
                  <Text style={{ color: theme.colors.dangerFg, fontSize: 12, fontWeight: '600' }}>
                    {tMobile(language, 'common.session.actionStop')}
                  </Text>
                </Pressable>
              ) : null}
              {canManage && !isSystem && !conv.archived && props.onTogglePin ? (
                <Pressable
                  onPress={() => {
                    setMenuSessionId(null);
                    void runRowTask(conv.sessionId, () => props.onTogglePin?.(conv, !conv.pinned));
                  }}
                  style={[
                    styles.trayActionPill,
                    { backgroundColor: theme.colors.raised, borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 12, fontWeight: '500' }}>
                    {conv.pinned
                      ? tMobile(language, 'common.session.actionUnpin')
                      : tMobile(language, 'common.session.actionPin')}
                  </Text>
                </Pressable>
              ) : null}
              {canManage && !isSystem && !conv.archived && props.onRename ? (
                <Pressable
                  testID={`projectHistory.rename.${conv.sessionId}`}
                  onPress={() => {
                    setMenuSessionId(null);
                    setErrorText(null);
                    setEditingId(conv.sessionId);
                    setEditTitle(conv.title || '');
                  }}
                  style={[
                    styles.trayActionPill,
                    { backgroundColor: theme.colors.raised, borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 12, fontWeight: '500' }}>
                    {tMobile(language, 'common.session.actionRename')}
                  </Text>
                </Pressable>
              ) : null}
              {canManage && !isSystem && !conv.archived && conv.kind === 'bot' && props.onCompact ? (
                <Pressable
                  onPress={() => {
                    setMenuSessionId(null);
                    void runRowTask(conv.sessionId, () => props.onCompact?.(conv));
                  }}
                  style={[
                    styles.trayActionPill,
                    { backgroundColor: theme.colors.raised, borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 12, fontWeight: '500' }}>
                    {tMobile(language, 'common.session.actionCompact')}
                    {typeof ctxPct === 'number' ? ` (${ctxPct}%)` : ''}
                  </Text>
                </Pressable>
              ) : null}
              {showExportAction ? (
                <Pressable
                  onPress={() => {
                    setMenuSessionId(null);
                    void runRowTask(conv.sessionId, () => props.onExport?.(conv));
                  }}
                  style={[
                    styles.trayActionPill,
                    { backgroundColor: theme.colors.raised, borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 12, fontWeight: '500' }}>
                    {tMobile(language, 'common.session.actionExport')}
                  </Text>
                </Pressable>
              ) : null}
              {canManage && conv.archived && props.onRestore ? (
                <Pressable
                  onPress={() => {
                    setMenuSessionId(null);
                    void runRowTask(conv.sessionId, () => props.onRestore?.(conv));
                  }}
                  style={[
                    styles.trayActionPill,
                    { backgroundColor: theme.colors.raised, borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 12, fontWeight: '500' }}>
                    {tMobile(language, 'common.session.actionRestore')}
                  </Text>
                </Pressable>
              ) : canManage && !conv.archived && props.onArchive ? (
                <Pressable
                  testID={`projectHistory.archive.${conv.sessionId}`}
                  onPress={() => {
                    setMenuSessionId(null);
                    void runRowTask(conv.sessionId, () => props.onArchive?.(conv));
                  }}
                  style={[
                    styles.trayActionPill,
                    { backgroundColor: theme.colors.raised, borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 12, fontWeight: '500' }}>
                    {tMobile(language, 'common.session.actionArchive')}
                  </Text>
                </Pressable>
              ) : null}
              {canManage && props.onDelete ? (
                <Pressable
                  onPress={() => {
                    setMenuSessionId(null);
                    Alert.alert(tMobile(language, 'common.session.actionDelete'), conv.title || conv.sessionId, [
                      { text: tMobile(language, 'common.action.cancel'), style: 'cancel' },
                      {
                        text: tMobile(language, 'common.action.delete'),
                        style: 'destructive',
                        onPress: () => void runRowTask(conv.sessionId, () => props.onDelete?.(conv)),
                      },
                    ]);
                  }}
                  style={[styles.trayActionPill, { backgroundColor: theme.colors.dangerBg }]}
                >
                  <Text style={{ color: theme.colors.dangerFg, fontSize: 12, fontWeight: '600' }}>
                    {tMobile(language, 'common.session.actionDelete')}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}
        </View>
      );
    },
    [
      busyId,
      canExport,
      canManage,
      commitRename,
      editTitle,
      editingId,
      language,
      menuSessionId,
      props,
      runRowTask,
      showMemberFilters,
      stateDotColor,
      theme,
    ],
  );

  const renderFlatListItem = useCallback(
    ({ item, index }: ListRenderItemInfo<MobileProjectConversationSummary>) => renderConversationRow(item, index),
    [renderConversationRow],
  );

  const keyExtractor = useCallback((conv: MobileProjectConversationSummary) => conv.sessionId, []);

  const filterTabs: Array<{ id: SessionFilterTab; label: string; count: number }> = [
    { id: 'all', label: tMobile(language, 'common.session.filterAll'), count: partitioned.counts.all },
    { id: 'active', label: tMobile(language, 'common.session.filterActive'), count: partitioned.counts.active },
    {
      id: 'attention',
      label: tMobile(language, 'common.session.filterAttention'),
      count: partitioned.counts.attention,
    },
    { id: 'archived', label: tMobile(language, 'common.session.filterArchived'), count: partitioned.counts.archived },
  ];

  const systemCountToDisplay = hasSearchQuery
    ? partitioned.visibleSystemConversations.length
    : partitioned.totalSystemCount;

  const showSystemFooter = filterTab === 'all' && systemCountToDisplay > 0;

  return (
    <View style={props.inSheet ? undefined : styles.railContainer}>
      <View style={[styles.searchFilterWrap, { borderBottomColor: theme.colors.border }]}>
        <View style={[styles.searchBox, { backgroundColor: theme.colors.quiet }]}>
          <Reicon name="search" color={theme.colors.muted} size={14} boxSize={18} />
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder={tMobile(language, 'common.action.search')}
            placeholderTextColor={theme.colors.muted}
            style={{ flex: 1, color: theme.colors.text, fontSize: 13.5, paddingVertical: 6 }}
            testID="projectHistory.searchInput"
          />
          {query ? (
            <Pressable onPress={() => setQuery('')} hitSlop={8}>
              <Reicon name="x" color={theme.colors.muted} size={13} boxSize={16} />
            </Pressable>
          ) : null}
        </View>

        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.filterPillsRow}>
          {filterTabs.map((tab) => {
            const active = filterTab === tab.id;
            return (
              <Pressable
                key={tab.id}
                testID={`projectHistory.filter.${tab.id}`}
                onPress={() => {
                  void Haptics.selectionAsync().catch(() => {});
                  setFilterTab(tab.id);
                }}
                style={[styles.filterPill, { backgroundColor: active ? theme.colors.text : theme.colors.quiet }]}
              >
                <Text
                  style={{
                    fontSize: 12,
                    fontWeight: active ? '600' : '500',
                    color: active ? theme.colors.surface : theme.colors.textSecondary,
                  }}
                >
                  {tab.label}
                  {tab.count > 0 ? ` ${tab.count}` : ''}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>

        {showMemberFilters && props.boundMembers ? (
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.filterPillsRow}>
            <Pressable
              onPress={() => {
                void Haptics.selectionAsync().catch(() => {});
                setEntityFilter('all');
              }}
              style={[
                styles.memberChip,
                {
                  backgroundColor: entityFilter === 'all' ? theme.colors.selected : 'transparent',
                  borderColor: entityFilter === 'all' ? theme.colors.fieldBorder : theme.colors.border,
                },
              ]}
            >
              <Text
                style={{
                  fontSize: 11.5,
                  fontWeight: entityFilter === 'all' ? '600' : '500',
                  color: entityFilter === 'all' ? theme.colors.text : theme.colors.muted,
                }}
              >
                {tMobile(language, 'common.session.filterAll')}
              </Text>
            </Pressable>
            {props.boundMembers.map((member) => {
              const active = entityFilter === member.id;
              return (
                <Pressable
                  key={`${member.kind}:${member.id}`}
                  onPress={() => {
                    void Haptics.selectionAsync().catch(() => {});
                    setEntityFilter(member.id);
                  }}
                  style={[
                    styles.memberChip,
                    {
                      backgroundColor: active ? theme.colors.selected : 'transparent',
                      borderColor: active ? theme.colors.fieldBorder : theme.colors.border,
                    },
                  ]}
                >
                  <Text
                    style={{
                      fontSize: 11.5,
                      fontWeight: active ? '600' : '500',
                      color: active ? theme.colors.text : theme.colors.muted,
                    }}
                    numberOfLines={1}
                  >
                    {member.name}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>
        ) : null}
      </View>

      {errorText ? (
        <View
          style={[
            styles.errorBanner,
            { backgroundColor: theme.colors.dangerBg, borderBottomColor: theme.colors.border },
          ]}
        >
          <Text style={{ color: theme.colors.dangerFg, fontSize: 12.5, lineHeight: 18 }}>{errorText}</Text>
        </View>
      ) : null}

      <FlatList
        data={primaryList}
        extraData={`${props.activeSessionId ?? ''}:${editingId ?? ''}:${busyId ?? ''}:${editTitle}:${menuSessionId ?? ''}:${filterTab}:${systemSectionExpanded}`}
        keyExtractor={keyExtractor}
        renderItem={renderFlatListItem}
        style={props.inSheet ? styles.sheetList : styles.railList}
        keyboardShouldPersistTaps="handled"
        initialNumToRender={12}
        maxToRenderPerBatch={10}
        windowSize={5}
        ListEmptyComponent={
          !showSystemFooter ? (
            <View style={styles.emptyBox}>
              <Text style={{ color: theme.colors.muted, fontSize: 13 }}>
                {tMobile(language, 'mobile.projects.noConversations')}
              </Text>
            </View>
          ) : null
        }
        ListFooterComponent={
          showSystemFooter ? (
            <View>
              <Pressable
                testID="projectHistory.systemToggle"
                onPress={() => {
                  void Haptics.selectionAsync().catch(() => {});
                  setShowSystem((prev) => !prev);
                }}
                style={[styles.systemToggleRow, { borderTopColor: theme.colors.border }]}
              >
                <Text style={{ color: theme.colors.muted, fontSize: 12.5, fontWeight: '600' }}>
                  {tMobile(language, 'mobile.bots.automationSourceRecords', { count: systemCountToDisplay })}
                </Text>
                <Reicon
                  name={systemSectionExpanded ? 'chevronDown' : 'chevronRight'}
                  color={theme.colors.muted}
                  size={14}
                  boxSize={16}
                />
              </Pressable>
              {systemSectionExpanded
                ? partitioned.visibleSystemConversations.map((conv, idx) => renderConversationRow(conv, idx, true))
                : null}
            </View>
          ) : null
        }
      />
    </View>
  );
}

export function MobileProjectConversationsSheet(props: {
  visible: boolean;
  theme: MobileTheme;
  language: MobileLanguage;
  conversations: readonly MobileProjectConversationSummary[];
  boundMembers?: ReadonlyArray<{ kind: 'bot' | 'group'; id: string; name: string }>;
  activeSessionId?: string;
  draftSessionId?: string;
  canCreateNewChat: boolean;
  canExportSessions?: boolean;
  onSelectConversation: (conv: MobileProjectConversationSummary) => void;
  onCreateNewChat: () => void;
  onStop?: (conv: MobileProjectConversationSummary) => Promise<void> | void;
  onTogglePin?: (conv: MobileProjectConversationSummary, nextPinned: boolean) => Promise<void> | void;
  onRename?: (conv: MobileProjectConversationSummary, title: string) => Promise<void> | void;
  onCompact?: (conv: MobileProjectConversationSummary) => Promise<void> | void;
  onExport?: (conv: MobileProjectConversationSummary) => Promise<void> | void;
  onArchive?: (conv: MobileProjectConversationSummary) => Promise<void> | void;
  onRestore?: (conv: MobileProjectConversationSummary) => Promise<void> | void;
  onDelete?: (conv: MobileProjectConversationSummary) => Promise<void> | void;
  onClose: () => void;
}) {
  const { theme, language } = props;

  return (
    <KeyboardAwareBottomSheet visible={props.visible} onClose={props.onClose} testID="projectHistory.sheet">
      <View style={[styles.sheetHead, { borderBottomColor: theme.colors.border }]}>
        <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '700' }}>
          {translateMobile(language, 'chatSessions')}
        </Text>
        {props.canCreateNewChat ? (
          <Pressable
            onPress={() => {
              props.onClose();
              props.onCreateNewChat();
            }}
            style={[styles.newPill, { backgroundColor: theme.colors.action, borderRadius: theme.radius.pill }]}
            testID="projectHistory.newChat"
          >
            <Reicon name="plus" color={theme.colors.onAction} size={14} boxSize={16} />
            <Text style={{ color: theme.colors.onAction, fontSize: 12.5, fontWeight: '600' }}>
              {translateMobile(language, 'chatNewSession')}
            </Text>
          </Pressable>
        ) : null}
      </View>

      <MobileProjectConversationsList
        theme={theme}
        language={language}
        conversations={props.conversations}
        boundMembers={props.boundMembers}
        activeSessionId={props.activeSessionId}
        draftSessionId={props.draftSessionId}
        canManageSessions={props.canCreateNewChat}
        canExportSessions={props.canExportSessions}
        inSheet
        active={props.visible}
        onSelectConversation={(conv) => {
          props.onSelectConversation(conv);
          props.onClose();
        }}
        onStop={props.onStop}
        onTogglePin={props.onTogglePin}
        onRename={props.onRename}
        onCompact={props.onCompact}
        onExport={props.onExport}
        onArchive={props.onArchive}
        onRestore={props.onRestore}
        onDelete={props.onDelete}
      />
    </KeyboardAwareBottomSheet>
  );
}

const styles = StyleSheet.create({
  railContainer: { flex: 1 },
  sheetList: { maxHeight: 380 },
  railList: { flex: 1 },
  sheetHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 18,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  newPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  searchFilterWrap: {
    paddingHorizontal: 16,
    paddingVertical: 10,
    gap: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  searchBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    borderRadius: 12,
  },
  filterPillsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  filterPill: {
    paddingHorizontal: 11,
    paddingVertical: 5,
    borderRadius: 999,
  },
  memberChip: {
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    maxWidth: 140,
  },
  errorBanner: {
    paddingHorizontal: 18,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 18,
    paddingVertical: 14,
    gap: 12,
  },
  sessionRowContainer: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 48,
  },
  sessionRowMainPress: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    minHeight: 48,
    paddingLeft: 18,
    paddingRight: 10,
    paddingVertical: 12,
  },
  rowTitleCol: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  sessionRowActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingRight: 12,
  },
  moreRowBtn: {
    width: 36,
    height: 44,
    marginRight: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  renameInput: {
    flex: 1,
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 6,
    fontSize: 14,
  },
  stateDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
  },
  metaPill: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 999,
  },
  inlineActionTray: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  trayActionPill: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'transparent',
  },
  emptyBox: {
    paddingVertical: 32,
    paddingHorizontal: 18,
    alignItems: 'center',
  },
  systemToggleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 18,
    paddingVertical: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
});
