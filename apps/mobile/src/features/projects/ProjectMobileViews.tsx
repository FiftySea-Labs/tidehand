import * as FileSystem from 'expo-file-system';
import { useEffect, useRef, useState } from 'react';
import {
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { projectMobileViewStyles as styles } from './projectMobileViewStyles';
import { Reicon, type ReiconName } from '../../components/Reicon';
import { RichMessageContent } from '../../components/RichMessageContent';
import type { MobileResolvedLocalImage } from '../../components/rich-content/MobileMarkdownImage';
import { mobileToast } from '../../components/toast';
import { shareFileSafely } from '../media/safeSharing';
import { translateForMobile, type MobileLanguage } from '../../i18n';
import type { MobileTheme } from '../../theme/tokens';
import {
  deleteMobileProjectDraft,
  loadMobileProjectDraft,
  parseMobileDraftFrontmatter,
  patchMobileDraftFrontmatter,
  saveMobileProjectDraft,
  showMobileUnsavedAlert,
} from './editor/mobileDraftStore';
import { MobileDocOutlineSheet } from './editor/MobileDocOutlineSheet';
import { MobileFrontmatterEditor, type MobilePropertyFieldSchema } from './editor/MobileFrontmatterEditor';
import { MobileMarkdownEditor, type MobileEditorSelectionSnapshot } from './editor/MobileMarkdownEditor';
import { MobileProjectAiInlineEditSheet } from './editor/MobileProjectAiInlineEditSheet';
import { MobileProjectAudioView } from './MobileProjectAudioView';
import { MobileProjectDiffModal } from './MobileProjectDiffModal';
import { MobileProjectFolderTable } from './MobileProjectFolderTable';
import { MobileProjectGalleryView } from './MobileProjectGalleryView';
import { MobileProjectImageView } from './MobileProjectImageView';
import { MobileProjectPdfView } from './MobileProjectPdfView';
import { MobileProjectCodeView, MobileProjectCsvView, MobileProjectRichPreview } from './MobileProjectRichPreview';
import {
  buildStandaloneProjectExportHtml,
  isProjectAudioExt,
  isProjectCodeExt,
  isProjectImageExt,
  type MobileProjectPdfInfoResult,
  type MobileProjectRichPreviewResult,
} from './projectMediaClient';
import {
  formatProjectWikiLinksForPreview,
  joinProjectFrontmatter,
  splitProjectFrontmatter,
  stripProjectFrontmatter,
} from './projectMarkdownHelpers';
import type {
  MobileProjectBacklinkEntry,
  MobileProjectChangeDetail,
  MobileProjectChangeSummary,
  MobileProjectConversationSummary,
  MobileProjectDirResponse,
  MobileProjectFileEntry,
  MobileProjectFileReadResult,
  MobileProjectFrontmatterValue,
  MobileProjectSchedulesSummary,
  MobileProjectSearchFileHit,
} from './projectClient';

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

const CAPTURE_SOURCES = [
  ['camera', 'camera', 'mobile.projects.addFromCamera'],
  ['photos', 'image', 'mobile.projects.addFromPhotos'],
  ['files', 'fileText', 'mobile.projects.addFromFiles'],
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
  canEdit?: boolean;
  canAddFiles?: boolean;
  isOwner?: boolean;
  uploadingProgress?: { fileName: string; percent: number } | null;
  onFilterChange?: (next: 'all' | 'md' | 'pdf' | 'media' | 'sheet') => void;
  onSortToggle?: () => void;
  onSearchChange?: (q: string) => void;
  onOpenCreate?: () => void;
  onAddFiles?: (source: 'camera' | 'photos' | 'files') => void;
  onLoadThumb?: (relPath: string) => Promise<{ dataUrl: string }>;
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
  const [viewMode, setViewMode] = useState<'list' | 'table' | 'gallery'>('list');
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
  const activeMode =
    viewMode === 'table' && hasFrontmatterTable
      ? 'table'
      : viewMode === 'gallery' && hasGalleryImages
        ? 'gallery'
        : 'list';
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

      {Boolean(props.supportsSearch !== false && props.onSearchChange && (props.topTags?.length ?? 0) > 0) ? (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.filterPills}>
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
          {(props.canAddFiles ?? props.canEdit) && props.onAddFiles ? (
            <View style={styles.captureRow}>
              {CAPTURE_SOURCES.map(([source, icon, labelKey]) => (
                <Pressable
                  key={source}
                  disabled={Boolean(props.uploadingProgress)}
                  onPress={() => props.onAddFiles?.(source)}
                  style={({ pressed }) => [
                    styles.captureTile,
                    {
                      backgroundColor: pressed ? c.selected : c.surfaceL2,
                      borderColor: c.border,
                      opacity: props.uploadingProgress ? 0.5 : 1,
                    },
                  ]}
                  testID={`projectFiles.add.${source}`}
                >
                  <Reicon name={icon} color={c.textSecondary} size={15} boxSize={18} />
                  <Text style={[styles.captureTileText, { color: c.text }]} numberOfLines={1}>
                    {t(labelKey)}
                  </Text>
                </Pressable>
              ))}
            </View>
          ) : null}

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

          {props.onFilterChange || props.onSortToggle || (canEdit && props.onOpenCreate) ? (
            <View style={styles.filterBarRow}>
              {props.onFilterChange ? (
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  style={styles.filterScroll}
                  contentContainerStyle={styles.filterPills}
                >
                  {FILE_FILTERS.map(([val, labelKey]) => {
                    const active = filter === val;
                    return (
                      <Pressable
                        key={val}
                        onPress={() => props.onFilterChange?.(val)}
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
              ) : (
                <View style={{ flex: 1 }} />
              )}
              {props.onSortToggle ? (
                <GhostBtn
                  theme={theme}
                  label={t(sort === 'name' ? 'mobile.projects.sortName' : 'mobile.projects.sortRecent')}
                  onPress={props.onSortToggle}
                />
              ) : null}
              {canEdit && props.onOpenCreate ? (
                <GhostBtn theme={theme} label="+" primary onPress={props.onOpenCreate} />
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

          {!props.relDir && (dirData?.pinnedEntries?.length ?? 0) > 0 ? (
            <View style={styles.sectionBlock}>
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
                </Pressable>
              ))}
            </View>
          ) : null}

          {hasFrontmatterTable || hasGalleryImages ? (
            <View style={styles.tableModeRow}>
              {(
                [
                  ['list', 'mobile.projects.viewList', true],
                  ['table', 'mobile.projects.viewTable', hasFrontmatterTable],
                  ['gallery', 'mobile.projects.viewGallery', hasGalleryImages],
                ] as const
              )
                .filter(([, , enabled]) => enabled)
                .map(([mode, labelKey]) => (
                  <Pressable
                    key={mode}
                    onPress={() => setViewMode(mode)}
                    style={[
                      styles.tableModePill,
                      { borderColor: c.border, backgroundColor: activeMode === mode ? c.selected : c.surfaceL2 },
                    ]}
                  >
                    <Text style={[styles.pillText, { color: activeMode === mode ? c.text : c.muted }]}>
                      {t(labelKey)}
                    </Text>
                  </Pressable>
                ))}
            </View>
          ) : null}

          {(dirData?.entries?.length ?? 0) === 0 ? (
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
              onLoadThumb={props.onLoadThumb}
              onSelectFile={props.onSelectFile}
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
                    {rowBadges.length > 0 ? (
                      <View style={styles.rowBadgeLine}>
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
    </ScrollView>
  );
}

export function MobileProjectFileViewer(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  hostId?: string;
  projectId?: string;
  file: MobileProjectFileReadResult;
  schemaFields?: readonly MobilePropertyFieldSchema[];
  backlinks?: MobileProjectBacklinkEntry[];
  offlineCached?: boolean;
  relatedConversations: MobileProjectConversationSummary[];
  canEdit: boolean;
  canInsertImage?: boolean;
  supportsV2?: boolean;
  isOnline?: boolean;
  uploadingImage?: boolean;
  isOwner?: boolean;
  isWide?: boolean;
  saving: boolean;
  resetEditSeq?: number;
  targetPage?: number;
  targetPageSeq?: number;
  splitToggleLabel?: string;
  onToggleSplit?: () => void;
  onBack: () => void;
  onSaveContent: (content: string) => Promise<boolean>;
  onPatchFrontmatter?: (patch: Record<string, MobileProjectFrontmatterValue | null>) => Promise<void>;
  onPickInsertImage?: (source: 'camera' | 'photos') => Promise<string | null>;
  onResolveLocalImage?: (path: string) => Promise<MobileResolvedLocalImage | null>;
  onOpenDraftConflict?: (localDraft: string) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onToggleTaskCheckbox?: (taskIndex: number) => void;
  onOpenCompanionNotes?: (relPath: string, exists: boolean) => void;
  onDownloadProjectPdf?: (relPath: string, onProgress: (percent: number) => void) => Promise<{ localUri: string }>;
  onDownloadProjectMedia?: (relPath: string, onProgress: (percent: number) => void) => Promise<{ localUri: string }>;
  onLoadPdfInfo?: (relPath: string) => Promise<MobileProjectPdfInfoResult>;
  onExtractPdfTableWithAi?: (relPath: string, page: number) => void;
  onAnalyzeImage?: (relPath: string) => Promise<{ companionNotesRelPath: string }>;
  onTranscribeAudio?: (relPath: string) => Promise<{ companionNotesRelPath: string }>;
  onLoadRichPreview?: (relPath: string, sheet?: string) => Promise<MobileProjectRichPreviewResult>;
  onSearchWikiTargets?: (query: string) => Promise<Array<{ relPath: string; title: string }>>;
  onRunAiInlineEdit?: (params: {
    relPath: string;
    selectionText: string;
    instruction: string;
    prefixContext?: string;
    suffixContext?: string;
    requestId: string;
  }) => Promise<{ replacement: string }>;
  onCancelAiInlineEdit?: (requestId: string) => Promise<void>;
  onAskAiSelection?: (selectedText: string) => void;
  onReadCompanionNotes?: (relPath: string) => Promise<MobileProjectFileReadResult | null>;
  onSaveCompanionNotes?: (relPath: string, content: string, expectedSha256?: string) => Promise<boolean>;
  onOpenPdfCitation?: (cite: { fileName?: string; page: number; endPage?: number }) => void;
  onOpenWikiLink?: (target: string) => void;
  onOpenLinkedFile?: (relPath: string) => void;
  onSelectConversation: (conv: MobileProjectConversationSummary) => void;
}) {
  const { theme, language, file } = props;
  const c = theme.colors;
  const t = translateForMobile(language);
  const [editing, setEditing] = useState(false);
  const [previewDraft, setPreviewDraft] = useState(false);
  const [draft, setDraft] = useState(file.content ?? '');
  const [showRelated, setShowRelated] = useState(false);
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [jumpToOffset, setJumpToOffset] = useState<{ offset: number; length?: number; seq: number } | null>(null);
  const [aiSelection, setAiSelection] = useState<MobileEditorSelectionSnapshot | null>(null);
  const prevRelPathRef = useRef(file.relPath);
  const prevResetSeqRef = useRef(props.resetEditSeq ?? 0);
  const prevFileContentRef = useRef(file.content ?? '');
  const userTypedSinceBeginEditRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      props.onDirtyChange?.(false);
    };
  }, []);

  // Reset edit state when switching files or after explicit conflict resolution (Reload / Overwrite).
  useEffect(() => {
    const fileChanged = prevRelPathRef.current !== file.relPath;
    const resetTriggered = prevResetSeqRef.current !== (props.resetEditSeq ?? 0);
    const prevContent = prevFileContentRef.current;
    prevRelPathRef.current = file.relPath;
    prevResetSeqRef.current = props.resetEditSeq ?? 0;
    prevFileContentRef.current = file.content ?? '';
    if (fileChanged || resetTriggered) {
      setEditing(false);
      setPreviewDraft(false);
      setDraft(file.content ?? '');
      setShowRelated(false);
    } else if (!editing || draft === prevContent) {
      setDraft(file.content ?? '');
    }
  }, [file.relPath, file.sha256, file.content, props.resetEditSeq, editing]);

  const isMarkdown = file.ext === '.md' || file.ext === '.markdown';
  const isPdf = file.ext.toLowerCase() === '.pdf';
  const isAudio = isProjectAudioExt(file.ext);
  const isImage = Boolean(file.dataUrl) || isProjectImageExt(file.ext);
  const isCode = !isMarkdown && !file.csvPreview && isProjectCodeExt(file.ext);
  const isOnline = props.isOnline ?? !props.offlineCached;
  const csvTruncated = Boolean(file.csvPreview?.truncated);

  const handleExportMarkdownDoc = () => {
    if (!isMarkdown || !FileSystem.cacheDirectory) return;
    const rawContent = editing ? draft : (file.content ?? '');
    const stem = file.name.replace(/\.(md|markdown)$/i, '') || 'document';
    const shareFormat = async (format: 'md' | 'html') => {
      try {
        const ext = format === 'html' ? 'html' : 'md';
        const mime = format === 'html' ? 'text/html' : 'text/markdown';
        const body =
          format === 'html'
            ? buildStandaloneProjectExportHtml(stem, rawContent, { text: c.text, background: c.background })
            : rawContent;
        const uri = `${FileSystem.cacheDirectory}${stem.replace(/[^a-zA-Z0-9._-]/g, '_')}-${Date.now()}.${ext}`;
        await FileSystem.writeAsStringAsync(uri, body, { encoding: FileSystem.EncodingType.UTF8 });
        await shareFileSafely(uri, { mimeType: mime, dialogTitle: `${stem}.${ext}` });
      } catch (err) {
        mobileToast.error(err instanceof Error ? err.message : String(err));
      }
    };
    Alert.alert(t('mobile.projects.exportShare'), file.name, [
      { text: t('mobile.projects.exportMarkdown'), onPress: () => void shareFormat('md') },
      { text: t('mobile.projects.exportHtml'), onPress: () => void shareFormat('html') },
      { text: t('mobile.projects.cancel'), style: 'cancel' },
    ]);
  };
  const editable =
    !props.offlineCached &&
    props.canEdit &&
    file.capability.editable &&
    file.capability.tier === 'editable' &&
    !csvTruncated &&
    (props.isOwner === true || !file.capability.aiReadOnly);
  const dirty = editing && draft !== (file.content ?? '');
  useEffect(() => {
    props.onDirtyChange?.(dirty);
  }, [dirty, props.onDirtyChange]);

  const effectiveFrontmatter = editing && isMarkdown && dirty ? parseMobileDraftFrontmatter(draft) : file.frontmatter;
  const rawDisplayProse =
    isMarkdown && file.frontmatter ? stripProjectFrontmatter(file.content ?? '') : (file.content ?? '');
  const displayProse = isMarkdown ? formatProjectWikiLinksForPreview(rawDisplayProse) : rawDisplayProse;
  const cardL2 = [styles.cardL2, { backgroundColor: c.surfaceL2, borderColor: c.border }];
  const hostScope = props.hostId ?? 'default';

  const handleDraftChange = (next: string) => {
    userTypedSinceBeginEditRef.current = true;
    setDraft(next);
    if (props.projectId) {
      if (next !== (file.content ?? '')) {
        void saveMobileProjectDraft({
          hostId: hostScope,
          projectId: props.projectId,
          relPath: file.relPath,
          draft: next,
          baseSha256: file.sha256 ?? '',
        });
      } else {
        void deleteMobileProjectDraft(hostScope, props.projectId, file.relPath);
      }
    }
  };

  const handleFrontmatterPatch = async (patch: Record<string, MobileProjectFrontmatterValue | null>) => {
    if (editing && isMarkdown) {
      handleDraftChange(patchMobileDraftFrontmatter(draft, patch));
      return;
    }
    await props.onPatchFrontmatter?.(patch);
  };

  const clearDraftStorage = () => {
    if (props.projectId) void deleteMobileProjectDraft(hostScope, props.projectId, file.relPath);
  };

  const beginEdit = () => {
    const initial = file.content ?? '';
    const openRelPath = file.relPath;
    const openSha = file.sha256 ?? '';
    userTypedSinceBeginEditRef.current = false;
    setDraft(initial);
    setEditing(true);
    setPreviewDraft(false);
    if (!props.projectId) return;
    void loadMobileProjectDraft(hostScope, props.projectId, openRelPath).then((stored) => {
      if (!mountedRef.current || prevRelPathRef.current !== openRelPath || userTypedSinceBeginEditRef.current) return;
      if (!stored || stored.draft === initial) return;
      setDraft(stored.draft);
      if (stored.baseSha256 !== openSha) props.onOpenDraftConflict?.(stored.draft);
    });
  };

  const confirmLeaveOrAction = (onProceedDiscard: () => void, onSaveAndProceed?: () => void) => {
    if (!dirty) return onProceedDiscard();
    showMobileUnsavedAlert({
      Alert,
      title: t('mobile.projects.unsavedTitle'),
      message: t('mobile.projects.unsavedDesc'),
      stayLabel: t('mobile.projects.unsavedStay'),
      discardLabel: t('mobile.projects.unsavedDiscard'),
      saveAndLeaveLabel: t('mobile.projects.unsavedSaveAndLeave'),
      onDiscard: () => {
        clearDraftStorage();
        onProceedDiscard();
      },
      onSaveAndLeave: onSaveAndProceed
        ? () =>
            void props.onSaveContent(draft).then((ok) => {
              if (ok) {
                clearDraftStorage();
                onSaveAndProceed();
              }
            })
        : undefined,
    });
  };

  return (
    <View style={styles.viewerRoot}>
      <View style={[styles.viewerBar, { borderBottomColor: c.border, backgroundColor: c.background }]}>
        <Pressable
          onPress={() =>
            confirmLeaveOrAction(
              () => {
                setEditing(false);
                props.onBack();
              },
              () => {
                setEditing(false);
                props.onBack();
              },
            )
          }
          hitSlop={8}
          style={styles.inlineBtn}
        >
          <Reicon name="back" color={c.text} size={15} boxSize={18} />
          <Text style={[styles.fileName, { color: c.text }]} numberOfLines={1}>
            {file.name}
          </Text>
        </Pressable>
        <View style={styles.inlineActions}>
          {isMarkdown ? (
            <GhostBtn
              theme={theme}
              label={t('mobile.projects.pdfOutline')}
              onPress={() => setOutlineOpen(true)}
            />
          ) : null}
          {!editing && isMarkdown ? (
            <GhostBtn
              theme={theme}
              label={t('mobile.projects.exportShare')}
              onPress={handleExportMarkdownDoc}
            />
          ) : null}
          {!editing && !isPdf && !isImage && !isAudio && file.capability.companionNotesRelPath && props.onOpenCompanionNotes ? (
            <GhostBtn
              theme={theme}
              label={t('mobile.projects.companionNotes')}
              onPress={() => props.onOpenCompanionNotes?.(file.capability.companionNotesRelPath!, true)}
            />
          ) : null}
          {!editing && props.onToggleSplit && props.splitToggleLabel ? (
            <GhostBtn theme={theme} label={props.splitToggleLabel} onPress={props.onToggleSplit} />
          ) : null}
          {!editing ? (
            <GhostBtn
              theme={theme}
              label={t('mobile.projects.relatedConversations', { count: props.relatedConversations.length })}
              onPress={() => setShowRelated((v) => !v)}
            />
          ) : null}
          {editable ? (
            editing ? (
              <>
                {isMarkdown ? (
                  <GhostBtn
                    theme={theme}
                    label={t(previewDraft ? 'mobile.projects.edit' : 'mobile.projects.preview')}
                    onPress={() => setPreviewDraft((v) => !v)}
                  />
                ) : null}
                <GhostBtn
                  theme={theme}
                  label={t('mobile.projects.cancel')}
                  onPress={() =>
                    confirmLeaveOrAction(() => {
                      setDraft(file.content ?? '');
                      setEditing(false);
                      setPreviewDraft(false);
                    })
                  }
                />
                <NeutralCta
                  theme={theme}
                  disabled={props.saving}
                  label={t(props.saving ? 'mobile.projects.saving' : 'mobile.projects.save')}
                  onPress={() =>
                    void props.onSaveContent(draft).then((ok) => {
                      if (ok) {
                        clearDraftStorage();
                        setEditing(false);
                        setPreviewDraft(false);
                      }
                    })
                  }
                />
              </>
            ) : (
              <GhostBtn theme={theme} primary label={t('mobile.projects.edit')} onPress={beginEdit} />
            )
          ) : null}
        </View>
      </View>

      <ScrollView contentContainerStyle={styles.viewerPad} keyboardShouldPersistTaps="handled">
        {props.offlineCached ? (
          <View style={[styles.frontmatterRail, { borderLeftColor: c.warning }]}>
            <Text style={[styles.metaText, { color: c.muted }]}>{t('mobile.projects.offlineReadOnly')}</Text>
          </View>
        ) : null}

        {showRelated ? (
          <View style={cardL2}>
            {props.relatedConversations.length === 0 ? (
              <Text style={[styles.metaText, { color: c.muted }]}>{t('mobile.projects.noRelatedConversations')}</Text>
            ) : (
              props.relatedConversations.map((conv) => (
                <Pressable
                  key={conv.sessionId}
                  onPress={() => props.onSelectConversation(conv)}
                  style={styles.relatedRow}
                >
                  <Text style={[styles.fileName, { color: c.text }]} numberOfLines={1}>
                    {conv.title}
                  </Text>
                  <Text style={[styles.metaText, { color: c.muted }]}>{conv.entityName}</Text>
                </Pressable>
              ))
            )}
          </View>
        ) : null}

        {isMarkdown && (effectiveFrontmatter || (editable && props.onPatchFrontmatter)) && props.onPatchFrontmatter ? (
          <MobileFrontmatterEditor
            theme={theme}
            language={language}
            frontmatter={effectiveFrontmatter}
            schemaFields={props.schemaFields}
            editable={editable}
            onPatchFrontmatter={handleFrontmatterPatch}
          />
        ) : null}

        {file.capability.tier === 'editable' ? (
          editing ? (
            previewDraft && isMarkdown ? (
              <RichMessageContent
                text={formatProjectWikiLinksForPreview(stripProjectFrontmatter(draft))}
                language={language}
                selectable={true}
                onResolveLocalImage={props.onResolveLocalImage}
                onOpenPdfCitation={props.onOpenPdfCitation}
                onOpenWikiLink={props.onOpenWikiLink}
              />
            ) : (
              (() => {
                const split = isMarkdown ? splitProjectFrontmatter(draft) : { frontmatterBlock: '', body: draft };
                return (
                  <MobileMarkdownEditor
                    theme={theme}
                    language={language}
                    value={split.body}
                    isMarkdown={isMarkdown}
                    canInsertImage={Boolean(props.canInsertImage && isMarkdown)}
                    canAiInlineEdit={Boolean(props.supportsV2 && isOnline && props.onRunAiInlineEdit && isMarkdown)}
                    uploadingImage={props.uploadingImage}
                    jumpToOffset={jumpToOffset}
                    onChange={(nextBody) =>
                      handleDraftChange(
                        isMarkdown ? joinProjectFrontmatter(split.frontmatterBlock, nextBody) : nextBody,
                      )
                    }
                    onPickInsertImage={props.onPickInsertImage}
                    onSearchWikiTargets={props.onSearchWikiTargets}
                    onRequestAiInlineEdit={setAiSelection}
                    onAskAiSelection={props.onAskAiSelection}
                  />
                );
              })()
            )
          ) : file.csvPreview ? (
            <MobileProjectCsvView theme={theme} language={language} file={file} />
          ) : isMarkdown ? (
            <RichMessageContent
              text={displayProse}
              language={language}
              selectable={true}
              onResolveLocalImage={props.onResolveLocalImage}
              onOpenPdfCitation={props.onOpenPdfCitation}
              onOpenWikiLink={props.onOpenWikiLink}
              onToggleTaskCheckbox={editable ? props.onToggleTaskCheckbox : undefined}
            />
          ) : isCode ? (
            <MobileProjectCodeView theme={theme} file={file} />
          ) : (
            <Text selectable style={[styles.proseText, { color: c.text }]}>
              {displayProse}
            </Text>
          )
        ) : isImage && file.dataUrl ? (
          <MobileProjectImageView
            theme={theme}
            language={language}
            file={file}
            canEdit={props.canEdit}
            isOnline={isOnline}
            isWide={props.isWide}
            onAnalyzeImage={props.onAnalyzeImage}
            onReadCompanionNotes={props.onReadCompanionNotes}
            onOpenCompanionNotes={props.onOpenCompanionNotes}
            onOpenWikiLink={props.onOpenWikiLink}
          />
        ) : isAudio ? (
          <MobileProjectAudioView
            theme={theme}
            language={language}
            file={file}
            canEdit={props.canEdit}
            isOnline={isOnline}
            onDownloadMedia={props.onDownloadProjectMedia}
            onTranscribeAudio={props.onTranscribeAudio}
            onReadCompanionNotes={props.onReadCompanionNotes}
            onOpenCompanionNotes={props.onOpenCompanionNotes}
            onOpenWikiLink={props.onOpenWikiLink}
          />
        ) : isPdf ? (
          <MobileProjectPdfView
            theme={theme}
            language={language}
            file={file}
            canEdit={props.canEdit}
            isWide={props.isWide}
            targetPage={props.targetPage}
            targetPageSeq={props.targetPageSeq}
            onDownloadProjectPdf={props.onDownloadProjectPdf}
            onLoadPdfInfo={props.onLoadPdfInfo}
            onExtractTableWithAi={props.onExtractPdfTableWithAi}
            onReadCompanionNotes={props.onReadCompanionNotes}
            onSaveCompanionNotes={props.onSaveCompanionNotes}
            onOpenPdfCitation={props.onOpenPdfCitation}
            onOpenWikiLink={props.onOpenWikiLink}
          />
        ) : (
          <MobileProjectRichPreview
            theme={theme}
            language={language}
            file={file}
            supportsV2={Boolean(props.supportsV2)}
            isOnline={isOnline}
            onLoadPreview={props.onLoadRichPreview}
            onDownloadMedia={props.onDownloadProjectMedia}
          />
        )}

        {!editing && isMarkdown && (props.backlinks?.length ?? 0) > 0 ? (
          <View style={cardL2}>
            <Text style={[styles.sectionLabel, { color: c.muted }]}>
              {t('mobile.projects.backlinksTitle', { count: props.backlinks?.length ?? 0 })}
            </Text>
            {props.backlinks?.map((bl) => (
              <Pressable
                key={bl.relPath}
                onPress={() => props.onOpenLinkedFile?.(bl.relPath)}
                style={styles.relatedRow}
              >
                <Text style={[styles.fileName, { color: c.text }]}>{bl.title}</Text>
                <Text style={[styles.metaText, { color: c.muted }]} numberOfLines={1}>
                  {bl.relPath}
                </Text>
              </Pressable>
            ))}
          </View>
        ) : null}
      </ScrollView>

      {isMarkdown ? (
        <MobileDocOutlineSheet
          visible={outlineOpen}
          theme={theme}
          language={language}
          content={editing ? splitProjectFrontmatter(draft).body : rawDisplayProse}
          onJumpToOffset={(offset, length) => {
            if (!editing && editable) beginEdit();
            setJumpToOffset({ offset, length, seq: Date.now() });
          }}
          onClose={() => setOutlineOpen(false)}
        />
      ) : null}

      {isMarkdown && props.onRunAiInlineEdit ? (
        <MobileProjectAiInlineEditSheet
          visible={Boolean(aiSelection)}
          theme={theme}
          language={language}
          selectionText={aiSelection?.text ?? ''}
          onRunInlineEdit={(instruction, requestId) => {
            const split = splitProjectFrontmatter(draft);
            const start = aiSelection?.start ?? 0;
            const end = aiSelection?.end ?? 0;
            return props.onRunAiInlineEdit!({
              relPath: file.relPath,
              selectionText: aiSelection?.text ?? '',
              instruction,
              prefixContext: split.body.slice(Math.max(0, start - 600), start),
              suffixContext: split.body.slice(end, Math.min(split.body.length, end + 600)),
              requestId,
            });
          }}
          onCancelInlineEdit={props.onCancelAiInlineEdit}
          onAcceptReplacement={(replacement) => {
            if (!aiSelection) return;
            const split = splitProjectFrontmatter(draft);
            const nextBody = `${split.body.slice(0, aiSelection.start)}${replacement}${split.body.slice(aiSelection.end)}`;
            handleDraftChange(joinProjectFrontmatter(split.frontmatterBlock, nextBody));
            setAiSelection(null);
          }}
          onClose={() => setAiSelection(null)}
        />
      ) : null}
    </View>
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
  isOwner: boolean;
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
  const canRun = props.canRun ?? true;
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [inspectingId, setInspectingId] = useState<string | null>(null);
  const [diffDetail, setDiffDetail] = useState<MobileProjectChangeDetail | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [schedFilter, setSchedFilter] = useState<'all' | 'failed' | 'schedule' | 'watcher'>('all');
  const [expandedRuleKeys, setExpandedRuleKeys] = useState<Record<string, boolean>>({});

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
          <GhostBtn theme={theme} primary label={`+ ${t('mobile.projects.newSchedule')}`} onPress={props.onNewSchedule} />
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
        filteredScheduleItems.map((item) => (
          <View
            key={item.id}
            style={[styles.scheduleCardShell, { backgroundColor: c.surfaceL2, borderColor: c.border }]}
          >
            {item.hasFailure ? <View style={[styles.accentRail, { backgroundColor: c.danger }]} /> : null}
            <View style={styles.scheduleCardBody}>
              <Pressable
                disabled={item.kind !== 'schedule' || !props.onOpenScheduleDetail}
                onPress={() => props.onOpenScheduleDetail?.(item.id)}
                style={styles.flexGap2}
              >
                <Text style={[styles.fileName, { color: c.text }]}>{item.name}</Text>
                <Text style={[styles.metaText, { color: c.muted }]}>
                  {item.targetName} · {item.rhythmLabel}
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
                      label={item.enabled ? 'On' : 'Off'}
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
        ))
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
    </ScrollView>
  );
}
