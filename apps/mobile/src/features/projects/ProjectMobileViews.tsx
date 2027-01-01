import type { ReactNode } from 'react';
import type { DirectoryState } from './projectFolderLoad';
import { normalizeProjectFolderRelDir } from '@tidehand/composer-kit';
import { useMemo, useState, useSyncExternalStore } from 'react';
import { ActivityIndicator, Keyboard, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Reicon, type ReiconName } from '../../components/Reicon';
import { SafeModal } from '../../components/SafeModal';
import { translateForMobile, type MobileLanguage } from '../../i18n';
import { MOBILE_OVERLAY_COLORS, type MobileTheme } from '../../theme/tokens';
import { ProjectFileTypePicker } from './ProjectFileTypePicker';
import { MobileProjectCalendarView } from './MobileProjectCalendarView';
import { MobileProjectFolderTable } from './MobileProjectFolderTable';
import { MobileProjectGalleryView } from './MobileProjectGalleryView';
import type { MobileProjectBatchImageOcrResult } from './projectMediaClient';
import type {
  MobileProjectCompileFormat,
  MobileProjectTimelineListResult,
  MobileProjectWordCountSummary,
} from './projectV6Client';
import type {
  MobileProjectConversationSummary,
  MobileProjectDirResponse,
  MobileProjectFileEntry,
  MobileProjectFrontmatterValue,
  MobileProjectSearchFileHit,
} from './projectClient';
import {
  extractMobileProjectHostScope,
  getMobileProjectFolderViewPrefsEpoch,
  readMobileProjectFolderViewPref,
  saveMobileProjectFolderViewPref,
  subscribeMobileProjectFolderViewPrefs,
} from './projectFolderViewPrefs';
import { isProjectImageExt } from './projectMediaClient';
import { projectMobileViewStyles as styles } from './projectMobileViewStyles';
import { MobilePadProjectTreePane, MobilePhonePathAndPinnedHeader } from './tree/MobileProjectTreePane';
import { resolveProjectEntryIcon } from './tree/projectPinnedDirsStore';
import type { MobileProjectTreeController } from './tree/useMobileProjectTree';

export { MobileProjectFileViewer } from './MobileProjectFileViewer';
export { MobileProjectTasksView } from './MobileProjectTasksView';

function iconForFile(entry: { kind?: 'file' | 'dir'; ext: string }): ReiconName {
  return resolveProjectEntryIcon(entry);
}

function GhostBtn(p: {
  theme: MobileTheme;
  label: string;
  onPress: () => void;
  primary?: boolean;
  filled?: boolean;
  disabled?: boolean;
}) {
  const c = p.theme.colors;
  return (
    <Pressable
      disabled={p.disabled}
      onPress={p.onPress}
      style={[
        styles.ghostBtn,
        { borderColor: c.border, backgroundColor: p.filled ? c.surfaceL2 : undefined, opacity: p.disabled ? 0.5 : 1 },
      ]}
    >
      <Text style={[styles.ghostBtnText, { color: p.primary ? c.text : c.textSecondary }]}>{p.label}</Text>
    </Pressable>
  );
}

function NeutralCta(p: { theme: MobileTheme; label: string; onPress: () => void; disabled?: boolean }) {
  const c = p.theme.colors;
  return (
    <Pressable
      disabled={p.disabled}
      onPress={p.onPress}
      style={[styles.neutralCta, { backgroundColor: c.ctaNeutral, opacity: p.disabled ? 0.5 : 1 }]}
    >
      <Text style={[styles.neutralCtaText, { color: c.onCtaNeutral }]}>{p.label}</Text>
    </Pressable>
  );
}

function QuietPill(p: { theme: MobileTheme; label: string }) {
  return (
    <View style={[styles.pill, { backgroundColor: p.theme.colors.quiet }]}>
      <Text style={[styles.pillText, { color: p.theme.colors.muted }]}>{p.label}</Text>
    </View>
  );
}

