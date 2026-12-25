import { normalizeProjectFolderRelDir } from '@tidehand/composer-kit';
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { Alert, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Reicon, type ReiconName } from '../../components/Reicon';
import { SafeModal, useRetainedModalValue } from '../../components/SafeModal';
import type { MobileScheduleSummary } from '../flows/flowStore';
import { translateForMobile, type MobileLanguage } from '../../i18n';
import { MOBILE_OVERLAY_COLORS, type MobileTheme } from '../../theme/tokens';
import { MobileProjectCalendarView } from './MobileProjectCalendarView';
import { MobileProjectDiffModal } from './MobileProjectDiffModal';
import { MobileProjectFolderTable } from './MobileProjectFolderTable';
import { MobileProjectGalleryView } from './MobileProjectGalleryView';
import type { MobileProjectBatchImageOcrResult } from './projectMediaClient';
import type {
  MobileProjectCompileFormat,
  MobileProjectTimelineListResult,
  MobileProjectWordCountSummary,
} from './projectV6Client';
import type {
  MobileProjectChangeDetail,
  MobileProjectChangeSummary,
  MobileProjectConversationSummary,
  MobileProjectDirResponse,
  MobileProjectFileEntry,
  MobileProjectFrontmatterValue,
  MobileProjectScheduleItem,
  MobileProjectSchedulesSummary,
  MobileProjectSearchFileHit,
} from './projectClient';
import { formatProjectAutomationCadence } from './projectConversationHelpers';
import {
  extractMobileProjectHostScope,
  getMobileProjectFolderViewPrefsEpoch,
  readMobileProjectFolderViewPref,
  saveMobileProjectFolderViewPref,
  subscribeMobileProjectFolderViewPrefs,
} from './projectFolderViewPrefs';
import { isProjectImageExt } from './projectMediaClient';
import { projectMobileViewStyles as styles } from './projectMobileViewStyles';

export { MobileProjectFileViewer } from './MobileProjectFileViewer';

function iconForFile(entry: { kind?: 'file' | 'dir'; ext: string }): ReiconName {
  if (entry.kind === 'dir') return 'folder';
  if (entry.ext === '.pdf') return 'filePdf';
  if (entry.ext === '.csv' || entry.ext === '.tsv') return 'table';
  if (entry.ext === '.png' || entry.ext === '.jpg' || entry.ext === '.jpeg' || entry.ext === '.webp') return 'image';
  if (entry.ext === '.ts' || entry.ext === '.js' || entry.ext === '.py' || entry.ext === '.json') return 'fileCode';
  return 'fileText';
}

