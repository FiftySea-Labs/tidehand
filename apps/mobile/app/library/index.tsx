import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type ListRenderItemInfo,
} from 'react-native';
import * as Haptics from 'expo-haptics';
import { type Href, useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useShallow } from 'zustand/react/shallow';
import { useTabletShell } from '../../src/components/AdaptiveTabletShell';
import { LibraryDetailModal } from '../../src/components/LibraryDetailModal';
import { LibrarySendToBotModal } from '../../src/components/LibrarySendToBotModal';
import { Reicon, type ReiconName } from '../../src/components/Reicon';
import { useAdaptiveLayout } from '../../src/components/ResponsiveLayout';
import { useRemoteActions } from '../../src/context/RemoteAppContext';
import {
  MOBILE_LIBRARY_CATEGORIES,
  emptyMobileCategoryCounts,
  formatLibraryBytes,
  formatLibraryRelativeTime,
  groupLibraryItemsByTime,
  resolveLibraryProvenanceRoute,
  type MobileLibraryCategory,
  type MobileLibraryItem,
  type MobileLibrarySortMode,
  type MobileLibrarySourceKind,
  type MobileLibraryTimeBucket,
} from '../../src/features/library/libraryClient';
import { setLibraryComposerHandoff } from '../../src/features/library/libraryHandoffStore';
import {
  canDownloadAttachmentsOnHost,
  canPreviewOrDownloadLibraryItem,
  canStageLibraryToBot,
  canViewLibraryOnHost,
  formatRemoteErrorMessage,
} from '../../src/features/security/aclPermissions';
import { createModalTransitionController } from '../../src/features/ui/modalTransition';
import { tMobile, type MobileLanguage } from '../../src/i18n';
import { useHostSessionStore, useRosterStore } from '../../src/stores/remoteStores';
import { useMobileTheme } from '../../src/theme/ThemeProvider';
import type { MobileTheme } from '../../src/theme/tokens';

type SourceFilterValue = 'all' | MobileLibrarySourceKind | 'workspace_doc';
type LibraryViewMode = 'list' | 'grid';

type LibraryFlatRow =
  | { key: string; kind: 'section'; bucket: MobileLibraryTimeBucket; count: number }
  | { key: string; kind: 'item'; item: MobileLibraryItem; isFirst: boolean; isLast: boolean }
  | { key: string; kind: 'gridRow'; items: MobileLibraryItem[]; columns: number };

const SORT_CYCLE: readonly MobileLibrarySortMode[] = ['newest', 'largest', 'name'];
const SOURCE_FILTERS: readonly SourceFilterValue[] = ['all', 'bot', 'group', 'flow', 'workspace_doc'];

function categoryIcon(category: MobileLibraryCategory, entryKind: MobileLibraryItem['entryKind']): ReiconName {
  if (entryKind === 'workspace_doc') return 'folder';
  switch (category) {
    case 'pdf':
      return 'filePdf';
    case 'spreadsheet':
      return 'table';
    case 'presentation':
      return 'presentation';
    case 'image':
      return 'image';
    case 'media':
      return 'film';
    default:
      return 'fileText';
  }
}

function categoryLabel(cat: 'all' | MobileLibraryCategory, lang: MobileLanguage): string {
  if (cat === 'all') return tMobile(lang, 'mobile.library.allCategories');
  switch (cat) {
    case 'document':
      return tMobile(lang, 'mobile.library.category.document');
    case 'pdf':
      return tMobile(lang, 'mobile.library.category.pdf');
    case 'spreadsheet':
      return tMobile(lang, 'mobile.library.category.spreadsheet');
    case 'presentation':
      return tMobile(lang, 'mobile.library.category.presentation');
    case 'image':
      return tMobile(lang, 'mobile.library.category.image');
    case 'media':
      return tMobile(lang, 'mobile.library.category.media');
    default:
      return tMobile(lang, 'mobile.library.category.other');
  }
}

