import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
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
  computeMarkdownDocumentStats,
  insertCodeBlock,
  insertMarkdownLink,
  insertMathBlock,
  toggleHeading,
  toggleInlineFormat,
  toggleLineListPrefix,
  type MarkdownTextEdit,
} from '@tidehand/composer-kit';
import { Reicon } from '../../../components/Reicon';
import { translateForMobile, type MobileLanguage } from '../../../i18n';
import type { MobileTheme } from '../../../theme/tokens';

export function MobileMarkdownEditor(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  value: string;
  isMarkdown: boolean;
  canInsertImage?: boolean;
  uploadingImage?: boolean;
  onChange: (next: string) => void;
  onPickInsertImage?: (source: 'camera' | 'photos') => Promise<string | null>;
}) {
  const { theme, language } = props;
  const c = theme.colors;
  const t = translateForMobile(language);

  const valueRef = useRef(props.value);
  valueRef.current = props.value;
  const mountedRef = useRef(true);
  const selectionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const selectionRef = useRef<{ start: number; end: number }>({
    start: props.value.length,
    end: props.value.length,
  });
  const [pendingSelection, setPendingSelection] = useState<{ start: number; end: number } | undefined>(undefined);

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

  const applyEdit = (edit: MarkdownTextEdit) => {
    if (!mountedRef.current) return;
    selectionRef.current = { start: edit.selectionStart, end: edit.selectionEnd };
    valueRef.current = edit.text;
    props.onChange(edit.text);
    // Apply controlled selection for one tick so cursor moves accurately without fighting CJK IME.
    if (selectionTimerRef.current !== null) {
      clearTimeout(selectionTimerRef.current);
    }
    setPendingSelection({ start: edit.selectionStart, end: edit.selectionEnd });
    selectionTimerRef.current = setTimeout(() => {
      selectionTimerRef.current = null;
      if (mountedRef.current) setPendingSelection(undefined);
    }, 32);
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
    selectionRef.current = e.nativeEvent.selection;
  };

  const buttons: Array<{ label: string; onPress: () => void }> = [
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

  return (
    <View style={styles.root}>
      {props.isMarkdown ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          keyboardShouldPersistTaps="always"
          contentContainerStyle={styles.toolbar}
        >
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

      <TextInput
        multiline
        value={props.value}
        selection={pendingSelection}
        onChangeText={props.onChange}
        onSelectionChange={handleSelectionChange}
        textAlignVertical="top"
        style={[styles.input, { backgroundColor: c.surfaceL2, borderColor: c.fieldBorder, color: c.text }]}
      />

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
  statsBar: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
  },
  statsText: {
    fontSize: 11.5,
    fontVariant: ['tabular-nums'],
  },
});
