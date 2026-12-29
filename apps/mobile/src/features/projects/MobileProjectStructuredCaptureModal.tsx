import { enSharedCatalog, normalizeLocale, translateForShared, type SharedStaticKey } from '@tidehand/i18n';
import { useEffect, useState } from 'react';
import { KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { Reicon } from '../../components/Reicon';
import { SafeModal } from '../../components/SafeModal';
import { mobileToast } from '../../components/toast';
import { tMobile, type MobileLanguage } from '../../i18n';
import { MOBILE_OVERLAY_COLORS, type MobileTheme } from '../../theme/tokens';
import type { MobileProjectCaptureFieldSpec } from './projectClient';
import { resolveQuickCaptureDailyNoteRelPath } from './quick-capture/quickCaptureActions';

export interface MobileStructuredCaptureState {
  title: string;
  targetDir: string;
  captureMode?: 'new_file' | 'append_daily';
  targetPathTemplate?: string;
  fields: MobileProjectCaptureFieldSpec[];
}

function localYmdHm(now = new Date()): { ymd: string; hm: string; stamp: string } {
  const yyyy = String(now.getFullYear());
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  const hh = String(now.getHours()).padStart(2, '0');
  const mi = String(now.getMinutes()).padStart(2, '0');
  return { ymd: `${yyyy}-${mm}-${dd}`, hm: `${hh}:${mi}`, stamp: `${yyyy}-${mm}-${dd}-${hh}-${mi}` };
}

export function MobileProjectStructuredCaptureModal(props: {
  state: MobileStructuredCaptureState | null;
  projectId: string;
  dailyNotePathTemplate?: string;
  theme: MobileTheme;
  language: MobileLanguage;
  onAppendFile: (p: {
    projectId: string;
    relPath: string;
    content: string;
    createIfMissing?: boolean;
    clientMutationId?: string;
  }) => Promise<unknown>;
  onCreateEntry: (p: {
    projectId: string;
    parentRelDir?: string;
    name: string;
    kind: 'md';
    initialContent?: string;
  }) => Promise<{ relPath: string }>;
  onSaved: (relPath: string) => void;
  onClose: () => void;
}) {
  const { state, theme, language } = props;
  const c = theme.colors;
  const tShared = translateForShared(normalizeLocale(language));
  const [values, setValues] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!state) return;
    const { ymd } = localYmdHm();
    const init: Record<string, string> = {};
    for (const f of state.fields) {
      if (f.defaultValue !== undefined) {
        init[f.key] = Array.isArray(f.defaultValue) ? f.defaultValue.join(', ') : String(f.defaultValue);
      } else if (f.type === 'date') {
        init[f.key] = ymd;
      } else {
        init[f.key] = '';
      }
    }
    setValues(init);
  }, [state]);

  if (!state) return null;

  const resolveFieldLabel = (f: MobileProjectCaptureFieldSpec) =>
    f.labelKey && Object.hasOwn(enSharedCatalog, f.labelKey) ? tShared(f.labelKey as SharedStaticKey) : f.label;

  const missingRequired = state.fields.some((f) => f.required && !(values[f.key] ?? '').trim());

  const handleSubmit = async () => {
    if (missingRequired || saving) return;
    setSaving(true);
    try {
      const now = new Date();
      const { ymd, hm, stamp } = localYmdHm(now);
      const metaParts: string[] = [];
      const bodyLines: string[] = [];
      for (const f of state.fields) {
        const raw = (values[f.key] ?? '').trim();
        if (!raw) continue;
        if (f.placement === 'body') bodyLines.push(raw);
        else metaParts.push(`${resolveFieldLabel(f)}: ${raw}`);
      }

      if (state.captureMode === 'append_daily') {
        const summaryLine = [
          `- **${hm}**`,
          ...(metaParts.length > 0 ? [metaParts.join(' · ')] : []),
          ...(bodyLines.length > 0 ? [bodyLines.join('\n  ')] : []),
        ].join(' — ');
        const relPath = resolveQuickCaptureDailyNoteRelPath(
          now,
          state.targetPathTemplate ?? props.dailyNotePathTemplate,
        );
        await props.onAppendFile({
          projectId: props.projectId,
          relPath,
          content: summaryLine,
          createIfMissing: true,
          clientMutationId: `mob-cap-${now.getTime()}-${Math.random().toString(36).slice(2, 7)}`,
        });
        mobileToast.success(tMobile(language, 'mobile.projects.saved'));
        props.onClose();
        props.onSaved(relPath);
        return;
      }

      const content = `# ${state.title} (${ymd})\n\n${metaParts.map((m) => `- ${m}`).join('\n')}${metaParts.length ? '\n\n' : ''}${bodyLines.join('\n\n')}\n`;
      const res = await props.onCreateEntry({
        projectId: props.projectId,
        parentRelDir: state.targetDir,
        name: `capture-${stamp}.md`,
        kind: 'md',
        initialContent: content,
      });
      mobileToast.success(tMobile(language, 'mobile.projects.saved'));
      props.onClose();
      props.onSaved(res.relPath);
    } catch (err) {
      mobileToast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <SafeModal visible={Boolean(state)} transparent animationType="fade" onRequestClose={props.onClose}>
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        style={[styles.backdrop, { backgroundColor: MOBILE_OVERLAY_COLORS.scrimSheet }]}
      >
        <Pressable style={StyleSheet.absoluteFill} onPress={props.onClose} />
        <View style={[styles.card, { backgroundColor: c.surfaceL3, borderColor: c.fieldBorder }]}>
          <View style={[styles.head, { borderBottomColor: c.border }]}>
            <Text style={[styles.title, { color: c.text }]} numberOfLines={1}>
              {state.title}
            </Text>
            <Pressable onPress={props.onClose} hitSlop={8}>
              <Reicon name="x" color={c.muted} size={16} boxSize={20} />
            </Pressable>
          </View>
          <ScrollView style={styles.scroll} contentContainerStyle={styles.body} keyboardShouldPersistTaps="handled">
            {state.fields.map((f) => {
              const val = values[f.key] ?? '';
              return (
                <View key={f.key} style={styles.fieldWrap}>
                  <Text style={[styles.label, { color: c.muted }]}>{resolveFieldLabel(f)}</Text>
                  {f.type === 'select' && f.options?.length ? (
                    <View style={styles.chipRow}>
                      {f.options.map((opt) => (
                        <Pressable
                          key={opt}
                          onPress={() => setValues((prev) => ({ ...prev, [f.key]: opt }))}
                          style={[
                            styles.chip,
                            { backgroundColor: val === opt ? c.selected : c.surfaceL2, borderColor: c.border },
                          ]}
                        >
                          <Text style={[styles.chipText, { color: c.text }]}>{opt}</Text>
                        </Pressable>
                      ))}
                    </View>
                  ) : (
                    <TextInput
                      value={val}
                      onChangeText={(next) => setValues((prev) => ({ ...prev, [f.key]: next }))}
                      multiline={f.type === 'textarea'}
                      keyboardType={f.type === 'number' ? 'numeric' : 'default'}
                      placeholderTextColor={c.muted}
                      style={[
                        styles.input,
                        f.type === 'textarea' ? styles.textarea : null,
                        { backgroundColor: c.surfaceL2, borderColor: c.fieldBorder, color: c.text },
                      ]}
                    />
                  )}
                </View>
              );
            })}
            <Pressable
              disabled={missingRequired || saving}
              onPress={() => void handleSubmit()}
              style={[
                styles.submitBtn,
                { backgroundColor: c.ctaNeutral, opacity: missingRequired || saving ? 0.5 : 1 },
              ]}
            >
              <Text style={[styles.submitText, { color: c.onCtaNeutral }]}>
                {tMobile(language, saving ? 'mobile.projects.saving' : 'mobile.projects.save')}
              </Text>
            </Pressable>
          </ScrollView>
        </View>
      </KeyboardAvoidingView>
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
    paddingBottom: 24,
  },
  head: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  title: { fontSize: 16, fontWeight: '600', flex: 1 },
  scroll: { maxHeight: 480 },
  body: { padding: 16, gap: 12 },
  fieldWrap: { gap: 6 },
  label: { fontSize: 12, fontWeight: '600' },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 999, borderWidth: StyleSheet.hairlineWidth },
  chipText: { fontSize: 12.5, fontWeight: '500' },
  input: {
    minHeight: 38,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 13.5,
  },
  textarea: { minHeight: 88, textAlignVertical: 'top' },
  submitBtn: { alignSelf: 'flex-end', paddingHorizontal: 18, paddingVertical: 10, borderRadius: 999, marginTop: 4 },
  submitText: { fontSize: 13, fontWeight: '600' },
});