function sourceFilterLabel(val: SourceFilterValue, lang: MobileLanguage): string {
  if (val === 'all') return tMobile(lang, 'mobile.library.allSources');
  if (val === 'bot') return tMobile(lang, 'mobile.library.sourceKind.bot');
  if (val === 'group') return tMobile(lang, 'mobile.library.sourceKind.group');
  if (val === 'flow') return tMobile(lang, 'mobile.library.sourceKind.flow');
  return tMobile(lang, 'mobile.library.origin.workspace_doc');
}

function sortLabel(sort: MobileLibrarySortMode, lang: MobileLanguage): string {
  if (sort === 'largest') return tMobile(lang, 'mobile.library.sortLargest');
  if (sort === 'name') return tMobile(lang, 'mobile.library.sortName');
  return tMobile(lang, 'mobile.library.sortNewest');
}

function bucketLabel(bucket: MobileLibraryTimeBucket, lang: MobileLanguage): string {
  if (bucket === 'today') return tMobile(lang, 'mobile.library.group.today');
  if (bucket === 'yesterday') return tMobile(lang, 'mobile.library.group.yesterday');
  if (bucket === 'thisWeek') return tMobile(lang, 'mobile.library.group.thisWeek');
  return tMobile(lang, 'mobile.library.group.earlier');
}

function badgeLabel(item: MobileLibraryItem, lang: MobileLanguage): { text: string; accent: boolean; muted: boolean } {
  if (item.status === 'missing') {
    return { text: tMobile(lang, 'mobile.library.badge.missing'), accent: false, muted: true };
  }
  if (item.origin === 'deliverable') {
    return {
      text: tMobile(
        lang,
        item.provenance.sourceKind === 'flow'
          ? 'mobile.library.badge.flowDeliverable'
          : 'mobile.library.badge.deliverable',
      ),
      accent: true,
      muted: false,
    };
  }
  if (item.origin === 'upload')
    return { text: tMobile(lang, 'mobile.library.badge.upload'), accent: false, muted: false };
  if (item.origin === 'generated')
    return { text: tMobile(lang, 'mobile.library.badge.generated'), accent: true, muted: false };
  if (item.origin === 'annotation')
    return { text: tMobile(lang, 'mobile.library.badge.annotation'), accent: false, muted: false };
  if (item.origin === 'artifact')
    return { text: tMobile(lang, 'mobile.library.badge.artifact'), accent: false, muted: false };
  return { text: tMobile(lang, 'mobile.library.badge.workspace_doc'), accent: false, muted: false };
}

function tapLight() {
  if (Platform.OS === 'ios') {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
  }
}

const LibraryListRow = React.memo(function LibraryListRow(props: {
  item: MobileLibraryItem;
  isFirst: boolean;
  isLast: boolean;
  language: MobileLanguage;
  theme: MobileTheme;
  onPress: (item: MobileLibraryItem) => void;
}) {
  const { item, isFirst, isLast, language, theme } = props;
  const badge = badgeLabel(item, language);
  const relTime = formatLibraryRelativeTime(item.createdAt, language);
  const metaLine = [item.provenance.sourceName, formatLibraryBytes(item.bytes), relTime].filter(Boolean).join(' · ');

  return (
    <Pressable
      onPress={() => props.onPress(item)}
      style={({ pressed }) => [
        styles.listRow,
        {
          backgroundColor: pressed ? theme.colors.selected : theme.colors.surface,
          borderColor: theme.colors.border,
          borderTopWidth: StyleSheet.hairlineWidth,
          borderBottomWidth: isLast ? StyleSheet.hairlineWidth : 0,
          borderTopLeftRadius: isFirst ? 20 : 0,
          borderTopRightRadius: isFirst ? 20 : 0,
          borderBottomLeftRadius: isLast ? 20 : 0,
          borderBottomRightRadius: isLast ? 20 : 0,
          marginBottom: isLast ? 14 : 0,
          opacity: item.status === 'missing' ? 0.68 : 1,
        },
      ]}
      testID={`library.item.${item.id}`}
    >
      <View style={[styles.typeBadge, { backgroundColor: theme.colors.quiet }]}>
        <Reicon name={categoryIcon(item.category, item.entryKind)} color={theme.colors.textSecondary} size={18} />
      </View>

      <View style={{ flex: 1, minWidth: 0 }}>
        <Text
          style={{
            color: theme.colors.text,
            fontSize: theme.typography.base + 0.5,
            fontWeight: '600',
          }}
          numberOfLines={1}
        >
          {item.name}
        </Text>
        <Text
          style={{
            color: theme.colors.muted,
            fontSize: theme.typography.base - 1.5,
            marginTop: 3,
          }}
          numberOfLines={1}
        >
          {metaLine}
        </Text>
      </View>

      <View
        style={[
          styles.originPill,
          {
            backgroundColor: badge.accent
              ? theme.colors.selected
              : badge.muted
                ? theme.colors.warningBg
                : theme.colors.quiet,
          },
        ]}
      >
        <Text
          style={{
            color: badge.accent
              ? theme.colors.accent
              : badge.muted
                ? theme.colors.warningFg
                : theme.colors.textSecondary,
            fontSize: 11,
            fontWeight: '600',
          }}
          numberOfLines={1}
        >
          {badge.text}
        </Text>
      </View>
    </Pressable>
  );
});