export function MobileProjectFileBrowser(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  projectId?: string;
  hostId?: string;
  fenceKey?: string;
  useTree?: boolean;
  tree?: MobileProjectTreeController;
  pinnedDirs?: readonly string[];
  rootPinnedFiles?: readonly MobileProjectFileEntry[];
  immutableDirs?: readonly string[];
  relDir: string;
  dirData: MobileProjectDirResponse | null;
  directoryState?: DirectoryState;
  onRetryDirectory?: () => void;
  syncAction?: ReactNode;
  selectedRelPath?: string;
  filter?: 'all' | 'md' | 'pdf' | 'media' | 'sheet';
  sort?: 'name' | 'recent';
  searchQuery?: string;
  searchState?: 'pending' | 'ready' | 'failed' | 'offline';
  searchHits?: MobileProjectSearchFileHit[];
  searchConversations?: MobileProjectConversationSummary[];
  topTags?: Array<{ tag: string; count: number }>;
  supportsSearch?: boolean;
  supportsV6?: boolean;
  wordCountSummary?: MobileProjectWordCountSummary | null;
  defaultFolderView?: 'list' | 'table' | 'gallery' | 'calendar';
  dailyNotePathTemplate?: string;
  canEdit?: boolean;
  canAddFiles?: boolean;
  isOwner?: boolean;
  uploadingProgress?: { fileName: string; percent: number } | null;
  onFilterChange?: (next: 'all' | 'md' | 'pdf' | 'media' | 'sheet') => void;
  onSortToggle?: () => void;
  onSearchChange?: (q: string) => void;
  canCreateOffline?: boolean;
  onOpenCreate?: () => void;
  onAddFiles?: (source: 'camera' | 'photos' | 'files' | 'scan') => void;
  onLoadThumb?: (relPath: string) => Promise<{ dataUrl: string }>;
  onLoadTimeline?: (params: {
    projectId: string;
    relDir: string;
    dateField?: string;
    dateFrom?: string;
    dateTo?: string;
  }) => Promise<MobileProjectTimelineListResult>;
  onCreateDailyForDate?: (isoDate: string) => Promise<void>;
  onCompileShare?: (format: MobileProjectCompileFormat) => Promise<void>;
  onBatchOcrImages?: (params: {
    relPaths: string[];
    outputMode: 'per_image' | 'merged_note';
    mergedNoteRelPath?: string;
    mergeStrategy?: 'replace_block' | 'append_block';
    startIndex?: number;
  }) => Promise<MobileProjectBatchImageOcrResult>;
  onPatchFrontmatter?: (
    entry: MobileProjectFileEntry,
    key: string,
    value: MobileProjectFrontmatterValue | null,
  ) => Promise<void>;
  onNavigateDir: (relDir: string) => void;
  onSelectFile: (entry: MobileProjectFileEntry) => void;
  onOpenSearchHit?: (relPath: string) => void;
  onSelectSearchConversation?: (conv: MobileProjectConversationSummary) => void;
  onEntryMenu?: (entry: MobileProjectFileEntry) => void;
}) {
  const { theme, language, dirData } = props;
  const c = theme.colors;
  const t = translateForMobile(language);
  const [viewModeOverride, setViewModeOverride] = useState<{
    scopeKey: string;
    epoch: number;
    mode: 'list' | 'table' | 'gallery' | 'calendar';
  } | null>(null);
  const [compiling, setCompiling] = useState(false);
  const [compileSheetOpen, setCompileSheetOpen] = useState(false);
  const [searchFocused, setSearchFocused] = useState(false);
  const insets = useSafeAreaInsets();
  const prefsEpoch = useSyncExternalStore(subscribeMobileProjectFolderViewPrefs, getMobileProjectFolderViewPrefsEpoch);

  const hostScope = extractMobileProjectHostScope(props.hostId, props.fenceKey);
  const folderScopeKey = props.projectId
    ? `${hostScope}::${props.projectId}::${normalizeProjectFolderRelDir(props.relDir)}`
    : '';
  const savedFolderPref = useMemo(
    () => (props.projectId ? readMobileProjectFolderViewPref(hostScope, props.projectId, props.relDir) : null),
    [hostScope, props.projectId, props.relDir, prefsEpoch],
  );
  const viewMode: 'list' | 'table' | 'gallery' | 'calendar' =
    viewModeOverride && viewModeOverride.scopeKey === folderScopeKey && viewModeOverride.epoch === prefsEpoch
      ? viewModeOverride.mode
      : savedFolderPref?.viewMode
        ? savedFolderPref.viewMode
        : props.defaultFolderView === 'calendar' && !props.supportsV6
          ? 'list'
          : (props.defaultFolderView ?? 'list');
  const [filterBarWidth, setFilterBarWidth] = useState(0);
  const compactControls = filterBarWidth > 0 && filterBarWidth < 380;
  const compactSort = filterBarWidth > 0 && filterBarWidth < 284 && Boolean(props.onFilterChange && props.onSortToggle);
  const searchQuery = props.searchQuery ?? '';
  const isSearching = searchQuery.trim().length > 0;
  const filter = props.filter ?? 'all';
  const sort = props.sort ?? 'name';
  const canEdit = Boolean(props.canEdit ?? props.canAddFiles);

  const fmColumns = (() => {
    const keys = new Set<string>();
    for (const entry of dirData?.entries ?? []) {
      for (const k of Object.keys(entry.frontmatter ?? {})) if (k !== 'title') keys.add(k);
    }
    return [...keys].slice(0, 6);
  })();
  const hasFrontmatterTable = fmColumns.length > 0;
  const hasGalleryImages =
    Boolean(props.onLoadThumb && props.projectId) &&
    (dirData?.entries ?? []).some((e) => e.kind === 'file' && isProjectImageExt(e.ext));
  const hasCalendarView = Boolean(props.supportsV6 && props.projectId && props.onLoadTimeline);
  const activeMode =
    viewMode === 'calendar' && hasCalendarView
      ? 'calendar'
      : viewMode === 'table' && hasFrontmatterTable
        ? 'table'
        : viewMode === 'gallery' && hasGalleryImages
          ? 'gallery'
          : 'list';
  const availableModes = (
    [
      ['list', 'list', true],
      ['table', 'table', hasFrontmatterTable],
      ['gallery', 'grid', hasGalleryImages],
      ['calendar', 'calendar', hasCalendarView],
    ] as const
  ).filter(([, , enabled]) => enabled);
  const cycleViewMode = () => {
    if (availableModes.length <= 1) return;
    const curIdx = availableModes.findIndex(([m]) => m === activeMode);
    const next = availableModes[(curIdx + 1) % availableModes.length]![0];
    setViewModeOverride({ scopeKey: folderScopeKey, epoch: prefsEpoch, mode: next });
    if (props.projectId) {
      saveMobileProjectFolderViewPref(hostScope, props.projectId, props.relDir, { viewMode: next });
    }
  };
  const activeModeIcon: ReiconName =
    activeMode === 'calendar'
      ? 'calendar'
      : activeMode === 'table'
        ? 'table'
        : activeMode === 'gallery'
          ? 'grid'
          : 'list';
  const runCompileFormat = (fmt: MobileProjectCompileFormat) => {
    setCompileSheetOpen(false);
    if (!props.onCompileShare || compiling) return;
    setCompiling(true);
    void props.onCompileShare(fmt).finally(() => setCompiling(false));
  };
  const promptCompileShare = () => {
    if (!props.onCompileShare || compiling) return;
    setCompileSheetOpen(true);
  };
  const wordSummary = props.wordCountSummary;
  const wordTargetPercent =
    wordSummary?.targetWords && wordSummary.targetWords > 0
      ? Math.min(100, Math.round((wordSummary.totalWords / wordSummary.targetWords) * 100))
      : undefined;
  const pinnedFiles = props.rootPinnedFiles ?? dirData?.pinnedEntries ?? [];
  const pinnedDirs = props.pinnedDirs ?? [];
  const usePadInlineTree = Boolean(props.useTree && props.tree && !props.relDir && activeMode === 'list');
  const rowStyle = (relPath: string) => [
    styles.browserRow,
    { backgroundColor: props.selectedRelPath === relPath ? c.selected : 'transparent' },
  ];

  return (
    <ScrollView contentContainerStyle={[styles.listPad, { gap: 4 }]} keyboardShouldPersistTaps="handled">
      {props.supportsSearch !== false && props.onSearchChange ? (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          <View style={[styles.searchRow, { flex: 1, backgroundColor: c.surfaceL2, borderColor: c.fieldBorder }]}>
            <Reicon name="search" color={c.muted} size={14} boxSize={18} />
            <TextInput
              value={searchQuery}
              onChangeText={props.onSearchChange}
              onFocus={() => setSearchFocused(true)}
              onBlur={() => setSearchFocused(false)}
              placeholder={t(compactControls ? 'mobile.projects.compactSearch' : 'mobile.projects.searchPlaceholder')}
              placeholderTextColor={c.muted}
              style={[styles.searchInput, { color: c.text }]}
            />
            {isSearching ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t('mobile.projects.clearSearch')}
                onPress={() => {
                  Keyboard.dismiss();
                  props.onSearchChange?.('');
                }}
                hitSlop={8}
              >
                <Reicon name="closeCircle" color={c.muted} size={13} boxSize={16} />
              </Pressable>
            ) : null}
          </View>
          {props.syncAction}
        </View>
      ) : (
        (props.syncAction ?? null)
      )}

      {props.supportsSearch !== false &&
      props.onSearchChange &&
      (searchFocused || isSearching) &&
      (props.topTags?.length ?? 0) > 0 ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={styles.filterPills}
        >
          {(props.topTags ?? []).slice(0, 8).map((item) => (
            <Pressable
              key={item.tag}
              onPress={() => props.onSearchChange?.(`tag:${item.tag}`)}
              style={[
                styles.filterChip,
                {
                  backgroundColor: searchQuery === `tag:${item.tag}` ? c.selected : c.surfaceL2,
                  borderColor: c.border,
                },
              ]}
            >
              <Text style={[styles.pillText, { color: c.textSecondary }]}>
                #{item.tag} ({item.count})
              </Text>
            </Pressable>
          ))}
        </ScrollView>
      ) : null}

      {isSearching ? (
        props.searchState === 'pending' ? (
          <ActivityIndicator style={{ marginTop: 24 }} color={c.muted} />
        ) : (props.searchHits?.length ?? 0) === 0 && (props.searchConversations?.length ?? 0) === 0 ? (
          <Text style={[styles.emptyText, { color: c.muted }]}>
            {t(
              props.searchState === 'failed'
                ? 'mobile.projects.searchFailed'
                : props.searchState === 'offline'
                  ? 'mobile.projects.searchOffline'
                  : 'mobile.projects.noSearchResults',
            )}
          </Text>
        ) : (
          <>
            {(props.searchHits?.length ?? 0) > 0 ? (
              <View style={styles.sectionBlock}>
                {(props.searchConversations?.length ?? 0) > 0 ? (
                  <Text style={[styles.sectionLabel, { color: c.muted }]}>
                    {t('mobile.projects.searchFilesHeading')}
                  </Text>
                ) : null}
                {(props.searchHits ?? []).map((hit) => (
                  <Pressable
                    key={hit.relPath}
                    onPress={() => props.onOpenSearchHit?.(hit.relPath)}
                    style={rowStyle(hit.relPath)}
                  >
                    <Reicon name={iconForFile(hit)} color={c.textSecondary} size={15} boxSize={20} />
                    <View style={styles.flexGap2}>
                      <Text style={[styles.fileName, { color: c.text }]} numberOfLines={1}>
                        {hit.title}
                      </Text>
                      <Text style={[styles.metaText, { color: c.muted }]} numberOfLines={1}>
                        {hit.relPath}
                        {hit.snippet ? ` · ${hit.snippet}` : ''}
                      </Text>
                    </View>
                  </Pressable>
                ))}
              </View>
            ) : null}
            {(props.searchConversations?.length ?? 0) > 0 ? (
              <View style={styles.sectionBlock}>
                <Text style={[styles.sectionLabel, { color: c.muted }]}>
                  {t('mobile.projects.searchConversationsHeading')}
                </Text>
                {(props.searchConversations ?? []).map((conv) => (
                  <Pressable
                    key={conv.sessionId}
                    onPress={() => props.onSelectSearchConversation?.(conv)}
                    style={[styles.fileRow, { backgroundColor: c.surfaceL2, borderColor: c.border }]}
                  >
                    <Reicon
                      name={conv.kind === 'group' ? 'users' : 'bots'}
                      color={c.textSecondary}
                      size={15}
                      boxSize={20}
                    />
                    <View style={styles.flexGap2}>
                      <Text style={[styles.fileName, { color: c.text }]} numberOfLines={1}>
                        {conv.title}
                      </Text>
                      <Text style={[styles.metaText, { color: c.muted }]} numberOfLines={1}>
                        {conv.entityName}
                        {conv.messageCount > 0 ? ` · ${conv.messageCount}` : ''}
                      </Text>
                    </View>
                  </Pressable>
                ))}
              </View>
            ) : null}
          </>
        )
      ) : (
        <>
          {props.uploadingProgress ? (
            <View style={[styles.uploadRail, { borderLeftColor: c.accent }]}>
              <Text style={[styles.metaText, { color: c.textSecondary }]} numberOfLines={1}>
                {t('mobile.projects.uploadingFile', {
                  name: props.uploadingProgress.fileName,
                  percent: props.uploadingProgress.percent,
                })}
              </Text>
              <View style={[styles.uploadBar, { backgroundColor: c.quiet, overflow: 'hidden' }]}>
                <View
                  style={[
                    styles.uploadBar,
                    {
                      backgroundColor: c.accent,
                      width: `${Math.max(4, Math.min(100, props.uploadingProgress.percent))}%`,
                    },
                  ]}
                />
              </View>
            </View>
          ) : null}

          {props.onFilterChange ||
          props.onSortToggle ||
          availableModes.length > 1 ||
          ((canEdit || props.canCreateOffline) && props.onOpenCreate) ? (
            <View
              style={styles.filterBarRow}
              onLayout={(e) => {
                const w = Math.round(e.nativeEvent.layout.width);
                if (w > 0 && Math.abs(w - filterBarWidth) > 4) setFilterBarWidth(w);
              }}
            >
              {props.onFilterChange ? (
                <ProjectFileTypePicker
                  key={props.fenceKey}
                  value={filter}
                  onSelect={props.onFilterChange}
                  sort={sort}
                  onSortToggle={compactSort ? props.onSortToggle : undefined}
                  theme={theme}
                  language={language}
                />
              ) : (
                <View style={{ flex: 1 }} />
              )}
              {availableModes.length > 1 ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={cycleViewMode}
                  accessibilityLabel={t(
                    activeMode === 'calendar'
                      ? 'mobile.projects.viewCalendar'
                      : activeMode === 'table'
                        ? 'mobile.projects.viewTable'
                        : activeMode === 'gallery'
                          ? 'mobile.projects.viewGallery'
                          : 'mobile.projects.viewList',
                  )}
                  style={[styles.compactIconBtn, { backgroundColor: activeMode !== 'list' ? c.selected : undefined }]}
                >
                  <Reicon name={activeModeIcon} color={c.textSecondary} size={16} boxSize={20} />
                </Pressable>
              ) : null}
              {props.onSortToggle && !compactSort ? (
                compactControls ? (
                  <Pressable
                    accessibilityRole="button"
                    onPress={props.onSortToggle}
                    accessibilityLabel={t(sort === 'name' ? 'mobile.projects.sortRecent' : 'mobile.projects.sortName')}
                    style={[styles.compactIconBtn, { backgroundColor: sort === 'recent' ? c.selected : undefined }]}
                  >
                    <Reicon
                      name={sort === 'recent' ? 'clock' : 'arrowDown'}
                      color={c.textSecondary}
                      size={13}
                      boxSize={16}
                    />
                  </Pressable>
                ) : (
                  <GhostBtn
                    theme={theme}
                    label={t(sort === 'name' ? 'mobile.projects.sortName' : 'mobile.projects.sortRecent')}
                    onPress={props.onSortToggle}
                  />
                )
              ) : null}
              {props.supportsV6 && props.onCompileShare ? (
                <Pressable
                  disabled={compiling}
                  onPress={promptCompileShare}
                  accessibilityLabel={t('mobile.projects.compileAndShare')}
                  style={[styles.compactIconBtn, { opacity: compiling ? 0.5 : 1 }]}
                >
                  <Reicon name="share" color={c.textSecondary} size={13} boxSize={18} />
                </Pressable>
              ) : null}
              {(canEdit || props.canCreateOffline) && props.onOpenCreate ? (
                compactControls ? (
                  <Pressable
                    onPress={props.onOpenCreate}
                    accessibilityLabel={t('mobile.projects.addFiles')}
                    style={styles.compactIconBtn}
                  >
                    <Reicon name="plus" color={c.text} size={14} boxSize={18} />
                  </Pressable>
                ) : (
                  <GhostBtn theme={theme} label="+" primary onPress={props.onOpenCreate} />
                )
              ) : null}
            </View>
          ) : null}

          {props.directoryState === 'cached' ? (
            <Pressable accessibilityRole="button" onPress={props.onRetryDirectory} style={{ paddingVertical: 8 }}>
              <Text style={{ color: c.muted }}>
                {t('mobile.projects.folderCache')} · {t('common.action.retry')}
              </Text>
            </Pressable>
          ) : null}
          {wordSummary && wordSummary.fileCount > 0 ? (
            <View style={{ gap: 5, paddingHorizontal: 2, paddingVertical: 2 }}>
              <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                <Text style={[styles.metaText, { color: c.muted, fontVariant: ['tabular-nums'] }]}>
                  {t(
                    wordSummary.fileCount === 1
                      ? wordSummary.totalWords === 1
                        ? 'mobile.projects.wordCountSummaryOneFileOneWord'
                        : 'mobile.projects.wordCountSummaryOneFile'
                      : wordSummary.totalWords === 1
                        ? 'mobile.projects.wordCountSummaryOneWord'
                        : 'mobile.projects.wordCountSummary',
                    {
                      files: wordSummary.fileCount.toLocaleString(),
                      words: wordSummary.totalWords.toLocaleString(),
                    },
                  )}
                </Text>
                {wordTargetPercent !== undefined && wordSummary.targetWords ? (
                  <Text style={[styles.metaText, { color: c.textSecondary, fontVariant: ['tabular-nums'] }]}>
                    {t('mobile.projects.wordCountTarget', {
                      words: wordSummary.totalWords.toLocaleString(),
                      target: wordSummary.targetWords.toLocaleString(),
                      percent: wordTargetPercent,
                    })}
                  </Text>
                ) : null}
              </View>
              {wordTargetPercent !== undefined ? (
                <View style={{ height: 2, borderRadius: 2, backgroundColor: c.border, overflow: 'hidden' }}>
                  <View style={{ height: 2, width: `${wordTargetPercent}%`, backgroundColor: c.accent }} />
                </View>
              ) : null}
            </View>
          ) : null}

          {usePadInlineTree && dirData ? (
            <MobilePadProjectTreePane
              theme={theme}
              language={language}
              tree={props.tree!}
              rootEntries={dirData.entries}
              pinnedFiles={pinnedFiles}
              immutableDirs={props.immutableDirs}
              selectedRelPath={props.selectedRelPath}
              canEdit={canEdit}
              isOwner={props.isOwner}
              onSelectFile={props.onSelectFile}
              onEntryMenu={props.onEntryMenu}
            />
          ) : (
            <>
              {props.useTree && (props.relDir || activeMode !== 'list') ? (
                <Pressable
                  onPress={() => {
                    Keyboard.dismiss();
                    setViewModeOverride({ scopeKey: folderScopeKey, epoch: prefsEpoch, mode: 'list' });
                    props.onNavigateDir('');
                  }}
                  style={[styles.crumbRow, { borderColor: c.border, backgroundColor: c.surfaceL2 }]}
                  testID="projectTree.backToFullTree"
                >
                  <Reicon name="chevronLeft" color={c.text} size={14} boxSize={18} />
                  <Text style={[styles.crumbText, { color: c.text }]} numberOfLines={1}>
                    {props.relDir
                      ? `${t('mobile.projects.backToTree')} · ${props.relDir}`
                      : t('mobile.projects.backToTree')}
                  </Text>
                </Pressable>
              ) : (
                <MobilePhonePathAndPinnedHeader
                  theme={theme}
                  language={language}
                  relDir={props.relDir}
                  pinnedDirs={pinnedDirs}
                  pinnedFiles={pinnedFiles}
                  immutableDirs={props.immutableDirs}
                  selectedRelPath={props.selectedRelPath}
                  canEdit={canEdit}
                  isOwner={props.isOwner}
                  onNavigateDir={props.onNavigateDir}
                  onSelectFile={props.onSelectFile}
                  onEntryMenu={props.onEntryMenu}
                />
              )}

              {!props.useTree && pinnedDirs.length + pinnedFiles.length > 0 && (dirData?.entries?.length ?? 0) > 0 ? (
                <Text style={[styles.sectionLabel, { color: c.muted }]}>{t('mobile.projects.allFilesSection')}</Text>
              ) : null}

              {activeMode === 'calendar' && props.projectId && props.onLoadTimeline ? (
                <MobileProjectCalendarView
                  theme={theme}
                  language={language}
                  hostId={hostScope}
                  projectId={props.projectId}
                  relDir={props.relDir}
                  dailyNotePathTemplate={props.dailyNotePathTemplate}
                  canEdit={canEdit}
                  onLoadTimeline={props.onLoadTimeline}
                  onOpenFile={(relPath) => props.onOpenSearchHit?.(relPath)}
                  onCreateDailyForDate={props.onCreateDailyForDate}
                />
              ) : !dirData && props.directoryState ? (
                props.directoryState === 'loading' ? (
                  <ActivityIndicator style={{ marginTop: 24 }} color={c.muted} />
                ) : (
                  <View style={{ alignItems: 'center', paddingVertical: 20, gap: 8 }}>
                    <Text style={{ color: c.muted }}>
                      {t(
                        props.directoryState === 'unavailable'
                          ? 'mobile.projects.offlineUnavailable'
                          : 'mobile.projects.folderLoadFailed',
                      )}
                    </Text>
                    {props.onRetryDirectory && (
                      <Pressable accessibilityRole="button" onPress={props.onRetryDirectory} style={{ padding: 12 }}>
                        <Text style={{ color: c.accent }}>{t('common.action.retry')}</Text>
                      </Pressable>
                    )}
                  </View>
                )
              ) : (dirData?.entries?.length ?? 0) === 0 ? (
                <Text style={[styles.emptyText, { color: c.muted }]}>
                  {t(filter === 'all' ? 'mobile.projects.emptyFolder' : 'mobile.projects.noFilteredFiles')}
                </Text>
              ) : activeMode === 'table' ? (
                <MobileProjectFolderTable
                  theme={theme}
                  language={language}
                  entries={dirData?.entries ?? []}
                  columns={fmColumns}
                  canEdit={canEdit}
                  isOwner={props.isOwner}
                  onNavigateDir={props.onNavigateDir}
                  onSelectFile={props.onSelectFile}
                  onPatchFrontmatter={props.onPatchFrontmatter}
                />
              ) : activeMode === 'gallery' && props.projectId && props.onLoadThumb ? (
                <MobileProjectGalleryView
                  theme={theme}
                  language={language}
                  projectId={props.projectId}
                  fenceKey={props.fenceKey ?? 'default'}
                  entries={dirData?.entries ?? []}
                  canEdit={canEdit}
                  onLoadThumb={props.onLoadThumb}
                  onSelectFile={props.onSelectFile}
                  onBatchOcrImages={props.onBatchOcrImages}
                  onOpenRelPath={props.onOpenSearchHit}
                />
              ) : (
                dirData?.entries.map((entry) => {
                  const rowBadges = [
                    entry.aiReadOnly ? t('mobile.projects.aiProtected') : null,
                    entry.hasCompanionNotes ? t('mobile.projects.hasNotes') : null,
                  ].filter((v): v is string => Boolean(v));
                  return (
                    <Pressable
                      key={entry.relPath}
                      onPress={() => {
                        Keyboard.dismiss();
                        if (entry.kind === 'dir') props.onNavigateDir(entry.relPath);
                        else props.onSelectFile(entry);
                      }}
                      style={rowStyle(entry.relPath)}
                    >
                      <Reicon name={iconForFile(entry)} color={c.textSecondary} size={15} boxSize={20} />
                      <View style={styles.flexGap2}>
                        <Text style={[styles.rowFileName, { color: c.text }]} numberOfLines={1}>
                          {entry.name}
                        </Text>
                        {rowBadges.length > 0 || (typeof entry.wordCount === 'number' && entry.wordCount > 0) ? (
                          <View style={styles.rowBadgeLine}>
                            {typeof entry.wordCount === 'number' && entry.wordCount > 0 ? (
                              <Text style={[styles.metaText, { color: c.muted, fontVariant: ['tabular-nums'] }]}>
                                {t(
                                  entry.wordCount === 1
                                    ? 'mobile.projects.wordCountCompactOne'
                                    : 'mobile.projects.wordCountCompact',
                                  { words: entry.wordCount.toLocaleString() },
                                )}
                              </Text>
                            ) : null}
                            {rowBadges.map((label) => (
                              <QuietPill key={label} theme={theme} label={label} />
                            ))}
                          </View>
                        ) : null}
                      </View>
                      {(entry.kind === 'dir' || canEdit) &&
                      props.onEntryMenu &&
                      (props.isOwner || !entry.aiReadOnly || entry.kind === 'dir') ? (
                        <Pressable
                          style={styles.compactIconBtn}
                          accessibilityRole="button"
                          accessibilityLabel={t('mobile.projects.entryActions', { name: entry.name })}
                          onPress={(e) => {
                            e.stopPropagation?.();
                            props.onEntryMenu?.(entry);
                          }}
                        >
                          <Reicon name="moreHorizontal" color={c.muted} size={14} boxSize={18} />
                        </Pressable>
                      ) : null}
                      {entry.kind === 'dir' ? (
                        <Reicon name="chevronRight" color={c.muted} size={13} boxSize={16} />
                      ) : null}
                    </Pressable>
                  );
                })
              )}
            </>
          )}
        </>
      )}

      {/* Cross-platform Compile & Share format picker (avoids Android AlertDialog 3-button limit) */}
      <SafeModal
        visible={compileSheetOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setCompileSheetOpen(false)}
      >
        <View
          style={{
            flex: 1,
            justifyContent: 'flex-end',
            padding: 12,
            paddingBottom: Math.max(12, insets.bottom + 8),
            backgroundColor: MOBILE_OVERLAY_COLORS.scrimSheet,
          }}
        >
          <Pressable style={StyleSheet.absoluteFill} onPress={() => setCompileSheetOpen(false)} />
          <View
            style={{
              width: '100%',
              maxWidth: 480,
              alignSelf: 'center',
              borderRadius: 20,
              borderWidth: StyleSheet.hairlineWidth,
              backgroundColor: c.surfaceL3,
              borderColor: c.fieldBorder,
              padding: 16,
              gap: 8,
            }}
          >
            <Text style={{ fontSize: 15, fontWeight: '600', color: c.text }}>
              {t('mobile.projects.compileAndShare')}
            </Text>
            <Text style={{ fontSize: 12.5, color: c.muted, marginBottom: 4 }}>
              {t('mobile.projects.compileFormatTitle')}
            </Text>
            {(
              [
                ['docx', 'mobile.projects.compileFormatDocx'],
                ['epub', 'mobile.projects.compileFormatEpub'],
                ['html', 'mobile.projects.compileFormatHtml'],
                ['md', 'mobile.projects.compileFormatMd'],
              ] as const
            ).map(([fmt, key]) => (
              <Pressable
                key={fmt}
                onPress={() => runCompileFormat(fmt)}
                style={{
                  paddingVertical: 12,
                  paddingHorizontal: 14,
                  borderRadius: 12,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: c.border,
                  backgroundColor: c.surfaceL2,
                }}
              >
                <Text style={{ fontSize: 14, fontWeight: '500', color: c.text }}>{t(key)}</Text>
              </Pressable>
            ))}
            <Pressable
              onPress={() => setCompileSheetOpen(false)}
              style={{ paddingVertical: 10, alignItems: 'center', marginTop: 2 }}
            >
              <Text style={{ fontSize: 14, fontWeight: '500', color: c.muted }}>{t('common.action.cancel')}</Text>
            </Pressable>
          </View>
        </View>
      </SafeModal>
    </ScrollView>
  );
}

