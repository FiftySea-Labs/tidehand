import { useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { Reicon } from '../../../components/Reicon';
import { SafeModal } from '../../../components/SafeModal';
import { tMobile, type MobileLanguage } from '../../../i18n';
import { MOBILE_OVERLAY_COLORS, type MobileTheme } from '../../../theme/tokens';
import { computeSimpleLineDiff } from './mobileDraftStore';

export function MobileProjectAiInlineEditSheet(props: {
  visible: boolean;
  theme: MobileTheme;
  language: MobileLanguage;
  selectionText: string;
  onRunInlineEdit: (instruction: string, requestId: string) => Promise<{ rewrittenText: string }>;
  onCancelInlineEdit?: (requestId: string) => Promise<void>;
  onAcceptReplacement: (replacement: string) => void;
  onClose: () => void;
}) {
  const { theme, language, selectionText } = props;
  const c = theme.colors;
  const [instruction, setInstruction] = useState('');
  const [running, setRunning] = useState(false);
  const [replacement, setReplacement] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const requestIdRef = useRef<string | null>(null);

  const diffLines = useMemo(() => {
    if (replacement === null) return [];
    return computeSimpleLineDiff(selectionText, replacement, 180);
  }, [replacement, selectionText]);

  const runWithInstruction = async (prompt: string) => {
    const clean = prompt.trim();
    if (!clean || running) return;
    const reqId = `mob-aie-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    requestIdRef.current = reqId;
    setInstruction(clean);
    setRunning(true);
    setError(null);
    try {
      const res = await props.onRunInlineEdit(clean, reqId);
      if (requestIdRef.current === reqId) {
        setReplacement(typeof res?.rewrittenText === 'string' ? res.rewrittenText : '');
      }
    } catch (err) {
      if (requestIdRef.current === reqId) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (requestIdRef.current === reqId) {
        setRunning(false);
        requestIdRef.current = null;
      }
    }
  };

  const handleAbortOrClose = () => {
    const activeId = requestIdRef.current;
    requestIdRef.current = null;
    setRunning(false);
    if (activeId && props.onCancelInlineEdit) {
      void props.onCancelInlineEdit(activeId).catch(() => {});
    }
    setReplacement(null);
    setError(null);
    props.onClose();
  };

  return (
    <SafeModal visible={props.visible} transparent animationType="fade" onRequestClose={handleAbortOrClose}>
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        style={[styles.backdrop, { backgroundColor: MOBILE_OVERLAY_COLORS.scrimSheet }]}
      >
        <Pressable style={StyleSheet.absoluteFill} onPress={handleAbortOrClose} />
        <View style={[styles.card, { backgroundColor: c.surfaceL3, borderColor: c.fieldBorder }]}>
          <View style={[styles.head, { borderBottomColor: c.border }]}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
              <Reicon name="sparkles" color={c.accent} size={15} boxSize={18} />
              <Text style={[styles.title, { color: c.text }]}>
                {tMobile(language, 'mobile.projects.aiInlineTitle')}
              </Text>
            </View>
            <Pressable onPress={handleAbortOrClose} hitSlop={8}>
              <Reicon name="x" color={c.muted} size={16} boxSize={20} />
            </Pressable>
          </View>

          <View style={styles.presetsRow}>
            {(
              [
                [
                  tMobile(language, 'mobile.projects.aiInlinePolish'),
                  'Polish clarity, flow, and phrasing while preserving meaning.',
                ],
                [
                  tMobile(language, 'mobile.projects.aiInlineConcise'),
                  'Make this selection more concise without losing key facts.',
                ],
              ] as const
            ).map(([label, prompt]) => (
              <Pressable
                key={label}
                disabled={running}
                onPress={() => void runWithInstruction(prompt)}
                style={[styles.presetChip, { backgroundColor: c.surfaceL2, borderColor: c.border }]}
              >
                <Text style={[styles.presetText, { color: c.text }]}>{label}</Text>
              </Pressable>
            ))}
          </View>

          <View style={styles.inputRow}>
            <TextInput
              value={instruction}
              onChangeText={setInstruction}
              placeholder={tMobile(language, 'mobile.projects.aiInlinePlaceholder')}
              placeholderTextColor={c.muted}
              style={[styles.input, { backgroundColor: c.surfaceL2, borderColor: c.fieldBorder, color: c.text }]}
              onSubmitEditing={() => void runWithInstruction(instruction)}
              returnKeyType="send"
            />
            <Pressable
              disabled={running || !instruction.trim()}
              onPress={() => void runWithInstruction(instruction)}
              style={[
                styles.ctaBtn,
                { backgroundColor: c.ctaNeutral, opacity: running || !instruction.trim() ? 0.5 : 1 },
              ]}
            >
              {running ? (
                <ActivityIndicator size="small" color={c.onCtaNeutral} />
              ) : (
                <Text style={[styles.ctaText, { color: c.onCtaNeutral }]}>
                  {tMobile(language, 'mobile.projects.aiInlineRun')}
                </Text>
              )}
            </Pressable>
          </View>

          {error ? <Text style={[styles.errText, { color: c.danger }]}>{error}</Text> : null}

          {replacement !== null ? (
            <>
              <ScrollView
                style={[styles.diffBox, { backgroundColor: c.surfaceL2, borderColor: c.border }]}
                contentContainerStyle={{ padding: 10, gap: 2 }}
              >
                {diffLines.map((line, i) => (
                  <Text
                    key={i}
                    style={[
                      styles.diffLine,
                      {
                        color: line.kind === 'added' ? c.success : line.kind === 'removed' ? c.danger : c.textSecondary,
                      },
                    ]}
                  >
                    {line.kind === 'added' ? '+ ' : line.kind === 'removed' ? '- ' : '  '}
                    {line.line}
                  </Text>
                ))}
              </ScrollView>
              <View style={styles.footer}>
                <Pressable onPress={() => setReplacement(null)} style={[styles.ghostBtn, { borderColor: c.border }]}>
                  <Text style={[styles.ghostText, { color: c.textSecondary }]}>
                    {tMobile(language, 'mobile.projects.aiInlineDiscard')}
                  </Text>
                </Pressable>
                <Pressable
                  disabled={running}
                  onPress={() => void runWithInstruction(instruction)}
                  style={[styles.ghostBtn, { borderColor: c.border }]}
                >
                  <Text style={[styles.ghostText, { color: c.text }]}>
                    {tMobile(language, 'mobile.projects.aiInlineRetry')}
                  </Text>
                </Pressable>
                <Pressable
                  onPress={() => {
                    const out = replacement;
                    setReplacement(null);
                    props.onAcceptReplacement(out);
                    props.onClose();
                  }}
                  style={[styles.ctaBtn, { backgroundColor: c.ctaNeutral }]}
                  testID="projectAiInline.accept"
                >
                  <Text style={[styles.ctaText, { color: c.onCtaNeutral }]}>
                    {tMobile(language, 'mobile.projects.aiInlineAccept')}
                  </Text>
                </Pressable>
              </View>
            </>
          ) : null}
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
    padding: 16,
    gap: 12,
    maxHeight: '82%',
  },
  head: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingBottom: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  title: { fontSize: 15, fontWeight: '600' },
  presetsRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  presetChip: {
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  presetText: { fontSize: 12, fontWeight: '500' },
  inputRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  input: {
    flex: 1,
    height: 38,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 10,
    fontSize: 13,
  },
  ctaBtn: { paddingHorizontal: 14, height: 38, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  ctaText: { fontSize: 12, fontWeight: '600' },
  errText: { fontSize: 12 },
  diffBox: { maxHeight: 240, borderRadius: 12, borderWidth: StyleSheet.hairlineWidth },
  diffLine: { fontSize: 12, lineHeight: 18 },
  footer: { flexDirection: 'row', justifyContent: 'flex-end', gap: 8 },
  ghostBtn: {
    paddingHorizontal: 12,
    height: 36,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  ghostText: { fontSize: 12, fontWeight: '500' },
});
