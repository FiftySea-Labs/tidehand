import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
import { formatSessionDisplayTitle } from '@tidehand/remote-protocol';
import type { ConversationRuntimeState, SessionFilterTab } from '@tidehand/composer-kit';
import { KeyboardAwareBottomSheet } from '../../components/KeyboardAwareBottomSheet';
import { Reicon } from '../../components/Reicon';
import { tMobile, translateMobile, type MobileLanguage } from '../../i18n';
import type { MobileTheme } from '../../theme/tokens';
import { formatRemoteErrorMessage } from '../security/aclPermissions';
import type { MobileProjectConversationSummary } from './projectClient';
import { MobileProjectConvActionPanel } from './MobileProjectConvActionPanel';
import { mobileProjectConversationsStyles as styles } from './mobileProjectConversationsStyles';
import {
  buildMobileConversationRows,
  formatCompactMobileConvTime,
  partitionAndFilterProjectConversations,
  resolveProjectConversationState,
  type MobileConversationBucketKey,
  type MobileConversationListRow,
} from './projectConversationHelpers';

export interface MobileProjectConversationsListProps {
  theme: MobileTheme;
  language: MobileLanguage;
  conversations: readonly MobileProjectConversationSummary[];
  boundMembers?: ReadonlyArray<{ kind: 'bot' | 'group'; id: string; name: string }>;
  activeSessionId?: string;
  draftSessionId?: string;
  openedFileRelPath?: string;
  canManageSessions?: boolean;
  /** Read-only members can still export Markdown when online (matches BOT SessionSwitcherModal). */
  canExportSessions?: boolean;
  canSaveToNote?: boolean;
  /** True when rendered inside the bottom sheet (caps FlatList height); false in iPad full-height rail. */
  inSheet?: boolean;
  /** Reset local search/filter/menu state when this value flips from true -> false. */
  active?: boolean;
  onSelectConversation: (conv: MobileProjectConversationSummary) => void;
  onSearchConversations?: (query: string) => Promise<MobileProjectConversationSummary[]>;
  onStop?: (conv: MobileProjectConversationSummary) => Promise<void> | void;
  onTogglePin?: (conv: MobileProjectConversationSummary, nextPinned: boolean) => Promise<void> | void;
  onRename?: (conv: MobileProjectConversationSummary, title: string) => Promise<void> | void;
  onMarkRead?: (conv: MobileProjectConversationSummary) => Promise<void> | void;
  onCompact?: (conv: MobileProjectConversationSummary) => Promise<void> | void;
  onExport?: (conv: MobileProjectConversationSummary) => Promise<void> | void;
  onSaveToNote?: (
    conv: MobileProjectConversationSummary,
    options?: { suppressToast?: boolean },
  ) => Promise<string | undefined> | void;
  onOpenInFullPage?: (conv: MobileProjectConversationSummary) => void;
  onOpenRefFile?: (relPath: string) => void;
  onArchive?: (conv: MobileProjectConversationSummary, options?: { suppressToast?: boolean }) => Promise<void> | void;
  onRestore?: (conv: MobileProjectConversationSummary, options?: { suppressToast?: boolean }) => Promise<void> | void;
  onDelete?: (conv: MobileProjectConversationSummary) => Promise<void> | void;
  onCleanupEmpty?: (
    targets: readonly MobileProjectConversationSummary[],
    options?: { suppressToast?: boolean },
  ) => Promise<{ removed: number; failed: number } | void> | void;
}

/**
 * Shared project conversation list body with full Desktop & BOT parity:
 * debounced message-body search, 4-way status filter pills, multi-member & current-file
 * filtering, Pinned + recency buckets, compact tabular timestamps, collapsible
 * Automation & source records, Reicon action panel, and redundant empty-chat cleanup.
 */