export function MobileProjectFlowsView(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  flows: Array<{ id: string; name: string; goal?: string }>;
  canRun?: boolean;
  isOwner?: boolean;
  onRunFlow: (flowId: string) => Promise<void>;
  onOpenFlow?: (flowId: string) => void;
  onManageFlows?: () => void;
}) {
  const { theme, language } = props;
  const c = theme.colors;
  const t = translateForMobile(language);
  const canRun = props.canRun ?? true;
  const [busyId, setBusyId] = useState<string | null>(null);
  return (
    <ScrollView contentContainerStyle={styles.listPad}>
      {props.isOwner && props.onManageFlows ? (
        <View style={{ flexDirection: 'row', justifyContent: 'flex-end' }}>
          <GhostBtn theme={theme} primary label={t('mobile.projects.manageFlows')} onPress={props.onManageFlows} />
        </View>
      ) : null}
      {props.flows.length === 0 ? (
        <Text style={[styles.emptyText, { color: c.muted }]}>{t('mobile.projects.noFlows')}</Text>
      ) : (
        props.flows.map((flow) => (
          <View
            key={flow.id}
            style={[styles.scheduleCardShell, { backgroundColor: c.surfaceL2, borderColor: c.border }]}
          >
            <View style={styles.scheduleCardBody}>
              <Pressable
                disabled={!props.onOpenFlow}
                onPress={() => props.onOpenFlow?.(flow.id)}
                style={styles.flexGap2}
              >
                <Text style={[styles.fileName, { color: c.text }]}>{flow.name}</Text>
                {flow.goal ? (
                  <Text style={[styles.metaText, { color: c.muted }]} numberOfLines={2}>
                    {flow.goal}
                  </Text>
                ) : null}
              </Pressable>
              <NeutralCta
                theme={theme}
                disabled={!canRun || busyId === flow.id}
                label={t('mobile.projects.runFlow')}
                onPress={() => {
                  setBusyId(flow.id);
                  void props.onRunFlow(flow.id).finally(() => setBusyId(null));
                }}
              />
            </View>
          </View>
        ))
      )}
    </ScrollView>
  );
}
