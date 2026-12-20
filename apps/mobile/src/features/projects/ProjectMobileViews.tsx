import { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Image,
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
import { SafeModal } from '../../components/SafeModal';
import { translateForMobile, type MobileLanguage } from '../../i18n';
import { MOBILE_OVERLAY_COLORS, type MobileTheme } from '../../theme/tokens';
import {
  deleteMobileProjectDraft,
  loadMobileProjectDraft,
  parseMobileDraftFrontmatter,
  patchMobileDraftFrontmatter,
  saveMobileProjectDraft,
  showMobileUnsavedAlert,
} from './editor/mobileDraftStore';
import { MobileFrontmatterEditor, type MobilePropertyFieldSchema } from './editor/MobileFrontmatterEditor';
import { MobileMarkdownEditor } from './editor/MobileMarkdownEditor';
import { MobileProjectFolderTable } from './MobileProjectFolderTable';
import { MobileProjectPdfView } from './MobileProjectPdfView';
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
  relDir: string;
  dirData: MobileProjectDirResponse | null;
  selectedRelPath?: string;
  filter?: 'all' | 'md' | 'pdf' | 'media' | 'sheet';
  sort?: 'name' | 'recent';
  searchQuery?: string;
  searchHits?: MobileProjectSearchFileHit[];
  searchConversations?: MobileProjectConversationSummary[];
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
  const [viewMode, setViewMode] = useState<'list' | 'table'>('list');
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
  const activeMode = hasFrontmatterTable ? viewMode : 'list';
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

          {hasFrontmatterTable ? (
            <View style={styles.tableModeRow}>
              {(
                [
                  ['list', 'mobile.projects.viewList'],
                  ['table', 'mobile.projects.viewTable'],
                ] as const
              ).map(([mode, labelKey]) => (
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
  const csvTruncated = Boolean(file.csvPreview?.truncated);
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
          {!editing && !isPdf && file.capability.companionNotesRelPath && props.onOpenCompanionNotes ? (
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
                    uploadingImage={props.uploadingImage}
                    onChange={(nextBody) =>
                      handleDraftChange(
                        isMarkdown ? joinProjectFrontmatter(split.frontmatterBlock, nextBody) : nextBody,
                      )
                    }
                    onPickInsertImage={props.onPickInsertImage}
                  />
                );
              })()
            )
          ) : file.csvPreview ? (
            <View style={{ width: '100%' }}>
              {csvTruncated ? (
                <Text style={[styles.metaText, { color: c.muted, marginBottom: 8 }]}>
                  {t('mobile.projects.csvTruncatedHint')}
                </Text>
              ) : null}
              <ScrollView horizontal showsHorizontalScrollIndicator>
                <View style={[styles.csvTable, { borderColor: c.border, backgroundColor: c.surfaceL2 }]}>
                  <View style={[styles.csvRow, { backgroundColor: c.quiet, borderBottomColor: c.border }]}>
                    {(file.csvPreview.headers ?? []).map((header, hIdx) => (
                      <Text
                        key={`h-${hIdx}`}
                        style={[styles.csvCell, styles.csvHeaderText, { color: c.textSecondary }]}
                      >
                        {header}
                      </Text>
                    ))}
                  </View>
                  {(file.csvPreview.rows ?? []).map((row, rIdx) => (
                    <View key={`r-${rIdx}`} style={[styles.csvRow, { borderBottomColor: c.border }]}>
                      {(row ?? []).map((cell, cIdx) => (
                        <Text key={`c-${cIdx}`} style={[styles.csvCell, { color: c.text }]}>
                          {cell}
                        </Text>
                      ))}
                    </View>
                  ))}
                </View>
              </ScrollView>
            </View>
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
          ) : (
            <Text selectable style={[styles.proseText, { color: c.text }]}>
              {displayProse}
            </Text>
          )
        ) : file.dataUrl ? (
          <View style={[...cardL2, { alignItems: 'center' }]}>
            <Image source={{ uri: file.dataUrl }} style={styles.previewImage} resizeMode="contain" />
          </View>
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
            onReadCompanionNotes={props.onReadCompanionNotes}
            onSaveCompanionNotes={props.onSaveCompanionNotes}
            onOpenPdfCitation={props.onOpenPdfCitation}
          />
        ) : (
          <View style={cardL2}>
            <Text style={[styles.fileName, { color: c.text }]}>{file.name}</Text>
            <Text style={[styles.metaText, { color: c.muted, marginTop: 6 }]}>{t('mobile.projects.readOnlyHint')}</Text>
          </View>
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
    </View>
  );
}

export function MobileProjectFlowsView(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  flows: Array<{ id: string; name: string; goal?: string }>;
  canRun?: boolean;
  onRunFlow: (flowId: string) => Promise<void>;
}) {
  const { theme, language } = props;
  const c = theme.colors;
  const t = translateForMobile(language);
  const canRun = props.canRun ?? true;
  const [busyId, setBusyId] = useState<string | null>(null);
  return (
    <ScrollView contentContainerStyle={styles.listPad}>
      {props.flows.length === 0 ? (
        <Text style={[styles.emptyText, { color: c.muted }]}>{t('mobile.projects.noFlows')}</Text>
      ) : (
        props.flows.map((flow) => (
          <View
            key={flow.id}
            style={[styles.scheduleCardShell, { backgroundColor: c.surfaceL2, borderColor: c.border }]}
          >
            <View style={styles.scheduleCardBody}>
              <View style={styles.flexGap2}>
                <Text style={[styles.fileName, { color: c.text }]}>{flow.name}</Text>
                {flow.goal ? (
                  <Text style={[styles.metaText, { color: c.muted }]} numberOfLines={2}>
                    {flow.goal}
                  </Text>
                ) : null}
              </View>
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
  onLoadChangeDetail?: (changeSetId: string) => Promise<MobileProjectChangeDetail>;
  onUndoChangeSet?: (changeSetId: string) => Promise<void>;
  onReapplyChangeSet?: (changeSetId: string) => Promise<void>;
}) {
  const { theme, language, summary } = props;
  const c = theme.colors;
  const t = translateForMobile(language);
  const canRun = props.canRun ?? true;
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [inspectingId, setInspectingId] = useState<string | null>(null);
  const [diffDetail, setDiffDetail] = useState<MobileProjectChangeDetail | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [mutatingDiff, setMutatingDiff] = useState(false);
  const [expandedHunks, setExpandedHunks] = useState<Record<string, boolean>>({});

  const openChangeDetail = async (cs: MobileProjectChangeSummary) => {
    if (!props.onLoadChangeDetail) return;
    setInspectingId(cs.id);
    setDiffDetail(null);
    setExpandedHunks({});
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

  const handleTurnAction = async (kind: 'undo' | 'reapply') => {
    if (!diffDetail) return;
    setMutatingDiff(true);
    try {
      if (kind === 'undo') await props.onUndoChangeSet?.(diffDetail.id);
      else await props.onReapplyChangeSet?.(diffDetail.id);
      if (props.onLoadChangeDetail) setDiffDetail(await props.onLoadChangeDetail(diffDetail.id));
    } catch (err) {
      Alert.alert(t('mobile.projects.changeDiffTitle'), err instanceof Error ? err.message : String(err));
    } finally {
      setMutatingDiff(false);
    }
  };

  const dotBg = (dot: string) =>
    dot === 'ok' ? c.success : dot === 'fail' ? c.danger : dot === 'running' ? c.accent : c.fieldBorder;
  const diffColor = (type: string) => (type === 'add' ? c.success : type === 'del' ? c.danger : c.textSecondary);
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

      {(summary?.pendingConsents?.length ?? 0) > 0 ? (
        <View style={[styles.consentCardShell, { backgroundColor: c.surfaceL3, borderColor: c.fieldBorder }]}>
          <View style={[styles.accentRail, { backgroundColor: c.warning }]} />
          <View style={styles.consentCardBody}>
            <Text style={[styles.fileName, { color: c.text }]}>{t('mobile.projects.pendingConsentTitle')}</Text>
            <Text style={[styles.metaText, { color: c.muted }]}>{t('mobile.projects.pendingConsentDesc')}</Text>
            {summary?.pendingConsents.map((item, idx) => (
              <View
                key={item.key}
                style={[
                  styles.consentRow,
                  idx > 0
                    ? { borderTopColor: c.border, borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 10 }
                    : undefined,
                ]}
              >
                <View style={{ flex: 1, minWidth: 140 }}>
                  <Text style={[styles.fileName, { color: c.text }]}>{item.name}</Text>
                  <Text style={[styles.metaText, { color: c.muted }]}>
                    {item.kind} · {item.sha256.slice(0, 10)}
                  </Text>
                </View>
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
            ))}
          </View>
        </View>
      ) : null}

      {(summary?.items?.length ?? 0) === 0 ? (
        <Text style={[styles.emptyText, { color: c.muted }]}>{t('mobile.projects.noSchedules')}</Text>
      ) : (
        summary?.items.map((item) => (
          <View
            key={item.id}
            style={[styles.scheduleCardShell, { backgroundColor: c.surfaceL2, borderColor: c.border }]}
          >
            {item.hasFailure ? <View style={[styles.accentRail, { backgroundColor: c.danger }]} /> : null}
            <View style={styles.scheduleCardBody}>
              <View style={styles.flexGap2}>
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
              </View>
              {item.kind === 'schedule' ? (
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

      <SafeModal
        visible={Boolean(inspectingId)}
        transparent
        animationType="fade"
        onRequestClose={() => setInspectingId(null)}
      >
        <View style={[styles.diffModalBackdrop, { backgroundColor: MOBILE_OVERLAY_COLORS.scrimSheet }]}>
          <Pressable style={StyleSheet.absoluteFill} onPress={() => setInspectingId(null)} />
          <View style={[styles.diffModalCard, { backgroundColor: c.surfaceL3, borderColor: c.fieldBorder }]}>
            <View style={[styles.diffModalHead, { borderBottomColor: c.border }]}>
              <Text style={[styles.fileName, { color: c.text }]}>{t('mobile.projects.changeDiffTitle')}</Text>
              <View style={styles.inlineActions}>
                {diffDetail && (props.isOwner || props.canEdit) && diffDetail.isReversible ? (
                  <NeutralCta
                    theme={theme}
                    disabled={mutatingDiff}
                    label={t(
                      diffDetail.workspaceState === 'applied'
                        ? 'mobile.projects.undoChangeSet'
                        : 'mobile.projects.reapplyChangeSet',
                    )}
                    onPress={() => void handleTurnAction(diffDetail.workspaceState === 'applied' ? 'undo' : 'reapply')}
                  />
                ) : null}
                <GhostBtn theme={theme} label={t('mobile.projects.close')} onPress={() => setInspectingId(null)} />
              </View>
            </View>
            {loadingDiff ? (
              <View style={{ padding: 28, alignItems: 'center' }}>
                <ActivityIndicator color={c.accent} />
              </View>
            ) : (
              <ScrollView contentContainerStyle={styles.diffModalBody}>
                {(diffDetail?.diffs ?? []).map((fileDiff) => (
                  <View
                    key={fileDiff.path}
                    style={[styles.cardL2, { backgroundColor: c.surfaceL2, borderColor: c.border }]}
                  >
                    <Text style={[styles.fileName, { color: c.text }]}>{fileDiff.path}</Text>
                    <Text style={[styles.metaText, { color: c.muted }]}>
                      +{fileDiff.additions} / -{fileDiff.deletions}
                    </Text>
                    {fileDiff.hunks.length > 0 ? (
                      fileDiff.hunks.map((hunk, hi) => {
                        const hunkKey = `${fileDiff.path}:${hi}`;
                        const isExpanded = Boolean(expandedHunks[hunkKey]);
                        const hasOverflow = hunk.lines.length > 60;
                        const visibleLines = isExpanded ? hunk.lines : hunk.lines.slice(0, 60);
                        return (
                          <View key={`${fileDiff.path}-h-${hi}`} style={{ marginTop: 4 }}>
                            <Text style={[styles.diffCodeLine, { color: c.muted }]}>{hunk.header}</Text>
                            {visibleLines.map((line, li) => (
                              <Text
                                key={`${fileDiff.path}-h-${hi}-l-${li}`}
                                style={[styles.diffCodeLine, { color: diffColor(line.type) }]}
                              >
                                {line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' '}
                                {line.text}
                              </Text>
                            ))}
                            {hasOverflow ? (
                              <Pressable
                                onPress={() =>
                                  setExpandedHunks((prev) => ({ ...prev, [hunkKey]: !prev[hunkKey] }))
                                }
                                style={{ paddingVertical: 6 }}
                              >
                                <Text style={[styles.metaText, { color: c.accent, fontWeight: '500' }]}>
                                  {isExpanded
                                    ? t('mobile.projects.diffCollapseLines')
                                    : t('mobile.projects.diffShowMoreLines', { count: hunk.lines.length - 60 })}
                                </Text>
                              </Pressable>
                            ) : null}
                          </View>
                        );
                      })
                    ) : (
                      <Text style={[styles.diffCodeLine, { color: c.textSecondary }]}>{fileDiff.unifiedDiff}</Text>
                    )}
                  </View>
                ))}
              </ScrollView>
            )}
          </View>
        </View>
      </SafeModal>
    </ScrollView>
  );
}
