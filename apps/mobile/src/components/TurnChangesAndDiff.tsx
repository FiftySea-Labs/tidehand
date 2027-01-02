import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  FlatList,
  Platform,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  TextInput,
  View,
  type ListRenderItemInfo,
} from 'react-native';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import type { SelectableCommand, SelectableMenuActionEvent, SelectableSelectionEvent } from 'tidehand-selectable-text';
import { normalizeSelectedExcerpt, sanitizeSelectedText } from '../features/selection/sanitizeSelectedText';
import {
  buildMobileSelectionActionPlan,
  type MobileSelectionActionId,
} from '../features/selection/selectionActionPlan';
import {
  projectTextToSelectableSegments,
  selectableSegmentsToPlainText,
} from '../features/selection/selectableDocumentProjection';
import { mobileToast } from './toast';
import { NativeSelectableDocumentView } from './selection/NativeSelectableDocumentView';
import { SelectionActionDock } from './selection/SelectionActionDock';
import {
  parseUnifiedDiff,
  type MobileTurnChangeSetDetail,
  type MobileTurnChangeSetSummary,
  type MobileWorkspaceFileEntry,
} from '../features/files/diffAndFilesStore';
import { buildWorkspaceFileTree, flattenVisibleWorkspaceTree } from '../features/files/workspaceTree';
import { tMobile, translateMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { Reicon } from './Reicon';
import { HighlightedCodeText } from './RichMessageContent';
import { useModalStepBack } from '../features/navigation/useModalStepBack';
import { AdaptiveSheetModal } from './AdaptiveSheetFrame';

/**
 * Compact inline summary card rendered after assistant turns with file edits (M12 §3.2).
 */
export const TurnChangesCard = React.memo(function TurnChangesCard(props: {
  summary: MobileTurnChangeSetSummary;
  language: MobileLanguage;
  onOpenDiff: (changeSetId: string) => void;
}) {
  const { theme } = useMobileTheme();
  const [expanded, setExpanded] = useState(false);

  const additions = props.summary.totalAdditions ?? props.summary.files.reduce((acc, f) => acc + (f.additions ?? 0), 0);
  const deletions = props.summary.totalDeletions ?? props.summary.files.reduce((acc, f) => acc + (f.deletions ?? 0), 0);

  if (props.summary.files.length === 0) return null;

  return (
    <View style={[styles.card, { backgroundColor: theme.colors.surfaceL2, borderColor: theme.colors.border }]}>
      <Pressable onPress={() => props.onOpenDiff(props.summary.id)} style={styles.cardHeader}>
        <View style={styles.headerLeft}>
          <Reicon name="fileText" color={theme.colors.textSecondary} size={14} boxSize={18} />
          <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '600' }}>
            {translateMobile(props.language, 'diffTitle')} ({props.summary.files.length})
          </Text>
          <Text
            style={{ color: theme.colors.successFg, fontSize: 12, fontWeight: '600', fontVariant: ['tabular-nums'] }}
          >
            +{additions}
          </Text>
          <Text
            style={{ color: theme.colors.dangerFg, fontSize: 12, fontWeight: '600', fontVariant: ['tabular-nums'] }}
          >
            -{deletions}
          </Text>
        </View>
        <View style={styles.headerRight}>
          <Pressable
            onPress={(e) => {
              e.stopPropagation();
              setExpanded((v) => !v);
            }}
            hitSlop={8}
          >
            <Text style={{ color: theme.colors.muted, fontSize: 12 }}>{expanded ? '−' : '+'}</Text>
          </Pressable>
          <Reicon name="chevronRight" color={theme.colors.muted} size={14} boxSize={16} />
        </View>
      </Pressable>

      {expanded ? (
        <View style={[styles.filePreviewList, { borderTopColor: theme.colors.border }]}>
          {props.summary.files.slice(0, 3).map((file) => (
            <Pressable key={file.path} onPress={() => props.onOpenDiff(props.summary.id)} style={styles.filePreviewRow}>
              <Text
                style={{
                  color: theme.colors.textSecondary,
                  fontSize: 12,
                  fontFamily: theme.typography.fontMono,
                  flex: 1,
                }}
                numberOfLines={1}
              >
                {file.path}
              </Text>
              <Text style={{ color: theme.colors.successFg, fontSize: 11.5 }}>+{file.additions}</Text>
              <Text style={{ color: theme.colors.dangerFg, fontSize: 11.5 }}>-{file.deletions}</Text>
            </Pressable>
          ))}
        </View>
      ) : null}
    </View>
  );
});

