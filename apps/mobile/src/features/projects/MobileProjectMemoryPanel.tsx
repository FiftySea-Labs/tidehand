import { useEffect, useState } from 'react';
import { ActivityIndicator, Alert, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { Reicon } from '../../components/Reicon';
import { mobileToast } from '../../components/toast';
import { tMobile, type MobileLanguage } from '../../i18n';
import type { MobileTheme } from '../../theme/tokens';
import {
  PROJECT_MEMORY_HARD_CAP_BYTES,
  utf8ByteLength,
  type MobileProjectMemoryFileSummary,
  type MobileProjectMemoryProposal,
} from './projectGovernanceClient';

export function MobileProjectMemoryPanel(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  projectId: string;
  botNamesById?: ReadonlyMap<string, string>;
  readOnly?: boolean;
  onDirtyChange?: (dirty: boolean) => void;
  onReadMemory: (fileName?: string) => Promise<{ content: string; sha256: string }>;
  onWriteMemory: (content: string, expectedSha256?: string, fileName?: string) => Promise<void>;
  onListMemoryFiles: () => Promise<{ files: MobileProjectMemoryFileSummary[] }>;
  onDeleteMemoryFile: (fileName: string) => Promise<void>;
  onListProposals: () => Promise<{ proposals: MobileProjectMemoryProposal[] }>;
  onApplyProposal: (proposalId: string, forceOverwrite?: boolean) => Promise<void>;
  onRejectProposal: (proposalId: string) => Promise<void>;
}) {
  const { theme, language, projectId } = props;
  const c = theme.colors;
  const [loading, setLoading] = useState(true);
  const [activeFile, setActiveFile] = useState('MEMORY.md');
  const [files, setFiles] = useState<MobileProjectMemoryFileSummary[]>([]);
  const [proposals, setProposals] = useState<MobileProjectMemoryProposal[]>([]);
  const [content, setContent] = useState('');
  const [loadedContent, setLoadedContent] = useState('');
  const [sha, setSha] = useState('');
  const [saving, setSaving] = useState(false);
  const [busyProposalId, setBusyProposalId] = useState<string | null>(null);
  const readOnly = props.readOnly === true;

  useEffect(() => {
    props.onDirtyChange?.(!readOnly && content !== loadedContent);
  }, [content, loadedContent, props.onDirtyChange, readOnly]);

  const loadAll = async (targetFile = activeFile) => {
    setLoading(true);
    try {
      const [memRes, filesRes, propRes] = await Promise.all([
        props.onReadMemory(targetFile).catch(() => ({ content: '', sha256: '' })),
        props.onListMemoryFiles().catch(() => ({ files: [] })),
        readOnly ? Promise.resolve({ proposals: [] }) : props.onListProposals().catch(() => ({ proposals: [] })),
      ]);
      const nextContent = memRes.content ?? '';
      setContent(nextContent);
      setLoadedContent(nextContent);
      setSha(memRes.sha256 ?? '');
      setFiles(filesRes.files ?? []);
      setProposals(readOnly ? [] : (propRes.proposals ?? []));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadAll('MEMORY.md');
  }, [projectId, readOnly]);

  const switchFile = async (fileName: string) => {
    setActiveFile(fileName);
    try {
      const res = await props.onReadMemory(fileName);
      const nextContent = res.content ?? '';
      setContent(nextContent);
      setLoadedContent(nextContent);
      setSha(res.sha256 ?? '');
    } catch {
      setContent('');
      setLoadedContent('');
      setSha('');
    }
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      await props.onWriteMemory(content, sha || undefined, activeFile);
      mobileToast.success(tMobile(language, 'mobile.projects.saved'));
      await loadAll(activeFile);
    } catch (err) {
      Alert.alert(tMobile(language, 'mobile.projects.sharedMemory'), err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleApply = async (p: MobileProjectMemoryProposal, force = false) => {
    setBusyProposalId(p.id);
    try {
      await props.onApplyProposal(p.id, force);
      mobileToast.success(tMobile(language, 'mobile.projects.proposalAppliedToast'));
      await loadAll(activeFile);
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code === 'FILE_CONFLICT' && !force) {
        Alert.alert(
          tMobile(language, 'mobile.projects.conflictTitle'),
          tMobile(language, 'mobile.projects.proposalConflictDesc'),
          [
            { text: tMobile(language, 'mobile.projects.cancel'), style: 'cancel' },
            {
              text: tMobile(language, 'mobile.projects.conflictOverwrite'),
              style: 'destructive',
              onPress: () => void handleApply(p, true),
            },
          ],
        );
      } else {
        Alert.alert(
          tMobile(language, 'mobile.projects.sharedMemory'),
          err instanceof Error ? err.message : String(err),
        );
      }
    } finally {
      setBusyProposalId(null);
    }
  };

  const handleReject = async (p: MobileProjectMemoryProposal) => {
    setBusyProposalId(p.id);
    try {
      await props.onRejectProposal(p.id);
      mobileToast.success(tMobile(language, 'mobile.projects.proposalRejectedToast'));
      await loadAll(activeFile);
    } catch (err) {
      Alert.alert(tMobile(language, 'mobile.projects.sharedMemory'), err instanceof Error ? err.message : String(err));
    } finally {
      setBusyProposalId(null);
    }
  };

  const handleDeleteTopic = (fileName: string) => {
    if (fileName === 'MEMORY.md') return;
    Alert.alert(
      tMobile(language, 'mobile.projects.deleteMemoryFileTitle'),
      tMobile(language, 'mobile.projects.deleteMemoryFileDesc', { name: fileName }),
      [
        { text: tMobile(language, 'mobile.projects.cancel'), style: 'cancel' },
        {
          text: tMobile(language, 'mobile.projects.delete'),
          style: 'destructive',
          onPress: () => {
            void props
              .onDeleteMemoryFile(fileName)
              .then(() => {
                setActiveFile('MEMORY.md');
                return loadAll('MEMORY.md');
              })
              .catch((err) =>
                Alert.alert(
                  tMobile(language, 'mobile.projects.sharedMemory'),
                  err instanceof Error ? err.message : String(err),
                ),
              );
          },
        },
      ],
    );
  };

  const byteCount = utf8ByteLength(content);
  const isMain = activeFile === 'MEMORY.md';
  const overCap = isMain && byteCount > PROJECT_MEMORY_HARD_CAP_BYTES;
  const meterPct = isMain ? Math.min(100, (byteCount / PROJECT_MEMORY_HARD_CAP_BYTES) * 100) : 0;

  if (loading) {
    return (
      <View style={{ padding: 20, alignItems: 'center' }}>
        <ActivityIndicator color={c.accent} />
      </View>
    );
  }

  return (
    <View style={styles.root}>
      {!readOnly && proposals.length > 0 ? (
        <View style={[styles.proposalsBox, { backgroundColor: c.surfaceL2, borderColor: c.border }]}>
          <Text style={[styles.sectionLabel, { color: c.text }]}>
            {tMobile(language, 'mobile.projects.memoryProposalsTitle', { count: proposals.length })}
          </Text>
          {proposals.map((p) => (
            <View key={p.id} style={[styles.proposalCard, { borderTopColor: c.border }]}>
              <Text style={[styles.proposalMeta, { color: c.muted }]}>
                {props.botNamesById?.get(p.proposerBotId) || p.proposerBotId || 'BOT'} · {p.targetFileName} ·{' '}
                {p.operation}
                {p.sectionHeading ? ` · ${p.sectionHeading}` : ''}
              </Text>
              {p.rationale ? (
                <Text style={[styles.proposalText, { color: c.textSecondary }]}>{p.rationale}</Text>
              ) : null}
              <Text style={[styles.proposalBody, { color: c.text }]} numberOfLines={8}>
                {p.proposedContent}
              </Text>
              <View style={styles.proposalActions}>
                <Pressable
                  disabled={busyProposalId === p.id}
                  onPress={() => void handleReject(p)}
                  style={[styles.ghostBtn, { borderColor: c.border }]}
                >
                  <Text style={[styles.ghostText, { color: c.textSecondary }]}>
                    {tMobile(language, 'mobile.projects.proposalReject')}
                  </Text>
                </Pressable>
                <Pressable
                  disabled={busyProposalId === p.id}
                  onPress={() => void handleApply(p)}
                  style={[styles.ctaBtn, { backgroundColor: c.ctaNeutral }]}
                >
                  <Text style={[styles.ctaText, { color: c.onCtaNeutral }]}>
                    {tMobile(language, 'mobile.projects.proposalApply')}
                  </Text>
                </Pressable>
              </View>
            </View>
          ))}
        </View>
      ) : null}

      {files.length > 0 ? (
        <View style={styles.fileChips}>
          {files.map((f) => {
            const selected = f.fileName === activeFile;
            return (
              <View
                key={f.fileName}
                style={[
                  styles.fileChip,
                  { backgroundColor: selected ? c.selected : c.surfaceL2, borderColor: c.border },
                ]}
              >
                <Pressable onPress={() => void switchFile(f.fileName)}>
                  <Text style={[styles.fileChipText, { color: selected ? c.text : c.textSecondary }]}>
                    {f.fileName}
                  </Text>
                </Pressable>
                {!readOnly && f.fileName !== 'MEMORY.md' ? (
                  <Pressable onPress={() => handleDeleteTopic(f.fileName)} hitSlop={6}>
                    <Reicon name="x" color={c.muted} size={11} boxSize={14} />
                  </Pressable>
                ) : null}
              </View>
            );
          })}
        </View>
      ) : null}

      {isMain ? (
        <View style={styles.meterWrap}>
          <View style={styles.meterHead}>
            <Text style={[styles.meta, { color: c.muted }]}>{activeFile}</Text>
            <Text style={[styles.meta, { color: overCap ? c.danger : c.muted }]}>
              {byteCount} / {PROJECT_MEMORY_HARD_CAP_BYTES} B
            </Text>
          </View>
          <View style={[styles.meterTrack, { backgroundColor: c.quiet }]}>
            <View
              style={[styles.meterFill, { width: `${meterPct}%`, backgroundColor: overCap ? c.danger : c.accent }]}
            />
          </View>
        </View>
      ) : null}

      <TextInput
        multiline
        editable={!readOnly}
        value={content}
        onChangeText={setContent}
        textAlignVertical="top"
        style={[styles.editor, { backgroundColor: c.surfaceL2, borderColor: c.fieldBorder, color: c.text }]}
      />

      {!readOnly ? (
        <Pressable
          disabled={saving || overCap}
          onPress={() => void handleSave()}
          style={[styles.saveBtn, { backgroundColor: c.ctaNeutral, opacity: saving || overCap ? 0.5 : 1 }]}
        >
          <Text style={[styles.ctaText, { color: c.onCtaNeutral }]}>
            {tMobile(language, saving ? 'mobile.projects.saving' : 'mobile.projects.save')}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { gap: 10 },
  proposalsBox: { borderRadius: 14, borderWidth: StyleSheet.hairlineWidth, padding: 12, gap: 8 },
  sectionLabel: { fontSize: 13, fontWeight: '600' },
  proposalCard: { borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 8, gap: 6 },
  proposalMeta: { fontSize: 11 },
  proposalText: { fontSize: 12 },
  proposalBody: { fontSize: 12.5, lineHeight: 18 },
  proposalActions: { flexDirection: 'row', justifyContent: 'flex-end', gap: 8 },
  fileChips: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  fileChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  fileChipText: { fontSize: 12, fontWeight: '500' },
  meterWrap: { gap: 4 },
  meterHead: { flexDirection: 'row', justifyContent: 'space-between' },
  meta: { fontSize: 11, fontVariant: ['tabular-nums'] },
  meterTrack: { height: 4, borderRadius: 2, overflow: 'hidden' },
  meterFill: { height: 4, borderRadius: 2 },
  editor: {
    minHeight: 170,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 10,
    fontSize: 13,
    lineHeight: 19,
  },
  saveBtn: { alignSelf: 'flex-end', paddingHorizontal: 16, paddingVertical: 9, borderRadius: 999 },
  ghostBtn: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  ghostText: { fontSize: 12, fontWeight: '500' },
  ctaBtn: { paddingHorizontal: 12, paddingVertical: 6, borderRadius: 999 },
  ctaText: { fontSize: 12, fontWeight: '600' },
});
