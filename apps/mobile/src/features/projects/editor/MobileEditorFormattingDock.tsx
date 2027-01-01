import { PROJECT_SNIPPETS_CAPABILITY, type FilledSnippet } from '@tidehand/remote-protocol';
import { useState } from 'react';
import { ActivityIndicator, Keyboard, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Reicon } from '../../../components/Reicon';
import { SafeModal } from '../../../components/SafeModal';
import { translateForMobile, type MobileLanguage } from '../../../i18n';
import { useHostSessionStore } from '../../../stores/remoteStores';
import { MOBILE_OVERLAY_COLORS, type MobileTheme } from '../../../theme/tokens';
import type { ProjectSnippetTarget } from '../projectSnippetClient';
import { MAX_AI_INLINE_REWRITE_CHARS } from './mobileEditorDomainHelpers';
import { MobileFormatGlyph, type FormatGlyphName } from './MobileFormatIcons';
import { ProjectSnippetTool } from './ProjectSnippetTool';
import type { captureSnippetSelection } from './snippetSelection';

type SnippetSnapshot = ReturnType<typeof captureSnippetSelection> & { focused: boolean };

export type MobileFormatCommand =
  | 'h1'
  | 'h2'
  | 'h3'
  | 'bold'
  | 'italic'
  | 'code'
  | 'link'
  | 'bullet'
  | 'ordered'
  | 'task'
  | 'wiki'
  | 'table'
  | 'codeBlock'
  | 'mathBlock'
  | 'quote'
  | 'callout'
  | 'hr'
  | 'meeting'
  | 'excerpt';