/**
 * Full-screen single-column Unified Diff viewer with L1 double-confirmed undo (M12 §3.2).
 */
export function UnifiedDiffModal(props: {
  visible: boolean;
  language: MobileLanguage;
  detail: MobileTurnChangeSetDetail | null;
  loading?: boolean;
  onUndo?: (changeSetId: string) => Promise<{ ok?: boolean; conflicts?: Array<{ path: string; reason?: string }> }>;
  onReapply?: (changeSetId: string) => Promise<{ ok?: boolean; conflicts?: Array<{ path: string; reason?: string }> }>;
  onClose: () => void;
}) {
  const { theme } = useMobileTheme();
  const [activeFileIdx, setActiveFileIdx] = useState(0);
  const [armedUndo, setArmedUndo] = useState(false);
  const [undoBusy, setUndoBusy] = useState(false);
  const [undoFeedback, setUndoFeedback] = useState<string | null>(null);
  const [conflicts, setConflicts] = useState<string[]>([]);
  const [selectMode, setSelectMode] = useState(false);
  const [selectedText, setSelectedText] = useState('');
  const [selectionCommand, setSelectionCommand] = useState<SelectableCommand | null>(null);
  const selectionCommandSeqRef = React.useRef(0);

  useEffect(() => {
    setActiveFileIdx(0);
    setArmedUndo(false);
    setUndoFeedback(null);
    setConflicts([]);
    setSelectMode(false);
    setSelectedText('');
    setSelectionCommand(null);
  }, [props.detail?.id, props.visible]);

  const parsedFiles = useMemo(() => {
    if (!props.detail) return [];
    if (props.detail.diffs?.length) {
      return props.detail.diffs.map((d) => {
        const parsed = parseUnifiedDiff(d.unifiedDiff);
        return (
          parsed[0] ?? {
            path: d.path,
            additions: d.additions,
            deletions: d.deletions,
            lines: [],
          }
        );
      });
    }
    return parseUnifiedDiff(props.detail.unifiedDiff ?? '');
  }, [props.detail]);

  useEffect(() => {
    setSelectedText('');
    if (selectMode) {
      selectionCommandSeqRef.current += 1;
      setSelectionCommand({ seq: selectionCommandSeqRef.current, kind: 'clear' });
    }
  }, [activeFileIdx, selectMode]);

  const currentFile = parsedFiles[activeFileIdx] ?? parsedFiles[0];
  const currentDiffRawText = useMemo(() => {
    if (!currentFile) return '';
    return currentFile.lines
      .map((line) => {
        const prefix = line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : line.kind === 'hunk' ? '' : ' ';
        return `${prefix}${line.text}`;
      })
      .join('\n');
  }, [currentFile]);
  const diffSelectSegments = useMemo(
    () =>
      selectMode && currentDiffRawText ? projectTextToSelectableSegments(currentDiffRawText, { mode: 'code' }) : [],
    [currentDiffRawText, selectMode],
  );
  const diffSelectPlain = useMemo(() => selectableSegmentsToPlainText(diffSelectSegments), [diffSelectSegments]);
  const diffSelectPlan = useMemo(
    () => buildMobileSelectionActionPlan({ surface: 'diff' }, props.language),
    [props.language],
  );
  const handleDiffSelectAction = async (action: MobileSelectionActionId, rawExcerpt: string) => {
    const excerpt = normalizeSelectedExcerpt(rawExcerpt);
    if (!excerpt) return;
    if (action === 'copy') {
      await Clipboard.setStringAsync(excerpt).catch(() => {});
      if (Platform.OS === 'ios') void Haptics.selectionAsync().catch(() => {});
      mobileToast.success(tMobile(props.language, 'mobile.bots.selectionCopied'));
    } else if (action === 'share') {
      await Share.share(currentFile?.path ? { message: excerpt, title: currentFile.path } : { message: excerpt }).catch(
        () => {},
      );
    }
  };

  async function handleUndo() {
    if (!props.detail || undoBusy || !props.onUndo) return;
    if (!armedUndo) {
      if (Platform.OS === 'ios') {
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning).catch(() => {});
      }
      setArmedUndo(true);
      return;
    }
    setUndoBusy(true);
    try {
      const res = await props.onUndo(props.detail.id);
      setArmedUndo(false);
      if (res.conflicts?.length) {
        setConflicts(res.conflicts.map((c) => c.path));
        setUndoFeedback(translateMobile(props.language, 'diffUndoConflict'));
      } else if (res.ok === false) {
        setUndoFeedback(translateMobile(props.language, 'diffUndoConflict'));
      } else {
        setUndoFeedback(translateMobile(props.language, 'diffUndoDone'));
      }
    } catch (err) {
      setArmedUndo(false);
      setUndoFeedback(err instanceof Error ? err.message : translateMobile(props.language, 'diffUndoConflict'));
    } finally {
      setUndoBusy(false);
    }
  }

  async function handleReapply() {
    if (!props.detail || undoBusy || !props.onReapply) return;
    setUndoBusy(true);
    setUndoFeedback(null);
    setConflicts([]);
    try {
      const res = await props.onReapply(props.detail.id);
      if (res.conflicts?.length) {
        setConflicts(res.conflicts.map((c) => c.path));
        setUndoFeedback(translateMobile(props.language, 'diffUndoConflict'));
      } else {
        setUndoFeedback(tMobile(props.language, 'mobile.workspace.changesReappliedOnMac'));
      }
    } catch (err) {
      setUndoFeedback(err instanceof Error ? err.message : translateMobile(props.language, 'diffUndoConflict'));
    } finally {
      setUndoBusy(false);
    }
  }

  return (
    <AdaptiveSheetModal visible={props.visible} onClose={props.onClose} showIosGrabber maxWidth={860}>
      <View style={[styles.modalHeader, { borderBottomColor: theme.colors.border }]}>
        <Pressable onPress={props.onClose} hitSlop={12} style={styles.modalCloseBtn}>
          <Reicon name="x" color={theme.colors.text} size={18} />
        </Pressable>
        <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '600', flex: 1 }} numberOfLines={1}>
          {translateMobile(props.language, 'diffTitle')}
        </Text>
        {currentFile && currentDiffRawText.trim().length > 0 ? (
          <Pressable
            onPress={() => {
              setSelectedText('');
              setSelectMode((v) => !v);
            }}
            style={[
              styles.undoBtn,
              {
                backgroundColor: theme.colors.quiet,
                borderRadius: theme.radius.pill,
              },
            ]}
            testID="diffModal.toggleSelectText"
          >
            <Text style={{ color: theme.colors.text, fontSize: 12.5, fontWeight: '600' }}>
              {selectMode
                ? tMobile(props.language, 'common.action.done')
                : tMobile(props.language, 'mobile.bots.selectText')}
            </Text>
          </Pressable>
        ) : null}
        {props.onUndo && props.detail?.isReversible && props.detail.status !== 'reverted' ? (
          <Pressable
            disabled={undoBusy}
            onPress={() => void handleUndo()}
            style={[
              styles.undoBtn,
              {
                backgroundColor: armedUndo ? theme.colors.danger : theme.colors.quiet,
                borderRadius: theme.radius.pill,
              },
            ]}
          >
            <Text
              style={{
                color: armedUndo ? theme.colors.onAction : theme.colors.text,
                fontSize: 12.5,
                fontWeight: '600',
              }}
            >
              {armedUndo
                ? translateMobile(props.language, 'diffUndoConfirm')
                : translateMobile(props.language, 'diffUndoTurn')}
            </Text>
          </Pressable>
        ) : props.detail?.isReversible && props.detail.status === 'reverted' && props.onReapply ? (
          <Pressable
            disabled={undoBusy}
            onPress={() => void handleReapply()}
            style={[
              styles.undoBtn,
              {
                backgroundColor: theme.colors.ctaNeutral,
                borderRadius: theme.radius.pill,
              },
            ]}
          >
            <Text style={{ color: theme.colors.onCtaNeutral, fontSize: 12.5, fontWeight: '600' }}>
              {tMobile(props.language, 'mobile.workspace.reapply')}
            </Text>
          </Pressable>
        ) : null}
      </View>

      {undoFeedback ? (
        <View
          style={[
            styles.banner,
            { backgroundColor: conflicts.length ? theme.colors.dangerBg : theme.colors.successBg },
          ]}
        >
          <Text
            style={{
              color: conflicts.length ? theme.colors.dangerFg : theme.colors.successFg,
              fontSize: 12.5,
              fontWeight: '600',
            }}
          >
            {undoFeedback}
            {conflicts.length ? `\n${conflicts.join(', ')}` : ''}
          </Text>
        </View>
      ) : null}

      {parsedFiles.length > 1 ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={[styles.fileTabs, { borderBottomColor: theme.colors.border }]}
          contentContainerStyle={{ paddingHorizontal: 14, gap: 8, alignItems: 'center' }}
        >
          {parsedFiles.map((f, idx) => {
            const active = idx === activeFileIdx;
            const leaf = f.path.split('/').at(-1) ?? f.path;
            return (
              <Pressable
                key={`${f.path}-${idx}`}
                onPress={() => setActiveFileIdx(idx)}
                style={[
                  styles.fileTab,
                  {
                    backgroundColor: active ? theme.colors.selected : theme.colors.quiet,
                    borderColor: active ? theme.colors.accent : 'transparent',
                  },
                ]}
              >
                <Text
                  style={{
                    color: active ? theme.colors.accent : theme.colors.textSecondary,
                    fontSize: 12,
                    fontWeight: active ? '600' : '500',
                  }}
                >
                  {leaf}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      ) : null}

      {props.loading || !currentFile ? (
        <View style={styles.centerEmpty}>
          <Text style={{ color: theme.colors.muted, fontSize: 14 }}>
            {props.loading ? '…' : translateMobile(props.language, 'workspaceFilesEmpty')}
          </Text>
        </View>
      ) : (
        <View style={{ flex: 1 }}>
          <View
            style={[styles.pathSubbar, { backgroundColor: theme.colors.quiet, borderBottomColor: theme.colors.border }]}
          >
            <Text
              style={{
                color: theme.colors.textSecondary,
                fontSize: 12,
                fontFamily: theme.typography.fontMono,
                flex: 1,
              }}
            >
              {currentFile.path}
            </Text>
            <Text style={{ color: theme.colors.successFg, fontSize: 12, fontWeight: '600' }}>
              +{currentFile.additions}
            </Text>
            <Text style={{ color: theme.colors.dangerFg, fontSize: 12, fontWeight: '600' }}>
              -{currentFile.deletions}
            </Text>
          </View>

          {selectMode ? (
            <View style={{ flex: 1, backgroundColor: theme.colors.surface }}>
              <NativeSelectableDocumentView
                segments={diffSelectSegments}
                menuActions={diffSelectPlan.nativeMenuActions}
                command={selectionCommand}
                bottomInset={32}
                onSelectionChange={(e: SelectableSelectionEvent) =>
                  setSelectedText(e.hasSelection ? sanitizeSelectedText(e.selectedText) : '')
                }
                onMenuAction={(e: SelectableMenuActionEvent) => {
                  void handleDiffSelectAction(e.actionId as MobileSelectionActionId, e.selectedText);
                }}
              />
              <SelectionActionDock
                language={props.language}
                hasSelection={selectedText.trim().length > 0}
                selectedCharCount={selectedText.trim().length}
                dockActions={diffSelectPlan.dockActions}
                onAction={(action) => void handleDiffSelectAction(action, selectedText)}
                onCopyAll={() => void handleDiffSelectAction('copy', diffSelectPlain)}
                onClearSelection={() => {
                  selectionCommandSeqRef.current += 1;
                  setSelectionCommand({ seq: selectionCommandSeqRef.current, kind: 'clear' });
                  setSelectedText('');
                }}
              />
            </View>
          ) : (
            <FlatList
              data={currentFile.lines}
              keyExtractor={(_, idx) => String(idx)}
              style={{ flex: 1 }}
              contentContainerStyle={{ paddingBottom: 24 }}
              initialNumToRender={40}
              maxToRenderPerBatch={32}
              windowSize={7}
              renderItem={({ item: line }) => {
                const bg =
                  line.kind === 'add'
                    ? theme.colors.successBg
                    : line.kind === 'del'
                      ? theme.colors.dangerBg
                      : line.kind === 'hunk'
                        ? theme.colors.quiet
                        : 'transparent';
                const fg =
                  line.kind === 'add'
                    ? theme.colors.successFg
                    : line.kind === 'del'
                      ? theme.colors.dangerFg
                      : line.kind === 'hunk'
                        ? theme.colors.muted
                        : theme.colors.codeText;
                const prefix = line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : line.kind === 'hunk' ? '' : ' ';
                const lineNo = line.kind === 'del' ? line.oldLine : line.newLine;
                return (
                  <View style={[styles.diffLine, { backgroundColor: bg }]}>
                    <Text style={[styles.lineNo, { color: theme.colors.muted, fontFamily: theme.typography.fontMono }]}>
                      {lineNo ?? ''}
                    </Text>
                    <Text
                      selectable
                      style={{
                        color: fg,
                        fontSize: 12.5,
                        lineHeight: 19,
                        fontFamily: theme.typography.fontMono,
                        flex: 1,
                      }}
                    >
                      {prefix}
                      {line.text}
                    </Text>
                  </View>
                );
              }}
            />
          )}
        </View>
      )}
    </AdaptiveSheetModal>
  );
}

/**
 * Controlled read-only BOT workspace file browser & single-file viewer (M12 §2).
 */
export function WorkspaceFilesModal(props: {
  visible: boolean;
  language: MobileLanguage;
  onListFiles: (query?: string) => Promise<MobileWorkspaceFileEntry[]>;
  onReadFile: (
    relativePath: string,
  ) => Promise<{ relativePath: string; bytes: number; text: string; truncated: boolean }>;
  onPreviewFile?: (entry: MobileWorkspaceFileEntry) => void;
  onClose: () => void;
}) {
  const { theme } = useMobileTheme();
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [files, setFiles] = useState<MobileWorkspaceFileEntry[]>([]);
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(() => new Set());
  const [loadingList, setLoadingList] = useState(false);
  const [selectedFile, setSelectedFile] = useState<{ relativePath: string; text: string; bytes: number } | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const onListFilesRef = React.useRef(props.onListFiles);
  onListFilesRef.current = props.onListFiles;
  const filesCountRef = React.useRef(0);
  filesCountRef.current = files.length;
  const previewTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (previewTimerRef.current) {
        clearTimeout(previewTimerRef.current);
        previewTimerRef.current = null;
      }
    };
  }, []);

  const visibleNodes = useMemo(() => {
    const tree = buildWorkspaceFileTree(files);
    return flattenVisibleWorkspaceTree(tree, expandedDirs, query.trim().length > 0);
  }, [expandedDirs, files, query]);

  function toggleDir(dirPath: string) {
    setExpandedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(dirPath)) next.delete(dirPath);
      else next.add(dirPath);
      return next;
    });
  }

  useEffect(() => {
    if (!props.visible) {
      setSelectedFile(null);
      setReadError(null);
      return;
    }
    const trimmed = query.trim();
    if (!trimmed) {
      setDebouncedQuery('');
      return;
    }
    const timer = setTimeout(() => setDebouncedQuery(trimmed), 250);
    return () => clearTimeout(timer);
  }, [props.visible, query]);

  useEffect(() => {
    if (!props.visible) return;
    let cancelled = false;
    // Only show full-screen loading indicator when no files are rendered yet to prevent list flicker.
    if (filesCountRef.current === 0) {
      setLoadingList(true);
    }
    void onListFilesRef
      .current(debouncedQuery || undefined)
      .then((list) => {
        if (!cancelled) setFiles(list);
      })
      .catch(() => {
        if (!cancelled && filesCountRef.current === 0) setFiles([]);
      })
      .finally(() => {
        if (!cancelled) setLoadingList(false);
      });
    return () => {
      cancelled = true;
    };
  }, [props.visible, debouncedQuery]);

  async function openFile(entry: MobileWorkspaceFileEntry) {
    if (props.onPreviewFile) {
      const preview = props.onPreviewFile;
      if (previewTimerRef.current) {
        clearTimeout(previewTimerRef.current);
        previewTimerRef.current = null;
      }
      props.onClose();
      // Wait for iOS UIKit modal dismissal transition before presenting ArtifactPreviewModal
      // to avoid simultaneous dual-Modal presentation collisions.
      if (Platform.OS === 'ios') {
        previewTimerRef.current = setTimeout(() => {
          previewTimerRef.current = null;
          preview(entry);
        }, 380);
      } else {
        preview(entry);
      }
      return;
    }
    setReadError(null);
    try {
      const res = await props.onReadFile(entry.displayPath);
      setSelectedFile({ relativePath: res.relativePath, text: res.text, bytes: res.bytes });
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (msg.includes('FILE_TOO_LARGE')) {
        setReadError(translateMobile(props.language, 'workspaceFileTooLarge'));
      } else if (msg.includes('BINARY_FILE_UNSUPPORTED')) {
        setReadError(translateMobile(props.language, 'workspaceFileBinary'));
      } else {
        setReadError(translateMobile(props.language, 'workspaceFileBlocked'));
      }
    }
  }

  async function copyContent() {
    if (!selectedFile) return;
    await Clipboard.setStringAsync(selectedFile.text).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1_500);
  }

  const renderTreeNode = useCallback(
    ({ item: node, index: idx }: ListRenderItemInfo<(typeof visibleNodes)[number]>) => {
      const isDir = node.kind === 'dir';
      const isOpen = query.trim().length > 0 || expandedDirs.has(node.path);
      const isFirst = idx === 0;
      const isLast = idx === visibleNodes.length - 1;
      return (
        <Pressable
          onPress={() => {
            if (isDir) toggleDir(node.path);
            else if (node.entry) void openFile(node.entry);
          }}
          style={[
            styles.fileRow,
            {
              backgroundColor: theme.colors.surface,
              borderColor: theme.colors.border,
              borderLeftWidth: StyleSheet.hairlineWidth,
              borderRightWidth: StyleSheet.hairlineWidth,
              borderTopWidth: StyleSheet.hairlineWidth,
              borderBottomWidth: isLast ? StyleSheet.hairlineWidth : 0,
              borderTopLeftRadius: isFirst ? 18 : 0,
              borderTopRightRadius: isFirst ? 18 : 0,
              borderBottomLeftRadius: isLast ? 18 : 0,
              borderBottomRightRadius: isLast ? 18 : 0,
              paddingLeft: 14 + node.depth * 16,
            },
          ]}
        >
          <Reicon
            name={isDir ? (isOpen ? 'chevronDown' : 'chevronRight') : 'fileText'}
            color={isDir ? theme.colors.textSecondary : theme.colors.muted}
            size={14}
            boxSize={18}
          />
          <Text
            style={{
              color: theme.colors.text,
              fontSize: 13.5,
              fontWeight: isDir ? '600' : '400',
              fontFamily: isDir ? undefined : theme.typography.fontMono,
              flex: 1,
            }}
            numberOfLines={1}
          >
            {isDir ? `${node.name}/` : node.name}
          </Text>
          {!isDir && node.size !== undefined ? (
            <Text style={{ color: theme.colors.muted, fontSize: 11.5 }}>
              {node.size < 1024 ? `${node.size} B` : `${Math.round(node.size / 1024)} KB`}
            </Text>
          ) : null}
        </Pressable>
      );
    },
    [expandedDirs, query, theme, visibleNodes.length],
  );

  const handleWorkspaceFilesRequestClose = useModalStepBack({
    canStepBack: Boolean(selectedFile),
    onStepBack: () => {
      setSelectedFile(null);
      setReadError(null);
    },
    onResetSubViews: () => {
      setSelectedFile(null);
      setReadError(null);
    },
    onClose: props.onClose,
    isPageSheet: true,
  });

  return (
    <AdaptiveSheetModal
      visible={props.visible}
      onClose={props.onClose}
      onRequestClose={handleWorkspaceFilesRequestClose}
      showIosGrabber
      maxWidth={860}
    >
      <View style={[styles.modalHeader, { borderBottomColor: theme.colors.border }]}>
        <Pressable
          onPress={() => {
            if (selectedFile) {
              setSelectedFile(null);
              setReadError(null);
            } else {
              props.onClose();
            }
          }}
          hitSlop={12}
          style={styles.modalCloseBtn}
        >
          <Reicon name={selectedFile ? 'back' : 'x'} color={theme.colors.text} size={18} />
        </Pressable>
        <Text style={{ color: theme.colors.text, fontSize: 15.5, fontWeight: '600', flex: 1 }} numberOfLines={1}>
          {selectedFile ? selectedFile.relativePath : translateMobile(props.language, 'workspaceFilesTitle')}
        </Text>
        {selectedFile ? (
          <Pressable onPress={() => void copyContent()} hitSlop={8}>
            <Reicon
              name={copied ? 'check' : 'copy'}
              color={copied ? theme.colors.successFg : theme.colors.muted}
              size={16}
            />
          </Pressable>
        ) : (
          <View style={{ width: 24 }} />
        )}
      </View>

      {readError ? (
        <View style={[styles.banner, { backgroundColor: theme.colors.dangerBg }]}>
          <Text style={{ color: theme.colors.dangerFg, fontSize: 12.5, fontWeight: '600' }}>{readError}</Text>
        </View>
      ) : null}

      {selectedFile ? (
        <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 6 }}>
          <ScrollView horizontal showsHorizontalScrollIndicator={false}>
            <HighlightedCodeText
              code={selectedFile.text}
              language={selectedFile.relativePath.split('.').at(-1)}
              fontSize={12.5}
            />
          </ScrollView>
        </ScrollView>
      ) : (
        <View style={{ flex: 1 }}>
          <View style={{ padding: 14 }}>
            <TextInput
              value={query}
              onChangeText={setQuery}
              placeholder={translateMobile(props.language, 'workspaceFilesSearch')}
              placeholderTextColor={theme.colors.muted}
              style={[
                styles.searchInput,
                {
                  backgroundColor: theme.colors.surface,
                  borderColor: theme.colors.border,
                  color: theme.colors.text,
                },
              ]}
            />
          </View>
          {loadingList ? (
            <Text style={{ color: theme.colors.muted, textAlign: 'center', paddingVertical: 32 }}>…</Text>
          ) : (
            <FlatList
              data={visibleNodes}
              keyExtractor={(node) => `${node.kind}:${node.path}`}
              renderItem={renderTreeNode}
              contentContainerStyle={{ paddingHorizontal: 14, paddingBottom: 24 }}
              initialNumToRender={20}
              maxToRenderPerBatch={16}
              windowSize={5}
              ListEmptyComponent={
                <Text style={{ color: theme.colors.muted, textAlign: 'center', paddingVertical: 32 }}>
                  {translateMobile(props.language, 'workspaceFilesEmpty')}
                </Text>
              }
            />
          )}
        </View>
      )}
    </AdaptiveSheetModal>
  );
}

