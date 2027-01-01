import {
  builtinWritingModule,
  computeMarkdownDocumentStats,
  insertCodeBlock,
  insertMarkdownLink,
  insertMathBlock,
  toggleHeading,
  toggleInlineFormat,
  toggleLineListPrefix,
  type MarkdownTextEdit,
} from '@tidehand/composer-kit';
import { fillProjectSnippet, snippetContext, type FilledSnippet, type SnippetCursor } from '@tidehand/remote-protocol';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Alert,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type NativeSyntheticEvent,
  type TextInputSelectionChangeEventData,
} from 'react-native';
import type { MobileResolvedLocalImage } from '../../../components/rich-content/MobileMarkdownImage';
import { mobileToast } from '../../../components/toast';
import { useKeyCommand } from '../../keyboard/useKeyCommand';
import { hasActiveModalKeyScope } from '../../keyboard/keyCommands';
import { translateForMobile, type MobileLanguage } from '../../../i18n';
import type { MobileTheme } from '../../../theme/tokens';
import { detectOpenWikiQuery } from '../projectMarkdownHelpers';
import type { ProjectSnippetTarget } from '../projectSnippetClient';
import { MobileEditorFormattingDock, type MobileFormatCommand } from './MobileEditorFormattingDock';
import {
  MobileLivePreviewCanvas,
  MobileSplitMarkdownStage,
  type LivePreviewProgrammaticEdit,
} from './MobileLivePreviewBlocks';
import { TabletEditorViewport } from './TabletEditorViewport';
import { captureSnippetSelection, insertSavedSnippet } from './snippetSelection';

export interface MobileEditorSelectionSnapshot {
  start: number;
  end: number;
  text: string;
}

const MAX_UNDO_HISTORY = 60;
const MONO_FONT = Platform.select({ ios: 'Menlo', default: 'monospace' });

