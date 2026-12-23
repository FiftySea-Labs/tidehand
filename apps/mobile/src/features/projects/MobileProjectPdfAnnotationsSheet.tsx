import { useEffect, useState } from 'react';
import { KeyboardAvoidingView, Platform, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Reicon } from '../../components/Reicon';
import { SafeModal } from '../../components/SafeModal';
import { tMobile, type MobileLanguage } from '../../i18n';
import { MOBILE_OVERLAY_COLORS, MOBILE_PDF_HIGHLIGHT_TOKENS, type MobileTheme } from '../../theme/tokens';
import type { MobileProjectPdfAnnotation, MobileProjectPdfHighlightColor } from './projectMediaClient';

export const MOBILE_PDF_HIGHLIGHT_SWATCHES: ReadonlyArray<{
  color: MobileProjectPdfHighlightColor;
  hex: string;
}> = [
  { color: 'amber', hex: MOBILE_PDF_HIGHLIGHT_TOKENS.swatches.amber },
  { color: 'coral', hex: MOBILE_PDF_HIGHLIGHT_TOKENS.swatches.coral },
  { color: 'sage', hex: MOBILE_PDF_HIGHLIGHT_TOKENS.swatches.sage },
  { color: 'sky', hex: MOBILE_PDF_HIGHLIGHT_TOKENS.swatches.sky },
  { color: 'lavender', hex: MOBILE_PDF_HIGHLIGHT_TOKENS.swatches.lavender },
];

/**
 * Editorial bottom sheet for editing, recoloring, syncing to `<pdf>.notes.md`, or deleting
 * a tapped PDF coordinate highlight on Mobile.
 */