const LibraryGridCard = React.memo(function LibraryGridCard(props: {
  item: MobileLibraryItem;
  language: MobileLanguage;
  theme: MobileTheme;
  onPress: (item: MobileLibraryItem) => void;
}) {
  const { item, language, theme } = props;
  const badge = badgeLabel(item, language);

  return (
    <Pressable
      onPress={() => props.onPress(item)}
      style={({ pressed }) => [
        styles.gridCard,
        {
          backgroundColor: pressed ? theme.colors.selected : theme.colors.surface,
          borderColor: theme.colors.border,
          opacity: item.status === 'missing' ? 0.68 : 1,
        },
      ]}
      testID={`library.gridItem.${item.id}`}
    >
      <View style={[styles.gridCover, { backgroundColor: theme.colors.quiet }]}>
        <Reicon
          name={categoryIcon(item.category, item.entryKind)}
          color={theme.colors.textSecondary}
          size={24}
          boxSize={36}
        />
        <View style={[styles.gridBadge, { backgroundColor: theme.colors.surface }]}>
          <Text
            style={{
              color: badge.accent ? theme.colors.accent : theme.colors.textSecondary,
              fontSize: 10.5,
              fontWeight: '600',
            }}
            numberOfLines={1}
          >
            {badge.text}
          </Text>
        </View>
      </View>

      <View style={styles.gridMeta}>
        <Text style={{ color: theme.colors.text, fontSize: 13.5, fontWeight: '600' }} numberOfLines={1}>
          {item.name}
        </Text>
        <Text style={{ color: theme.colors.muted, fontSize: 11.5, marginTop: 2 }} numberOfLines={1}>
          {item.provenance.sourceName} · {formatLibraryBytes(item.bytes)}
        </Text>
      </View>
    </Pressable>
  );
});

const rowKeyExtractor = (row: LibraryFlatRow) => row.key;

/**
 * Full-screen Mobile Workspace Library (`/library`).
 * Aggregates L1 managed attachments/deliverables/run artifacts and L2 allowlisted
 * BOT workspace docs via `library-v1` while enforcing M18 ACL boundaries on host.
 */