const styles = StyleSheet.create({
  card: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 16,
    borderCurve: 'continuous',
    overflow: 'hidden',
  },
  cardHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingVertical: 10,
    gap: 8,
  },
  headerLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flexShrink: 1,
  },
  headerRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  filePreviewList: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 8,
    gap: 6,
  },
  filePreviewRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  fullModal: { flex: 1 },
  sheetGrabberWrap: {
    alignItems: 'center',
    paddingTop: 8,
    paddingBottom: 2,
  },
  sheetGrabber: {
    width: 36,
    height: 4,
    borderRadius: 2,
  },
  modalCloseBtn: {
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
    marginLeft: -6,
  },
  modalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  undoBtn: {
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  banner: {
    paddingHorizontal: 16,
    paddingVertical: 10,
  },
  fileTabs: {
    maxHeight: 48,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  fileTab: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: 1,
  },
  pathSubbar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  diffLine: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    paddingHorizontal: 10,
    paddingVertical: 1.5,
  },
  lineNo: {
    width: 38,
    fontSize: 11.5,
    lineHeight: 19,
    textAlign: 'right',
    paddingRight: 10,
  },
  centerEmpty: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  searchInput: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 999,
    paddingHorizontal: 14,
    paddingVertical: 9,
    fontSize: 14,
  },
  fileListCard: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 18,
    overflow: 'hidden',
  },
  fileRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
});
