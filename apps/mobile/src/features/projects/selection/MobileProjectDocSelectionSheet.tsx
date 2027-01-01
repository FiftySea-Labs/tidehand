import * as Clipboard from 'expo-clipboard';
import { useEffect, useState } from 'react';
import {
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Reicon } from '../../../components/Reicon';
import { SafeModal } from '../../../components/SafeModal';
import { mobileToast } from '../../../components/toast';
import { translateForMobile, type MobileLanguage } from '../../../i18n';
import { MOBILE_OVERLAY_COLORS, type MobileTheme } from '../../../theme/tokens';
import {
  MAX_AI_INLINE_REWRITE_CHARS,
  resolveExtractedNoteCollision,
  suggestExtractedNoteName,
} from '../editor/mobileEditorDomainHelpers';

export interface ExtractSelectionSnapshot {
  scopeKey: string;
  projectId: string;
  sourceRelPath: string;
  parentRelDir: string;
  text: string;
  canReplaceSource: boolean;
  replaceStart?: number;
  replaceEnd?: number;
}

export function MobileProjectExtractNoteModal(props: {
  snapshot: ExtractSelectionSnapshot | null;
  currentScopeKey: string;
  theme: MobileTheme;
  language: MobileLanguage;
  onClose: () => void;
  onSubmitExtract: (params: {
    snapshot: ExtractSelectionSnapshot;
    fileName: string;
    replaceWithWikiLink: boolean;
    wikiStem: string;
  }) => Promise<boolean>;
}) {
  const { snapshot, theme, language } = props;
  const c = theme.colors;
  const t = translateForMobile(language);
  const insets = useSafeAreaInsets();
  const [nameDraft, setNameDraft] = useState('');
  const [replaceWithLink, setReplaceWithLink] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  useEffect(() => {
    if (!snapshot) {
      setSubmitting(false);
      setErrorText(null);
      return;
    }
    setNameDraft(suggestExtractedNoteName(snapshot.text));
    setReplaceWithLink(snapshot.canReplaceSource);
    setErrorText(null);
    setSubmitting(false);
  }, [snapshot]);

  // Guard: close immediately if project/host/ACL scope shifts while modal is open.
  useEffect(() => {
    if (snapshot && snapshot.scopeKey !== props.currentScopeKey) {
      props.onClose();
    }
  }, [props, props.currentScopeKey, snapshot]);

  const handleConfirm = async () => {
    if (!snapshot || submitting) return;
    if (snapshot.scopeKey !== props.currentScopeKey) {
      props.onClose();
      return;
    }
    const check = resolveExtractedNoteCollision(snapshot.parentRelDir, nameDraft, snapshot.sourceRelPath);
    if (!check.ok) {
      setErrorText(
        check.reason === 'same_as_source'
          ? t('mobile.projects.extractSameFileError')
          : t('mobile.projects.namePlaceholder'),
      );
      return;
    }
    setSubmitting(true);
    setErrorText(null);
    try {
      const ok = await props.onSubmitExtract({
        snapshot,
        fileName: check.fileName,
        replaceWithWikiLink: snapshot.canReplaceSource && replaceWithLink,
        wikiStem: check.wikiStem,
      });
      if (ok) props.onClose();
    } catch (err) {
      const duplicate =
        (err as { code?: string })?.code === 'FILE_ALREADY_EXISTS' ||
        (err instanceof Error && err.message === 'FILE_ALREADY_EXISTS');
      setErrorText(duplicate ? t('mobile.projects.syncNameTaken') : err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <SafeModal visible={Boolean(snapshot)} transparent animationType="fade" onRequestClose={props.onClose}>
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        style={[styles.backdrop, { backgroundColor: MOBILE_OVERLAY_COLORS.scrimSheet }]}
      >
        <Pressable style={StyleSheet.absoluteFill} onPress={props.onClose} />
        <View
          style={[
            styles.card,
            {
              backgroundColor: c.surfaceL3,
              borderColor: c.fieldBorder,
              marginBottom: Math.max(18, insets.bottom + 8),
            },
          ]}
        >
          <View style={styles.headRow}>
            <Text style={[styles.title, { color: c.text }]}>{t('mobile.projects.extractToNewNote')}</Text>
            <Pressable onPress={props.onClose} hitSlop={8}>
              <Reicon name="x" color={c.muted} size={15} boxSize={18} />
            </Pressable>
          </View>

          <Text style={[styles.folderHint, { color: c.muted }]} numberOfLines={1}>
            {snapshot?.parentRelDir
              ? t('mobile.projects.destSubdir', { dir: snapshot.parentRelDir })
              : t('mobile.projects.destRoot')}
          </Text>

          <TextInput
            value={nameDraft}
            onChangeText={(v) => {
              setNameDraft(v);
              if (errorText) setErrorText(null);
            }}
            placeholder={t('mobile.projects.newFileName')}
            placeholderTextColor={c.muted}
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="done"
            onSubmitEditing={() => void handleConfirm()}
            testID="projectExtractNote.nameInput"
            style={[styles.input, { backgroundColor: c.surfaceL2, borderColor: c.fieldBorder, color: c.text }]}
          />

          {snapshot?.canReplaceSource ? (
            <View style={styles.switchRow}>
              <Text style={[styles.switchLabel, { color: c.textSecondary }]}>
                {t('mobile.projects.extractReplaceWithLink')}
              </Text>
              <Switch value={replaceWithLink} onValueChange={setReplaceWithLink} />
            </View>
          ) : null}

          {errorText ? <Text style={[styles.errText, { color: c.danger }]}>{errorText}</Text> : null}

          <View style={styles.footerRow}>
            <Pressable onPress={props.onClose} style={[styles.ghostBtn, { borderColor: c.border }]}>
              <Text style={[styles.ghostBtnText, { color: c.textSecondary }]}>{t('common.action.cancel')}</Text>
            </Pressable>
            <Pressable
              disabled={submitting || !nameDraft.trim()}
              onPress={() => void handleConfirm()}
              testID="projectExtractNote.confirmBtn"
              style={[
                styles.ctaBtn,
                { backgroundColor: c.ctaNeutral, opacity: submitting || !nameDraft.trim() ? 0.5 : 1 },
              ]}
            >
              <Text style={[styles.ctaBtnText, { color: c.onCtaNeutral }]}>{t('mobile.projects.extractConfirm')}</Text>
            </Pressable>
          </View>
        </View>
      </KeyboardAvoidingView>
    </SafeModal>
  );
}

/**
 * Zero-shift selection actions sheet shared by Reading & Editing surfaces.
 * Keeps >12,000-char selections usable for Copy, Quote, Fact-Check, and Extract while
 * gating only inline AI rewrite to <=12,000 chars.
 */
export function MobileProjectSelectionActionsSheet(props: {
  visible: boolean;
  theme: MobileTheme;
  language: MobileLanguage;
  isWide?: boolean;
  selectionText: string;
  isEditableMode: boolean;
  canChat?: boolean;
  canAiInlineEdit?: boolean;
  canExtractNote?: boolean;
  canAppendDaily?: boolean;
  canSaveSnippet?: boolean;
  onClose: () => void;
  onQuoteInChat?: () => void;
  onFactCheck?: () => void;
  onAiInlineEdit?: () => void;
  onExtractToNewNote?: () => void;
  onAppendToDaily?: () => void;
  onSaveSnippet?: () => void;
}) {
  const { theme, language, selectionText } = props;
  const c = theme.colors;
  const t = translateForMobile(language);
  const insets = useSafeAreaInsets();
  const withinAiLimit = selectionText.length > 0 && selectionText.length <= MAX_AI_INLINE_REWRITE_CHARS;

  return (
    <SafeModal visible={props.visible} transparent animationType="fade" onRequestClose={props.onClose}>
      <View style={[styles.backdrop, { backgroundColor: MOBILE_OVERLAY_COLORS.scrimSheet }]}>
        <Pressable style={StyleSheet.absoluteFill} onPress={props.onClose} />
        <View
          style={[
            styles.card,
            {
              backgroundColor: c.surfaceL3,
              borderColor: c.fieldBorder,
              marginBottom: Math.max(18, insets.bottom + 8),
            },
          ]}
        >
          <View style={styles.headRow}>
            <Text style={[styles.title, { color: c.text }]} numberOfLines={1}>
              {t('mobile.projects.selectionActionsTitle')}
            </Text>
            <Pressable onPress={props.onClose} hitSlop={8}>
              <Reicon name="x" color={c.muted} size={15} boxSize={18} />
            </Pressable>
          </View>
          <Text style={[styles.excerptPreview, { color: c.muted }]} numberOfLines={2}>
            {selectionText.trim()}
          </Text>

          <ScrollView style={{ maxHeight: 340 }} keyboardShouldPersistTaps="handled">
            {props.canChat && props.onQuoteInChat ? (
              <Pressable
                onPress={() => {
                  props.onClose();
                  props.onQuoteInChat?.();
                }}
                style={styles.actionRow}
                testID="projectSelection.quoteInChat"
              >
                <Reicon name="messageSquare" color={c.textSecondary} size={15} boxSize={18} />
                <Text style={[styles.actionText, { color: c.text }]}>{t('mobile.projects.quoteInChat')}</Text>
                {props.isWide ? <Text style={[styles.shortcut, { color: c.muted }]}>⌘⇧L</Text> : null}
              </Pressable>
            ) : null}

            {props.canChat && props.onFactCheck ? (
              <Pressable
                onPress={() => {
                  props.onClose();
                  props.onFactCheck?.();
                }}
                style={styles.actionRow}
                testID="projectSelection.factCheck"
              >
                <Reicon name="shieldCheck" color={c.textSecondary} size={15} boxSize={18} />
                <Text style={[styles.actionText, { color: c.text }]}>{t('mobile.projects.factCheckSelection')}</Text>
              </Pressable>
            ) : null}

            {props.isEditableMode && props.canAiInlineEdit && props.onAiInlineEdit ? (
              <Pressable
                disabled={!withinAiLimit}
                onPress={() => {
                  props.onClose();
                  props.onAiInlineEdit?.();
                }}
                style={[styles.actionRow, !withinAiLimit ? { opacity: 0.45 } : null]}
                testID="projectSelection.aiInlineEdit"
              >
                <Reicon name="sparkles" color={c.accent} size={15} boxSize={18} />
                <Text style={[styles.actionText, { color: c.text }]}>{t('mobile.projects.aiInlineTrigger')}</Text>
                {props.isWide ? <Text style={[styles.shortcut, { color: c.muted }]}>⌘J</Text> : null}
              </Pressable>
            ) : null}

            {props.canExtractNote || props.canAppendDaily || props.canSaveSnippet ? (
              <View style={[styles.divider, { backgroundColor: c.border }]} />
            ) : null}

            {props.canExtractNote && props.onExtractToNewNote ? (
              <Pressable
                onPress={() => {
                  props.onClose();
                  props.onExtractToNewNote?.();
                }}
                style={styles.actionRow}
                testID="projectSelection.extractNote"
              >
                <Reicon name="fileText" color={c.textSecondary} size={15} boxSize={18} />
                <Text style={[styles.actionText, { color: c.text }]}>{t('mobile.projects.extractToNewNote')}</Text>
              </Pressable>
            ) : null}

            {props.canAppendDaily && props.onAppendToDaily ? (
              <Pressable
                onPress={() => {
                  props.onClose();
                  props.onAppendToDaily?.();
                }}
                style={styles.actionRow}
                testID="projectSelection.appendDaily"
              >
                <Reicon name="calendar" color={c.textSecondary} size={15} boxSize={18} />
                <Text style={[styles.actionText, { color: c.text }]}>{t('mobile.projects.shareAppendDaily')}</Text>
              </Pressable>
            ) : null}

            {props.canSaveSnippet && props.onSaveSnippet ? (
              <Pressable
                onPress={() => {
                  props.onClose();
                  props.onSaveSnippet?.();
                }}
                style={styles.actionRow}
                testID="projectSelection.saveSnippet"
              >
                <Reicon name="layers" color={c.textSecondary} size={15} boxSize={18} />
                <Text style={[styles.actionText, { color: c.text }]}>{t('mobile.projects.saveSelection')}</Text>
              </Pressable>
            ) : null}

            <View style={[styles.divider, { backgroundColor: c.border }]} />

            <Pressable
              onPress={() => {
                props.onClose();
                void Clipboard.setStringAsync(selectionText).then(() => {
                  mobileToast.success(t('mobile.bots.selectionCopied'));
                });
              }}
              style={styles.actionRow}
              testID="projectSelection.copy"
            >
              <Reicon name="copy" color={c.textSecondary} size={15} boxSize={18} />
              <Text style={[styles.actionText, { color: c.text }]}>{t('common.action.copy')}</Text>
              {props.isWide ? <Text style={[styles.shortcut, { color: c.muted }]}>⌘C</Text> : null}
            </Pressable>
          </ScrollView>
        </View>
      </View>
    </SafeModal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    justifyContent: 'flex-end',
    paddingHorizontal: 14,
  },
  card: {
    width: '100%',
    maxWidth: 440,
    alignSelf: 'center',
    borderRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 16,
    gap: 8,
  },
  headRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  title: {
    fontSize: 15.5,
    fontWeight: '600',
    flex: 1,
  },
  folderHint: {
    fontSize: 12,
  },
  excerptPreview: {
    fontSize: 12,
    lineHeight: 17,
    marginBottom: 2,
  },
  input: {
    height: 40,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    fontSize: 14,
  },
  switchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    paddingVertical: 4,
  },
  switchLabel: {
    flex: 1,
    fontSize: 13,
  },
  errText: {
    fontSize: 12,
  },
  footerRow: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 8,
    marginTop: 4,
  },
  ghostBtn: {
    height: 36,
    paddingHorizontal: 14,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  ghostBtnText: {
    fontSize: 13,
    fontWeight: '500',
  },
  ctaBtn: {
    height: 36,
    paddingHorizontal: 16,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
  },
  ctaBtnText: {
    fontSize: 13,
    fontWeight: '600',
  },
  actionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 10,
    paddingVertical: 11,
    borderRadius: 10,
  },
  actionText: {
    flex: 1,
    fontSize: 14,
    fontWeight: '500',
  },
  shortcut: {
    fontSize: 12,
    fontWeight: '500',
  },
  divider: {
    height: StyleSheet.hairlineWidth,
    marginHorizontal: 8,
    marginVertical: 4,
  },
});