export function MobileProjectPdfAnnotationSheet(props: {
  visible: boolean;
  /** Render inside an existing modal (e.g. fullscreen PDF) to avoid iOS sibling `<Modal>` drop. */
  inline?: boolean;
  theme: MobileTheme;
  language: MobileLanguage;
  annotation: MobileProjectPdfAnnotation | null;
  canEdit: boolean;
  onUpdate: (
    ann: MobileProjectPdfAnnotation,
    patch: { color?: MobileProjectPdfHighlightColor; note?: string; syncToCompanionNotes?: boolean },
  ) => Promise<void>;
  onDelete: (ann: MobileProjectPdfAnnotation) => Promise<void>;
  onClose: () => void;
}) {
  const { theme, language, annotation } = props;
  const c = theme.colors;
  const insets = useSafeAreaInsets();
  const [note, setNote] = useState('');
  const [color, setColor] = useState<MobileProjectPdfHighlightColor>('amber');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (annotation) {
      setNote(annotation.note ?? '');
      setColor(annotation.color);
    }
  }, [annotation]);

  if (!annotation || !props.visible) return null;

  const handleSave = async (syncToCompanionNotes = false) => {
    if (busy) return;
    setBusy(true);
    try {
      await props.onUpdate(annotation, { color, note, syncToCompanionNotes });
      props.onClose();
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await props.onDelete(annotation);
      props.onClose();
    } finally {
      setBusy(false);
    }
  };

  const body = (
    <KeyboardAvoidingView
      style={[
        styles.backdrop,
        {
          backgroundColor: MOBILE_OVERLAY_COLORS.scrimSheet,
          paddingBottom: Math.max(12, insets.bottom + 8),
        },
      ]}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <Pressable style={StyleSheet.absoluteFill} onPress={props.onClose} />
      <View
        style={[
          styles.sheet,
          { backgroundColor: c.surfaceL3, borderColor: c.fieldBorder, shadowColor: MOBILE_OVERLAY_COLORS.shadow },
        ]}
      >
        <View style={styles.header}>
          <Text style={[styles.title, { color: c.text }]}>
            {tMobile(language, 'mobile.projects.pdfHighlightSheetTitle')} · p.{annotation.page}
          </Text>
          <Pressable onPress={props.onClose} hitSlop={8}>
            <Reicon name="x" color={c.muted} size={16} boxSize={20} />
          </Pressable>
        </View>

        <View
          style={[
            styles.quoteRail,
            {
              borderLeftColor:
                MOBILE_PDF_HIGHLIGHT_SWATCHES.find((s) => s.color === color)?.hex ??
                MOBILE_PDF_HIGHLIGHT_TOKENS.swatches.amber,
            },
          ]}
        >
          <Text style={[styles.quoteText, { color: c.text }]} numberOfLines={4}>
            {annotation.quote}
          </Text>
        </View>

        {props.canEdit ? (
          <>
            <View style={styles.swatchRow}>
              {MOBILE_PDF_HIGHLIGHT_SWATCHES.map((swatch) => {
                const active = color === swatch.color;
                return (
                  <Pressable
                    key={swatch.color}
                    onPress={() => setColor(swatch.color)}
                    style={[
                      styles.swatch,
                      {
                        backgroundColor: swatch.hex,
                        borderColor: active ? c.text : MOBILE_PDF_HIGHLIGHT_TOKENS.swatchBorder,
                        borderWidth: active ? 2 : 1,
                      },
                    ]}
                  />
                );
              })}
            </View>

            <TextInput
              multiline
              value={note}
              onChangeText={setNote}
              placeholder={tMobile(language, 'mobile.projects.pdfAnnotationNotePlaceholder')}
              placeholderTextColor={c.muted}
              textAlignVertical="top"
              style={[styles.noteInput, { backgroundColor: c.surfaceL2, borderColor: c.fieldBorder, color: c.text }]}
            />

            <View style={styles.actions}>
              <Pressable
                disabled={busy}
                onPress={() => void handleDelete()}
                style={[styles.ghostBtn, { borderColor: c.border }]}
              >
                <Reicon name="trash" color={c.danger} size={13} boxSize={16} />
                <Text style={[styles.ghostText, { color: c.danger }]}>
                  {tMobile(language, 'mobile.projects.delete')}
                </Text>
              </Pressable>

              <Pressable
                disabled={busy}
                onPress={() => void handleSave(true)}
                style={[styles.ghostBtn, { borderColor: c.border }]}
              >
                <Reicon name="arrowUpRight" color={c.text} size={13} boxSize={16} />
                <Text style={[styles.ghostText, { color: c.text }]}>
                  {tMobile(language, 'mobile.projects.pdfAnnotationSyncNotes')}
                </Text>
              </Pressable>

              <Pressable
                disabled={busy}
                onPress={() => void handleSave(false)}
                style={[styles.ctaBtn, { backgroundColor: c.ctaNeutral, opacity: busy ? 0.6 : 1 }]}
              >
                <Text style={[styles.ctaText, { color: c.onCtaNeutral }]}>
                  {tMobile(language, 'mobile.projects.save')}
                </Text>
              </Pressable>
            </View>
          </>
        ) : annotation.note ? (
          <Text style={[styles.noteReadOnly, { color: c.textSecondary }]}>{annotation.note}</Text>
        ) : null}
      </View>
    </KeyboardAvoidingView>
  );

  if (props.inline) {
    return (
      <View style={[StyleSheet.absoluteFill, { zIndex: 40 }]} pointerEvents="box-none">
        {body}
      </View>
    );
  }

  return (
    <SafeModal visible={props.visible} transparent animationType="fade" onRequestClose={props.onClose}>
      {body}
    </SafeModal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    justifyContent: 'flex-end',
    padding: 12,
  },
  sheet: {
    width: '100%',
    maxWidth: 520,
    alignSelf: 'center',
    borderRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 16,
    gap: 12,
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.14,
    shadowRadius: 18,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  title: {
    fontSize: 15,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },
  quoteRail: {
    borderLeftWidth: 2,
    paddingLeft: 10,
  },
  quoteText: {
    fontSize: 13.5,
    lineHeight: 19,
  },
  swatchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  swatch: {
    width: 24,
    height: 24,
    borderRadius: 12,
  },
  noteInput: {
    minHeight: 76,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 10,
    fontSize: 13.5,
  },
  noteReadOnly: {
    fontSize: 13.5,
    lineHeight: 20,
  },
  actions: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: 8,
    flexWrap: 'wrap',
  },
  ghostBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 11,
    paddingVertical: 8,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  ghostText: {
    fontSize: 12.5,
    fontWeight: '500',
  },
  ctaBtn: {
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderRadius: 999,
  },
  ctaText: {
    fontSize: 13,
    fontWeight: '600',
  },
});
