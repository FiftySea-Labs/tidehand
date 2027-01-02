import * as Clipboard from 'expo-clipboard';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Reicon, type ReiconName } from '../../../components/Reicon';
import { SafeModal } from '../../../components/SafeModal';
import { mobileToast } from '../../../components/toast';
import { useModalStepBack } from '../../navigation/useModalStepBack';
import { translateForMobile, type MobileLanguage } from '../../../i18n';
import { MOBILE_OVERLAY_COLORS, type MobileTheme } from '../../../theme/tokens';
import type { MobilePdfViewMode } from '../mobilePdfLayoutHelpers';
import type { MobileProjectDirResponse, MobileProjectFileEntry } from '../projectClient';
import { resolveProjectEntryIcon, splitClickablePathSegments } from '../tree/projectPinnedDirsStore';

export type MobileDocViewMode = 'live' | 'read' | 'split' | 'source';

export type MobileAutoSaveVisualState = 'off' | 'clean' | 'pending' | 'saving' | 'saved' | 'conflict_paused';

export function MobileProjectBreadcrumbHeader(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  scopeKey: string;
  isWide: boolean;
  relPath: string;
  fileName: string;
  isMarkdown: boolean;
  isHtml: boolean;
  isCsv?: boolean;
  isPdf?: boolean;
  pdfMode?: MobilePdfViewMode;
  onChangePdfMode?: (mode: MobilePdfViewMode) => void;
  editable: boolean;
  aiReadOnly?: boolean;
  offlineCached?: boolean;
  dirty: boolean;
  saving: boolean;
  docMode: MobileDocViewMode;
  autoSaveState: MobileAutoSaveVisualState;
  isSpeaking?: boolean;
  canQuoteDoc?: boolean;
  padShowSplitChat?: boolean;
  padChatFloating?: boolean;
  contextRailOpen?: boolean;
  onToggleContextRail?: () => void;
  hasRelatedDot?: boolean;
  canManageEntry?: boolean;
  onBackToFiles: () => void;
  onStopSpeaking?: () => void;
  onChangeDocMode: (mode: MobileDocViewMode) => void;
  onManualSave: () => void;
  onQuoteDocInChat?: () => void;
  onToggleSplitChat?: () => void;
  onOpenMore: () => void;
  onListDir?: (relDir: string) => Promise<MobileProjectDirResponse>;
  onOpenSiblingFile?: (relPath: string) => void;
  onOpenFolderView?: (relDir: string) => void;
  onRevealInTree?: (relPath: string) => void;
  onCreateInDir?: (relDir: string) => void;
  onRenameCurrentFile?: () => void;
}) {
  const { theme, language, isWide, relPath, fileName } = props;
  const c = theme.colors;
  const t = translateForMobile(language);
  const insets = useSafeAreaInsets();

  const [modeMenuOpen, setModeMenuOpen] = useState(false);
  const [pdfModeMenuOpen, setPdfModeMenuOpen] = useState(false);
  type ActiveSheetHistoryItem =
    | { kind: 'file' }
    | { kind: 'ancestors' }
    | { kind: 'dir'; relDir: string; label: string };
  type ActiveSheetState =
    | { kind: 'dir'; relDir: string; label: string; history: ActiveSheetHistoryItem[] }
    | { kind: 'file' }
    | { kind: 'ancestors' };
  const [activeSheet, setActiveSheet] = useState<ActiveSheetState | null>(null);
  const [dirEntries, setDirEntries] = useState<MobileProjectFileEntry[] | null>(null);
  const [dirLoading, setDirLoading] = useState(false);

  const canStepBackActiveSheet = activeSheet?.kind === 'dir' && activeSheet.history.length > 0;
  const handleStepBackActiveSheet = useCallback(() => {
    setActiveSheet((cur) => {
      if (cur?.kind !== 'dir' || cur.history.length === 0) return null;
      const nextHistory = cur.history.slice(0, -1);
      const prev = cur.history[cur.history.length - 1]!;
      if (prev.kind === 'dir') {
        return { ...prev, history: nextHistory };
      }
      return prev;
    });
  }, []);
  const handleRequestCloseActiveSheet = useModalStepBack({
    canStepBack: canStepBackActiveSheet,
    onStepBack: handleStepBackActiveSheet,
    onClose: () => setActiveSheet(null),
  });

  // Close breadcrumb/mode menus synchronously on scope or file change.
  useEffect(() => {
    setModeMenuOpen(false);
    setPdfModeMenuOpen(false);
    setActiveSheet(null);
    setDirEntries(null);
  }, [props.scopeKey, relPath]);

  const parentDir = useMemo(() => {
    const slash = relPath.lastIndexOf('/');
    return slash > 0 ? relPath.slice(0, slash) : '';
  }, [relPath]);

  const dirSegments = useMemo(() => splitClickablePathSegments(parentDir), [parentDir]);
  // Collapse middle ancestors into `…` when deeper than 2 levels so the active filename stays legible.
  const visibleAncestors = useMemo(() => {
    if (dirSegments.length <= 2) return { leading: null, collapsed: false, tail: dirSegments };
    return {
      leading: dirSegments[0]!,
      collapsed: true,
      tail: [dirSegments[dirSegments.length - 1]!],
    };
  }, [dirSegments]);

  useEffect(() => {
    if (activeSheet?.kind !== 'dir' || !props.onListDir) {
      setDirEntries(null);
      setDirLoading(false);
      return;
    }
    let cancelled = false;
    setDirLoading(true);
    setDirEntries(null);
    void props
      .onListDir(activeSheet.relDir)
      .then((res) => {
        if (!cancelled) setDirEntries(res.entries);
      })
      .catch(() => {
        if (!cancelled) setDirEntries([]);
      })
      .finally(() => {
        if (!cancelled) setDirLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeSheet, props.onListDir]);

  const modeLabel = useMemo(() => {
    if (props.isCsv) {
      return props.docMode === 'source' ? t('mobile.projects.csvModeSource') : t('mobile.projects.csvModeTable');
    }
    if (props.docMode === 'live') return t('mobile.projects.modeLivePreview');
    if (props.docMode === 'split') return t('mobile.projects.modeSplit');
    if (props.docMode === 'source') return t('mobile.projects.modeSource');
    return t('mobile.projects.modeRead');
  }, [props.docMode, props.isCsv, t]);

  const modeIcon: ReiconName = props.isCsv
    ? props.docMode === 'source'
      ? 'fileCode'
      : 'table'
    : props.docMode === 'read'
      ? 'fileText'
      : props.docMode === 'source'
        ? 'fileCode'
        : 'edit';

  const modeOptions = useMemo(() => {
    const opts: Array<{ id: MobileDocViewMode; label: string; shortcut?: string; icon: ReiconName }> = [];
    if (props.isMarkdown) {
      opts.push({ id: 'live', label: t('mobile.projects.modeLivePreview'), icon: 'edit' });
      opts.push({ id: 'read', label: t('mobile.projects.modeRead'), shortcut: '⌘E', icon: 'fileText' });
      if (isWide) {
        opts.push({ id: 'split', label: t('mobile.projects.modeSplit'), icon: 'sidebar' });
      }
      opts.push({ id: 'source', label: t('mobile.projects.modeSource'), icon: 'fileCode' });
    } else if (props.isHtml) {
      opts.push({ id: 'read', label: t('mobile.projects.preview'), icon: 'globe' });
      opts.push({ id: 'source', label: t('mobile.projects.modeSource'), icon: 'fileCode' });
    } else if (props.isCsv) {
      opts.push({ id: 'read', label: t('mobile.projects.csvModeTable'), icon: 'table' });
      opts.push({ id: 'source', label: t('mobile.projects.csvModeSource'), icon: 'fileCode' });
    }
    return opts;
  }, [isWide, props.isCsv, props.isHtml, props.isMarkdown, t]);

  const showManualSaveBtn =
    props.editable && props.dirty && (props.autoSaveState === 'off' || props.autoSaveState === 'conflict_paused');

  const showAutoSaveIndicator =
    props.editable &&
    props.autoSaveState !== 'off' &&
    (props.saving ||
      props.autoSaveState === 'saving' ||
      props.autoSaveState === 'pending' ||
      props.autoSaveState === 'saved' ||
      props.autoSaveState === 'conflict_paused');

  return (
    <>
      <View style={[styles.bar, { backgroundColor: c.background, borderBottomColor: c.border }]}>
        {/* Left: Phone back + filename trigger OR iPad hierarchical path breadcrumb */}
        <View style={styles.leftZone}>
          {!isWide ? (
            <Pressable
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={t('common.action.back')}
              testID="projectViewer.phoneBack"
              onPress={props.onBackToFiles}
              style={styles.phoneBackBtn}
            >
              <Reicon name="chevronLeft" color={c.text} size={17} boxSize={20} />
            </Pressable>
          ) : null}

          {isWide && dirSegments.length > 0 ? (
            <View style={styles.crumbTrail}>
              {visibleAncestors.leading ? (
                <>
                  <Pressable
                    hitSlop={4}
                    onPress={() =>
                      setActiveSheet({
                        kind: 'dir',
                        relDir: visibleAncestors.leading!.relDir,
                        label: visibleAncestors.leading!.label,
                        history: [],
                      })
                    }
                    style={styles.crumbBtn}
                  >
                    <Text style={[styles.crumbFolderText, { color: c.muted }]} numberOfLines={1}>
                      {visibleAncestors.leading.label}
                    </Text>
                  </Pressable>
                  <Text style={[styles.crumbSlash, { color: c.muted }]}>/</Text>
                </>
              ) : null}
              {visibleAncestors.collapsed ? (
                <>
                  <Pressable hitSlop={6} onPress={() => setActiveSheet({ kind: 'ancestors' })} style={styles.crumbBtn}>
                    <Text style={[styles.crumbFolderText, { color: c.muted }]}>…</Text>
                  </Pressable>
                  <Text style={[styles.crumbSlash, { color: c.muted }]}>/</Text>
                </>
              ) : null}
              {visibleAncestors.tail.map((seg) => (
                <View key={seg.relDir} style={styles.crumbSegmentWrap}>
                  <Pressable
                    hitSlop={4}
                    onPress={() => setActiveSheet({ kind: 'dir', relDir: seg.relDir, label: seg.label, history: [] })}
                    style={styles.crumbBtn}
                    testID={`projectBreadcrumb.dir.${seg.relDir}`}
                  >
                    <Text style={[styles.crumbFolderText, { color: c.muted }]} numberOfLines={1}>
                      {seg.label}
                    </Text>
                  </Pressable>
                  <Text style={[styles.crumbSlash, { color: c.muted }]}>/</Text>
                </View>
              ))}
            </View>
          ) : null}

          <Pressable
            hitSlop={6}
            accessibilityRole="button"
            testID="projectBreadcrumb.currentFile"
            onPress={() => setActiveSheet({ kind: 'file' })}
            style={styles.currentFileBtn}
          >
            <Text style={[styles.fileName, { color: c.text }]} numberOfLines={1}>
              {fileName}
            </Text>
            <Reicon name="chevronDown" color={c.muted} size={11} boxSize={14} />
          </Pressable>

          {props.offlineCached ? (
            <View style={[styles.statusBadge, { backgroundColor: c.quiet }]}>
              <Text style={[styles.statusBadgeText, { color: c.muted }]}>{t('mobile.projects.folderCache')}</Text>
            </View>
          ) : props.aiReadOnly && !props.editable ? (
            <View style={[styles.statusBadge, { backgroundColor: c.quiet }]}>
              <Text style={[styles.statusBadgeText, { color: c.muted }]}>{t('mobile.projects.aiProtected')}</Text>
            </View>
          ) : null}
        </View>

        {/* Right: Single-row non-wrapping compact controls */}
        <View style={styles.rightZone}>
          {props.isSpeaking && props.onStopSpeaking ? (
            <Pressable
              onPress={props.onStopSpeaking}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel={t('mobile.projects.stopReadAloudDoc')}
              style={[styles.iconPill, { borderColor: c.border, backgroundColor: c.selected }]}
              testID="projectViewer.speakingIndicator"
            >
              <Reicon name="volume" color={c.accent} size={14} boxSize={18} />
            </Pressable>
          ) : null}

          {showAutoSaveIndicator ? (
            <View style={styles.autoSaveWrap} testID="projectViewer.autoSaveStatus">
              <View
                style={[
                  styles.autoSaveDot,
                  {
                    backgroundColor:
                      props.autoSaveState === 'conflict_paused'
                        ? c.warning
                        : props.saving || props.autoSaveState === 'saving' || props.autoSaveState === 'pending'
                          ? c.muted
                          : c.success,
                  },
                ]}
              />
              {isWide ? (
                <Text style={[styles.autoSaveText, { color: c.muted }]} numberOfLines={1}>
                  {props.autoSaveState === 'conflict_paused'
                    ? t('mobile.projects.autoSaveConflictPaused')
                    : props.saving || props.autoSaveState === 'saving' || props.autoSaveState === 'pending'
                      ? t('mobile.projects.saving')
                      : t('mobile.projects.autoSaved')}
                </Text>
              ) : null}
            </View>
          ) : null}

          {showManualSaveBtn ? (
            <Pressable
              disabled={props.saving}
              onPress={props.onManualSave}
              testID="projectViewer.manualSave"
              style={[styles.saveCta, { backgroundColor: c.ctaNeutral, opacity: props.saving ? 0.55 : 1 }]}
            >
              <Text style={[styles.saveCtaText, { color: c.onCtaNeutral }]}>
                {t(props.saving ? 'mobile.projects.saving' : 'mobile.projects.save')}
              </Text>
            </Pressable>
          ) : null}

          {isWide && props.isPdf && props.pdfMode && props.onChangePdfMode ? (
            <Pressable
              onPress={() => setPdfModeMenuOpen(true)}
              hitSlop={4}
              accessibilityRole="button"
              testID="projectViewer.pdfModePill"
              style={[styles.modePill, { borderColor: c.border, backgroundColor: c.surfaceL2 }]}
            >
              <Reicon name="filePdf" color={c.text} size={13} boxSize={15} />
              <Text style={[styles.modePillText, { color: c.text }]} numberOfLines={1}>
                {t(
                  props.pdfMode === 'split'
                    ? 'mobile.projects.pdfSplitTab'
                    : props.pdfMode === 'notes'
                      ? 'mobile.projects.pdfNotesTab'
                      : 'mobile.projects.pdfSourceTab',
                )}
              </Text>
              <Reicon name="chevronDown" color={c.muted} size={11} boxSize={13} />
            </Pressable>
          ) : props.editable ? (
            modeOptions.length > 0 ? (
              <Pressable
                onPress={() => setModeMenuOpen(true)}
                hitSlop={4}
                accessibilityRole="button"
                testID="projectViewer.modePill"
                style={[styles.modePill, { borderColor: c.border, backgroundColor: c.surfaceL2 }]}
              >
                <Reicon name={modeIcon} color={c.text} size={13} boxSize={15} />
                <Text style={[styles.modePillText, { color: c.text }]} numberOfLines={1}>
                  {modeLabel}
                </Text>
                <Reicon name="chevronDown" color={c.muted} size={11} boxSize={13} />
              </Pressable>
            ) : (
              <Pressable
                onPress={() => props.onChangeDocMode(props.docMode === 'read' ? 'source' : 'read')}
                hitSlop={4}
                testID="projectViewer.plainEditToggle"
                style={[styles.modePill, { borderColor: c.border, backgroundColor: c.surfaceL2 }]}
              >
                <Text style={[styles.modePillText, { color: c.text }]}>
                  {t(props.docMode === 'read' ? 'mobile.projects.edit' : 'mobile.projects.doneEditing')}
                </Text>
              </Pressable>
            )
          ) : null}

          {isWide && props.canQuoteDoc && props.onQuoteDocInChat ? (
            <Pressable
              onPress={props.onQuoteDocInChat}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel={t('mobile.projects.quoteDocInChat')}
              testID="projectViewer.quoteDoc"
              style={[styles.iconPill, { borderColor: c.border }]}
            >
              <Reicon name="atSign" color={c.textSecondary} size={14} boxSize={18} />
            </Pressable>
          ) : null}

          {isWide && props.onToggleSplitChat ? (
            <Pressable
              onPress={props.onToggleSplitChat}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel={t(
                props.padShowSplitChat || props.padChatFloating
                  ? 'mobile.projects.modeMinimizeChat'
                  : 'mobile.projects.showSplitChat',
              )}
              testID="projectViewer.toggleSplitChat"
              style={[
                styles.iconPill,
                {
                  borderColor: c.border,
                  backgroundColor: props.padShowSplitChat || props.padChatFloating ? c.selected : undefined,
                },
              ]}
            >
              <Reicon
                name={props.padChatFloating ? 'layers' : 'messageSquare'}
                color={props.padShowSplitChat || props.padChatFloating ? c.accent : c.textSecondary}
                size={14}
                boxSize={18}
              />
            </Pressable>
          ) : null}

          {isWide && props.onToggleContextRail ? (
            <Pressable
              onPress={props.onToggleContextRail}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel={t('mobile.projects.contextRailToggle')}
              testID="projectViewer.toggleContextRail"
              style={[
                styles.iconPill,
                {
                  borderColor: c.border,
                  backgroundColor: props.contextRailOpen ? c.selected : undefined,
                },
              ]}
            >
              <Reicon
                name="sidebar"
                color={props.contextRailOpen ? c.accent : c.textSecondary}
                size={14}
                boxSize={18}
              />
            </Pressable>
          ) : null}

          <Pressable
            testID="projectViewer.more"
            onPress={props.onOpenMore}
            hitSlop={6}
            accessibilityRole="button"
            accessibilityLabel={t('mobile.projects.docMoreTitle')}
            style={[styles.iconPill, { borderColor: c.border }]}
          >
            <Reicon name="moreHorizontal" color={c.textSecondary} size={15} boxSize={18} />
            {props.hasRelatedDot ? <View style={[styles.moreDot, { backgroundColor: c.accent }]} /> : null}
          </Pressable>
        </View>
      </View>

      {/* PDF View Mode Selector Sheet (Pad single-row header) */}
      <SafeModal
        visible={pdfModeMenuOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setPdfModeMenuOpen(false)}
      >
        <View style={[styles.backdrop, { backgroundColor: MOBILE_OVERLAY_COLORS.scrimSheet }]}>
          <Pressable style={StyleSheet.absoluteFill} onPress={() => setPdfModeMenuOpen(false)} />
          <View
            style={[
              styles.sheetCard,
              {
                backgroundColor: c.surfaceL3,
                borderColor: c.fieldBorder,
                marginBottom: Math.max(18, insets.bottom + 8),
              },
            ]}
          >
            <Text style={[styles.sheetTitle, { color: c.text }]}>{t('mobile.projects.viewModeTitle')}</Text>
            {(
              [
                ['source', 'mobile.projects.pdfSourceTab', 'filePdf'],
                ['split', 'mobile.projects.pdfSplitTab', 'sidebar'],
                ['notes', 'mobile.projects.pdfNotesTab', 'fileText'],
              ] as const
            ).map(([id, labelKey, iconName]) => {
              const selected = props.pdfMode === id;
              return (
                <Pressable
                  key={id}
                  testID={`projectPdfMode.${id}`}
                  onPress={() => {
                    setPdfModeMenuOpen(false);
                    props.onChangePdfMode?.(id);
                  }}
                  style={[styles.sheetRow, selected ? { backgroundColor: c.selected } : null]}
                >
                  <Reicon name={iconName} color={selected ? c.text : c.textSecondary} size={15} boxSize={18} />
                  <Text style={[styles.sheetRowLabel, { color: c.text, fontWeight: selected ? '600' : '500' }]}>
                    {t(labelKey)}
                  </Text>
                  {selected ? <Reicon name="check" color={c.accent} size={14} boxSize={16} /> : null}
                </Pressable>
              );
            })}
          </View>
        </View>
      </SafeModal>

      {/* Compact Mode Selector Sheet */}
      <SafeModal visible={modeMenuOpen} transparent animationType="fade" onRequestClose={() => setModeMenuOpen(false)}>
        <View style={[styles.backdrop, { backgroundColor: MOBILE_OVERLAY_COLORS.scrimSheet }]}>
          <Pressable style={StyleSheet.absoluteFill} onPress={() => setModeMenuOpen(false)} />
          <View
            style={[
              styles.sheetCard,
              {
                backgroundColor: c.surfaceL3,
                borderColor: c.fieldBorder,
                marginBottom: Math.max(18, insets.bottom + 8),
              },
            ]}
          >
            <Text style={[styles.sheetTitle, { color: c.text }]}>{t('mobile.projects.viewModeTitle')}</Text>
            {modeOptions.map((opt) => {
              const selected = props.docMode === opt.id;
              return (
                <Pressable
                  key={opt.id}
                  testID={`projectMode.${opt.id}`}
                  onPress={() => {
                    setModeMenuOpen(false);
                    props.onChangeDocMode(opt.id);
                  }}
                  style={[styles.sheetRow, selected ? { backgroundColor: c.selected } : null]}
                >
                  <Reicon name={opt.icon} color={selected ? c.text : c.textSecondary} size={15} boxSize={18} />
                  <Text style={[styles.sheetRowLabel, { color: c.text, fontWeight: selected ? '600' : '500' }]}>
                    {opt.label}
                  </Text>
                  {isWide && opt.shortcut ? (
                    <Text style={[styles.shortcutHint, { color: c.muted }]}>{opt.shortcut}</Text>
                  ) : null}
                  {selected ? <Reicon name="check" color={c.accent} size={14} boxSize={16} /> : null}
                </Pressable>
              );
            })}
          </View>
        </View>
      </SafeModal>

      {/* Hierarchical Breadcrumb Sibling Switcher & Current-File Quick Menu */}
      <SafeModal
        visible={activeSheet !== null}
        transparent
        animationType="fade"
        onRequestClose={handleRequestCloseActiveSheet}
      >
        <View style={[styles.backdrop, { backgroundColor: MOBILE_OVERLAY_COLORS.scrimSheet }]}>
          <Pressable style={StyleSheet.absoluteFill} onPress={() => setActiveSheet(null)} />
          <View
            style={[
              styles.sheetCard,
              {
                backgroundColor: c.surfaceL3,
                borderColor: c.fieldBorder,
                marginBottom: Math.max(18, insets.bottom + 8),
              },
            ]}
          >
            {activeSheet?.kind === 'ancestors' ? (
              <>
                <Text style={[styles.sheetTitle, { color: c.text }]}>{relPath}</Text>
                <Pressable
                  onPress={() =>
                    setActiveSheet({
                      kind: 'dir',
                      relDir: '',
                      label: t('mobile.projects.backToRoot'),
                      history: [{ kind: 'ancestors' }],
                    })
                  }
                  style={styles.sheetRow}
                >
                  <Reicon name="folder" color={c.textSecondary} size={15} boxSize={18} />
                  <Text style={[styles.sheetRowLabel, { color: c.text }]}>{t('mobile.projects.backToRoot')}</Text>
                </Pressable>
                {dirSegments.map((seg) => (
                  <Pressable
                    key={seg.relDir}
                    onPress={() =>
                      setActiveSheet({
                        kind: 'dir',
                        relDir: seg.relDir,
                        label: seg.label,
                        history: [{ kind: 'ancestors' }],
                      })
                    }
                    style={styles.sheetRow}
                  >
                    <Reicon name="folder" color={c.textSecondary} size={15} boxSize={18} />
                    <Text style={[styles.sheetRowLabel, { color: c.text }]} numberOfLines={1}>
                      {seg.relDir}
                    </Text>
                  </Pressable>
                ))}
              </>
            ) : activeSheet?.kind === 'dir' ? (
              <>
                <View style={styles.sheetHeaderRow}>
                  {canStepBackActiveSheet ? (
                    <Pressable
                      onPress={handleStepBackActiveSheet}
                      hitSlop={8}
                      accessibilityRole="button"
                      accessibilityLabel={t('common.action.back')}
                      testID="projectBreadcrumb.sheetBack"
                      style={styles.sheetBackBtn}
                    >
                      <Reicon name="chevronLeft" color={c.text} size={16} boxSize={18} />
                    </Pressable>
                  ) : null}
                  <Text style={[styles.sheetTitle, { color: c.text, flex: 1 }]} numberOfLines={1}>
                    {activeSheet.label || t('mobile.projects.backToRoot')}
                  </Text>
                  <Pressable
                    onPress={() => setActiveSheet(null)}
                    hitSlop={8}
                    accessibilityRole="button"
                    accessibilityLabel={t('common.action.close')}
                  >
                    <Reicon name="x" color={c.muted} size={15} boxSize={18} />
                  </Pressable>
                </View>

                <ScrollView style={{ maxHeight: 280 }} keyboardShouldPersistTaps="handled">
                  {dirLoading ? (
                    <ActivityIndicator style={{ marginVertical: 18 }} color={c.muted} />
                  ) : (dirEntries?.length ?? 0) === 0 ? (
                    <Text style={[styles.emptyHint, { color: c.muted }]}>{t('mobile.projects.emptyFolder')}</Text>
                  ) : (
                    (dirEntries ?? []).map((entry) => {
                      const current = entry.relPath === relPath;
                      return (
                        <Pressable
                          key={entry.relPath}
                          onPress={() => {
                            if (entry.kind === 'dir') {
                              setActiveSheet({
                                kind: 'dir',
                                relDir: entry.relPath,
                                label: entry.name,
                                history: [
                                  ...activeSheet.history,
                                  { kind: 'dir', relDir: activeSheet.relDir, label: activeSheet.label },
                                ],
                              });
                            } else {
                              setActiveSheet(null);
                              if (!current) props.onOpenSiblingFile?.(entry.relPath);
                            }
                          }}
                          style={[styles.sheetRow, current ? { backgroundColor: c.selected } : null]}
                        >
                          <Reicon
                            name={resolveProjectEntryIcon(entry)}
                            color={c.textSecondary}
                            size={15}
                            boxSize={18}
                          />
                          <Text
                            style={[styles.sheetRowLabel, { color: c.text, fontWeight: current ? '600' : '400' }]}
                            numberOfLines={1}
                          >
                            {entry.name}
                          </Text>
                          {entry.kind === 'dir' ? (
                            <Reicon name="chevronRight" color={c.muted} size={13} boxSize={16} />
                          ) : null}
                        </Pressable>
                      );
                    })
                  )}
                </ScrollView>

                <View style={[styles.sheetFooter, { borderTopColor: c.border }]}>
                  {isWide && props.onRevealInTree ? (
                    <Pressable
                      onPress={() => {
                        const target = activeSheet.relDir ? `${activeSheet.relDir}/_` : relPath;
                        setActiveSheet(null);
                        props.onRevealInTree?.(target);
                      }}
                      style={styles.sheetRow}
                    >
                      <Reicon name="list" color={c.textSecondary} size={14} boxSize={18} />
                      <Text style={[styles.sheetRowLabel, { color: c.text }]}>{t('mobile.projects.revealInTree')}</Text>
                    </Pressable>
                  ) : null}
                  {props.onOpenFolderView ? (
                    <Pressable
                      onPress={() => {
                        const dir = activeSheet.relDir;
                        setActiveSheet(null);
                        props.onOpenFolderView?.(dir);
                      }}
                      style={styles.sheetRow}
                    >
                      <Reicon name="grid" color={c.textSecondary} size={14} boxSize={18} />
                      <Text style={[styles.sheetRowLabel, { color: c.text }]}>
                        {t('mobile.projects.openFolderView')}
                      </Text>
                    </Pressable>
                  ) : null}
                  {props.canManageEntry && props.onCreateInDir ? (
                    <Pressable
                      onPress={() => {
                        const dir = activeSheet.relDir;
                        setActiveSheet(null);
                        props.onCreateInDir?.(dir);
                      }}
                      style={styles.sheetRow}
                    >
                      <Reicon name="plus" color={c.textSecondary} size={14} boxSize={18} />
                      <Text style={[styles.sheetRowLabel, { color: c.text }]}>
                        {t('mobile.projects.createInThisFolder')}
                      </Text>
                    </Pressable>
                  ) : null}
                </View>
              </>
            ) : (
              <>
                <Text style={[styles.sheetTitle, { color: c.text }]} numberOfLines={1}>
                  {fileName}
                </Text>
                <Text style={[styles.pathSub, { color: c.muted }]} numberOfLines={2}>
                  {relPath}
                </Text>

                {props.onListDir ? (
                  <Pressable
                    onPress={() =>
                      setActiveSheet({
                        kind: 'dir',
                        relDir: parentDir,
                        label: parentDir.split('/').pop() || t('mobile.projects.backToRoot'),
                        history: [{ kind: 'file' }],
                      })
                    }
                    style={styles.sheetRow}
                  >
                    <Reicon name="folder" color={c.textSecondary} size={15} boxSize={18} />
                    <Text style={[styles.sheetRowLabel, { color: c.text }]}>
                      {t('mobile.projects.browseSameFolder')}
                    </Text>
                    <Reicon name="chevronRight" color={c.muted} size={13} boxSize={16} />
                  </Pressable>
                ) : null}

                {props.canManageEntry && props.onRenameCurrentFile ? (
                  <Pressable
                    onPress={() => {
                      setActiveSheet(null);
                      props.onRenameCurrentFile?.();
                    }}
                    style={styles.sheetRow}
                  >
                    <Reicon name="edit" color={c.textSecondary} size={15} boxSize={18} />
                    <Text style={[styles.sheetRowLabel, { color: c.text }]}>{t('mobile.projects.rename')}</Text>
                  </Pressable>
                ) : null}

                {isWide && props.onRevealInTree ? (
                  <Pressable
                    onPress={() => {
                      setActiveSheet(null);
                      props.onRevealInTree?.(relPath);
                    }}
                    style={styles.sheetRow}
                  >
                    <Reicon name="list" color={c.textSecondary} size={15} boxSize={18} />
                    <Text style={[styles.sheetRowLabel, { color: c.text }]}>{t('mobile.projects.revealInTree')}</Text>
                  </Pressable>
                ) : null}

                <Pressable
                  onPress={() => {
                    setActiveSheet(null);
                    void Clipboard.setStringAsync(relPath).then(() => {
                      mobileToast.success(t('mobile.projects.copiedPathToast'));
                    });
                  }}
                  style={styles.sheetRow}
                >
                  <Reicon name="copy" color={c.textSecondary} size={15} boxSize={18} />
                  <Text style={[styles.sheetRowLabel, { color: c.text }]}>{t('mobile.projects.copyRelPath')}</Text>
                </Pressable>
              </>
            )}
          </View>
        </View>
      </SafeModal>
    </>
  );
}

const styles = StyleSheet.create({
  bar: {
    minHeight: 42,
    paddingHorizontal: 12,
    paddingVertical: 5,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    flexWrap: 'nowrap',
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  leftZone: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    flexWrap: 'nowrap',
  },
  phoneBackBtn: {
    width: 28,
    height: 30,
    alignItems: 'center',
    justifyContent: 'center',
    marginLeft: -4,
  },
  crumbTrail: {
    flexDirection: 'row',
    alignItems: 'center',
    flexShrink: 1,
    minWidth: 0,
    gap: 2,
  },
  crumbSegmentWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    flexShrink: 1,
    minWidth: 0,
    gap: 2,
  },
  crumbBtn: {
    paddingHorizontal: 4,
    paddingVertical: 3,
    borderRadius: 6,
    maxWidth: 112,
  },
  crumbFolderText: {
    fontSize: 12.5,
    fontWeight: '500',
  },
  crumbSlash: {
    fontSize: 12,
  },
  currentFileBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    flexShrink: 1,
    minWidth: 64,
    paddingVertical: 3,
    paddingRight: 4,
    borderRadius: 6,
  },
  fileName: {
    fontSize: 13.5,
    fontWeight: '600',
    flexShrink: 1,
  },
  statusBadge: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 6,
    flexShrink: 0,
  },
  statusBadgeText: {
    fontSize: 10.5,
    fontWeight: '500',
  },
  rightZone: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flexShrink: 0,
    flexWrap: 'nowrap',
  },
  autoSaveWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 4,
  },
  autoSaveDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  autoSaveText: {
    fontSize: 11.5,
    fontWeight: '500',
  },
  saveCta: {
    height: 28,
    paddingHorizontal: 11,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
  },
  saveCtaText: {
    fontSize: 12,
    fontWeight: '600',
  },
  modePill: {
    height: 29,
    paddingHorizontal: 9,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  modePillText: {
    fontSize: 12,
    fontWeight: '600',
  },
  iconPill: {
    width: 29,
    height: 29,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
    position: 'relative',
  },
  moreDot: {
    position: 'absolute',
    top: 4,
    right: 4,
    width: 5.5,
    height: 5.5,
    borderRadius: 3,
  },
  backdrop: {
    flex: 1,
    justifyContent: 'flex-end',
    paddingHorizontal: 14,
  },
  sheetCard: {
    width: '100%',
    maxWidth: 440,
    alignSelf: 'center',
    borderRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 14,
    gap: 4,
  },
  sheetHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    marginBottom: 4,
    paddingHorizontal: 4,
  },
  sheetBackBtn: {
    width: 26,
    height: 26,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
    marginLeft: -4,
  },
  sheetTitle: {
    fontSize: 15,
    fontWeight: '600',
    paddingHorizontal: 4,
    marginBottom: 2,
  },
  pathSub: {
    fontSize: 12,
    paddingHorizontal: 4,
    marginBottom: 6,
  },
  sheetRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 10,
    paddingVertical: 10,
    borderRadius: 10,
  },
  sheetRowLabel: {
    flex: 1,
    fontSize: 14,
  },
  shortcutHint: {
    fontSize: 12,
    fontWeight: '500',
  },
  sheetFooter: {
    marginTop: 4,
    paddingTop: 6,
    borderTopWidth: StyleSheet.hairlineWidth,
    gap: 2,
  },
  emptyHint: {
    fontSize: 13,
    textAlign: 'center',
    paddingVertical: 16,
  },
});