const FILE_FILTERS = [
  ['all', 'mobile.projects.filterAll'],
  ['md', 'mobile.projects.filterMd'],
  ['pdf', 'mobile.projects.filterPdf'],
  ['media', 'mobile.projects.filterMedia'],
  ['sheet', 'mobile.projects.filterSheet'],
] as const;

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
  relDir: string;
  dirData: MobileProjectDirResponse | null;
  selectedRelPath?: string;
  filter?: 'all' | 'md' | 'pdf' | 'media' | 'sheet';
  sort?: 'name' | 'recent';
  searchQuery?: string;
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
  const parentDir = props.relDir.includes('/') ? props.relDir.slice(0, props.relDir.lastIndexOf('/')) : '';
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
  const showPinnedSection = !props.relDir && (dirData?.pinnedEntries?.length ?? 0) > 0;
  const rowStyle = (relPath: string) => [
    styles.fileRow,
    { backgroundColor: props.selectedRelPath === relPath ? c.selected : c.surfaceL2, borderColor: c.border },
  ];

  return (
    <ScrollView contentContainerStyle={styles.listPad} keyboardShouldPersistTaps="handled">
      {props.supportsSearch !== false && props.onSearchChange ? (
        <View style={[styles.searchRow, { backgroundColor: c.surfaceL2, borderColor: c.fieldBorder }]}>
          <Reicon name="search" color={c.muted} size={14} boxSize={18} />
          <TextInput
            value={searchQuery}
            onChangeText={props.onSearchChange}
            onFocus={() => setSearchFocused(true)}
            onBlur={() => setSearchFocused(false)}
            placeholder={t('mobile.projects.searchPlaceholder')}
            placeholderTextColor={c.muted}
            style={[styles.searchInput, { color: c.text }]}
          />
          {isSearching ? (
            <Pressable onPress={() => props.onSearchChange?.('')} hitSlop={8}>
              <Reicon name="closeCircle" color={c.muted} size={13} boxSize={16} />
            </Pressable>
          ) : null}
        </View>
      ) : null}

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
        (props.searchHits?.length ?? 0) === 0 && (props.searchConversations?.length ?? 0) === 0 ? (
          <Text style={[styles.emptyText, { color: c.muted }]}>{t('mobile.projects.emptyFolder')}</Text>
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
          (canEdit && props.onOpenCreate) ? (
            <View
              style={styles.filterBarRow}
              onLayout={(e) => {
                const w = Math.round(e.nativeEvent.layout.width);
                if (w > 0 && Math.abs(w - filterBarWidth) > 4) setFilterBarWidth(w);
              }}
            >
              {props.onFilterChange ? (
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  keyboardShouldPersistTaps="handled"
                  style={styles.filterScroll}
                  contentContainerStyle={[styles.filterPills, compactControls && { gap: 4, paddingRight: 8 }]}
                >
                  {FILE_FILTERS.map(([val, labelKey]) => {
                    const active = filter === val;
                    return (
                      <Pressable
                        key={val}
                        onPress={() => props.onFilterChange?.(val)}
                        style={[
                          styles.filterChip,
                          compactControls && { paddingHorizontal: 7, paddingVertical: 4 },
                          { backgroundColor: active ? c.selected : c.surfaceL2, borderColor: c.border },
                        ]}
                      >
                        <Text style={[styles.pillText, { color: active ? c.text : c.muted }]}>{t(labelKey)}</Text>
                      </Pressable>
                    );
                  })}
                </ScrollView>
              ) : (
                <View style={{ flex: 1 }} />
              )}
              {availableModes.length > 1 ? (
                <Pressable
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
                  style={[
                    styles.compactIconBtn,
                    { borderColor: c.border, backgroundColor: activeMode !== 'list' ? c.selected : undefined },
                  ]}
                >
                  <Reicon name={activeModeIcon} color={c.textSecondary} size={14} boxSize={18} />
                </Pressable>
              ) : null}
              {props.onSortToggle ? (
                compactControls ? (
                  <Pressable
                    onPress={props.onSortToggle}
                    accessibilityLabel={t(sort === 'name' ? 'mobile.projects.sortName' : 'mobile.projects.sortRecent')}
                    style={[
                      styles.compactIconBtn,
                      { borderColor: c.border, backgroundColor: sort === 'recent' ? c.selected : undefined },
                    ]}
                  >
                    <Reicon
                      name={sort === 'recent' ? 'clock' : 'sliders'}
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
                  style={[
                    styles.compactIconBtn,
                    { borderColor: c.border, backgroundColor: c.surfaceL2, opacity: compiling ? 0.5 : 1 },
                  ]}
                >
                  <Reicon name="share" color={c.textSecondary} size={13} boxSize={18} />
                </Pressable>
              ) : null}
              {canEdit && props.onOpenCreate ? (
                compactControls ? (
                  <Pressable
                    onPress={props.onOpenCreate}
                    accessibilityLabel={t('mobile.projects.addFiles')}
                    style={[styles.compactIconBtn, { borderColor: c.border, backgroundColor: c.surfaceL2 }]}
                  >
                    <Reicon name="plus" color={c.text} size={14} boxSize={18} />
                  </Pressable>
                ) : (
                  <GhostBtn theme={theme} label="+" primary onPress={props.onOpenCreate} />
                )
              ) : null}
            </View>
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

          {props.relDir ? (
            <Pressable
              onPress={() => props.onNavigateDir(parentDir)}
              style={[styles.crumbRow, { borderColor: c.border, backgroundColor: c.surfaceL2 }]}
            >
              <Reicon name="back" color={c.text} size={14} boxSize={18} />
              <Text style={[styles.crumbText, { color: c.text }]} numberOfLines={1}>
                {props.relDir}
              </Text>
            </Pressable>
          ) : null}

          {showPinnedSection ? (
            <View style={[styles.pinnedSection, { borderBottomColor: c.border }]}>
              <Text style={[styles.sectionLabel, { color: c.muted }]}>{t('mobile.projects.pinned')}</Text>
              {dirData?.pinnedEntries.map((entry) => (
                <Pressable
                  key={`pin:${entry.relPath}`}
                  onPress={() => props.onSelectFile(entry)}
                  style={rowStyle(entry.relPath)}
                >
                  <Reicon name="pin" color={c.accent} size={13} boxSize={18} />
                  <Text style={[styles.rowFileName, { color: c.text, flex: 1, flexShrink: 1 }]} numberOfLines={1}>
                    {entry.name}
                  </Text>
                  {canEdit && props.onEntryMenu && (props.isOwner || !entry.aiReadOnly) ? (
                    <Pressable
                      hitSlop={8}
                      onPress={(e) => {
                        e.stopPropagation?.();
                        props.onEntryMenu?.(entry);
                      }}
                    >
                      <Reicon name="moreHorizontal" color={c.muted} size={14} boxSize={18} />
                    </Pressable>
                  ) : null}
                </Pressable>
              ))}
            </View>
          ) : null}

          {showPinnedSection && (dirData?.entries?.length ?? 0) > 0 ? (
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
          ) : (dirData?.entries?.length ?? 0) === 0 ? (
            <Text style={[styles.emptyText, { color: c.muted }]}>{t('mobile.projects.emptyFolder')}</Text>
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
                  onPress={() =>
                    entry.kind === 'dir' ? props.onNavigateDir(entry.relPath) : props.onSelectFile(entry)
                  }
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
                  {canEdit && props.onEntryMenu && (props.isOwner || !entry.aiReadOnly) ? (
                    <Pressable
                      hitSlop={8}
                      onPress={(e) => {
                        e.stopPropagation?.();
                        props.onEntryMenu?.(entry);
                      }}
                    >
                      <Reicon name="moreHorizontal" color={c.muted} size={14} boxSize={18} />
                    </Pressable>
                  ) : null}
                  {entry.kind === 'dir' ? <Reicon name="chevronRight" color={c.muted} size={13} boxSize={16} /> : null}
                </Pressable>
              );
            })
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

export function MobileProjectTasksView(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  summary: MobileProjectSchedulesSummary | null;
  changes?: MobileProjectChangeSummary[];
  globalSchedules?: readonly MobileScheduleSummary[];
  isOwner: boolean;
  isFocused?: boolean;
  canEdit?: boolean;
  canRun?: boolean;
  onApprove: (key: string, sha256: string) => Promise<void>;
  onRunNow: (scheduleId: string, expectedVersion?: number) => Promise<void>;
  onToggleScheduleEnabled?: (scheduleId: string, enabled: boolean, expectedVersion?: number) => Promise<void>;
  onOpenScheduleDetail?: (scheduleId: string) => void;
  onNewSchedule?: () => void;
  onLoadChangeDetail?: (changeSetId: string) => Promise<MobileProjectChangeDetail>;
  onUndoChangeSet?: (changeSetId: string) => Promise<void>;
  onReapplyChangeSet?: (changeSetId: string) => Promise<void>;
  onRevertChangeHunk?: (changeSetId: string, path: string, hunkIndex: number) => Promise<MobileProjectChangeDetail>;
  onOpenChangedFile?: (relPath: string) => void;
  onOpenChangeConversation?: (botId: string, sessionId: string) => void;
}) {
  const { theme, language, summary } = props;
  const c = theme.colors;
  const t = translateForMobile(language);
  const insets = useSafeAreaInsets();
  const canRun = props.canRun ?? true;
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [inspectingId, setInspectingId] = useState<string | null>(null);
  const [diffDetail, setDiffDetail] = useState<MobileProjectChangeDetail | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [schedFilter, setSchedFilter] = useState<'all' | 'failed' | 'schedule' | 'watcher'>('all');
  const [expandedRuleKeys, setExpandedRuleKeys] = useState<Record<string, boolean>>({});
  const [inspectSchedule, setInspectSchedule] = useState<MobileProjectScheduleItem | null>(null);
  const [retainedInspectSchedule, onInspectScheduleDismiss] = useRetainedModalValue(inspectSchedule);

  useEffect(() => {
    if (props.isFocused === false) {
      setInspectSchedule(null);
      setInspectingId(null);
    }
  }, [props.isFocused]);

  const filteredScheduleItems = (summary?.items ?? []).filter((item) => {
    if (schedFilter === 'failed') return item.hasFailure;
    if (schedFilter === 'schedule') return item.kind === 'schedule';
    if (schedFilter === 'watcher') return item.kind === 'watcher';
    return true;
  });

  const openChangeDetail = async (cs: MobileProjectChangeSummary) => {
    if (!props.onLoadChangeDetail) return;
    setInspectingId(cs.id);
    setDiffDetail(null);
    setLoadingDiff(true);
    try {
      setDiffDetail(await props.onLoadChangeDetail(cs.id));
    } catch (err) {
      setInspectingId(null);
      Alert.alert(t('mobile.projects.changeDiffTitle'), err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingDiff(false);
    }
  };

  const dotBg = (dot: string) =>
    dot === 'ok' ? c.success : dot === 'fail' ? c.danger : dot === 'running' ? c.accent : c.fieldBorder;
  const metrics = [
    [t('mobile.projects.enabledCount'), summary?.enabledCount ?? 0, c.text],
    [t('mobile.projects.todayCount'), summary?.executedTodayCount ?? 0, c.text],
    [t('mobile.projects.failedCount'), summary?.failedCount ?? 0, (summary?.failedCount ?? 0) > 0 ? c.danger : c.text],
  ] as const;

  return (
    <ScrollView contentContainerStyle={styles.listPad}>
      <View style={[styles.metricsRow, { backgroundColor: c.surfaceL2, borderColor: c.border }]}>
        {metrics.map(([label, val, color]) => (
          <View key={label} style={styles.metricCell}>
            <Text style={[styles.metaText, { color: c.muted }]}>{label}</Text>
            <Text style={[styles.metricNum, { color }]}>{val}</Text>
          </View>
        ))}
      </View>

      <View style={styles.filterBarRow}>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={styles.filterScroll}
          contentContainerStyle={styles.filterPills}
        >
          {(
            [
              ['all', 'mobile.projects.schedulesAll'],
              ['failed', 'mobile.projects.schedulesFailed'],
              ['schedule', 'mobile.projects.schedulesOnly'],
              ['watcher', 'mobile.projects.watchersOnly'],
            ] as const
          ).map(([val, labelKey]) => {
            const active = schedFilter === val;
            return (
              <Pressable
                key={val}
                onPress={() => setSchedFilter(val)}
                style={[
                  styles.filterChip,
                  { backgroundColor: active ? c.selected : c.surfaceL2, borderColor: c.border },
                ]}
              >
                <Text style={[styles.pillText, { color: active ? c.text : c.muted }]}>{t(labelKey)}</Text>
              </Pressable>
            );
          })}
        </ScrollView>
        {props.isOwner && canRun && props.onNewSchedule ? (
          <GhostBtn
            theme={theme}
            primary
            label={`+ ${t('mobile.projects.newSchedule')}`}
            onPress={props.onNewSchedule}
          />
        ) : null}
      </View>

      {(summary?.pendingConsents?.length ?? 0) > 0 ? (
        <View style={[styles.consentCardShell, { backgroundColor: c.surfaceL3, borderColor: c.fieldBorder }]}>
          <View style={[styles.accentRail, { backgroundColor: c.warning }]} />
          <View style={styles.consentCardBody}>
            <Text style={[styles.fileName, { color: c.text }]}>{t('mobile.projects.pendingConsentTitle')}</Text>
            <Text style={[styles.metaText, { color: c.muted }]}>{t('mobile.projects.pendingConsentDesc')}</Text>
            {summary?.pendingConsents.map((item, idx) => {
              const showSpec = Boolean(expandedRuleKeys[item.key]);
              return (
                <View
                  key={item.key}
                  style={[
                    { gap: 6 },
                    idx > 0
                      ? { borderTopColor: c.border, borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 10 }
                      : undefined,
                  ]}
                >
                  <View style={styles.consentRow}>
                    <View style={{ flex: 1, minWidth: 140 }}>
                      <Text style={[styles.fileName, { color: c.text }]}>{item.name}</Text>
                      <Text style={[styles.metaText, { color: c.muted }]}>
                        {item.kind} · {item.sha256.slice(0, 10)}
                      </Text>
                    </View>
                    <GhostBtn
                      theme={theme}
                      label={t(showSpec ? 'mobile.projects.hideRuleSpec' : 'mobile.projects.inspectRuleSpec')}
                      onPress={() => setExpandedRuleKeys((prev) => ({ ...prev, [item.key]: !prev[item.key] }))}
                    />
                    {props.isOwner ? (
                      <NeutralCta
                        theme={theme}
                        disabled={busyKey === item.key}
                        label={t('mobile.projects.approve')}
                        onPress={() => {
                          setBusyKey(item.key);
                          void props.onApprove(item.key, item.sha256).finally(() => setBusyKey(null));
                        }}
                      />
                    ) : null}
                  </View>
                  {showSpec ? (
                    <Text selectable style={[styles.diffCodeLine, { color: c.textSecondary }]}>
                      {JSON.stringify(item, null, 2)}
                    </Text>
                  ) : null}
                </View>
              );
            })}
          </View>
        </View>
      ) : null}

      {filteredScheduleItems.length === 0 ? (
        <Text style={[styles.emptyText, { color: c.muted }]}>{t('mobile.projects.noSchedules')}</Text>
      ) : (
        filteredScheduleItems.map((item) => {
          const canOpenDetail = item.kind === 'schedule' && props.isOwner && Boolean(props.onOpenScheduleDetail);
          const readableCadence = formatProjectAutomationCadence(item, props.globalSchedules, language);
          return (
            <View
              key={item.id}
              style={[styles.scheduleCardShell, { backgroundColor: c.surfaceL2, borderColor: c.border }]}
            >
              {item.hasFailure ? <View style={[styles.accentRail, { backgroundColor: c.danger }]} /> : null}
              <View style={styles.scheduleCardBody}>
                <Pressable
                  onPress={() => {
                    if (canOpenDetail) props.onOpenScheduleDetail?.(item.id);
                    else setInspectSchedule(item);
                  }}
                  style={styles.flexGap2}
                >
                  <View style={styles.scheduleTitleRow}>
                    <Text style={[styles.fileName, { color: c.text }]} numberOfLines={1}>
                      {item.name}
                    </Text>
                    <Reicon name="chevronRight" color={c.muted} size={13} boxSize={16} />
                  </View>
                  <Text style={[styles.metaText, { color: c.muted }]} numberOfLines={1}>
                    {item.targetName} · {readableCadence}
                  </Text>
                  {item.lastSummary ? (
                    <Text style={[styles.metaText, { color: c.muted }]} numberOfLines={2}>
                      {item.lastSummary}
                    </Text>
                  ) : null}
                  <View style={styles.dotRow}>
                    {item.recentDots.map((dot, idx) => (
                      <View key={`${item.id}-d-${idx}`} style={[styles.healthDot, { backgroundColor: dotBg(dot) }]} />
                    ))}
                  </View>
                </Pressable>
                {item.kind === 'schedule' ? (
                  <View style={styles.inlineActions}>
                    {props.isOwner && props.onToggleScheduleEnabled ? (
                      <GhostBtn
                        theme={theme}
                        disabled={!canRun || busyKey === `toggle:${item.id}`}
                        label={t(
                          item.enabled ? 'mobile.projects.scheduleEnabledOn' : 'mobile.projects.scheduleEnabledOff',
                        )}
                        onPress={() => {
                          setBusyKey(`toggle:${item.id}`);
                          void props
                            .onToggleScheduleEnabled?.(item.id, !item.enabled, item.version)
                            .finally(() => setBusyKey(null));
                        }}
                      />
                    ) : null}
                    <GhostBtn
                      theme={theme}
                      primary
                      disabled={!canRun || busyKey === item.id}
                      label={t('mobile.projects.runNow')}
                      onPress={() => {
                        setBusyKey(item.id);
                        void props.onRunNow(item.id, item.version).finally(() => setBusyKey(null));
                      }}
                    />
                  </View>
                ) : null}
              </View>
            </View>
          );
        })
      )}

      {props.changes ? (
        <View style={styles.sectionBlock}>
          <Text style={[styles.sectionLabel, { color: c.muted, marginTop: 8 }]}>
            {t('mobile.projects.aiChangesTitle')}
          </Text>
          {props.changes.length === 0 ? (
            <Text style={[styles.metaText, { color: c.muted, paddingHorizontal: 4 }]}>
              {t('mobile.projects.noAiChanges')}
            </Text>
          ) : (
            props.changes.map((cs) => (
              <Pressable
                key={cs.id}
                onPress={() => void openChangeDetail(cs)}
                style={[styles.fileRow, { backgroundColor: c.surfaceL2, borderColor: c.border }]}
              >
                <Reicon name="fileCode" color={c.textSecondary} size={14} boxSize={18} />
                <View style={styles.flexGap2}>
                  <Text style={[styles.rowFileName, { color: c.text }]} numberOfLines={1}>
                    {cs.files?.[0]?.path ?? cs.id}
                  </Text>
                  <Text style={[styles.metaText, { color: c.muted }]}>
                    {cs.fileCount} · +{cs.additions} / -{cs.deletions}
                    {cs.workspaceState === 'undone' ? ` · ${t('mobile.projects.changeUndoneBadge')}` : ''}
                  </Text>
                </View>
                <Reicon name="chevronRight" color={c.muted} size={13} boxSize={16} />
              </Pressable>
            ))
          )}
        </View>
      ) : null}

      <MobileProjectDiffModal
        visible={Boolean(inspectingId)}
        theme={theme}
        language={language}
        loading={loadingDiff}
        detail={diffDetail}
        canMutate={Boolean(props.isOwner || props.canEdit)}
        onUndoTurn={props.onUndoChangeSet}
        onReapplyTurn={props.onReapplyChangeSet}
        onRevertHunk={props.onRevertChangeHunk}
        onReloadDetail={props.onLoadChangeDetail}
        onOpenFile={props.onOpenChangedFile}
        onOpenConversation={props.onOpenChangeConversation}
        onClose={() => setInspectingId(null)}
      />

      <SafeModal
        visible={Boolean(inspectSchedule)}
        transparent
        animationType="fade"
        onRequestClose={() => setInspectSchedule(null)}
        onDismiss={onInspectScheduleDismiss}
      >
        <View style={[styles.viewerSheetBackdrop, { backgroundColor: MOBILE_OVERLAY_COLORS.scrimSheet }]}>
          <Pressable style={StyleSheet.absoluteFill} onPress={() => setInspectSchedule(null)} />
          <View
            style={[
              styles.viewerSheetCard,
              {
                backgroundColor: c.surfaceL3,
                borderColor: c.fieldBorder,
                shadowColor: MOBILE_OVERLAY_COLORS.shadow,
                paddingBottom: Math.max(24, insets.bottom + 12),
              },
            ]}
          >
            <View style={[styles.viewerSheetGrabber, { backgroundColor: c.fieldBorder }]} />
            <View style={[styles.viewerSheetHead, { borderBottomColor: c.border }]}>
              <Text style={[styles.fileName, { color: c.text }]} numberOfLines={1}>
                {retainedInspectSchedule?.name ?? t('mobile.projects.scheduleInspectTitle')}
              </Text>
              <Pressable onPress={() => setInspectSchedule(null)} hitSlop={8}>
                <Reicon name="x" color={c.muted} size={16} boxSize={20} />
              </Pressable>
            </View>
            {retainedInspectSchedule ? (
              <View style={{ padding: 16, gap: 8 }}>
                <Text style={[styles.metaText, { color: c.muted }]}>
                  {retainedInspectSchedule.targetName} ·{' '}
                  {formatProjectAutomationCadence(retainedInspectSchedule, props.globalSchedules, language)} ·{' '}
                  {t(
                    retainedInspectSchedule.enabled
                      ? 'mobile.projects.scheduleEnabledOn'
                      : 'mobile.projects.scheduleEnabledOff',
                  )}
                </Text>
                {retainedInspectSchedule.lastSummary ? (
                  <Text style={[styles.proseText, { color: c.text }]}>{retainedInspectSchedule.lastSummary}</Text>
                ) : null}
              </View>
            ) : null}
          </View>
        </View>
      </SafeModal>
    </ScrollView>
  );
}
