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
import {
  matchesSessionFilter,
  mergeLocalDraftIntoRuntimeState,
  type ConversationRuntimeState,
  type SessionFilterTab,
} from '@tidehand/composer-kit';
import type { MobileConversationItem, MobileModelCatalog } from '../features/bots/botChatStore';
import {
  filterActiveModelCatalog,
  formatEffortLabel,
  formatModelConnectionMeta,
  resolveEffectiveModelSelection,
  type MobileEffortLevel,
  type ResolvedMobileModelSelection,
} from '../features/bots/modelSelection';
import { formatRemoteErrorMessage } from '../features/security/aclPermissions';
import { tMobile, translateMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { KeyboardAwareBottomSheet } from './KeyboardAwareBottomSheet';
import { Reicon } from './Reicon';
import { SessionProjectBadge } from './SessionProjectBadge';
import {
  buildGroupedModelPickerRows,
  ModelPickerSearchBar,
  ModelPickerSectionHeader,
} from './bot-modals/modelPickerHelpers';

/**
 * Bottom-sheet modal for switching, filtering, pinning, creating, stopping,
 * renaming, compacting, exporting, archiving/restoring, and directly deleting
 * BOT conversations with 100% parity to Desktop's `SessionPopover`.
 */
export function SessionSwitcherModal(props: {
  visible: boolean;
  language: MobileLanguage;
  conversations: readonly MobileConversationItem[];
  archivedConversations?: readonly MobileConversationItem[];
  projectNamesById?: ReadonlyMap<string, string>;
  activeSessionId?: string;
  draftSessionId?: string;
  allowCreate?: boolean;
  onSelect: (sessionId: string) => void;
  onCreateNew: () => void;
  onStop?: (sessionId: string) => Promise<void> | void;
  onTogglePin?: (sessionId: string, nextPinned: boolean) => Promise<void> | void;
  onRename?: (sessionId: string, title: string) => Promise<void> | void;
  onCompact?: (sessionId: string) => Promise<void> | void;
  onExport?: (sessionId: string) => Promise<void> | void;
  onSaveAsFlow?: (sessionId: string) => void;
  onArchive?: (sessionId: string) => Promise<void> | void;
  onRestore?: (sessionId: string) => Promise<void> | void;
  onDelete?: (sessionId: string) => Promise<void> | void;
  onClose: () => void;
  onDismiss?: () => void;
}) {
  const { theme } = useMobileTheme();
  const [query, setQuery] = useState('');
  const [filterTab, setFilterTab] = useState<SessionFilterTab>('all');
  const [menuSessionId, setMenuSessionId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [showSystem, setShowSystem] = useState(false);

  const effectiveState = useCallback(
    (conv: MobileConversationItem): ConversationRuntimeState =>
      mergeLocalDraftIntoRuntimeState(
        conv.runtimeSummary,
        Boolean(props.draftSessionId && props.draftSessionId === conv.id),
      ),
    [props.draftSessionId],
  );

  const chatConversations = useMemo(
    () => props.conversations.filter((c) => !c.archived && (!c.purpose || c.purpose === 'chat')),
    [props.conversations],
  );
  const systemConversations = useMemo(
    () => props.conversations.filter((c) => !c.archived && Boolean(c.purpose && c.purpose !== 'chat')),
    [props.conversations],
  );
  const archivedList = useMemo(() => {
    const map = new Map<string, MobileConversationItem>();
    for (const c of props.conversations) {
      if (c.archived) map.set(c.id, c);
    }
    for (const c of props.archivedConversations ?? []) {
      map.set(c.id, { ...c, archived: true });
    }
    return [...map.values()].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  }, [props.conversations, props.archivedConversations]);

  const counts = useMemo(() => {
    let active = 0;
    let attention = 0;
    for (const c of chatConversations) {
      const st = effectiveState(c);
      if (matchesSessionFilter({ archived: false, state: st }, 'active')) active += 1;
      if (matchesSessionFilter({ archived: false, state: st }, 'attention')) attention += 1;
    }
    return { all: chatConversations.length, active, attention, archived: archivedList.length };
  }, [chatConversations, archivedList.length, effectiveState]);

  const visibleConversations = useMemo(() => {
    const q = query.trim().toLowerCase();
    const base =
      filterTab === 'archived'
        ? archivedList
        : (showSystem && filterTab === 'all'
            ? [...chatConversations, ...systemConversations]
            : chatConversations
          ).filter((c) => matchesSessionFilter({ archived: c.archived, state: effectiveState(c) }, filterTab));
    const filtered = q ? base.filter((c) => (c.title || c.id).toLowerCase().includes(q)) : base;
    return [...filtered].sort((a, b) => {
      if (filterTab !== 'archived') {
        const pa = a.pinned ? 1 : 0;
        const pb = b.pinned ? 1 : 0;
        if (pa !== pb) return pb - pa;
      }
      return (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
    });
  }, [query, filterTab, archivedList, showSystem, chatConversations, systemConversations, effectiveState]);

  useEffect(() => {
    if (!props.visible) {
      setQuery('');
      setFilterTab('all');
      setMenuSessionId(null);
      setEditingId(null);
      setEditTitle('');
      setBusyId(null);
      setErrorText(null);
      setShowSystem(false);
    }
  }, [props.visible]);

  async function runRowTask(sessionId: string, task: () => Promise<void> | void) {
    setBusyId(sessionId);
    setErrorText(null);
    try {
      await task();
    } catch (err) {
      setErrorText(formatRemoteErrorMessage(err, props.language));
    } finally {
      setBusyId(null);
    }
  }

  async function commitRename(sessionId: string) {
    const trimmed = editTitle.trim();
    if (!trimmed) {
      setEditingId(null);
      return;
    }
    await runRowTask(sessionId, async () => {
      await props.onRename?.(sessionId, trimmed);
      setEditingId(null);
    });
  }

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

  const keyExtractor = useCallback((conv: MobileConversationItem) => conv.id, []);

  const renderConversationRow = useCallback(
    ({ item: conv, index: idx }: ListRenderItemInfo<MobileConversationItem>) => {
      const active = conv.id === props.activeSessionId;
      const isEditing = editingId === conv.id;
      const isMenuOpen = menuSessionId === conv.id;
      const isBusy = busyId === conv.id;
      const isSystem = Boolean(conv.purpose && conv.purpose !== 'chat');
      const st = effectiveState(conv);
      const dotColor = stateDotColor(st);
      const queuedCount = conv.runtimeSummary?.queuedCount ?? 0;
      const ctxPct = conv.runtimeSummary?.contextPercent;
      const sourceTag =
        conv.purpose === 'schedule'
          ? tMobile(props.language, 'mobile.bots.schedule')
          : conv.purpose === 'call'
            ? tMobile(props.language, 'mobile.bots.delegation')
            : conv.purpose === 'channel'
              ? tMobile(props.language, 'mobile.bots.channel')
              : null;

      return (
        <View
          style={{
            borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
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
                  testID="sessionSwitcher.renameInput"
                  autoFocus
                  editable={!isBusy}
                  value={editTitle}
                  onChangeText={setEditTitle}
                  returnKeyType="done"
                  onSubmitEditing={() => void commitRename(conv.id)}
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
                  testID="sessionSwitcher.renameConfirm"
                  disabled={isBusy}
                  onPress={() => void commitRename(conv.id)}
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
                  testID={`sessionSwitcher.row.${conv.id}`}
                  accessibilityRole="button"
                  disabled={isBusy}
                  onPress={() => props.onSelect(conv.id)}
                  onLongPress={() => {
                    void Haptics.selectionAsync().catch(() => {});
                    setMenuSessionId((cur) => (cur === conv.id ? null : conv.id));
                  }}
                  style={({ pressed }) => [
                    styles.sessionRowMainPress,
                    pressed && !active ? { backgroundColor: theme.colors.quiet } : null,
                  ]}
                >
                  {dotColor ? <View style={[styles.stateDot, { backgroundColor: dotColor }]} /> : null}
                  <View style={styles.sessionTitleCluster}>
                    <Text
                      style={{
                        flexShrink: 1,
                        color: theme.colors.text,
                        fontSize: 14.5,
                        fontWeight: active ? '600' : '400',
                      }}
                      numberOfLines={1}
                    >
                      {sourceTag ? `[${sourceTag}] ` : ''}
                      {conv.title || conv.id}
                    </Text>
                    <SessionProjectBadge
                      name={conv.projectId ? props.projectNamesById?.get(conv.projectId) : undefined}
                    />
                  </View>
                  {conv.pinned && !conv.archived ? (
                    <View style={[styles.metaPill, { backgroundColor: theme.colors.quiet }]}>
                      <Text style={{ color: theme.colors.muted, fontSize: 10.5, fontWeight: '600' }}>
                        {tMobile(props.language, 'common.session.groupPinned')}
                      </Text>
                    </View>
                  ) : null}
                  {st === 'awaiting' ? (
                    <View style={[styles.metaPill, { backgroundColor: theme.colors.warningBg }]}>
                      <Text style={{ color: theme.colors.warningFg, fontSize: 10.5, fontWeight: '600' }}>
                        {tMobile(props.language, 'common.session.statusAwaiting')}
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

                <View style={styles.sessionRowActions}>
                  <Pressable
                    testID={`sessionSwitcher.more.${conv.id}`}
                    accessibilityLabel={tMobile(props.language, 'common.action.moreActions')}
                    onPress={() => {
                      void Haptics.selectionAsync().catch(() => {});
                      setMenuSessionId((cur) => (cur === conv.id ? null : conv.id));
                    }}
                    hitSlop={6}
                    style={styles.moreRowBtn}
                  >
                    <Reicon name="moreHorizontal" color={theme.colors.muted} size={16} boxSize={22} />
                  </Pressable>
                </View>
              </>
            )}
          </View>

          {isMenuOpen && !isEditing ? (
            <View
              style={[
                styles.inlineActionTray,
                { backgroundColor: theme.colors.quiet, borderTopColor: theme.colors.border },
              ]}
            >
              {st === 'running' && props.onStop ? (
                <Pressable
                  onPress={() => {
                    setMenuSessionId(null);
                    void runRowTask(conv.id, () => props.onStop?.(conv.id));
                  }}
                  style={[styles.trayActionPill, { backgroundColor: theme.colors.dangerBg }]}
                >
                  <Text style={{ color: theme.colors.dangerFg, fontSize: 12, fontWeight: '600' }}>
                    {tMobile(props.language, 'common.session.actionStop')}
                  </Text>
                </Pressable>
              ) : null}
              {!isSystem && !conv.archived && props.onTogglePin ? (
                <Pressable
                  onPress={() => {
                    setMenuSessionId(null);
                    void runRowTask(conv.id, () => props.onTogglePin?.(conv.id, !conv.pinned));
                  }}
                  style={[
                    styles.trayActionPill,
                    { backgroundColor: theme.colors.raised, borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 12, fontWeight: '500' }}>
                    {conv.pinned
                      ? tMobile(props.language, 'common.session.actionUnpin')
                      : tMobile(props.language, 'common.session.actionPin')}
                  </Text>
                </Pressable>
              ) : null}
              {!isSystem && !conv.archived && props.onRename ? (
                <Pressable
                  testID={`sessionSwitcher.rename.${conv.id}`}
                  onPress={() => {
                    setMenuSessionId(null);
                    setErrorText(null);
                    setEditingId(conv.id);
                    setEditTitle(conv.title || '');
                  }}
                  style={[
                    styles.trayActionPill,
                    { backgroundColor: theme.colors.raised, borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 12, fontWeight: '500' }}>
                    {tMobile(props.language, 'common.session.actionRename')}
                  </Text>
                </Pressable>
              ) : null}
              {!isSystem && !conv.archived && props.onCompact ? (
                <Pressable
                  onPress={() => {
                    setMenuSessionId(null);
                    void runRowTask(conv.id, () => props.onCompact?.(conv.id));
                  }}
                  style={[
                    styles.trayActionPill,
                    { backgroundColor: theme.colors.raised, borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 12, fontWeight: '500' }}>
                    {tMobile(props.language, 'common.session.actionCompact')}
                    {typeof ctxPct === 'number' ? ` (${ctxPct}%)` : ''}
                  </Text>
                </Pressable>
              ) : null}
              {props.onExport ? (
                <Pressable
                  onPress={() => {
                    setMenuSessionId(null);
                    void runRowTask(conv.id, () => props.onExport?.(conv.id));
                  }}
                  style={[
                    styles.trayActionPill,
                    { backgroundColor: theme.colors.raised, borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 12, fontWeight: '500' }}>
                    {tMobile(props.language, 'common.session.actionExport')}
                  </Text>
                </Pressable>
              ) : null}
              {!isSystem && !conv.archived && props.onSaveAsFlow ? (
                <Pressable
                  onPress={() => {
                    setMenuSessionId(null);
                    props.onSaveAsFlow?.(conv.id);
                  }}
                  style={[
                    styles.trayActionPill,
                    { backgroundColor: theme.colors.raised, borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 12, fontWeight: '500' }}>
                    {tMobile(props.language, 'common.session.actionSaveFlow')}
                  </Text>
                </Pressable>
              ) : null}
              {conv.archived && props.onRestore ? (
                <Pressable
                  onPress={() => {
                    setMenuSessionId(null);
                    void runRowTask(conv.id, () => props.onRestore?.(conv.id));
                  }}
                  style={[
                    styles.trayActionPill,
                    { backgroundColor: theme.colors.raised, borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 12, fontWeight: '500' }}>
                    {tMobile(props.language, 'common.session.actionRestore')}
                  </Text>
                </Pressable>
              ) : !conv.archived && props.onArchive && (!isSystem || chatConversations.length > 1) ? (
                <Pressable
                  testID={`sessionSwitcher.archive.${conv.id}`}
                  onPress={() => {
                    setMenuSessionId(null);
                    void runRowTask(conv.id, () => props.onArchive?.(conv.id));
                  }}
                  style={[
                    styles.trayActionPill,
                    { backgroundColor: theme.colors.raised, borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 12, fontWeight: '500' }}>
                    {tMobile(props.language, 'common.session.actionArchive')}
                  </Text>
                </Pressable>
              ) : null}
              {props.onDelete ? (
                <Pressable
                  onPress={() => {
                    setMenuSessionId(null);
                    Alert.alert(tMobile(props.language, 'common.session.actionDelete'), conv.title || conv.id, [
                      { text: tMobile(props.language, 'common.action.cancel'), style: 'cancel' },
                      {
                        text: tMobile(props.language, 'common.action.delete'),
                        style: 'destructive',
                        onPress: () => void runRowTask(conv.id, () => props.onDelete?.(conv.id)),
                      },
                    ]);
                  }}
                  style={[styles.trayActionPill, { backgroundColor: theme.colors.dangerBg }]}
                >
                  <Text style={{ color: theme.colors.dangerFg, fontSize: 12, fontWeight: '600' }}>
                    {tMobile(props.language, 'common.session.actionDelete')}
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
      chatConversations.length,
      editTitle,
      editingId,
      effectiveState,
      menuSessionId,
      props,
      stateDotColor,
      theme,
    ],
  );

  const filterTabs: Array<{ id: SessionFilterTab; label: string; count: number }> = [
    { id: 'all', label: tMobile(props.language, 'common.session.filterAll'), count: counts.all },
    { id: 'active', label: tMobile(props.language, 'common.session.filterActive'), count: counts.active },
    { id: 'attention', label: tMobile(props.language, 'common.session.filterAttention'), count: counts.attention },
    { id: 'archived', label: tMobile(props.language, 'common.session.filterArchived'), count: counts.archived },
  ];

  return (
    <KeyboardAwareBottomSheet
      visible={props.visible}
      onClose={props.onClose}
      onDismiss={props.onDismiss}
      testID="chat.sessionSwitcher"
    >
      <View style={[styles.sheetHead, { borderBottomColor: theme.colors.border }]}>
        <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '700' }}>
          {translateMobile(props.language, 'chatSessions')}
        </Text>
        {props.allowCreate !== false ? (
          <Pressable
            onPress={props.onCreateNew}
            style={[styles.newPill, { backgroundColor: theme.colors.action, borderRadius: theme.radius.pill }]}
          >
            <Reicon name="plus" color={theme.colors.onAction} size={14} boxSize={16} />
            <Text style={{ color: theme.colors.onAction, fontSize: 12.5, fontWeight: '600' }}>
              {translateMobile(props.language, 'chatNewSession')}
            </Text>
          </Pressable>
        ) : null}
      </View>

      {/* Search & 4-way status filter pills */}
      <View style={[styles.searchFilterWrap, { borderBottomColor: theme.colors.border }]}>
        <View style={[styles.searchBox, { backgroundColor: theme.colors.quiet }]}>
          <Reicon name="search" color={theme.colors.muted} size={14} boxSize={18} />
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder={tMobile(props.language, 'common.action.search')}
            placeholderTextColor={theme.colors.muted}
            style={{ flex: 1, color: theme.colors.text, fontSize: 13.5, paddingVertical: 6 }}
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
        data={visibleConversations}
        extraData={`${props.activeSessionId ?? ''}:${editingId ?? ''}:${busyId ?? ''}:${editTitle}:${menuSessionId ?? ''}:${filterTab}`}
        keyExtractor={keyExtractor}
        renderItem={renderConversationRow}
        style={{ maxHeight: 360 }}
        keyboardShouldPersistTaps="handled"
        initialNumToRender={12}
        maxToRenderPerBatch={10}
        windowSize={5}
        ListFooterComponent={
          filterTab === 'all' && systemConversations.length > 0 ? (
            <Pressable
              onPress={() => setShowSystem((prev) => !prev)}
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'space-between',
                paddingHorizontal: 18,
                paddingVertical: 12,
                borderTopWidth: StyleSheet.hairlineWidth,
                borderTopColor: theme.colors.border,
              }}
            >
              <Text style={{ color: theme.colors.muted, fontSize: 12.5, fontWeight: '600' }}>
                {tMobile(props.language, 'mobile.bots.automationSourceRecords', { count: systemConversations.length })}
              </Text>
              <Reicon
                name={showSystem ? 'chevronDown' : 'chevronRight'}
                color={theme.colors.muted}
                size={14}
                boxSize={16}
              />
            </Pressable>
          ) : null
        }
      />
    </KeyboardAwareBottomSheet>
  );
}

const EFFORT_OPTIONS = [
  { id: '' as MobileEffortLevel, labelKey: 'mobile.effort.default' as const },
  { id: 'low' as MobileEffortLevel, labelKey: 'mobile.effort.low' as const },
  { id: 'medium' as MobileEffortLevel, labelKey: 'mobile.effort.medium' as const },
  { id: 'high' as MobileEffortLevel, labelKey: 'mobile.effort.high' as const },
] as const;

export interface ModelPickerContentProps {
  active?: boolean;
  language: MobileLanguage;
  catalog: MobileModelCatalog | null;
  botSelection?: Record<string, unknown>;
  resolvedSelection?: ResolvedMobileModelSelection;
  activeSelectionKey?: string;
  scopeHint?: string;
  hasOverride?: boolean;
  allowClear?: boolean;
  clearLabel?: string;
  onClear?: () => void;
  promoteLabel?: string;
  onPromoteToDefault?: () => void;
  onSelect: (selection: Record<string, unknown>) => void;
}

/**
 * Reusable inline model/route + reasoning effort picker body (no nested Modal),
 * shared by `ModelPickerModal`, `FlowRunInputSheet`, and `ScheduleEditorModal`.
 */
export function InlineModelPickerContent(props: ModelPickerContentProps) {
  const { theme } = useMobileTheme();

  const activeCatalog = useMemo(() => filterActiveModelCatalog(props.catalog), [props.catalog]);
  const resolved = useMemo(
    () =>
      props.resolvedSelection ??
      resolveEffectiveModelSelection({
        botSelection: props.botSelection,
        catalog: activeCatalog,
        language: props.language,
      }),
    [activeCatalog, props.botSelection, props.language, props.resolvedSelection],
  );

  const [effort, setEffort] = useState<MobileEffortLevel>(resolved.effort);
  const [fast, setFast] = useState(resolved.fast);

  useEffect(() => {
    if (props.active !== false) {
      setEffort(resolved.effort);
      setFast(resolved.fast);
    }
  }, [props.active, resolved.effort, resolved.fast]);

  const effectiveSelectionKey = props.activeSelectionKey ?? resolved.selectionKey;
  const connById = useMemo(
    () => new Map((activeCatalog?.connections ?? []).map((c) => [c.id, c])),
    [activeCatalog?.connections],
  );

  const withEffort = (selection: Record<string, unknown>) => ({
    ...selection,
    ...(effort ? { effort } : {}),
    ...(fast ? { fast: true } : {}),
  });

  const currentEffortText = formatEffortLabel(resolved.effort, props.language, false);
  const currentMetaParts: string[] = [];
  if (resolved.providerName) currentMetaParts.push(resolved.providerName);
  if (resolved.isAcpPlugin && !/\bacp\b/iu.test(resolved.providerName ?? '')) {
    currentMetaParts.push(tMobile(props.language, 'mobile.bots.acpAgentTag'));
  }
  if (resolved.streamingMode === 'step-committed') {
    currentMetaParts.push(tMobile(props.language, 'mobile.bots.stepCommittedOutput'));
  }
  if (currentEffortText) currentMetaParts.push(currentEffortText);
  if (resolved.fast) currentMetaParts.push(tMobile(props.language, 'mobile.bots.fast'));
  if (resolved.source === 'workspace') {
    currentMetaParts.push(tMobile(props.language, 'mobile.bots.workspaceDefault'));
  } else if (resolved.source === 'bot') {
    currentMetaParts.push(tMobile(props.language, 'mobile.bots.botOverride'));
  }

  const routes = activeCatalog?.routes ?? [];
  const models = activeCatalog?.models ?? [];
  const [searchQuery, setSearchQuery] = useState('');

  const pickerRows = useMemo(
    () => buildGroupedModelPickerRows({ routes, models, searchQuery, language: props.language }),
    [models, props.language, routes, searchQuery],
  );

  return (
    <>
      {/* Active model status strip */}
      <View
        style={[
          styles.currentStrip,
          {
            backgroundColor: resolved.unavailable ? theme.colors.dangerBg : theme.colors.background,
            borderBottomColor: theme.colors.border,
          },
        ]}
      >
        <View style={styles.currentHeaderRow}>
          <Text style={{ color: theme.colors.muted, fontSize: 11.5, fontWeight: '600' }}>
            {tMobile(props.language, 'mobile.bots.currentlyUsing')}
          </Text>
          {resolved.unavailable ? (
            <Text style={{ color: theme.colors.dangerFg, fontSize: 11.5, fontWeight: '600' }}>
              {tMobile(props.language, 'mobile.bots.removedOnMacSelectAnother')}
            </Text>
          ) : null}
        </View>
        <Text
          style={{
            color: resolved.unavailable ? theme.colors.dangerFg : theme.colors.text,
            fontSize: 14.5,
            fontWeight: '600',
          }}
          numberOfLines={1}
        >
          {resolved.label}
        </Text>
        {currentMetaParts.length > 0 ? (
          <Text style={{ color: theme.colors.muted, fontSize: 12 }} numberOfLines={1}>
            {currentMetaParts.join(' · ')}
          </Text>
        ) : null}
        {props.scopeHint ? (
          <Text style={{ color: theme.colors.muted, fontSize: 11.5, marginTop: 2 }} numberOfLines={2}>
            {props.scopeHint}
          </Text>
        ) : null}
        {props.promoteLabel && props.onPromoteToDefault ? (
          <Pressable onPress={props.onPromoteToDefault} hitSlop={6} style={{ alignSelf: 'flex-start', marginTop: 4 }}>
            <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: '600' }}>{props.promoteLabel}</Text>
          </Pressable>
        ) : null}
      </View>

      <View style={[styles.effortBar, { borderBottomColor: theme.colors.border }]}>
        <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
          {tMobile(props.language, 'mobile.bots.reasoningEffort')}
        </Text>
        <View style={styles.effortPills}>
          {EFFORT_OPTIONS.map((opt) => {
            const selected = effort === opt.id;
            return (
              <Pressable
                key={opt.id || 'default'}
                onPress={() => setEffort(opt.id)}
                style={[
                  styles.effortChip,
                  {
                    backgroundColor: selected ? theme.colors.selected : theme.colors.quiet,
                    borderColor: selected ? theme.colors.accent : 'transparent',
                  },
                ]}
              >
                <Text
                  style={{
                    color: selected ? theme.colors.accent : theme.colors.textSecondary,
                    fontSize: 12,
                    fontWeight: selected ? '600' : '500',
                  }}
                >
                  {tMobile(props.language, opt.labelKey)}
                </Text>
              </Pressable>
            );
          })}
          <Pressable
            onPress={() => setFast((v) => !v)}
            style={[
              styles.effortChip,
              {
                backgroundColor: fast ? theme.colors.selected : theme.colors.quiet,
                borderColor: fast ? theme.colors.accent : 'transparent',
              },
            ]}
          >
            <Text
              style={{
                color: fast ? theme.colors.accent : theme.colors.textSecondary,
                fontSize: 12,
                fontWeight: fast ? '600' : '500',
              }}
            >
              {tMobile(props.language, 'mobile.bots.fast2', { fast: fast ? ' ✓' : '' })}
            </Text>
          </Pressable>
        </View>
      </View>

      <ModelPickerSearchBar value={searchQuery} onChangeText={setSearchQuery} language={props.language} />

      <FlatList
        data={pickerRows}
        keyExtractor={(item) => item.key}
        style={{ maxHeight: 340 }}
        initialNumToRender={12}
        maxToRenderPerBatch={10}
        windowSize={5}
        ListHeaderComponent={
          props.allowClear && props.onClear ? (
            <Pressable
              testID="chat.modelPicker.clearDefault"
              onPress={props.onClear}
              style={[
                styles.row,
                {
                  backgroundColor: !(props.hasOverride ?? Boolean(props.botSelection))
                    ? theme.colors.selected
                    : 'transparent',
                  borderBottomWidth: StyleSheet.hairlineWidth,
                  borderBottomColor: theme.colors.border,
                },
              ]}
            >
              <Text
                style={{
                  color: !(props.hasOverride ?? Boolean(props.botSelection)) ? theme.colors.accent : theme.colors.text,
                  fontSize: 14.5,
                  fontWeight: !(props.hasOverride ?? Boolean(props.botSelection)) ? '700' : '500',
                  flex: 1,
                }}
                numberOfLines={1}
              >
                {props.clearLabel || tMobile(props.language, 'mobile.flows.followWorkspaceDefault')}
              </Text>
              {!(props.hasOverride ?? Boolean(props.botSelection)) ? (
                <Reicon name="check" color={theme.colors.accent} size={15} boxSize={18} />
              ) : null}
            </Pressable>
          ) : null
        }
        ListEmptyComponent={
          <View style={styles.emptyBox}>
            <Text style={{ color: theme.colors.muted, fontSize: 13.5 }}>
              {tMobile(props.language, 'mobile.bots.noActiveModelsConfiguredOn')}
            </Text>
          </View>
        }
        renderItem={({ item, index: idx }) => {
          if (item.kind === 'header') {
            return <ModelPickerSectionHeader title={item.title} first={idx === 0} />;
          }
          if (item.kind === 'route') {
            const route = item.route;
            const key = `route:${route.id}`;
            const isSelected = effectiveSelectionKey === key;
            return (
              <Pressable
                onPress={() =>
                  props.onSelect(
                    withEffort({
                      kind: route.kind === 'provider' ? 'providerRoute' : 'modelRoute',
                      routeId: route.id,
                    }),
                  )
                }
                style={[
                  styles.row,
                  {
                    backgroundColor: isSelected ? theme.colors.selected : 'transparent',
                    borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                    borderTopColor: theme.colors.border,
                  },
                ]}
              >
                <View style={{ flex: 1 }}>
                  <Text
                    style={{ color: theme.colors.text, fontSize: 14.5, fontWeight: isSelected ? '700' : '600' }}
                    numberOfLines={1}
                  >
                    {route.name}
                  </Text>
                  <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
                    {tMobile(props.language, 'mobile.bots.route')}
                  </Text>
                </View>
                {isSelected ? (
                  <Reicon name="check" color={theme.colors.accent} size={15} boxSize={18} />
                ) : (
                  <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
                )}
              </Pressable>
            );
          }

          const m = item.model;
          const connId = m.connectionId ?? '';
          const key = `direct:${connId}:${m.id}`;
          const isSelected = effectiveSelectionKey === key;
          const metaLine = formatModelConnectionMeta(connId ? connById.get(connId) : undefined, m, props.language);
          return (
            <Pressable
              onPress={() =>
                props.onSelect(
                  withEffort({
                    kind: 'direct',
                    ...(connId ? { connectionId: connId } : {}),
                    modelId: m.id,
                  }),
                )
              }
              style={[
                styles.row,
                {
                  backgroundColor: isSelected ? theme.colors.selected : 'transparent',
                  borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                  borderTopColor: theme.colors.border,
                },
              ]}
            >
              <View style={{ flex: 1 }}>
                <Text
                  style={{ color: theme.colors.text, fontSize: 14.5, fontWeight: isSelected ? '700' : '500' }}
                  numberOfLines={1}
                >
                  {m.label ?? m.name ?? m.id}
                </Text>
                {metaLine ? (
                  <Text style={{ color: theme.colors.muted, fontSize: 12 }} numberOfLines={1}>
                    {metaLine}
                  </Text>
                ) : null}
              </View>
              {isSelected ? (
                <Reicon name="check" color={theme.colors.accent} size={15} boxSize={18} />
              ) : (
                <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
              )}
            </Pressable>
          );
        }}
      />
    </>
  );
}

/** Lightweight model/route + reasoning effort selector modal for remote BOTs (M09 / P1-3). */
export function ModelPickerModal(
  props: ModelPickerContentProps & {
    visible: boolean;
    onClose: () => void;
    onDismiss?: () => void;
  },
) {
  const { theme } = useMobileTheme();
  return (
    <KeyboardAwareBottomSheet
      visible={props.visible}
      onClose={props.onClose}
      onDismiss={props.onDismiss}
      testID="chat.modelPicker"
    >
      <View style={[styles.sheetHead, { borderBottomColor: theme.colors.border }]}>
        <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '700' }}>
          {translateMobile(props.language, 'chatModelPicker')}
        </Text>
        <Pressable onPress={props.onClose} hitSlop={8}>
          <Reicon name="x" color={theme.colors.muted} size={17} />
        </Pressable>
      </View>
      <InlineModelPickerContent
        active={props.visible}
        language={props.language}
        catalog={props.catalog}
        botSelection={props.botSelection}
        resolvedSelection={props.resolvedSelection}
        activeSelectionKey={props.activeSelectionKey}
        scopeHint={props.scopeHint}
        hasOverride={props.hasOverride}
        allowClear={props.allowClear}
        clearLabel={props.clearLabel}
        onClear={props.onClear}
        promoteLabel={props.promoteLabel}
        onPromoteToDefault={props.onPromoteToDefault}
        onSelect={props.onSelect}
      />
    </KeyboardAwareBottomSheet>
  );
}

const styles = StyleSheet.create({
  sheetHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 18,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  errorBanner: {
    paddingHorizontal: 18,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  currentStrip: {
    paddingHorizontal: 18,
    paddingVertical: 12,
    gap: 3,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  currentHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  effortBar: {
    paddingHorizontal: 18,
    paddingVertical: 12,
    gap: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  effortPills: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  effortChip: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: 1,
  },
  newPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 12,
    paddingVertical: 6,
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
    paddingVertical: 14,
  },
  sessionRowActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingRight: 12,
  },
  sessionRowActionBtn: {
    paddingHorizontal: 6,
    paddingVertical: 10,
  },
  renameInput: {
    flex: 1,
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 6,
    fontSize: 14,
  },
  emptyBox: {
    paddingVertical: 32,
    paddingHorizontal: 18,
    alignItems: 'center',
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
  sessionTitleCluster: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  moreRowBtn: {
    width: 36,
    height: 44,
    marginRight: 8,
    alignItems: 'center',
    justifyContent: 'center',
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
});
