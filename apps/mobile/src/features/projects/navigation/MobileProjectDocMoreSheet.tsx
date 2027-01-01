import { Pressable, ScrollView, StyleSheet, Switch, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Reicon } from '../../../components/Reicon';
import { SafeModal } from '../../../components/SafeModal';
import { translateForMobile, type MobileLanguage } from '../../../i18n';
import { MOBILE_OVERLAY_COLORS, type MobileTheme } from '../../../theme/tokens';
import type { MobileProjectFileReadResult } from '../projectClient';
import { ProjectReading } from '../ProjectReading';

export function MobileProjectDocMoreSheet(props: {
  visible: boolean;
  theme: MobileTheme;
  language: MobileLanguage;
  isWide?: boolean;
  projectId?: string;
  file: MobileProjectFileReadResult;
  isMarkdown: boolean;
  isHtml: boolean;
  isCode: boolean;
  isPdf: boolean;
  isImage: boolean;
  isAudio: boolean;
  editable: boolean;
  editing: boolean;
  dirty?: boolean;
  offlineCached?: boolean;
  autoSaveSupported: boolean;
  autoSaveEnabled: boolean;
  hasPropertiesSection: boolean;
  canAddProperty: boolean;
  canReadDocAloud: boolean;
  isReadingThisDoc: boolean;
  canSelectFullText: boolean;
  htmlSourceMode: boolean;
  relatedConversationsCount: number;
  showRelated: boolean;
  splitToggleLabel?: string;
  onToggleSplit?: () => void;
  readingProgress: () => number;
  onClose: () => void;
  onDismiss?: () => void;
  onToggleAutoSave: (next: boolean) => void;
  onAddFirstProperty: () => void;
  onToggleReadAloud: () => void;
  onOpenOutline: () => void;
  onOpenFullTextSelection: () => void;
  onCopyMarkdown: () => void;
  onShareMarkdownFormat: (fmt: 'md' | 'html') => void;
  onToggleHtmlSourceMode: () => void;
  onShareHtml: () => void;
  onOpenCompanionNotes?: (relPath: string) => void;
  onToggleRelatedConversations: () => void;
}) {
  const { theme, language, file } = props;
  const c = theme.colors;
  const t = translateForMobile(language);
  const insets = useSafeAreaInsets();

  return (
    <SafeModal
      visible={props.visible}
      transparent
      animationType="fade"
      onRequestClose={props.onClose}
      onDismiss={props.onDismiss}
    >
      <View style={[styles.backdrop, { backgroundColor: MOBILE_OVERLAY_COLORS.scrimSheet }]}>
        <Pressable style={StyleSheet.absoluteFill} onPress={props.onClose} />
        <View
          style={[
            styles.card,
            props.isWide
              ? {
                  width: '100%',
                  maxWidth: 500,
                  alignSelf: 'center',
                  borderRadius: 20,
                  marginBottom: Math.max(20, insets.bottom + 8),
                }
              : null,
            {
              backgroundColor: c.surfaceL3,
              borderColor: c.fieldBorder,
              shadowColor: MOBILE_OVERLAY_COLORS.shadow,
              paddingBottom: Math.max(22, insets.bottom + 10),
            },
          ]}
        >
          <View style={[styles.grabber, { backgroundColor: c.fieldBorder }]} />
          <View style={[styles.head, { borderBottomColor: c.border }]}>
            <Text style={[styles.title, { color: c.text }]} numberOfLines={1}>
              {file.name}
            </Text>
            <Pressable
              onPress={props.onClose}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={t('mobile.projects.close')}
            >
              <Reicon name="x" color={c.muted} size={16} boxSize={20} />
            </Pressable>
          </View>

          <ScrollView style={styles.scroll} contentContainerStyle={styles.body} keyboardShouldPersistTaps="handled">
            {/* Group 1: Reading & Navigation */}
            {props.isMarkdown ? (
              <Pressable onPress={props.onOpenOutline} style={styles.row} testID="projectViewer.more.outline">
                <Reicon name="list" color={c.textSecondary} size={16} boxSize={20} />
                <Text style={[styles.rowText, { color: c.text }]}>{t('mobile.projects.outlineTitle')}</Text>
                {props.isWide ? <Text style={[styles.shortcutText, { color: c.muted }]}>⌘F</Text> : null}
              </Pressable>
            ) : null}

            {props.canReadDocAloud ? (
              <Pressable
                onPress={() => {
                  props.onClose();
                  props.onToggleReadAloud();
                }}
                style={styles.row}
                testID="projectViewer.more.readAloud"
              >
                <Reicon
                  name={props.isReadingThisDoc ? 'stop' : 'volume'}
                  color={props.isReadingThisDoc ? c.accent : c.textSecondary}
                  size={16}
                  boxSize={20}
                />
                <Text style={[styles.rowText, { color: c.text }]}>
                  {t(props.isReadingThisDoc ? 'mobile.projects.stopReadAloudDoc' : 'mobile.projects.readAloudDoc')}
                </Text>
              </Pressable>
            ) : null}

            <Pressable
              onPress={() => {
                props.onClose();
                props.onToggleRelatedConversations();
              }}
              style={[styles.row, props.showRelated ? { backgroundColor: c.selected } : null]}
            >
              <Reicon name="clock" color={c.textSecondary} size={16} boxSize={20} />
              <Text style={[styles.rowText, { color: c.text }]}>
                {t('mobile.projects.relatedConversations', { count: props.relatedConversationsCount })}
              </Text>
            </Pressable>

            {!props.isPdf &&
            !props.isImage &&
            !props.isAudio &&
            file.capability.companionNotesRelPath &&
            props.onOpenCompanionNotes ? (
              <Pressable
                onPress={() => {
                  props.onClose();
                  props.onOpenCompanionNotes?.(file.capability.companionNotesRelPath!);
                }}
                style={styles.row}
              >
                <Reicon name="fileText" color={c.textSecondary} size={16} boxSize={20} />
                <Text style={[styles.rowText, { color: c.text }]}>{t('mobile.projects.companionNotes')}</Text>
              </Pressable>
            ) : null}

            {/* Group 2: Editing, Properties & Cross-device Sync */}
            {props.editable && (props.autoSaveSupported || (props.canAddProperty && !props.hasPropertiesSection)) ? (
              <View style={[styles.groupDivider, { backgroundColor: c.border }]} />
            ) : null}

            {props.editable && props.autoSaveSupported ? (
              <View style={styles.row} testID="projectViewer.more.autoSaveRow">
                <Reicon name="refresh" color={c.textSecondary} size={16} boxSize={20} />
                <Text style={[styles.rowText, { color: c.text }]}>{t('mobile.projects.autoSaveToggle')}</Text>
                <Switch
                  testID="projectViewer.more.autoSaveSwitch"
                  value={props.autoSaveEnabled}
                  onValueChange={props.onToggleAutoSave}
                />
              </View>
            ) : null}

            {props.editable && props.canAddProperty && !props.hasPropertiesSection ? (
              <Pressable
                onPress={() => {
                  props.onClose();
                  props.onAddFirstProperty();
                }}
                style={styles.row}
                testID="projectViewer.more.addProperty"
              >
                <Reicon name="tag" color={c.textSecondary} size={16} boxSize={20} />
                <Text style={[styles.rowText, { color: c.text }]}>{t('mobile.projects.addDocProperties')}</Text>
              </Pressable>
            ) : null}

            {props.visible && props.projectId && props.isMarkdown && !props.offlineCached ? (
              <ProjectReading
                projectId={props.projectId}
                file={props.dirty ? undefined : file}
                progress={props.readingProgress}
                close={props.onClose}
              />
            ) : null}

            {/* Group 3: Copy, Export & Full-Text Selection */}
            <View style={[styles.groupDivider, { backgroundColor: c.border }]} />

            {props.canSelectFullText ? (
              <Pressable
                onPress={props.onOpenFullTextSelection}
                style={styles.row}
                testID="projectViewer.more.selectText"
              >
                <Reicon name="textCursor" color={c.textSecondary} size={16} boxSize={20} />
                <Text style={[styles.rowText, { color: c.text }]}>{t('mobile.bots.selectText')}</Text>
              </Pressable>
            ) : null}

            {props.isMarkdown ? (
              <>
                <Pressable
                  onPress={() => {
                    props.onClose();
                    props.onCopyMarkdown();
                  }}
                  style={styles.row}
                >
                  <Reicon name="copy" color={c.textSecondary} size={16} boxSize={20} />
                  <Text style={[styles.rowText, { color: c.text }]}>{t('mobile.projects.copyMarkdown')}</Text>
                </Pressable>
                <Pressable onPress={() => props.onShareMarkdownFormat('md')} style={styles.row}>
                  <Reicon name="share" color={c.textSecondary} size={16} boxSize={20} />
                  <Text style={[styles.rowText, { color: c.text }]}>{t('mobile.projects.exportMarkdown')}</Text>
                </Pressable>
                <Pressable onPress={() => props.onShareMarkdownFormat('html')} style={styles.row}>
                  <Reicon name="fileCode" color={c.textSecondary} size={16} boxSize={20} />
                  <Text style={[styles.rowText, { color: c.text }]}>{t('mobile.projects.exportHtml')}</Text>
                </Pressable>
              </>
            ) : null}

            {props.isHtml ? (
              <>
                <Pressable
                  onPress={() => {
                    props.onClose();
                    props.onToggleHtmlSourceMode();
                  }}
                  style={styles.row}
                >
                  <Reicon name="fileCode" color={c.textSecondary} size={16} boxSize={20} />
                  <Text style={[styles.rowText, { color: c.text }]}>
                    {t(props.htmlSourceMode ? 'mobile.inbox.preview' : 'mobile.inbox.source')}
                  </Text>
                </Pressable>
                <Pressable onPress={props.onShareHtml} style={styles.row}>
                  <Reicon name="share" color={c.textSecondary} size={16} boxSize={20} />
                  <Text style={[styles.rowText, { color: c.text }]}>{t('mobile.projects.exportShare')}</Text>
                </Pressable>
              </>
            ) : null}

            {!props.isWide && props.onToggleSplit && props.splitToggleLabel ? (
              <Pressable
                onPress={() => {
                  props.onClose();
                  props.onToggleSplit?.();
                }}
                style={styles.row}
              >
                <Reicon name="sidebar" color={c.textSecondary} size={16} boxSize={20} />
                <Text style={[styles.rowText, { color: c.text }]}>{props.splitToggleLabel}</Text>
              </Pressable>
            ) : null}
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
    maxHeight: '84%',
    shadowOffset: { width: 0, height: -4 },
    shadowOpacity: 0.14,
    shadowRadius: 16,
    elevation: 10,
  },
  grabber: {
    width: 36,
    height: 4,
    borderRadius: 2,
    alignSelf: 'center',
    marginTop: 8,
    marginBottom: 4,
  },
  head: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 10,
  },
  title: { fontSize: 14.5, fontWeight: '600', flex: 1 },
  scroll: { flexGrow: 0 },
  body: { paddingHorizontal: 12, paddingTop: 6, gap: 2 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 10,
    paddingVertical: 11,
    borderRadius: 10,
  },
  rowText: { fontSize: 14.5, fontWeight: '500', flex: 1 },
  shortcutText: { fontSize: 12, fontWeight: '500' },
  groupDivider: {
    height: StyleSheet.hairlineWidth,
    marginHorizontal: 10,
    marginVertical: 4,
  },
});
