import { TabletEditorViewport } from './TabletEditorViewport';
import { fillProjectSnippet, snippetContext, type FilledSnippet, type SnippetCursor } from '@tidehand/remote-protocol';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Platform,
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type NativeSyntheticEvent,
  type TextInputSelectionChangeEventData,
} from 'react-native';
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
import { mobileToast } from '../../../components/toast';
import { ProjectSnippetTool } from './ProjectSnippetTool';
import { captureSnippetSelection, insertSavedSnippet } from './snippetSelection';
import type { ProjectSnippetTarget } from '../projectSnippetClient';
import { Reicon } from '../../../components/Reicon';
import { translateForMobile, type MobileLanguage } from '../../../i18n';
import type { MobileTheme } from '../../../theme/tokens';
import { detectOpenWikiQuery } from '../projectMarkdownHelpers';

export interface MobileEditorSelectionSnapshot {
  start: number;
  end: number;
  text: string;
}

export function MobileMarkdownEditor(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  value: string;
  isMarkdown: boolean;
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
}) {
  const { theme, language } = props;
  const c = theme.colors;
  const t = translateForMobile(language);

  const inputRef = useRef<TextInput>(null);
  const valueRef = useRef(props.value);
  valueRef.current = props.value;
  const mountedRef = useRef(true);
  const selectionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const selectionRef = useRef<{ start: number; end: number }>({
    start: props.value.length,
    end: props.value.length,
  });
  const lastHandledSnippetSeqRef = useRef<number>(props.insertSnippet?.seq ?? 0);
  const [pendingSelection, setPendingSelection] = useState<{ start: number; end: number } | undefined>(undefined);
  const initialFocus = useRef(props.focusAtEnd);
  useEffect(() => {
    if (!initialFocus.current) return;
    initialFocus.current = false;
    const id = requestAnimationFrame(() => {
      const end = valueRef.current.length;
      selectionRef.current = { start: end, end };
      setPendingSelection({ start: end, end });
      inputRef.current?.focus();
      props.onInitialFocus?.();
      selectionTimerRef.current = setTimeout(() => {
        if (mountedRef.current) setPendingSelection(undefined);
      }, 80);
    });
    return () => cancelAnimationFrame(id);
  }, []);
  const padScroll = Platform.OS === 'ios' && Platform.isPad && props.fillHeight && !props.frameless;
  const [cursorEnd, setCursorEnd] = useState(props.value.length);
  const [hasSelection, setHasSelection] = useState(false);
  const [wikiQuery, setWikiQuery] = useState<{ start: number; query: string } | null>(null);
  const [session, setSession] = useState<{ text: string; cursors: SnippetCursor[]; index: number }>();
  const [wikiHits, setWikiHits] = useState<Array<{ relPath: string; title: string }>>([]);

  useEffect(() => {
    const snippet = props.insertSnippet;
    if (!snippet || snippet.seq <= 0 || snippet.seq === lastHandledSnippetSeqRef.current) return;
    lastHandledSnippetSeqRef.current = snippet.seq;
    const live = valueRef.current;
    const firstLine = live.split('\n', 1)[0] ?? '';
    const { start, end } = selectionRef.current;
    // Protect leading `# heading` or YAML `---` frontmatter when cursor is at position 0 or on single-line heading.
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
  }, [props.insertSnippet]);

  useEffect(() => {
    if (!props.jumpToOffset) return;
    const pos = Math.max(0, Math.min(props.jumpToOffset.offset, valueRef.current.length));
    const end = Math.min(valueRef.current.length, pos + (props.jumpToOffset.length ?? 0));
    selectionRef.current = { start: pos, end };
    setHasSelection(end > pos);
    setPendingSelection({ start: pos, end });
    const timer = setTimeout(() => {
      if (mountedRef.current) setPendingSelection(undefined);
    }, 48);
    return () => clearTimeout(timer);
  }, [props.jumpToOffset?.seq]);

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

  const stats = useMemo(
    () => (props.isMarkdown ? computeMarkdownDocumentStats(props.value) : null),
    [props.isMarkdown, props.value],
  );

  const moveSelection = (start: number, end: number) => {
    selectionRef.current = { start, end };
    setHasSelection(start !== end);
    // Apply controlled selection for one tick so cursor moves accurately without fighting CJK IME.
    if (selectionTimerRef.current !== null) {
      clearTimeout(selectionTimerRef.current);
    }
    setPendingSelection({ start, end });
    selectionTimerRef.current = setTimeout(() => {
      selectionTimerRef.current = null;
      if (mountedRef.current) setPendingSelection(undefined);
    }, 32);
  };

  const applyEdit = (edit: MarkdownTextEdit) => {
    if (!mountedRef.current) return;
    valueRef.current = edit.text;
    props.onChange(edit.text);
    moveSelection(edit.selectionStart, edit.selectionEnd);
  };

  const insertAtCursor = (snippet: string) => {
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
  };

  const handleImagePress = () => {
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
  };

  const handleSelectionChange = (e: NativeSyntheticEvent<TextInputSelectionChangeEventData>) => {
    const sel = e.nativeEvent.selection;
    selectionRef.current = sel;
    if (padScroll) setCursorEnd(sel.end);
    setHasSelection(Math.abs(sel.end - sel.start) > 0);
    if (props.isMarkdown && props.onSearchWikiTargets) {
      setWikiQuery(detectOpenWikiQuery(valueRef.current, sel.end));
    }
  };

  const handleTextChange = (nextText: string) => {
    if (session) {
      const { text, cursors, index } = session;
      const field = cursors[index]!;
      const delta = nextText.length - text.length;
      if (
        text !== valueRef.current ||
        field.to + delta < field.from ||
        !nextText.startsWith(text.slice(0, field.from)) ||
        !nextText.endsWith(text.slice(field.to))
      )
        setSession(undefined);
      else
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
    props.onChange(nextText);
    if (props.isMarkdown && props.onSearchWikiTargets) {
      const approxCursor = Math.min(
        selectionRef.current.end + (nextText.length - valueRef.current.length),
        nextText.length,
      );
      setWikiQuery(detectOpenWikiQuery(nextText, Math.max(0, approxCursor)));
    }
  };

  const completeWikiTarget = (relPath: string) => {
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
  };

  const currentSelectionSnapshot = (): MobileEditorSelectionSnapshot | null => {
    const live = valueRef.current;
    const from = Math.max(0, Math.min(selectionRef.current.start, selectionRef.current.end, live.length));
    const to = Math.max(from, Math.min(Math.max(selectionRef.current.start, selectionRef.current.end), live.length));
    if (to <= from) return null;
    return { start: from, end: to, text: live.slice(from, to) };
  };

  const applyModule = (part: FilledSnippet, snapshot: ReturnType<typeof captureSnippetSelection>, prefix = '') => {
    const edit = insertSavedSnippet(valueRef.current, snapshot, prefix + part.text);
    if (!edit) return;
    const offset = snapshot.from + prefix.length;
    const cursors = part.cursors.map((c) => ({ ...c, from: c.from + offset, to: c.to + offset }));
    const first = cursors[0];
    setSession(first ? { cursors, text: edit.text, index: 0 } : undefined);
    applyEdit(first ? { ...edit, selectionStart: first.from, selectionEnd: first.to } : edit);
  };
  const step = (delta: number) => {
    if (!session || session.text !== valueRef.current) {
      setSession(undefined);
      return;
    }
    const index = session.index + delta,
      next = session.cursors[index];
    if (!next) {
      setSession(undefined);
      return;
    }
    setSession({ ...session, index });
    moveSelection(next.from, next.to);
    inputRef.current?.focus();
  };
  const addBlock = (kind: 'meeting' | 'excerpt') => {
    const live = valueRef.current;
    const snapshot = captureSnippetSelection(live, selectionRef.current);
    const before = live.slice(0, snapshot.from);
    const module = builtinWritingModule(
      kind === 'meeting' ? t('mobile.projects.meetingSnippet') : t('mobile.projects.excerptSnippet'),
      before,
    );
    applyModule(
      fillProjectSnippet(module, snippetContext(''))!,
      snapshot,
      before && !before.endsWith('\n') ? '\n\n' : '',
    );
  };
  const buttons: Array<{ label: string; onPress: () => void }> = [
    {
      label: t('mobile.projects.meetingNotes'),
      onPress: () => addBlock('meeting'),
    },
    { label: t('mobile.projects.researchExcerpt'), onPress: () => addBlock('excerpt') },
    {
      label: 'H1',
      onPress: () =>
        applyEdit(toggleHeading(valueRef.current, selectionRef.current.start, selectionRef.current.end, 1)),
    },
    {
      label: 'H2',
      onPress: () =>
        applyEdit(toggleHeading(valueRef.current, selectionRef.current.start, selectionRef.current.end, 2)),
    },
    {
      label: 'H3',
      onPress: () =>
        applyEdit(toggleHeading(valueRef.current, selectionRef.current.start, selectionRef.current.end, 3)),
    },
    {
      label: 'B',
      onPress: () =>
        applyEdit(toggleInlineFormat(valueRef.current, selectionRef.current.start, selectionRef.current.end, '**')),
    },
    {
      label: 'I',
      onPress: () =>
        applyEdit(toggleInlineFormat(valueRef.current, selectionRef.current.start, selectionRef.current.end, '*')),
    },
    {
      label: 'S',
      onPress: () =>
        applyEdit(toggleInlineFormat(valueRef.current, selectionRef.current.start, selectionRef.current.end, '~~')),
    },
    {
      label: '</>',
      onPress: () =>
        applyEdit(
          toggleInlineFormat(valueRef.current, selectionRef.current.start, selectionRef.current.end, '`', 'code'),
        ),
    },
    {
      label: 'Link',
      onPress: () =>
        applyEdit(insertMarkdownLink(valueRef.current, selectionRef.current.start, selectionRef.current.end)),
    },
    {
      label: '•',
      onPress: () =>
        applyEdit(
          toggleLineListPrefix(valueRef.current, selectionRef.current.start, selectionRef.current.end, 'bullet'),
        ),
    },
    {
      label: '1.',
      onPress: () =>
        applyEdit(
          toggleLineListPrefix(valueRef.current, selectionRef.current.start, selectionRef.current.end, 'ordered'),
        ),
    },
    {
      label: '☑',
      onPress: () =>
        applyEdit(toggleLineListPrefix(valueRef.current, selectionRef.current.start, selectionRef.current.end, 'task')),
    },
    {
      label: '”',
      onPress: () =>
        applyEdit(
          toggleLineListPrefix(valueRef.current, selectionRef.current.start, selectionRef.current.end, 'quote'),
        ),
    },
    {
      label: '{}',
      onPress: () => applyEdit(insertCodeBlock(valueRef.current, selectionRef.current.start, selectionRef.current.end)),
    },
    {
      label: '∑',
      onPress: () => applyEdit(insertMathBlock(valueRef.current, selectionRef.current.start, selectionRef.current.end)),
    },
    {
      label: '[[]]',
      onPress: () => insertAtCursor('[['),
    },
  ];

  const input = (
    <TextInput
      ref={inputRef}
      testID="projectEditor.text"
      multiline
      scrollEnabled={!padScroll}
      value={props.value}
      selection={pendingSelection}
      onChangeText={handleTextChange}
      onSelectionChange={handleSelectionChange}
      textAlignVertical="top"
      style={[
        styles.input,
        props.fillHeight && styles.inputFill,
        padScroll && { flex: undefined, flexGrow: 1, minHeight: 76, paddingBottom: 28 },
        props.frameless
          ? [styles.inputFrameless, { borderTopColor: c.border, color: c.text }]
          : { backgroundColor: c.surfaceL2, borderColor: c.fieldBorder, color: c.text },
      ]}
    />
  );
  return (
    <View style={[styles.root, props.fillHeight && styles.rootFill]}>
      {props.isMarkdown && hasSelection && (props.canAiInlineEdit || props.onAskAiSelection) ? (
        <View style={styles.selectionAiBar}>
          {props.canAiInlineEdit && props.onRequestAiInlineEdit ? (
            <Pressable
              onPress={() => {
                const snap = currentSelectionSnapshot();
                if (snap) props.onRequestAiInlineEdit?.(snap);
              }}
              style={[styles.aiChip, { backgroundColor: c.ctaNeutral }]}
              testID="projectEditor.aiInlineEdit"
            >
              <Reicon name="sparkles" color={c.onCtaNeutral} size={12} boxSize={14} />
              <Text style={[styles.aiChipText, { color: c.onCtaNeutral }]}>{t('mobile.projects.aiInlineTrigger')}</Text>
            </Pressable>
          ) : null}
          {props.onAskAiSelection ? (
            <Pressable
              onPress={() => {
                const snap = currentSelectionSnapshot();
                if (snap) props.onAskAiSelection?.(snap.text);
              }}
              style={[styles.aiGhostChip, { backgroundColor: c.surfaceL2, borderColor: c.border }]}
            >
              <Text style={[styles.aiGhostText, { color: c.text }]}>{t('mobile.projects.aiAskSelection')}</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {props.isMarkdown && wikiQuery && wikiHits.length > 0 ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          keyboardShouldPersistTaps="always"
          style={props.fillHeight ? styles.toolbarScroll : undefined}
          contentContainerStyle={styles.toolbar}
        >
          {wikiHits.map((hit) => (
            <Pressable
              key={hit.relPath}
              onPress={() => completeWikiTarget(hit.relPath)}
              style={[styles.wikiChip, { backgroundColor: c.selected, borderColor: c.border }]}
            >
              <Text style={[styles.wikiChipText, { color: c.text }]} numberOfLines={1}>
                [[{hit.title || hit.relPath}]]
              </Text>
            </Pressable>
          ))}
        </ScrollView>
      ) : null}

      {props.isMarkdown ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          keyboardShouldPersistTaps="always"
          style={props.fillHeight ? styles.toolbarScroll : undefined}
          contentContainerStyle={styles.toolbar}
        >
          {session && session.text === props.value ? (
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <Text style={{ color: c.text }}>{session.cursors[session.index]?.name}</Text>
              {[-1, 1, Infinity].map((delta) => (
                <Pressable
                  key={delta}
                  onPress={() => step(delta)}
                  disabled={delta === -1 && !session.index}
                  style={styles.toolBtn}
                >
                  <Text style={{ color: c.accent }}>
                    {t(
                      delta === -1
                        ? 'mobile.projects.modulePrev'
                        : delta === 1
                          ? 'mobile.projects.moduleNext'
                          : 'mobile.projects.moduleDone',
                    )}
                  </Text>
                </Pressable>
              ))}
            </View>
          ) : null}
          {props.canInsertImage && props.onPickInsertImage ? (
            <Pressable
              disabled={props.uploadingImage}
              onPress={handleImagePress}
              style={[
                styles.toolBtn,
                { borderColor: c.border, backgroundColor: c.surfaceL2, opacity: props.uploadingImage ? 0.5 : 1 },
              ]}
            >
              {props.uploadingImage ? (
                <ActivityIndicator size="small" color={c.accent} />
              ) : (
                <Reicon name="image" color={c.text} size={14} boxSize={16} />
              )}
            </Pressable>
          ) : null}
          {props.snippetTarget ? (
            <ProjectSnippetTool
              key={JSON.stringify([
                props.snippetTarget.hostId,
                props.snippetTarget.projectId,
                props.snippetTarget.relPath,
              ])}
              target={props.snippetTarget}
              language={language}
              theme={theme}
              buttonStyle={[styles.toolBtn, { borderColor: c.border, backgroundColor: c.surfaceL2 }]}
              labelStyle={[styles.toolText, { color: c.text }]}
              capture={() => ({
                ...captureSnippetSelection(valueRef.current, selectionRef.current),
                focused: inputRef.current?.isFocused() ?? false,
              })}
              restore={(snapshot, insert) => {
                if (!mountedRef.current) return;
                const live = captureSnippetSelection(valueRef.current, selectionRef.current);
                if (snapshot.document !== live.document || snapshot.from !== live.from || snapshot.to !== live.to) {
                  if (insert !== undefined) mobileToast.info(t('mobile.projects.snippetDocumentChanged'));
                  return;
                }
                if (snapshot.focused) inputRef.current?.focus();
                if (insert === undefined) moveSelection(snapshot.from, snapshot.to);
                else {
                  applyModule(insert, snapshot);
                }
              }}
            />
          ) : null}
          {buttons.map((btn) => (
            <Pressable
              key={btn.label}
              onPress={btn.onPress}
              style={[styles.toolBtn, { borderColor: c.border, backgroundColor: c.surfaceL2 }]}
            >
              <Text style={[styles.toolText, { color: c.text }]}>{btn.label}</Text>
            </Pressable>
          ))}
        </ScrollView>
      ) : null}

      {padScroll ? (
        <TabletEditorViewport value={props.value} end={pendingSelection?.end ?? cursorEnd}>
          {input}
        </TabletEditorViewport>
      ) : (
        input
      )}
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
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    gap: 8,
  },
  rootFill: {
    flex: 1,
    minHeight: 0,
  },
  toolbarScroll: {
    flexGrow: 0,
  },
  toolbar: {
    gap: 6,
    paddingVertical: 2,
  },
  toolBtn: {
    minWidth: 32,
    height: 30,
    paddingHorizontal: 9,
    borderRadius: 8,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  toolText: {
    fontSize: 12.5,
    fontWeight: '600',
  },
  input: {
    minHeight: 320,
    borderWidth: 1,
    borderRadius: 12,
    padding: 12,
    fontSize: 14,
    lineHeight: 22,
  },
  inputFill: {
    flex: 1,
    minHeight: 0,
  },
  inputFrameless: {
    borderWidth: 0,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderRadius: 0,
    paddingHorizontal: 2,
    paddingTop: 10,
    paddingBottom: 14,
    backgroundColor: 'transparent',
  },
  statsBar: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
  },
  statsText: {
    fontSize: 11.5,
    fontVariant: ['tabular-nums'],
  },
  selectionAiBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  aiChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
  },
  aiChipText: {
    fontSize: 12,
    fontWeight: '600',
  },
  aiGhostChip: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  aiGhostText: {
    fontSize: 12,
    fontWeight: '500',
  },
  wikiChip: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    maxWidth: 200,
  },
  wikiChipText: {
    fontSize: 12,
    fontWeight: '500',
  },
});