export function MobileProjectConversationsList(props: MobileProjectConversationsListProps) {
  const { theme, language } = props;
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [serverHits, setServerHits] = useState<{ query: string; rows: MobileProjectConversationSummary[] } | null>(
    null,
  );
  const [filterTab, setFilterTab] = useState<SessionFilterTab>('all');
  const [entityFilter, setEntityFilter] = useState<string>('all');
  const [filterCurrentFile, setFilterCurrentFile] = useState(false);
  const [showSystem, setShowSystem] = useState(false);
  const [menuSessionId, setMenuSessionId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [cleaningEmpty, setCleaningEmpty] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [sheetNotice, setSheetNotice] = useState<{
    id: string;
    text: string;
    actionLabel?: string;
    onAction?: () => void;
  } | null>(null);
  const [searchRefreshTick, setSearchRefreshTick] = useState(0);
  const searchSeqRef = useRef(0);
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearSheetNotice = useCallback(() => {
    if (noticeTimerRef.current) {
      clearTimeout(noticeTimerRef.current);
      noticeTimerRef.current = null;
    }
    setSheetNotice(null);
  }, []);

  const showSheetNotice = useCallback(
    (notice: { id: string; text: string; actionLabel?: string; onAction?: () => void }, durationMs = 5000) => {
      if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
      setSheetNotice(notice);
      noticeTimerRef.current = setTimeout(() => {
        noticeTimerRef.current = null;
        setSheetNotice(null);
      }, durationMs);
    },
    [],
  );

  useEffect(() => () => clearSheetNotice(), [clearSheetNotice]);

  useEffect(() => {
    if (props.active === false) {
      setQuery('');
      setDebouncedQuery('');
      setServerHits(null);
      setFilterTab('all');
      setEntityFilter('all');
      setFilterCurrentFile(false);
      setShowSystem(false);
      setMenuSessionId(null);
      setEditingId(null);
      setEditTitle('');
      setBusyId(null);
      setErrorText(null);
      clearSheetNotice();
    }
  }, [clearSheetNotice, props.active]);

  useEffect(() => {
    if (!props.openedFileRelPath && filterCurrentFile) {
      setFilterCurrentFile(false);
    }
  }, [filterCurrentFile, props.openedFileRelPath]);

  // Debounced server-side message-body search with freshness guard.
  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      setDebouncedQuery('');
      setServerHits(null);
      return;
    }
    const timer = setTimeout(() => setDebouncedQuery(trimmed), 180);
    return () => clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    const q = debouncedQuery.trim();
    if (!q || !props.onSearchConversations) return;
    const seq = ++searchSeqRef.current;
    let cancelled = false;
    void props
      .onSearchConversations(q)
      .then((rows) => {
        if (!cancelled && seq === searchSeqRef.current) {
          setServerHits({ query: q, rows });
        }
      })
      .catch(() => {
        // Gracefully keep local title/member/file matches if host search fails.
      });
    return () => {
      cancelled = true;
    };
  }, [debouncedQuery, props.onSearchConversations, searchRefreshTick]);

  const showMemberFilters = (props.boundMembers?.length ?? 0) > 1;
  const showScopeRow = showMemberFilters || Boolean(props.openedFileRelPath);
  const trimmedQuery = query.trim();
  const hasSearchQuery = trimmedQuery.length > 0;
  const isServerFresh = Boolean(hasSearchQuery && serverHits && serverHits.query === trimmedQuery);

  const sourceConversations = useMemo(
    () => (isServerFresh && serverHits ? serverHits.rows : props.conversations),
    [isServerFresh, props.conversations, serverHits],
  );

  const partitioned = useMemo(
    () =>
      partitionAndFilterProjectConversations({
        conversations: sourceConversations,
        filterTab,
        query,
        entityFilter: showMemberFilters ? entityFilter : 'all',
        fileRelPathFilter: filterCurrentFile ? props.openedFileRelPath : undefined,
        activeSessionId: props.activeSessionId,
        draftSessionId: props.draftSessionId,
      }),
    [
      entityFilter,
      filterCurrentFile,
      filterTab,
      props.activeSessionId,
      props.draftSessionId,
      props.openedFileRelPath,
      query,
      showMemberFilters,
      sourceConversations,
    ],
  );

  const globalRemovableEmpty = useMemo(
    () =>
      partitionAndFilterProjectConversations({
        conversations: props.conversations,
        filterTab: 'all',
        query: '',
        activeSessionId: props.activeSessionId,
      }).removableEmptyConversations,
    [props.activeSessionId, props.conversations],
  );

  const primaryList = useMemo(
    () => (filterTab === 'archived' ? partitioned.visibleArchivedConversations : partitioned.visibleChatConversations),
    [filterTab, partitioned.visibleArchivedConversations, partitioned.visibleChatConversations],
  );

  const listRows = useMemo(() => buildMobileConversationRows(primaryList, filterTab), [filterTab, primaryList]);

  const systemSectionExpanded = showSystem || (hasSearchQuery && partitioned.visibleSystemConversations.length > 0);

  const runRowTask = useCallback(
    async (sessionId: string, task: () => Promise<void> | void) => {
      setBusyId(sessionId);
      setErrorText(null);
      try {
        await task();
        if (debouncedQuery.trim()) {
          setSearchRefreshTick((n) => n + 1);
        }
      } catch (err) {
        setErrorText(formatRemoteErrorMessage(err, language));
      } finally {
        setBusyId(null);
      }
    },
    [debouncedQuery, language],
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
  const timeLabels = useMemo(
    () => ({
      justNow: tMobile(language, 'format.relative.justNow'),
      yesterday: tMobile(language, 'common.time.yesterday'),
    }),
    [language],
  );

  const bucketLabel = useCallback(
    (bucket: MobileConversationBucketKey): string => {
      if (bucket === 'pinned') return tMobile(language, 'common.session.groupPinned');
      if (bucket === 'today') return tMobile(language, 'mobile.projects.convGroupToday');
      if (bucket === 'last7Days') return tMobile(language, 'mobile.projects.convGroupLast7Days');
      return tMobile(language, 'mobile.projects.convGroupEarlier');
    },
    [language],
  );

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
      const sourceTag =
        conv.purpose === 'schedule'
          ? tMobile(language, 'mobile.bots.schedule')
          : conv.purpose === 'call'
            ? tMobile(language, 'mobile.bots.delegation')
            : conv.purpose === 'channel'
              ? tMobile(language, 'mobile.bots.channel')
              : null;

      const primaryRef = conv.referencedRelPaths[0]?.split('/').pop();
      const metaParts: string[] = [];
      if (showMemberFilters || conv.kind === 'group') {
        metaParts.push(conv.entityName);
      }
      if (conv.matchedSnippet) {
        metaParts.push(conv.matchedSnippet);
      } else if (primaryRef) {
        metaParts.push(primaryRef);
      } else if (conv.hasHandoffSummary) {
        metaParts.push(tMobile(language, 'mobile.projects.rolloverShort'));
      }

      const compactTime = formatCompactMobileConvTime(conv.updatedAt, Date.now(), timeLabels);
      const hasRowActions = Boolean(canExport || canManage || props.onOpenInFullPage || props.onOpenRefFile);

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
                    <View style={styles.rowTitleTop}>
                      <Text
                        style={{
                          flex: 1,
                          color: theme.colors.text,
                          fontSize: 14,
                          fontWeight: active ? '600' : '400',
                        }}
                        numberOfLines={1}
                      >
                        {sourceTag ? `[${sourceTag}] ` : ''}
                        {formatSessionDisplayTitle(
                          conv.title,
                          tMobile(language, 'common.session.defaultTitle'),
                          conv.titleSource,
                          conv.entityName,
                        )}
                      </Text>
                      {compactTime ? (
                        <Text style={[styles.timeText, { color: theme.colors.muted }]}>{compactTime}</Text>
                      ) : null}
                    </View>
                    {metaParts.length > 0 ? (
                      <Text style={{ color: theme.colors.muted, fontSize: 11.5 }} numberOfLines={1}>
                        {metaParts.join(' · ')}
                      </Text>
                    ) : null}
                  </View>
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
                  ) : null}
                  {active ? <Reicon name="check" color={theme.colors.accent} size={14} boxSize={16} /> : null}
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
            <MobileProjectConvActionPanel
              theme={theme}
              language={language}
              conv={conv}
              runtimeState={st}
              isSystem={isSystem}
              canManage={canManage}
              canExport={canExport}
              canSaveToNote={Boolean(props.canSaveToNote)}
              onCloseMenu={() => setMenuSessionId(null)}
              onRunTask={(task) => void runRowTask(conv.sessionId, task)}
              onStop={props.onStop ? () => props.onStop?.(conv) : undefined}
              onTogglePin={props.onTogglePin ? () => props.onTogglePin?.(conv, !conv.pinned) : undefined}
              onStartRename={
                props.onRename
                  ? () => {
                      setErrorText(null);
                      setEditingId(conv.sessionId);
                      setEditTitle(conv.title || '');
                    }
                  : undefined
              }
              onMarkRead={props.onMarkRead ? () => props.onMarkRead?.(conv) : undefined}
              onCompact={props.onCompact ? () => props.onCompact?.(conv) : undefined}
              onExport={props.onExport ? () => props.onExport?.(conv) : undefined}
              onSaveToNote={
                props.onSaveToNote
                  ? async () => {
                      const savedPath = await props.onSaveToNote?.(conv, { suppressToast: Boolean(props.inSheet) });
                      if (props.inSheet && savedPath) {
                        showSheetNotice(
                          {
                            id: `saved:${savedPath}`,
                            text: tMobile(language, 'mobile.projects.convSavedToNote', { path: savedPath }),
                            actionLabel: props.onOpenRefFile ? tMobile(language, 'common.action.open') : undefined,
                            onAction: props.onOpenRefFile
                              ? () => {
                                  clearSheetNotice();
                                  props.onOpenRefFile?.(savedPath);
                                }
                              : undefined,
                          },
                          4500,
                        );
                      }
                    }
                  : undefined
              }
              onOpenInFullPage={props.onOpenInFullPage ? () => props.onOpenInFullPage?.(conv) : undefined}
              onOpenRefFile={
                props.onOpenRefFile && conv.referencedRelPaths[0]
                  ? () => props.onOpenRefFile?.(conv.referencedRelPaths[0]!)
                  : undefined
              }
              onArchive={
                props.onArchive
                  ? async () => {
                      await props.onArchive?.(conv, { suppressToast: Boolean(props.inSheet) });
                      if (props.inSheet) {
                        showSheetNotice(
                          {
                            id: `archive:${conv.sessionId}`,
                            text: tMobile(language, 'mobile.projects.convArchivedToast'),
                            actionLabel: props.onRestore ? tMobile(language, 'common.action.undo') : undefined,
                            onAction: props.onRestore
                              ? () => {
                                  clearSheetNotice();
                                  void runRowTask(conv.sessionId, async () => {
                                    await props.onRestore?.({ ...conv, archived: true }, { suppressToast: true });
                                    showSheetNotice(
                                      {
                                        id: `restored:${conv.sessionId}`,
                                        text: tMobile(language, 'mobile.projects.convRestoredToast'),
                                      },
                                      2500,
                                    );
                                  });
                                }
                              : undefined,
                          },
                          5000,
                        );
                      }
                    }
                  : undefined
              }
              onRestore={
                props.onRestore
                  ? async () => {
                      await props.onRestore?.(conv, { suppressToast: Boolean(props.inSheet) });
                      if (props.inSheet) {
                        showSheetNotice(
                          {
                            id: `restored:${conv.sessionId}`,
                            text: tMobile(language, 'mobile.projects.convRestoredToast'),
                          },
                          2500,
                        );
                      }
                    }
                  : undefined
              }
              onDelete={props.onDelete ? () => props.onDelete?.(conv) : undefined}
            />
          ) : null}
        </View>
      );
    },
    [
      busyId,
      canExport,
      canManage,
      clearSheetNotice,
      commitRename,
      editTitle,
      editingId,
      language,
      menuSessionId,
      props,
      runRowTask,
      showMemberFilters,
      showSheetNotice,
      stateDotColor,
      theme,
      timeLabels,
    ],
  );

  const renderFlatListItem = useCallback(
    ({ item }: ListRenderItemInfo<MobileConversationListRow>) => {
      if (item.kind === 'header') {
        return (
          <View style={styles.groupHeader}>
            <Text style={[styles.groupHeaderText, { color: theme.colors.muted }]}>{bucketLabel(item.bucket)}</Text>
          </View>
        );
      }
      return renderConversationRow(item.conv, item.isFirstInGroup ? 0 : 1);
    },
    [bucketLabel, renderConversationRow, theme.colors.muted],
  );

  const keyExtractor = useCallback((row: MobileConversationListRow) => row.key, []);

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
  const showCleanupRow =
    canManage && Boolean(props.onCleanupEmpty) && filterTab === 'all' && globalRemovableEmpty.length >= 2;

  return (
    <View style={props.inSheet ? undefined : styles.railContainer}>
      <View style={[styles.searchFilterWrap, { borderBottomColor: theme.colors.border }]}>
        <View style={[styles.searchBox, { backgroundColor: theme.colors.quiet }]}>
          <Reicon name="search" color={theme.colors.muted} size={14} boxSize={18} />
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder={tMobile(language, 'mobile.projects.convSearchPlaceholder')}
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

        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={styles.filterPillsRow}
        >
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

        {showScopeRow ? (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={styles.filterPillsRow}
          >
            {showMemberFilters && props.boundMembers ? (
              <>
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
                    {tMobile(language, 'mobile.projects.allMembers')}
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
              </>
            ) : null}
            {props.openedFileRelPath ? (
              <Pressable
                onPress={() => {
                  void Haptics.selectionAsync().catch(() => {});
                  setFilterCurrentFile((v) => !v);
                }}
                style={[
                  styles.memberChip,
                  styles.fileFilterChip,
                  {
                    backgroundColor: filterCurrentFile ? theme.colors.selected : 'transparent',
                    borderColor: filterCurrentFile ? theme.colors.accent : theme.colors.border,
                  },
                ]}
              >
                <Reicon
                  name="file"
                  color={filterCurrentFile ? theme.colors.text : theme.colors.muted}
                  size={11}
                  boxSize={14}
                />
                <Text
                  style={{
                    fontSize: 11.5,
                    fontWeight: filterCurrentFile ? '600' : '500',
                    color: filterCurrentFile ? theme.colors.text : theme.colors.muted,
                  }}
                >
                  {tMobile(language, 'mobile.projects.convFilterCurrentFile')}
                </Text>
              </Pressable>
            ) : null}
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

      {sheetNotice ? (
        <View
          testID="projectHistory.sheetNotice"
          style={[
            styles.noticeBanner,
            { backgroundColor: theme.colors.surfaceL2, borderBottomColor: theme.colors.border },
          ]}
        >
          <Text style={{ flex: 1, color: theme.colors.text, fontSize: 12.5 }} numberOfLines={2}>
            {sheetNotice.text}
          </Text>
          {sheetNotice.actionLabel && sheetNotice.onAction ? (
            <Pressable onPress={sheetNotice.onAction} hitSlop={8} testID="projectHistory.sheetNoticeAction">
              <Text style={{ color: theme.colors.accent, fontSize: 12.5, fontWeight: '600' }}>
                {sheetNotice.actionLabel}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      <FlatList
        data={listRows}
        extraData={`${props.activeSessionId ?? ''}:${editingId ?? ''}:${busyId ?? ''}:${editTitle}:${menuSessionId ?? ''}:${filterTab}:${systemSectionExpanded}:${cleaningEmpty}`}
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
          showSystemFooter || showCleanupRow ? (
            <View>
              {showSystemFooter ? (
                <>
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
                </>
              ) : null}
              {showCleanupRow ? (
                <Pressable
                  disabled={cleaningEmpty}
                  onPress={() => {
                    const count = globalRemovableEmpty.length;
                    Alert.alert(
                      tMobile(language, 'mobile.projects.convCleanupEmptyTitle'),
                      tMobile(language, 'mobile.projects.convCleanupEmptyDesc', { count }),
                      [
                        { text: tMobile(language, 'common.action.cancel'), style: 'cancel' },
                        {
                          text: tMobile(language, 'common.action.delete'),
                          style: 'destructive',
                          onPress: () => {
                            setCleaningEmpty(true);
                            setErrorText(null);
                            void Promise.resolve(
                              props.onCleanupEmpty?.(globalRemovableEmpty, { suppressToast: Boolean(props.inSheet) }),
                            )
                              .then((res) => {
                                if (debouncedQuery.trim()) setSearchRefreshTick((n) => n + 1);
                                if (props.inSheet && res && res.removed > 0) {
                                  showSheetNotice(
                                    {
                                      id: `cleanup:${res.removed}`,
                                      text: tMobile(language, 'mobile.projects.convCleanupEmptyDone', {
                                        count: res.removed,
                                      }),
                                    },
                                    3000,
                                  );
                                }
                              })
                              .catch((err) => {
                                setErrorText(formatRemoteErrorMessage(err, language));
                              })
                              .finally(() => setCleaningEmpty(false));
                          },
                        },
                      ],
                    );
                  }}
                  style={[
                    styles.systemToggleRow,
                    { borderTopColor: theme.colors.border, opacity: cleaningEmpty ? 0.5 : 1 },
                  ]}
                >
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                    <Reicon name="trash" color={theme.colors.dangerFg} size={13} boxSize={16} />
                    <Text style={{ color: theme.colors.dangerFg, fontSize: 12.5, fontWeight: '500' }}>
                      {tMobile(language, 'mobile.projects.convCleanupEmpty', { count: globalRemovableEmpty.length })}
                    </Text>
                  </View>
                </Pressable>
              ) : null}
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
  openedFileRelPath?: string;
  canCreateNewChat: boolean;
  canExportSessions?: boolean;
  canSaveToNote?: boolean;
  onSelectConversation: (conv: MobileProjectConversationSummary) => void;
  onCreateNewChat: () => void;
  onSearchConversations?: (query: string) => Promise<MobileProjectConversationSummary[]>;
  onStop?: (conv: MobileProjectConversationSummary) => Promise<void> | void;
  onTogglePin?: (conv: MobileProjectConversationSummary, nextPinned: boolean) => Promise<void> | void;
  onRename?: (conv: MobileProjectConversationSummary, title: string) => Promise<void> | void;
  onMarkRead?: (conv: MobileProjectConversationSummary) => Promise<void> | void;
  onCompact?: (conv: MobileProjectConversationSummary) => Promise<void> | void;
  onExport?: (conv: MobileProjectConversationSummary) => Promise<void> | void;
  onSaveToNote?: (
    conv: MobileProjectConversationSummary,
    options?: { suppressToast?: boolean },
  ) => Promise<string | undefined> | void;
  onOpenInFullPage?: (conv: MobileProjectConversationSummary) => void;
  onOpenRefFile?: (relPath: string) => void;
  onArchive?: (conv: MobileProjectConversationSummary, options?: { suppressToast?: boolean }) => Promise<void> | void;
  onRestore?: (conv: MobileProjectConversationSummary, options?: { suppressToast?: boolean }) => Promise<void> | void;
  onDelete?: (conv: MobileProjectConversationSummary) => Promise<void> | void;
  onCleanupEmpty?: (
    targets: readonly MobileProjectConversationSummary[],
    options?: { suppressToast?: boolean },
  ) => Promise<{ removed: number; failed: number } | void> | void;
  onClose: () => void;
}) {
  const { theme, language } = props;

  return (
    <KeyboardAwareBottomSheet visible={props.visible} onClose={props.onClose} testID="projectHistory.sheet">
      <View style={[styles.grabber, { backgroundColor: theme.colors.fieldBorder }]} />
      <View style={[styles.sheetHead, { borderBottomColor: theme.colors.border }]}>
        <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '700' }}>
          {translateMobile(language, 'chatSessions')}
        </Text>
        <View style={styles.sheetHeadRight}>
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
          <Pressable
            onPress={props.onClose}
            hitSlop={8}
            testID="projectHistory.close"
            accessibilityLabel={tMobile(language, 'common.action.close')}
            style={styles.closeBtn}
          >
            <Reicon name="x" color={theme.colors.muted} size={16} boxSize={20} />
          </Pressable>
        </View>
      </View>

      <MobileProjectConversationsList
        theme={theme}
        language={language}
        conversations={props.conversations}
        boundMembers={props.boundMembers}
        activeSessionId={props.activeSessionId}
        draftSessionId={props.draftSessionId}
        openedFileRelPath={props.openedFileRelPath}
        canManageSessions={props.canCreateNewChat}
        canExportSessions={props.canExportSessions}
        canSaveToNote={props.canSaveToNote}
        inSheet
        active={props.visible}
        onSelectConversation={(conv) => {
          props.onSelectConversation(conv);
          props.onClose();
        }}
        onSearchConversations={props.onSearchConversations}
        onStop={props.onStop}
        onTogglePin={props.onTogglePin}
        onRename={props.onRename}
        onMarkRead={props.onMarkRead}
        onCompact={props.onCompact}
        onExport={props.onExport}
        onSaveToNote={props.onSaveToNote}
        onOpenInFullPage={
          props.onOpenInFullPage
            ? (conv) => {
                props.onClose();
                props.onOpenInFullPage?.(conv);
              }
            : undefined
        }
        onOpenRefFile={
          props.onOpenRefFile
            ? (relPath) => {
                props.onClose();
                props.onOpenRefFile?.(relPath);
              }
            : undefined
        }
        onArchive={props.onArchive}
        onRestore={props.onRestore}
        onDelete={props.onDelete}
        onCleanupEmpty={props.onCleanupEmpty}
      />
    </KeyboardAwareBottomSheet>
  );
}