export function MobileEditorFormattingDock(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  dockedToKeyboard: boolean;
  hasSelection: boolean;
  selectionLength: number;
  canAiInlineEdit?: boolean;
  canAskAi?: boolean;
  canInsertImage?: boolean;
  uploadingImage?: boolean;
  canUndo: boolean;
  canRedo: boolean;
  snippetTarget?: ProjectSnippetTarget;
  wikiHits: ReadonlyArray<{ relPath: string; title: string }>;
  moduleFieldName?: string;
  canModulePrev?: boolean;
  onStepModule?: (delta: number) => void;
  onCompleteWiki: (relPath: string) => void;
  onCommand: (cmd: MobileFormatCommand) => void;
  onUndo: () => void;
  onRedo: () => void;
  onPickImage?: () => void;
  onTriggerAiInlineEdit?: () => void;
  onTriggerQuoteInChat?: () => void;
  onOpenSelectionMore?: () => void;
  captureSnippet?: () => SnippetSnapshot;
  restoreSnippet?: (snapshot: SnippetSnapshot, insert?: FilledSnippet) => void;
}) {
  const { theme, language } = props;
  const c = theme.colors;
  const t = translateForMobile(language);
  const insets = useSafeAreaInsets();
  const [insertSheetOpen, setInsertSheetOpen] = useState(false);

  // Capability guard: hide host snippet picker against legacy hosts that do not advertise `project-snippets-v1` while online.
  const hostSupportsSnippets = useHostSessionStore(
    (s) => s.connectionState.kind !== 'online' || s.hostCapabilities.has(PROJECT_SNIPPETS_CAPABILITY),
  );

  const primaryFormatBtns: ReadonlyArray<{ cmd: MobileFormatCommand; glyph: FormatGlyphName; label: string }> = [
    { cmd: 'h1', glyph: 'h1', label: 'H1' },
    { cmd: 'h2', glyph: 'h2', label: 'H2' },
    { cmd: 'h3', glyph: 'h3', label: 'H3' },
    { cmd: 'bold', glyph: 'bold', label: t('mobile.projects.fmtBold') },
    { cmd: 'italic', glyph: 'italic', label: t('mobile.projects.fmtItalic') },
    { cmd: 'code', glyph: 'code', label: t('mobile.projects.fmtCode') },
    { cmd: 'link', glyph: 'link', label: t('mobile.projects.fmtLink') },
    { cmd: 'bullet', glyph: 'bulletList', label: t('mobile.projects.fmtBulletList') },
    { cmd: 'ordered', glyph: 'orderedList', label: t('mobile.projects.fmtOrderedList') },
    { cmd: 'task', glyph: 'taskList', label: t('mobile.projects.fmtChecklist') },
    { cmd: 'wiki', glyph: 'wikiLink', label: t('mobile.projects.fmtWikiLink') },
  ];

  const withinAiLimit = props.selectionLength > 0 && props.selectionLength <= MAX_AI_INLINE_REWRITE_CHARS;

  return (
    <View style={styles.wrap}>
      {/* Out-of-flow floating `[[wiki-link]]` completion bar (0.0pt document shift!) */}
      {props.wikiHits.length > 0 ? (
        <View
          style={[
            styles.floatingWikiBar,
            props.dockedToKeyboard ? styles.floatingAbove : styles.floatingBelow,
            { backgroundColor: c.surfaceL3, borderColor: c.border, shadowColor: MOBILE_OVERLAY_COLORS.shadow },
          ]}
          testID="projectEditor.floatingWikiBar"
        >
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            keyboardShouldPersistTaps="always"
            contentContainerStyle={styles.wikiScroll}
          >
            {props.wikiHits.map((hit) => (
              <Pressable
                key={hit.relPath}
                onPress={() => props.onCompleteWiki(hit.relPath)}
                style={[styles.wikiChip, { backgroundColor: c.selected, borderColor: c.border }]}
              >
                <Text style={[styles.wikiChipText, { color: c.text }]} numberOfLines={1}>
                  [[{hit.title || hit.relPath}]]
                </Text>
              </Pressable>
            ))}
          </ScrollView>
        </View>
      ) : null}

      <View
        style={[
          styles.bar,
          props.dockedToKeyboard
            ? { backgroundColor: c.surfaceL2, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: c.border }
            : {
                backgroundColor: c.background,
                borderBottomWidth: StyleSheet.hairlineWidth,
                borderBottomColor: c.border,
              },
        ]}
        testID="projectEditor.formattingDock"
      >
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          keyboardShouldPersistTaps="always"
          style={styles.scrollFlex}
          contentContainerStyle={styles.scrollContent}
        >
          {/* Snippet field stepping session controls */}
          {props.moduleFieldName && props.onStepModule ? (
            <View style={styles.inlineGroup}>
              <Text style={[styles.fieldBadge, { color: c.text }]} numberOfLines={1}>
                {props.moduleFieldName}
              </Text>
              <Pressable
                disabled={!props.canModulePrev}
                onPress={() => props.onStepModule?.(-1)}
                style={[styles.textPill, { borderColor: c.border, opacity: props.canModulePrev ? 1 : 0.4 }]}
              >
                <Text style={[styles.textPillLabel, { color: c.accent }]}>{t('mobile.projects.modulePrev')}</Text>
              </Pressable>
              <Pressable onPress={() => props.onStepModule?.(1)} style={[styles.textPill, { borderColor: c.border }]}>
                <Text style={[styles.textPillLabel, { color: c.accent }]}>{t('mobile.projects.moduleNext')}</Text>
              </Pressable>
              <Pressable
                onPress={() => props.onStepModule?.(Infinity)}
                style={[styles.textPill, { borderColor: c.border }]}
              >
                <Text style={[styles.textPillLabel, { color: c.text }]}>{t('mobile.projects.moduleDone')}</Text>
              </Pressable>
              <View style={[styles.sep, { backgroundColor: c.border }]} />
            </View>
          ) : null}

          {/* Zero-shift in-rail selection actions (fixed height = 0.0pt document shift!) */}
          {props.hasSelection ? (
            <View style={styles.inlineGroup}>
              {props.canAiInlineEdit && props.onTriggerAiInlineEdit && withinAiLimit ? (
                <Pressable
                  onPress={props.onTriggerAiInlineEdit}
                  testID="projectEditor.aiInlineEdit"
                  style={[styles.ctaSelectionPill, { backgroundColor: c.ctaNeutral }]}
                >
                  <Reicon name="sparkles" color={c.onCtaNeutral} size={12} boxSize={14} />
                  <Text style={[styles.ctaSelectionText, { color: c.onCtaNeutral }]}>
                    {t('mobile.projects.aiInlineTrigger')}
                  </Text>
                </Pressable>
              ) : null}
              {props.canAskAi && props.onTriggerQuoteInChat ? (
                <Pressable
                  onPress={props.onTriggerQuoteInChat}
                  testID="projectEditor.quoteSelection"
                  style={[styles.textPill, { backgroundColor: c.surface, borderColor: c.border }]}
                >
                  <Text style={[styles.textPillLabel, { color: c.text }]}>{t('mobile.projects.aiAskSelection')}</Text>
                </Pressable>
              ) : null}
              {props.onOpenSelectionMore ? (
                <Pressable
                  onPress={props.onOpenSelectionMore}
                  testID="projectEditor.selectionMore"
                  style={[styles.iconBtn, { backgroundColor: c.surface, borderColor: c.border }]}
                  accessibilityLabel={t('mobile.projects.selectionActionsTitle')}
                >
                  <Reicon name="moreHorizontal" color={c.text} size={14} boxSize={16} />
                </Pressable>
              ) : null}
              <View style={[styles.sep, { backgroundColor: c.border }]} />
            </View>
          ) : null}

          {primaryFormatBtns.map((btn, idx) => (
            <View key={btn.cmd} style={styles.inlineGroup}>
              {idx === 3 || idx === 7 || idx === 10 ? (
                <View style={[styles.sep, { backgroundColor: c.border }]} />
              ) : null}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={btn.label}
                testID={`projectEditor.fmt.${btn.cmd}`}
                onPress={() => props.onCommand(btn.cmd)}
                style={({ pressed }) => [styles.iconBtn, pressed ? { backgroundColor: c.selected } : null]}
              >
                <MobileFormatGlyph name={btn.glyph} color={c.text} size={16} />
              </Pressable>
            </View>
          ))}

          <Pressable
            accessibilityRole="button"
            testID="projectEditor.openInsertMenu"
            onPress={() => setInsertSheetOpen(true)}
            style={[styles.insertPill, { backgroundColor: c.quiet, borderColor: c.border }]}
          >
            <Reicon name="plus" color={c.text} size={12} boxSize={14} />
            <Text style={[styles.insertPillText, { color: c.text }]}>{t('mobile.projects.insertMenuTrigger')}</Text>
          </Pressable>
        </ScrollView>

        {/* Pinned right-hand Undo / Redo / Dismiss Keyboard */}
        <View style={[styles.rightPinned, { borderLeftColor: c.border }]}>
          <Pressable
            disabled={!props.canUndo}
            onPress={props.onUndo}
            hitSlop={4}
            accessibilityRole="button"
            accessibilityLabel={t('mobile.projects.fmtUndo')}
            testID="projectEditor.undo"
            style={[styles.iconBtn, { opacity: props.canUndo ? 1 : 0.35 }]}
          >
            <Reicon name="undo" color={c.textSecondary} size={15} boxSize={18} />
          </Pressable>
          <Pressable
            disabled={!props.canRedo}
            onPress={props.onRedo}
            hitSlop={4}
            accessibilityRole="button"
            accessibilityLabel={t('mobile.projects.fmtRedo')}
            testID="projectEditor.redo"
            style={[styles.iconBtn, { opacity: props.canRedo ? 1 : 0.35 }]}
          >
            <Reicon name="redo" color={c.textSecondary} size={15} boxSize={18} />
          </Pressable>
          {props.dockedToKeyboard ? (
            <Pressable
              onPress={() => Keyboard.dismiss()}
              hitSlop={4}
              accessibilityRole="button"
              accessibilityLabel={t('common.action.close')}
              testID="projectEditor.dismissKeyboard"
              style={styles.iconBtn}
            >
              <Reicon name="keyboard" color={c.textSecondary} size={15} boxSize={18} />
            </Pressable>
          ) : null}
        </View>
      </View>

      {/* `+ Insert` Block & Snippet Sheet */}
      <SafeModal
        visible={insertSheetOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setInsertSheetOpen(false)}
      >
        <View style={[styles.sheetBackdrop, { backgroundColor: MOBILE_OVERLAY_COLORS.scrimSheet }]}>
          <Pressable style={StyleSheet.absoluteFill} onPress={() => setInsertSheetOpen(false)} />
          <View
            style={[
              styles.sheetCard,
              {
                backgroundColor: c.surfaceL3,
                borderColor: c.fieldBorder,
                paddingBottom: Math.max(18, insets.bottom + 8),
              },
            ]}
          >
            <View style={styles.sheetHead}>
              <Text style={[styles.sheetTitle, { color: c.text }]}>{t('mobile.projects.insertMenuTitle')}</Text>
              <Pressable onPress={() => setInsertSheetOpen(false)} hitSlop={8}>
                <Reicon name="x" color={c.muted} size={15} boxSize={18} />
              </Pressable>
            </View>

            <View style={styles.gridWrap}>
              {props.canInsertImage && props.onPickImage ? (
                <Pressable
                  disabled={props.uploadingImage}
                  onPress={() => {
                    setInsertSheetOpen(false);
                    props.onPickImage?.();
                  }}
                  style={[styles.gridTile, { backgroundColor: c.surfaceL2, borderColor: c.border }]}
                >
                  {props.uploadingImage ? (
                    <ActivityIndicator size="small" color={c.accent} />
                  ) : (
                    <Reicon name="image" color={c.textSecondary} size={15} boxSize={18} />
                  )}
                  <Text style={[styles.tileLabel, { color: c.text }]}>{t('mobile.projects.insertImage')}</Text>
                </Pressable>
              ) : null}

              {(
                [
                  ['table', 'table', t('mobile.projects.insertTable')],
                  ['codeBlock', 'code', t('mobile.projects.insertCodeBlock')],
                  ['mathBlock', 'math', t('mobile.projects.insertMathBlock')],
                  ['callout', 'quote', t('mobile.projects.insertCallout')],
                  ['hr', 'divider', t('mobile.projects.insertDivider')],
                  ['meeting', 'taskList', t('mobile.projects.meetingNotes')],
                  ['excerpt', 'quote', t('mobile.projects.researchExcerpt')],
                ] as const
              ).map(([cmd, glyph, label]) => (
                <Pressable
                  key={cmd}
                  testID={`projectEditor.insert.${cmd}`}
                  onPress={() => {
                    setInsertSheetOpen(false);
                    props.onCommand(cmd);
                  }}
                  style={[styles.gridTile, { backgroundColor: c.surfaceL2, borderColor: c.border }]}
                >
                  <MobileFormatGlyph name={glyph} color={c.textSecondary} size={15} />
                  <Text style={[styles.tileLabel, { color: c.text }]} numberOfLines={1}>
                    {label}
                  </Text>
                </Pressable>
              ))}
            </View>

            {props.snippetTarget && hostSupportsSnippets && props.captureSnippet && props.restoreSnippet ? (
              <View style={{ marginTop: 4 }}>
                <ProjectSnippetTool
                  key={JSON.stringify([
                    props.snippetTarget.hostId,
                    props.snippetTarget.projectId,
                    props.snippetTarget.relPath,
                  ])}
                  target={props.snippetTarget}
                  language={language}
                  theme={theme}
                  buttonStyle={[styles.snippetRowBtn, { backgroundColor: c.surfaceL2, borderColor: c.border }]}
                  labelStyle={[styles.tileLabel, { color: c.text }]}
                  capture={() => {
                    setInsertSheetOpen(false);
                    return props.captureSnippet!();
                  }}
                  restore={props.restoreSnippet}
                />
              </View>
            ) : null}
          </View>
        </View>
      </SafeModal>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    position: 'relative',
  },
  bar: {
    height: 40,
    flexDirection: 'row',
    alignItems: 'center',
    paddingLeft: 8,
    paddingRight: 6,
  },
  scrollFlex: {
    flex: 1,
  },
  scrollContent: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    paddingRight: 8,
  },
  inlineGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
  },
  iconBtn: {
    width: 31,
    height: 30,
    borderRadius: 7,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sep: {
    width: StyleSheet.hairlineWidth,
    height: 16,
    marginHorizontal: 3,
  },
  insertPill: {
    height: 28,
    paddingHorizontal: 9,
    borderRadius: 7,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    marginLeft: 3,
  },
  insertPillText: {
    fontSize: 12,
    fontWeight: '600',
  },
  ctaSelectionPill: {
    height: 27,
    paddingHorizontal: 9,
    borderRadius: 999,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  ctaSelectionText: {
    fontSize: 11.5,
    fontWeight: '600',
  },
  textPill: {
    height: 27,
    paddingHorizontal: 9,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  textPillLabel: {
    fontSize: 11.5,
    fontWeight: '600',
  },
  fieldBadge: {
    fontSize: 12,
    fontWeight: '600',
    maxWidth: 110,
  },
  rightPinned: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 1,
    paddingLeft: 5,
    borderLeftWidth: StyleSheet.hairlineWidth,
  },
  floatingWikiBar: {
    position: 'absolute',
    left: 10,
    right: 10,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    paddingVertical: 6,
    paddingHorizontal: 8,
    zIndex: 30,
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.12,
    shadowRadius: 12,
    elevation: 6,
  },
  floatingAbove: {
    bottom: 44,
  },
  floatingBelow: {
    top: 44,
  },
  wikiScroll: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  wikiChip: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    maxWidth: 210,
  },
  wikiChipText: {
    fontSize: 12,
    fontWeight: '500',
  },
  sheetBackdrop: {
    flex: 1,
    justifyContent: 'flex-end',
    paddingHorizontal: 14,
  },
  sheetCard: {
    width: '100%',
    maxWidth: 460,
    alignSelf: 'center',
    borderRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 16,
    gap: 10,
  },
  sheetHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  sheetTitle: {
    fontSize: 15,
    fontWeight: '600',
  },
  gridWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  gridTile: {
    flexBasis: '47.5%',
    flexGrow: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 11,
    paddingHorizontal: 12,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  tileLabel: {
    fontSize: 13,
    fontWeight: '500',
    flexShrink: 1,
  },
  snippetRowBtn: {
    paddingVertical: 11,
    paddingHorizontal: 14,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
