import { useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { computeMarkdownDocumentStats, extractDocumentOutline } from '@tidehand/composer-kit';
import { Reicon } from '../../../components/Reicon';
import { SafeModal } from '../../../components/SafeModal';
import { tMobile, type MobileLanguage } from '../../../i18n';
import { MOBILE_OVERLAY_COLORS, type MobileTheme } from '../../../theme/tokens';
import { findMatchesInMarkdown } from '../projectMarkdownHelpers';

function offsetForLine(content: string, oneBasedLine: number): number {
  if (oneBasedLine <= 1) return 0;
  let line = 1;
  let idx = 0;
  while (line < oneBasedLine && idx < content.length) {
    const nl = content.indexOf('\n', idx);
    if (nl < 0) return content.length;
    idx = nl + 1;
    line += 1;
  }
  return idx;
}

export function MobileDocOutlineSheet(props: {
  visible: boolean;
  theme: MobileTheme;
  language: MobileLanguage;
  content: string;
  onJumpToOffset?: (offset: number, length?: number) => void;
  onClose: () => void;
}) {
  const { theme, language, content } = props;
  const c = theme.colors;
  const [findQuery, setFindQuery] = useState('');

  const headings = useMemo(() => extractDocumentOutline(content), [content]);
  const stats = useMemo(() => computeMarkdownDocumentStats(content), [content]);
  const matches = useMemo(() => findMatchesInMarkdown(content, findQuery), [content, findQuery]);
  const isFinding = findQuery.trim().length > 0;

  return (
    <SafeModal visible={props.visible} transparent animationType="fade" onRequestClose={props.onClose}>
      <View style={[styles.backdrop, { backgroundColor: MOBILE_OVERLAY_COLORS.scrimSheet }]}>
        <Pressable style={StyleSheet.absoluteFill} onPress={props.onClose} />
        <View style={[styles.card, { backgroundColor: c.surfaceL3, borderColor: c.fieldBorder }]}>
          <View style={[styles.head, { borderBottomColor: c.border }]}>
            <View>
              <Text style={[styles.title, { color: c.text }]}>
                {tMobile(language, 'mobile.projects.outlineTitle')}
              </Text>
              <Text style={[styles.meta, { color: c.muted }]}>
                {tMobile(language, 'mobile.projects.statsSummary', {
                  words: stats.words,
                  chars: stats.chars,
                })}
              </Text>
            </View>
            <Pressable onPress={props.onClose} hitSlop={8}>
              <Reicon name="x" color={c.muted} size={16} boxSize={20} />
            </Pressable>
          </View>

          <View style={[styles.findRow, { backgroundColor: c.surfaceL2, borderColor: c.fieldBorder }]}>
            <Reicon name="search" color={c.muted} size={13} boxSize={16} />
            <TextInput
              value={findQuery}
              onChangeText={setFindQuery}
              placeholder={tMobile(language, 'mobile.projects.findInDocPlaceholder')}
              placeholderTextColor={c.muted}
              style={[styles.findInput, { color: c.text }]}
            />
            {isFinding ? (
              <Text style={[styles.meta, { color: c.muted }]}>{matches.length}</Text>
            ) : null}
          </View>

          <ScrollView style={styles.list} contentContainerStyle={styles.listPad}>
            {isFinding ? (
              matches.length === 0 ? (
                <Text style={[styles.empty, { color: c.muted }]}>
                  {tMobile(language, 'mobile.projects.findNoMatches')}
                </Text>
              ) : (
                matches.map((m) => (
                  <Pressable
                    key={`${m.lineNumber}-${m.offset}`}
                    onPress={() => {
                      props.onJumpToOffset?.(m.offset, m.length);
                      props.onClose();
                    }}
                    style={[styles.row, { backgroundColor: c.surfaceL2, borderColor: c.border }]}
                  >
                    <Text style={[styles.lineBadge, { color: c.accent }]}>L{m.lineNumber}</Text>
                    <Text style={[styles.rowText, { color: c.text }]} numberOfLines={2}>
                      {m.preview}
                    </Text>
                  </Pressable>
                ))
              )
            ) : headings.length === 0 ? (
              <Text style={[styles.empty, { color: c.muted }]}>
                {tMobile(language, 'mobile.projects.outlineEmpty')}
              </Text>
            ) : (
              headings.map((h) => (
                <Pressable
                  key={`${h.line}-${h.slug}`}
                  onPress={() => {
                    props.onJumpToOffset?.(offsetForLine(content, h.line), h.text.length);
                    props.onClose();
                  }}
                  style={[
                    styles.row,
                    {
                      backgroundColor: c.surfaceL2,
                      borderColor: c.border,
                      marginLeft: Math.min(4, Math.max(0, h.level - 1)) * 12,
                    },
                  ]}
                >
                  <Text style={[styles.lineBadge, { color: c.muted }]}>H{h.level}</Text>
                  <Text style={[styles.rowText, { color: c.text }]} numberOfLines={1}>
                    {h.text}
                  </Text>
                </Pressable>
              ))
            )}
          </ScrollView>
        </View>
      </View>
    </SafeModal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, justifyContent: 'flex-end' },
  card: {
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
    maxHeight: '78%',
    padding: 16,
    gap: 10,
  },
  head: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingBottom: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  title: { fontSize: 15, fontWeight: '600' },
  meta: { fontSize: 11, fontVariant: ['tabular-nums'] },
  findRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 10,
    paddingHorizontal: 10,
    height: 36,
  },
  findInput: { flex: 1, fontSize: 13, paddingVertical: 0 },
  list: { maxHeight: 400 },
  listPad: { gap: 6, paddingBottom: 12 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  lineBadge: { fontSize: 11, fontWeight: '600', fontVariant: ['tabular-nums'], minWidth: 26 },
  rowText: { flex: 1, fontSize: 13 },
  empty: { textAlign: 'center', paddingVertical: 24, fontSize: 13 },
});