export default function MobileLibraryScreen() {
  const router = useRouter();
  const adaptive = useAdaptiveLayout();
  const shell = useTabletShell();
  const { theme } = useMobileTheme();
  const { language, connectionState, effectiveAcl, hostCapabilities } = useHostSessionStore(
    useShallow((s) => ({
      language: s.language,
      connectionState: s.connectionState,
      effectiveAcl: s.effectiveAcl,
      hostCapabilities: s.hostCapabilities,
    })),
  );
  const bots = useRosterStore((s) => s.bots);
  const {
    listLibrary,
    previewLibraryItem,
    stageLibraryItemToBot,
    downloadAttachment,
    downloadArtifact,
    downloadAttachmentPreview,
    downloadArtifactPreview,
  } = useRemoteActions();

  const [queryInput, setQueryInput] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [category, setCategory] = useState<'all' | MobileLibraryCategory>('all');
  const [sourceFilter, setSourceFilter] = useState<SourceFilterValue>('all');
  const [sort, setSort] = useState<MobileLibrarySortMode>('newest');
  const [viewMode, setViewMode] = useState<LibraryViewMode>('list');

  const [items, setItems] = useState<MobileLibraryItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | undefined>(undefined);
  const [totalCount, setTotalCount] = useState(0);
  const [byCategory, setByCategory] = useState<Record<MobileLibraryCategory, number>>(emptyMobileCategoryCounts);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const [selectedItem, setSelectedItem] = useState<MobileLibraryItem | null>(null);
  const [sendTargetItem, setSendTargetItem] = useState<MobileLibraryItem | null>(null);
  const modalTransitionRef = useRef(createModalTransitionController());
  const requestSeqRef = useRef(0);

  useEffect(() => {
    const ctrl = modalTransitionRef.current;
    return () => ctrl.cancel();
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(queryInput.trim()), 220);
    return () => clearTimeout(timer);
  }, [queryInput]);

  const isOnline = connectionState.kind === 'online';
  const hostSupportsLibrary = canViewLibraryOnHost(hostCapabilities);
  const allowPreview = canPreviewOrDownloadLibraryItem(effectiveAcl, hostCapabilities);
  const allowDownload = canDownloadAttachmentsOnHost(effectiveAcl, hostCapabilities);
  const hasWritableBot = useMemo(
    () => bots.some((b) => !b.archived && canStageLibraryToBot(effectiveAcl, b.id, hostCapabilities)),
    [bots, effectiveAcl, hostCapabilities],
  );

  const fetchPage = useCallback(
    async (opts: { append?: boolean; cursor?: string; refresh?: boolean } = {}) => {
      if (!isOnline || !hostSupportsLibrary) {
        setLoading(false);
        setRefreshing(false);
        setLoadingMore(false);
        return;
      }
      const seq = ++requestSeqRef.current;
      if (opts.append) setLoadingMore(true);
      else if (opts.refresh) setRefreshing(true);
      else setLoading(true);
      setErrorText(null);

      try {
        const res = await listLibrary({
          query: debouncedQuery || undefined,
          category: category === 'all' ? undefined : category,
          sourceKind:
            sourceFilter === 'bot' || sourceFilter === 'group' || sourceFilter === 'flow' ? sourceFilter : undefined,
          origin: sourceFilter === 'workspace_doc' ? 'workspace_doc' : undefined,
          sort,
          cursor: opts.cursor,
          limit: 50,
          refresh: opts.refresh,
        });
        if (seq !== requestSeqRef.current) return;
        setItems((prev) => (opts.append ? [...prev, ...res.items] : res.items));
        setNextCursor(res.nextCursor);
        setTotalCount(res.facets.total);
        setByCategory(res.facets.byCategory);
      } catch (err) {
        if (seq !== requestSeqRef.current) return;
        setErrorText(formatRemoteErrorMessage(err, language));
      } finally {
        if (seq === requestSeqRef.current) {
          setLoading(false);
          setRefreshing(false);
          setLoadingMore(false);
        }
      }
    },
    [category, debouncedQuery, hostSupportsLibrary, isOnline, language, listLibrary, sort, sourceFilter],
  );

  useEffect(() => {
    void fetchPage();
  }, [fetchPage]);

  const visibleCategories = useMemo<Array<'all' | MobileLibraryCategory>>(() => {
    const list: Array<'all' | MobileLibraryCategory> = ['all'];
    for (const cat of MOBILE_LIBRARY_CATEGORIES) {
      if (byCategory[cat] > 0 || category === cat) {
        list.push(cat);
      }
    }
    return list;
  }, [byCategory, category]);

  const hasActiveFilter = Boolean(debouncedQuery || category !== 'all' || sourceFilter !== 'all');

  const clearFilters = useCallback(() => {
    tapLight();
    setQueryInput('');
    setDebouncedQuery('');
    setCategory('all');
    setSourceFilter('all');
  }, []);

  const cycleSort = useCallback(() => {
    tapLight();
    setSort((prev) => {
      const idx = SORT_CYCLE.indexOf(prev);
      return SORT_CYCLE[(idx + 1) % SORT_CYCLE.length]!;
    });
  }, []);

  const handleOpenItem = useCallback((item: MobileLibraryItem) => {
    tapLight();
    setSelectedItem(item);
  }, []);

  const handleOpenSource = useCallback(
    (item: MobileLibraryItem) => {
      const target = resolveLibraryProvenanceRoute(item);
      setSelectedItem(null);
      if (target) {
        router.push(target as Href);
      }
    },
    [router],
  );

  const handleRequestSendToBot = useCallback((item: MobileLibraryItem) => {
    setSelectedItem(null);
    modalTransitionRef.current.scheduleAfterDismiss(() => {
      setSendTargetItem(item);
    });
  }, []);

  const handleConfirmSendToBot = useCallback(
    async (params: { item: MobileLibraryItem; targetBotId: string; sessionMode: 'current' | 'new'; note: string }) => {
      const staged = await stageLibraryItemToBot(params.item.id, params.targetBotId);
      setLibraryComposerHandoff({
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        createdAt: Date.now(),
        targetBotId: params.targetBotId,
        sessionMode: params.sessionMode,
        note: params.note || undefined,
        attachment: staged.attachment,
      });
      setSendTargetItem(null);
      router.push(`/bots/${encodeURIComponent(params.targetBotId)}` as Href);
    },
    [router, stageLibraryItemToBot],
  );

  const gridColumns = adaptive.libraryGridColumns;

  const flatRows = useMemo<LibraryFlatRow[]>(() => {
    if (items.length === 0) return [];
    const groups = sort === 'newest' ? groupLibraryItemsByTime(items) : [{ bucket: 'earlier' as const, items }];
    const rows: LibraryFlatRow[] = [];

    for (const group of groups) {
      if (sort === 'newest') {
        rows.push({
          key: `sec:${group.bucket}`,
          kind: 'section',
          bucket: group.bucket,
          count: group.items.length,
        });
      }
      if (viewMode === 'list') {
        const len = group.items.length;
        for (let i = 0; i < len; i++) {
          const item = group.items[i]!;
          rows.push({
            key: `item:${group.bucket}:${item.id}`,
            kind: 'item',
            item,
            isFirst: i === 0,
            isLast: i === len - 1,
          });
        }
      } else {
        for (let i = 0; i < group.items.length; i += gridColumns) {
          const slice = group.items.slice(i, i + gridColumns);
          rows.push({
            key: `grid:${group.bucket}:${slice.map((s) => s.id).join(',')}`,
            kind: 'gridRow',
            items: slice,
            columns: gridColumns,
          });
        }
      }
    }
    return rows;
  }, [gridColumns, items, sort, viewMode]);

  const renderRow = useCallback(
    ({ item: row }: ListRenderItemInfo<LibraryFlatRow>) => {
      if (row.kind === 'section') {
        return (
          <View style={styles.sectionHeader}>
            <Text style={{ color: theme.colors.muted, fontSize: 12.5, fontWeight: '600' }}>
              {bucketLabel(row.bucket, language)}
            </Text>
          </View>
        );
      }
      if (row.kind === 'gridRow') {
        return (
          <View style={styles.gridRow}>
            {row.items.map((entry) => (
              <LibraryGridCard key={entry.id} item={entry} language={language} theme={theme} onPress={handleOpenItem} />
            ))}
            {row.items.length < row.columns
              ? Array.from({ length: row.columns - row.items.length }).map((_, idx) => (
                  <View key={`pad-${idx}`} style={{ flex: 1 }} />
                ))
              : null}
          </View>
        );
      }
      return (
        <LibraryListRow
          item={row.item}
          isFirst={row.isFirst}
          isLast={row.isLast}
          language={language}
          theme={theme}
          onPress={handleOpenItem}
        />
      );
    },
    [handleOpenItem, language, theme],
  );

  return (
    <SafeAreaView
      style={[styles.screen, { backgroundColor: theme.colors.background }]}
      edges={['top', 'bottom']}
      testID="library.screen"
    >
      {/* Top navigation header */}
      <View
        style={[
          styles.topShell,
          {
            paddingHorizontal: adaptive.horizontalPadding,
            maxWidth: adaptive.isWide ? adaptive.maxContentWidth : undefined,
          },
        ]}
      >
        <View style={styles.headerRow}>
          {!shell.geometry.showRail ? (
            <Pressable
              onPress={() => {
                tapLight();
                if (router.canGoBack()) router.back();
                else router.replace('/(tabs)/bots');
              }}
              hitSlop={10}
              style={styles.backBtn}
              testID="library.backButton"
            >
              <Reicon name="back" color={theme.colors.text} size={20} boxSize={24} />
            </Pressable>
          ) : null}

          <View style={styles.titleWrap}>
            <Text style={{ color: theme.colors.text, fontSize: 20, fontWeight: '700', letterSpacing: -0.3 }}>
              {tMobile(language, 'mobile.library.title')}
            </Text>
            {totalCount > 0 ? (
              <Text style={{ color: theme.colors.muted, fontSize: 13, fontWeight: '500' }}>
                {tMobile(language, 'mobile.library.countItems', { count: totalCount })}
              </Text>
            ) : null}
          </View>

          <View style={styles.headerActions}>
            <Pressable
              onPress={cycleSort}
              style={[styles.sortPill, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
              testID="library.sortButton"
            >
              <Text style={{ color: theme.colors.textSecondary, fontSize: 12, fontWeight: '600' }}>
                {sortLabel(sort, language)}
              </Text>
            </Pressable>

            <Pressable
              onPress={() => {
                tapLight();
                setViewMode((v) => (v === 'list' ? 'grid' : 'list'));
              }}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel={tMobile(
                language,
                viewMode === 'list' ? 'mobile.library.viewGrid' : 'mobile.library.viewList',
              )}
              style={[styles.iconPill, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
              testID="library.viewToggleButton"
            >
              <Reicon name={viewMode === 'list' ? 'grid' : 'list'} color={theme.colors.text} size={16} boxSize={20} />
            </Pressable>
          </View>
        </View>

        {/* Pill search box */}
        <View style={[styles.searchBox, { backgroundColor: theme.colors.quiet, borderRadius: theme.radius.pill }]}>
          <Reicon name="search" color={theme.colors.muted} size={16} boxSize={20} />
          <TextInput
            value={queryInput}
            onChangeText={setQueryInput}
            placeholder={tMobile(language, 'mobile.library.searchPlaceholder')}
            placeholderTextColor={theme.colors.muted}
            returnKeyType="search"
            autoCorrect={false}
            style={{ flex: 1, color: theme.colors.text, fontSize: 14.5, paddingVertical: 8 }}
            testID="library.searchInput"
          />
          {queryInput.length > 0 ? (
            <Pressable onPress={() => setQueryInput('')} hitSlop={8}>
              <Reicon name="x" color={theme.colors.muted} size={14} boxSize={18} />
            </Pressable>
          ) : null}
        </View>

        {/* Category pills */}
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.filterStrip}
          style={{ flexGrow: 0 }}
        >
          {visibleCategories.map((cat) => {
            const active = category === cat;
            return (
              <Pressable
                key={cat}
                onPress={() => {
                  tapLight();
                  setCategory(cat);
                }}
                style={[
                  styles.filterPill,
                  {
                    backgroundColor: active ? theme.colors.text : theme.colors.quiet,
                    borderRadius: theme.radius.pill,
                  },
                ]}
                testID={`library.category.${cat}`}
              >
                <Text
                  style={{
                    color: active ? theme.colors.background : theme.colors.textSecondary,
                    fontSize: 12.5,
                    fontWeight: active ? '600' : '500',
                  }}
                >
                  {categoryLabel(cat, language)}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>

        {/* Source filter strip */}
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.sourceStrip}
          style={{ flexGrow: 0 }}
        >
          {SOURCE_FILTERS.map((sf) => {
            const active = sourceFilter === sf;
            return (
              <Pressable
                key={sf}
                onPress={() => {
                  tapLight();
                  setSourceFilter(sf);
                }}
                style={[
                  styles.sourcePill,
                  {
                    backgroundColor: active ? theme.colors.selected : 'transparent',
                    borderColor: active ? theme.colors.accent : theme.colors.border,
                    borderRadius: theme.radius.pill,
                  },
                ]}
                testID={`library.source.${sf}`}
              >
                <Text
                  style={{
                    color: active ? theme.colors.accent : theme.colors.muted,
                    fontSize: 12,
                    fontWeight: active ? '600' : '500',
                  }}
                >
                  {sourceFilterLabel(sf, language)}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      </View>

      {errorText ? (
        <View
          style={[
            styles.errorBar,
            { backgroundColor: theme.colors.dangerBg, marginHorizontal: adaptive.horizontalPadding },
          ]}
        >
          <Text style={{ color: theme.colors.dangerFg, fontSize: 13 }}>{errorText}</Text>
        </View>
      ) : null}

      {!isOnline ? (
        <View style={styles.emptyBox}>
          <Reicon name="wifi" color={theme.colors.muted} size={28} boxSize={40} />
          <Text style={{ color: theme.colors.muted, fontSize: 14, marginTop: 10, textAlign: 'center' }}>
            {tMobile(language, 'mobile.library.hostOffline')}
          </Text>
        </View>
      ) : !hostSupportsLibrary ? (
        <View style={styles.emptyBox}>
          <Reicon name="library" color={theme.colors.muted} size={28} boxSize={40} />
          <Text style={{ color: theme.colors.muted, fontSize: 14, marginTop: 10, textAlign: 'center' }}>
            {tMobile(language, 'mobile.library.hostUnsupported')}
          </Text>
        </View>
      ) : loading && items.length === 0 ? (
        <View style={styles.emptyBox}>
          <ActivityIndicator color={theme.colors.accent} />
        </View>
      ) : (
        <FlatList
          data={flatRows}
          keyExtractor={rowKeyExtractor}
          renderItem={renderRow}
          contentContainerStyle={{
            paddingHorizontal: adaptive.horizontalPadding,
            paddingTop: 6,
            paddingBottom: 28,
            width: '100%',
            maxWidth: adaptive.isWide ? adaptive.maxContentWidth : undefined,
            alignSelf: 'center',
          }}
          keyboardDismissMode="on-drag"
          keyboardShouldPersistTaps="handled"
          onEndReachedThreshold={0.4}
          onEndReached={() => {
            if (nextCursor && !loadingMore && !loading) {
              void fetchPage({ append: true, cursor: nextCursor });
            }
          }}
          refreshControl={
            <RefreshControl
              refreshing={refreshing}
              onRefresh={() => void fetchPage({ refresh: true })}
              tintColor={theme.colors.accent}
            />
          }
          ListFooterComponent={
            loadingMore ? (
              <View style={{ paddingVertical: 16, alignItems: 'center' }}>
                <ActivityIndicator size="small" color={theme.colors.accent} />
              </View>
            ) : null
          }
          ListEmptyComponent={
            <View style={styles.emptyBox}>
              <Reicon name="library" color={theme.colors.muted} size={28} boxSize={40} />
              <Text style={{ color: theme.colors.muted, fontSize: 14, marginTop: 10, textAlign: 'center' }}>
                {tMobile(language, hasActiveFilter ? 'mobile.library.emptyFiltered' : 'mobile.library.empty')}
              </Text>
              {hasActiveFilter ? (
                <Pressable
                  onPress={clearFilters}
                  style={[styles.clearBtn, { backgroundColor: theme.colors.quiet, borderRadius: theme.radius.pill }]}
                  testID="library.clearFiltersButton"
                >
                  <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '600' }}>
                    {tMobile(language, 'mobile.library.clearFilters')}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          }
        />
      )}

      <LibraryDetailModal
        item={selectedItem}
        language={language}
        canPreview={allowPreview}
        canDownload={allowDownload}
        canSendToBot={hasWritableBot}
        onFetchPreview={previewLibraryItem}
        onDownloadAttachment={downloadAttachment}
        onDownloadArtifact={downloadArtifact}
        onDownloadAttachmentPreview={downloadAttachmentPreview}
        onDownloadArtifactPreview={downloadArtifactPreview}
        onOpenSource={handleOpenSource}
        onSendToBot={handleRequestSendToBot}
        onClose={() => setSelectedItem(null)}
        onDismiss={() => modalTransitionRef.current.notifyDismissed()}
      />

      <LibrarySendToBotModal
        item={sendTargetItem}
        language={language}
        bots={bots}
        effectiveAcl={effectiveAcl}
        hostCapabilities={hostCapabilities}
        onConfirm={handleConfirmSendToBot}
        onClose={() => setSendTargetItem(null)}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  topShell: {
    width: '100%',
    alignSelf: 'center',
    paddingTop: 6,
    paddingBottom: 6,
    gap: 10,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  backBtn: {
    width: 34,
    height: 34,
    alignItems: 'center',
    justifyContent: 'center',
    marginLeft: -6,
  },
  titleWrap: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'baseline',
    gap: 8,
  },
  headerActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  sortPill: {
    paddingHorizontal: 11,
    paddingVertical: 7,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  iconPill: {
    width: 34,
    height: 34,
    borderRadius: 17,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  searchBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
  },
  filterStrip: {
    gap: 8,
    paddingVertical: 2,
  },
  filterPill: {
    paddingHorizontal: 13,
    paddingVertical: 6.5,
  },
  sourceStrip: {
    gap: 6,
    paddingBottom: 2,
  },
  sourcePill: {
    paddingHorizontal: 11,
    paddingVertical: 5,
    borderWidth: StyleSheet.hairlineWidth,
  },
  errorBar: {
    marginBottom: 8,
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderRadius: 12,
  },
  sectionHeader: {
    paddingHorizontal: 4,
    paddingTop: 8,
    paddingBottom: 8,
  },
  listRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 13,
    borderLeftWidth: StyleSheet.hairlineWidth,
    borderRightWidth: StyleSheet.hairlineWidth,
    borderCurve: 'continuous',
  },
  typeBadge: {
    width: 38,
    height: 38,
    borderRadius: 11,
    borderCurve: 'continuous',
    alignItems: 'center',
    justifyContent: 'center',
  },
  originPill: {
    paddingHorizontal: 8,
    paddingVertical: 3.5,
    borderRadius: 999,
    maxWidth: 84,
  },
  gridRow: {
    flexDirection: 'row',
    gap: 10,
    marginBottom: 10,
  },
  gridCard: {
    flex: 1,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 16,
    borderCurve: 'continuous',
    overflow: 'hidden',
  },
  gridCover: {
    height: 92,
    alignItems: 'center',
    justifyContent: 'center',
    position: 'relative',
  },
  gridBadge: {
    position: 'absolute',
    top: 8,
    right: 8,
    paddingHorizontal: 7,
    paddingVertical: 3,
    borderRadius: 999,
  },
  gridMeta: {
    paddingHorizontal: 11,
    paddingVertical: 10,
  },
  emptyBox: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 64,
    paddingHorizontal: 28,
  },
  clearBtn: {
    marginTop: 14,
    paddingHorizontal: 16,
    paddingVertical: 9,
  },
});