export function MobileMarkdownEditor(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  value: string;
  isMarkdown: boolean;
  mode?: 'live' | 'split' | 'source';
  isWide?: boolean;
  keyboardHeight?: number;
  keyboardDockEnabled?: boolean;
  headerSlot?: ReactNode;
  extraFooterSlot?: ReactNode;
  bottomClearance?: number;
  snippetTarget?: ProjectSnippetTarget;
  canInsertImage?: boolean;
  canAiInlineEdit?: boolean;
  uploadingImage?: boolean;
  fillHeight?: boolean;
  focusAtEnd?: boolean;
  onInitialFocus?: () => void;
  frameless?: boolean;
  jumpToOffset?: { offset: number; length?: number; seq: number } | null;
  insertSnippet?: { seq: number; text: string } | null;
  onInsertSnippetConsumed?: (seq: number) => void;
  onChange: (next: string) => void;
  onPickInsertImage?: (source: 'camera' | 'photos') => Promise<string | null>;
  onSearchWikiTargets?: (query: string) => Promise<Array<{ relPath: string; title: string }>>;
  onRequestAiInlineEdit?: (sel: MobileEditorSelectionSnapshot) => void;
  onAskAiSelection?: (selectedText: string) => void;
  onOpenSelectionActions?: (sel: MobileEditorSelectionSnapshot) => void;
  onResolveLocalImage?: (path: string) => Promise<MobileResolvedLocalImage | null>;
  onOpenPdfCitation?: (cite: { fileName?: string; page: number; endPage?: number }) => void;
  onOpenWikiLink?: (target: string) => void;
}) {
  const { theme, language } = props;
  const c = theme.colors;
  const t = translateForMobile(language);

  const effectiveMode: 'live' | 'split' | 'source' = props.isMarkdown ? (props.mode ?? 'source') : 'source';
  const inputRef = useRef<TextInput>(null);
  const valueRef = useRef(props.value);
  valueRef.current = props.value;
  const mountedRef = useRef(true);
  const selectionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Start cursor at 0 on existing documents so opening Edit Mode never jumps scroll to end of file!
  const initialOffset = props.focusAtEnd ? props.value.length : 0;
  const selectionRef = useRef<{ start: number; end: number }>({
    start: initialOffset,
    end: initialOffset,
  });
  const lastHandledSnippetSeqRef = useRef<number>(props.insertSnippet?.seq ?? 0);
  const [pendingSelection, setPendingSelection] = useState<{ start: number; end: number } | undefined>(undefined);
  const [liveProgrammaticEdit, setLiveProgrammaticEdit] = useState<LivePreviewProgrammaticEdit | null>(null);
  const [selectionLength, setSelectionLength] = useState(0);
  const [caretEnd, setCaretEnd] = useState(initialOffset);
  const [editorFocused, setEditorFocused] = useState(false);
  const [wikiQuery, setWikiQuery] = useState<{ start: number; query: string } | null>(null);
  const [wikiHits, setWikiHits] = useState<Array<{ relPath: string; title: string }>>([]);
  const [session, setSession] = useState<{ text: string; cursors: SnippetCursor[]; index: number }>();

  // Bounded Undo / Redo stacks
  const undoStackRef = useRef<string[]>([]);
  const redoStackRef = useRef<string[]>([]);
  const lastUndoPushAtRef = useRef(0);
  const [, bumpHistoryVer] = useState(0);

  const recordUndoSnapshot = useCallback((prevText: string, force = false) => {
    const now = Date.now();
    const stack = undoStackRef.current;
    if (stack[stack.length - 1] === prevText) return;
    if (!force && now - lastUndoPushAtRef.current < 450 && stack.length > 0) {
      return;
    }
    lastUndoPushAtRef.current = now;
    stack.push(prevText);
    if (stack.length > MAX_UNDO_HISTORY) stack.shift();
    redoStackRef.current = [];
    bumpHistoryVer((v) => v + 1);
  }, []);

  const initialFocus = useRef(props.focusAtEnd);
  useEffect(() => {
    if (!initialFocus.current) return;
    initialFocus.current = false;
    const id = requestAnimationFrame(() => {
      const end = valueRef.current.length;
      selectionRef.current = { start: end, end };
      if (effectiveMode === 'live') {
        setLiveProgrammaticEdit({ start: end, end, seq: Date.now() });
      } else {
        setPendingSelection({ start: end, end });
        inputRef.current?.focus();
      }
      props.onInitialFocus?.();
      selectionTimerRef.current = setTimeout(() => {
        if (mountedRef.current) setPendingSelection(undefined);
      }, 80);
    });
    return () => cancelAnimationFrame(id);
  }, [effectiveMode]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (selectionTimerRef.current !== null) {
        clearTimeout(selectionTimerRef.current);
        selectionTimerRef.current = null;
      }
    };
  }, []);

  const moveSelection = useCallback(
    (start: number, end: number, editMeta?: { changeFrom?: number; changeTo?: number; insertedLength?: number }) => {
      selectionRef.current = { start, end };
      setSelectionLength(Math.abs(end - start));
      setCaretEnd(end);
      if (effectiveMode === 'live') {
        setLiveProgrammaticEdit({
          start,
          end,
          changeFrom: editMeta?.changeFrom,
          changeTo: editMeta?.changeTo,
          insertedLength: editMeta?.insertedLength,
          seq: Date.now() + Math.random(),
        });
        return;
      }
      if (selectionTimerRef.current !== null) {
        clearTimeout(selectionTimerRef.current);
      }
      setPendingSelection({ start, end });
      selectionTimerRef.current = setTimeout(() => {
        selectionTimerRef.current = null;
        if (mountedRef.current) setPendingSelection(undefined);
      }, 36);
    },
    [effectiveMode],
  );

  const applyEdit = useCallback(
    (edit: MarkdownTextEdit) => {
      if (!mountedRef.current) return;
      recordUndoSnapshot(valueRef.current, true);
      valueRef.current = edit.text;
      props.onChange(edit.text);
      moveSelection(edit.selectionStart, edit.selectionEnd, {
        changeFrom: edit.changeFrom,
        changeTo: edit.changeTo,
        insertedLength: edit.insertedText.length,
      });
    },
    [moveSelection, props, recordUndoSnapshot],
  );

  const insertAtCursor = useCallback(
    (snippet: string) => {
      if (!mountedRef.current) return;
      const liveValue = valueRef.current;
      const { start, end } = selectionRef.current;
      const from = Math.max(0, Math.min(start, end, liveValue.length));
      const to = Math.max(from, Math.min(Math.max(start, end), liveValue.length));
      const nextText = `${liveValue.slice(0, from)}${snippet}${liveValue.slice(to)}`;
      const nextPos = from + snippet.length;
      applyEdit({
        text: nextText,
        changeFrom: from,
        changeTo: to,
        insertedText: snippet,
        selectionStart: nextPos,
        selectionEnd: nextPos,
      });
    },
    [applyEdit],
  );

  useEffect(() => {
    const snippet = props.insertSnippet;
    if (!snippet || snippet.seq <= 0 || snippet.seq === lastHandledSnippetSeqRef.current) return;
    lastHandledSnippetSeqRef.current = snippet.seq;
    const live = valueRef.current;
    const firstLine = live.split('\n', 1)[0] ?? '';
    const { start, end } = selectionRef.current;
    if (
      (start === 0 && end === 0 && (/^#{1,6}\s/.test(firstLine) || firstLine.trim() === '---')) ||
      (!live.includes('\n') && /^#{1,6}\s/.test(firstLine) && start === live.length)
    ) {
      const prefix = live.length > 0 && !live.endsWith('\n') ? '\n\n- ' : '- ';
      selectionRef.current = { start: live.length, end: live.length };
      insertAtCursor(`${prefix}${snippet.text}`);
    } else {
      const needsLeadingSpace = start > 0 && !/[\s\n]/.test(live[start - 1] ?? '');
      insertAtCursor(`${needsLeadingSpace ? ' ' : ''}${snippet.text}`);
    }
    props.onInsertSnippetConsumed?.(snippet.seq);
  }, [insertAtCursor, props]);

  useEffect(() => {
    if (!props.jumpToOffset || effectiveMode === 'live') return;
    const pos = Math.max(0, Math.min(props.jumpToOffset.offset, valueRef.current.length));
    const end = Math.min(valueRef.current.length, pos + (props.jumpToOffset.length ?? 0));
    selectionRef.current = { start: pos, end };
    setSelectionLength(Math.abs(end - pos));
    setPendingSelection({ start: pos, end });
    inputRef.current?.focus();
    const timer = setTimeout(() => {
      if (mountedRef.current) setPendingSelection(undefined);
    }, 48);
    return () => clearTimeout(timer);
  }, [effectiveMode, props.jumpToOffset?.seq]);

  useEffect(() => {
    if (!props.isMarkdown || !wikiQuery || !props.onSearchWikiTargets) {
      setWikiHits([]);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      void props
        .onSearchWikiTargets?.(wikiQuery.query)
        .then((hits) => {
          if (!cancelled) setWikiHits(hits.slice(0, 8));
        })
        .catch(() => {
          if (!cancelled) setWikiHits([]);
        });
    }, 120);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [props.isMarkdown, props.onSearchWikiTargets, wikiQuery?.query, wikiQuery?.start]);

  const stats = useMemo(
    () => (props.isMarkdown ? computeMarkdownDocumentStats(props.value) : null),
    [props.isMarkdown, props.value],
  );

  const handleUndo = useCallback(() => {
    const stack = undoStackRef.current;
    if (stack.length === 0) return;
    const prev = stack.pop()!;
    redoStackRef.current.push(valueRef.current);
    valueRef.current = prev;
    props.onChange(prev);
    const pos = Math.min(selectionRef.current.end, prev.length);
    moveSelection(pos, pos);
    bumpHistoryVer((v) => v + 1);
  }, [moveSelection, props]);

  const handleRedo = useCallback(() => {
    const stack = redoStackRef.current;
    if (stack.length === 0) return;
    const next = stack.pop()!;
    undoStackRef.current.push(valueRef.current);
    valueRef.current = next;
    props.onChange(next);
    const pos = Math.min(selectionRef.current.end, next.length);
    moveSelection(pos, pos);
    bumpHistoryVer((v) => v + 1);
  }, [moveSelection, props]);

  const handleGlobalSelection = useCallback(
    (sel: { start: number; end: number }) => {
      selectionRef.current = sel;
      setSelectionLength(Math.abs(sel.end - sel.start));
      setCaretEnd(sel.end);
      if (props.isMarkdown && props.onSearchWikiTargets) {
        setWikiQuery(detectOpenWikiQuery(valueRef.current, sel.end));
      }
    },
    [props.isMarkdown, props.onSearchWikiTargets],
  );

  const handleTextChange = useCallback(
    (nextText: string) => {
      recordUndoSnapshot(valueRef.current, false);
      if (session) {
        const { text, cursors, index } = session;
        const field = cursors[index]!;
        const delta = nextText.length - text.length;
        if (
          text !== valueRef.current ||
          field.to + delta < field.from ||
          !nextText.startsWith(text.slice(0, field.from)) ||
          !nextText.endsWith(text.slice(field.to))
        ) {
          setSession(undefined);
        } else {
          setSession({
            index,
            text: nextText,
            cursors: cursors.map((f, i) => ({
              ...f,
              from: f.from + (i > index ? delta : 0),
              to: f.to + (i >= index ? delta : 0),
            })),
          });
        }
      }
      const prevLen = valueRef.current.length;
      valueRef.current = nextText;
      props.onChange(nextText);
      if (props.isMarkdown && props.onSearchWikiTargets) {
        const approxCursor = Math.min(selectionRef.current.end + (nextText.length - prevLen), nextText.length);
        setWikiQuery(detectOpenWikiQuery(nextText, Math.max(0, approxCursor)));
      }
    },
    [props, recordUndoSnapshot, session],
  );

  const completeWikiTarget = useCallback(
    (relPath: string) => {
      if (!wikiQuery) return;
      const live = valueRef.current;
      const cursor = Math.max(wikiQuery.start + 2, Math.min(selectionRef.current.end, live.length));
      const stem = relPath.replace(/\.(md|markdown)$/i, '');
      const insert = `[[${stem}]]`;
      const nextText = `${live.slice(0, wikiQuery.start)}${insert}${live.slice(cursor)}`;
      const nextPos = wikiQuery.start + insert.length;
      setWikiQuery(null);
      setWikiHits([]);
      applyEdit({
        text: nextText,
        changeFrom: wikiQuery.start,
        changeTo: cursor,
        insertedText: insert,
        selectionStart: nextPos,
        selectionEnd: nextPos,
      });
    },
    [applyEdit, wikiQuery],
  );

  const currentSelectionSnapshot = useCallback((): MobileEditorSelectionSnapshot | null => {
    const live = valueRef.current;
    const from = Math.max(0, Math.min(selectionRef.current.start, selectionRef.current.end, live.length));
    const to = Math.max(from, Math.min(Math.max(selectionRef.current.start, selectionRef.current.end), live.length));
    if (to <= from) return null;
    return { start: from, end: to, text: live.slice(from, to) };
  }, []);

  const applyModule = useCallback(
    (part: FilledSnippet, snapshot: ReturnType<typeof captureSnippetSelection>, prefix = '') => {
      const edit = insertSavedSnippet(valueRef.current, snapshot, prefix + part.text);
      if (!edit) return;
      const offset = snapshot.from + prefix.length;
      const cursors = part.cursors.map((cur) => ({ ...cur, from: cur.from + offset, to: cur.to + offset }));
      const first = cursors[0];
      setSession(first ? { cursors, text: edit.text, index: 0 } : undefined);
      applyEdit(first ? { ...edit, selectionStart: first.from, selectionEnd: first.to } : edit);
    },
    [applyEdit],
  );

  const stepModule = useCallback(
    (delta: number) => {
      if (!session || session.text !== valueRef.current) {
        setSession(undefined);
        return;
      }
      const index = session.index + delta;
      const next = session.cursors[index];
      if (!next) {
        setSession(undefined);
        return;
      }
      setSession({ ...session, index });
      moveSelection(next.from, next.to);
      inputRef.current?.focus();
    },
    [moveSelection, session],
  );

  const addBlock = useCallback(
    (kind: 'meeting' | 'excerpt') => {
      const live = valueRef.current;
      const snapshot = captureSnippetSelection(live, selectionRef.current);
      const before = live.slice(0, snapshot.from);
      const mod = builtinWritingModule(
        kind === 'meeting' ? t('mobile.projects.meetingSnippet') : t('mobile.projects.excerptSnippet'),
        before,
      );
      applyModule(
        fillProjectSnippet(mod, snippetContext(''))!,
        snapshot,
        before && !before.endsWith('\n') ? '\n\n' : '',
      );
    },
    [applyModule, t],
  );

  const handleImagePress = useCallback(() => {
    if (!props.onPickInsertImage || props.uploadingImage) return;
    Alert.alert(t('mobile.projects.insertImage'), undefined, [
      {
        text: t('mobile.projects.addFromCamera'),
        onPress: () => {
          void props.onPickInsertImage?.('camera').then((snippet) => {
            if (snippet && mountedRef.current) insertAtCursor(snippet);
          });
        },
      },
      {
        text: t('mobile.projects.addFromPhotos'),
        onPress: () => {
          void props.onPickInsertImage?.('photos').then((snippet) => {
            if (snippet && mountedRef.current) insertAtCursor(snippet);
          });
        },
      },
      { text: t('mobile.projects.cancel'), style: 'cancel' },
    ]);
  }, [insertAtCursor, props, t]);

  const executeFormatCommand = useCallback(
    (cmd: MobileFormatCommand) => {
      const live = valueRef.current;
      const { start, end } = selectionRef.current;
      switch (cmd) {
        case 'h1':
          applyEdit(toggleHeading(live, start, end, 1));
          break;
        case 'h2':
          applyEdit(toggleHeading(live, start, end, 2));
          break;
        case 'h3':
          applyEdit(toggleHeading(live, start, end, 3));
          break;
        case 'bold':
          applyEdit(toggleInlineFormat(live, start, end, '**'));
          break;
        case 'italic':
          applyEdit(toggleInlineFormat(live, start, end, '*'));
          break;
        case 'code':
          applyEdit(toggleInlineFormat(live, start, end, '`', 'code'));
          break;
        case 'link':
          applyEdit(insertMarkdownLink(live, start, end));
          break;
        case 'bullet':
          applyEdit(toggleLineListPrefix(live, start, end, 'bullet'));
          break;
        case 'ordered':
          applyEdit(toggleLineListPrefix(live, start, end, 'ordered'));
          break;
        case 'task':
          applyEdit(toggleLineListPrefix(live, start, end, 'task'));
          break;
        case 'quote':
          applyEdit(toggleLineListPrefix(live, start, end, 'quote'));
          break;
        case 'wiki':
          insertAtCursor('[[');
          break;
        case 'table': {
          const prefix = start > 0 && !live.slice(0, start).endsWith('\n') ? '\n\n' : '';
          insertAtCursor(`${prefix}${t('mobile.projects.defaultTableSnippet')}\n`);
          break;
        }
        case 'codeBlock':
          applyEdit(insertCodeBlock(live, start, end));
          break;
        case 'mathBlock':
          applyEdit(insertMathBlock(live, start, end));
          break;
        case 'callout': {
          const prefix = start > 0 && !live.slice(0, start).endsWith('\n') ? '\n\n' : '';
          insertAtCursor(`${prefix}> [!NOTE]\n> `);
          break;
        }
        case 'hr': {
          const prefix = start > 0 && !live.slice(0, start).endsWith('\n') ? '\n\n' : '';
          insertAtCursor(`${prefix}---\n\n`);
          break;
        }
        case 'meeting':
          addBlock('meeting');
          break;
        case 'excerpt':
          addBlock('excerpt');
          break;
      }
    },
    [addBlock, applyEdit, insertAtCursor, t],
  );

  // iPad Hardware Keyboard formatting & AI shortcuts (modal scope checked dynamically inside each handler)
  const shortcutsActive = props.isMarkdown;
  useKeyCommand(
    'formatBold',
    () => {
      if (hasActiveModalKeyScope()) return false;
      executeFormatCommand('bold');
      return true;
    },
    shortcutsActive,
  );
  useKeyCommand(
    'formatItalic',
    () => {
      if (hasActiveModalKeyScope()) return false;
      executeFormatCommand('italic');
      return true;
    },
    shortcutsActive,
  );
  useKeyCommand(
    'formatInlineCode',
    () => {
      if (hasActiveModalKeyScope()) return false;
      executeFormatCommand('code');
      return true;
    },
    shortcutsActive,
  );
  useKeyCommand(
    'aiInlineEdit',
    () => {
      if (hasActiveModalKeyScope() || !props.canAiInlineEdit || !props.onRequestAiInlineEdit) return false;
      const snap = currentSelectionSnapshot();
      if (!snap) return false;
      props.onRequestAiInlineEdit(snap);
      return true;
    },
    shortcutsActive,
  );
  useKeyCommand(
    'quoteInChat',
    () => {
      if (hasActiveModalKeyScope() || !props.onAskAiSelection) return false;
      const snap = currentSelectionSnapshot();
      if (!snap) return false;
      props.onAskAiSelection(snap.text);
      return true;
    },
    shortcutsActive,
  );
  // Safe graded Escape: dismiss floating wiki hits or clear active selection — NEVER close the document!
  useKeyCommand(
    'escape',
    () => {
      if (hasActiveModalKeyScope()) return false;
      if (wikiHits.length > 0 || wikiQuery) {
        setWikiHits([]);
        setWikiQuery(null);
        return true;
      }
      if (selectionLength > 0) {
        const pos = selectionRef.current.end;
        moveSelection(pos, pos);
        return true;
      }
      return false;
    },
    shortcutsActive && (wikiHits.length > 0 || selectionLength > 0),
  );

  const kbHeight = props.keyboardHeight ?? 0;
  const dockToKeyboard = Boolean(props.keyboardDockEnabled && kbHeight > 0);
  const hasSelection = selectionLength > 0;

  const statsFooter = (
    <View style={styles.footerWrap}>
      {stats ? (
        <View style={styles.statsBar}>
          <Text style={[styles.statsText, { color: c.muted }]}>
            {t('mobile.projects.statsSummary', {
              words: stats.words,
              chars: stats.chars,
            })}
          </Text>
        </View>
      ) : null}
      {props.extraFooterSlot}
    </View>
  );

  const formattingDock = props.isMarkdown ? (
    <MobileEditorFormattingDock
      theme={theme}
      language={language}
      dockedToKeyboard={dockToKeyboard}
      hasSelection={hasSelection}
      selectionLength={selectionLength}
      canAiInlineEdit={props.canAiInlineEdit}
      canAskAi={Boolean(props.onAskAiSelection)}
      canInsertImage={props.canInsertImage}
      uploadingImage={props.uploadingImage}
      canUndo={undoStackRef.current.length > 0}
      canRedo={redoStackRef.current.length > 0}
      snippetTarget={props.snippetTarget}
      wikiHits={wikiHits}
      moduleFieldName={session && session.text === props.value ? session.cursors[session.index]?.name : undefined}
      canModulePrev={Boolean(session && session.index > 0)}
      onStepModule={stepModule}
      onCompleteWiki={completeWikiTarget}
      onCommand={executeFormatCommand}
      onUndo={handleUndo}
      onRedo={handleRedo}
      onPickImage={props.canInsertImage ? handleImagePress : undefined}
      onTriggerAiInlineEdit={
        props.canAiInlineEdit && props.onRequestAiInlineEdit
          ? () => {
              const snap = currentSelectionSnapshot();
              if (snap) props.onRequestAiInlineEdit?.(snap);
            }
          : undefined
      }
      onTriggerQuoteInChat={
        props.onAskAiSelection
          ? () => {
              const snap = currentSelectionSnapshot();
              if (snap) props.onAskAiSelection?.(snap.text);
            }
          : undefined
      }
      onOpenSelectionMore={
        props.onOpenSelectionActions
          ? () => {
              const snap = currentSelectionSnapshot();
              if (snap) props.onOpenSelectionActions?.(snap);
            }
          : undefined
      }
      captureSnippet={() => ({
        ...captureSnippetSelection(valueRef.current, selectionRef.current),
        focused: editorFocused || (inputRef.current?.isFocused() ?? false),
      })}
      restoreSnippet={(snapshot, insert) => {
        if (!mountedRef.current) return;
        const live = captureSnippetSelection(valueRef.current, selectionRef.current);
        if (snapshot.document !== live.document || snapshot.from !== live.from || snapshot.to !== live.to) {
          if (insert !== undefined) mobileToast.info(t('mobile.projects.snippetDocumentChanged'));
          return;
        }
        if (snapshot.focused) inputRef.current?.focus();
        if (insert === undefined) moveSelection(snapshot.from, snapshot.to);
        else applyModule(insert, snapshot);
      }}
    />
  ) : null;

  const sourceInputNode = (inSplit = false) => {
    const padStyle = [
      styles.sourcePad,
      props.isWide && !inSplit ? styles.wideSourcePad : styles.phoneSourcePad,
      props.bottomClearance ? { paddingBottom: props.bottomClearance } : null,
    ];
    const track = (
      <View style={[styles.sourceTrack, props.isWide && !inSplit ? styles.wideSourceTrack : null]}>
        {!inSplit ? props.headerSlot : null}
        <TextInput
          ref={inputRef}
          testID="projectEditor.text"
          multiline
          scrollEnabled={false}
          value={props.value}
          selection={pendingSelection}
          onFocus={() => setEditorFocused(true)}
          onBlur={() => setEditorFocused(false)}
          onChangeText={handleTextChange}
          onSelectionChange={(e: NativeSyntheticEvent<TextInputSelectionChangeEventData>) =>
            handleGlobalSelection(e.nativeEvent.selection)
          }
          textAlignVertical="top"
          style={[
            styles.framelessSourceInput,
            {
              color: c.proseBody,
              fontFamily: MONO_FONT,
            },
          ]}
        />
        {!inSplit ? statsFooter : null}
      </View>
    );
    if (props.isWide) {
      return (
        <TabletEditorViewport
          value={props.value}
          end={pendingSelection?.end ?? caretEnd}
          contentContainerStyle={padStyle}
        >
          {track}
        </TabletEditorViewport>
      );
    }
    return (
      <ScrollView
        style={styles.sourceScroll}
        contentContainerStyle={padStyle}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="interactive"
      >
        {track}
      </ScrollView>
    );
  };

  return (
    <View
      style={[styles.root, props.fillHeight && styles.rootFill, dockToKeyboard ? { paddingBottom: kbHeight } : null]}
    >
      {!dockToKeyboard ? formattingDock : null}

      {effectiveMode === 'live' ? (
        <MobileLivePreviewCanvas
          theme={theme}
          language={language}
          value={props.value}
          isWide={props.isWide}
          headerSlot={props.headerSlot}
          footerSlot={statsFooter}
          bottomClearance={props.bottomClearance}
          jumpToOffset={props.jumpToOffset}
          programmaticEdit={liveProgrammaticEdit}
          onChange={handleTextChange}
          onGlobalSelectionChange={handleGlobalSelection}
          onFocusStateChange={setEditorFocused}
          onResolveLocalImage={props.onResolveLocalImage}
          onOpenPdfCitation={props.onOpenPdfCitation}
          onOpenWikiLink={props.onOpenWikiLink}
        />
      ) : effectiveMode === 'split' ? (
        <View style={styles.rootFill}>
          {props.headerSlot ? <View style={styles.splitHeaderPad}>{props.headerSlot}</View> : null}
          <MobileSplitMarkdownStage
            theme={theme}
            language={language}
            sourceEditor={sourceInputNode(true)}
            previewBody={props.value}
            bottomClearance={props.bottomClearance}
            onResolveLocalImage={props.onResolveLocalImage}
            onOpenPdfCitation={props.onOpenPdfCitation}
            onOpenWikiLink={props.onOpenWikiLink}
          />
        </View>
      ) : (
        sourceInputNode(false)
      )}

      {dockToKeyboard ? formattingDock : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  rootFill: {
    flex: 1,
    minHeight: 0,
  },
  sourceScroll: {
    flex: 1,
  },
  sourcePad: {
    flexGrow: 1,
  },
  wideSourcePad: {
    paddingHorizontal: 36,
    paddingTop: 20,
    paddingBottom: 56,
  },
  phoneSourcePad: {
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 40,
  },
  sourceTrack: {
    width: '100%',
    flexGrow: 1,
    gap: 12,
  },
  wideSourceTrack: {
    maxWidth: 760,
    alignSelf: 'center',
  },
  framelessSourceInput: {
    minHeight: 260,
    flexGrow: 1,
    borderWidth: 0,
    padding: 0,
    margin: 0,
    backgroundColor: 'transparent',
    fontSize: 14,
    lineHeight: 22.5,
  },
  splitHeaderPad: {
    paddingHorizontal: 18,
    paddingTop: 10,
    paddingBottom: 4,
  },
  footerWrap: {
    marginTop: 12,
    gap: 10,
  },
  statsBar: {
    flexDirection: 'row',
    justifyContent: 'flex-start',
  },
  statsText: {
    fontSize: 11.5,
    fontVariant: ['tabular-nums'],
  },
});
