import { useState } from 'react';
import { ActivityIndicator, Alert, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Reicon } from '../../components/Reicon';
import { SafeModal } from '../../components/SafeModal';
import { tMobile, type MobileLanguage } from '../../i18n';
import { MOBILE_OVERLAY_COLORS, type MobileTheme } from '../../theme/tokens';
import type { MobileProjectChangeDetail } from './projectClient';

export function MobileProjectDiffModal(props: {
  visible: boolean;
  theme: MobileTheme;
  language: MobileLanguage;
  loading: boolean;
  detail: MobileProjectChangeDetail | null;
  canMutate: boolean;
  onUndoTurn?: (changeSetId: string) => Promise<void>;
  onReapplyTurn?: (changeSetId: string) => Promise<void>;
  onRevertHunk?: (changeSetId: string, path: string, hunkIndex: number) => Promise<MobileProjectChangeDetail>;
  onReloadDetail?: (changeSetId: string) => Promise<MobileProjectChangeDetail>;
  onOpenFile?: (relPath: string) => void;
  onOpenConversation?: (botId: string, sessionId: string) => void;
  onClose: () => void;
}) {
  const { theme, language, detail } = props;
  const c = theme.colors;
  const [mutating, setMutating] = useState(false);
  const [localDetail, setLocalDetail] = useState<MobileProjectChangeDetail | null>(null);
  const [expandedHunks, setExpandedHunks] = useState<Record<string, boolean>>({});

  const activeDetail = localDetail && localDetail.id === detail?.id ? localDetail : detail;
  const monoStyle = { fontFamily: theme.typography.fontMono };
  const diffColor = (type: string) => (type === 'add' ? c.success : type === 'del' ? c.danger : c.textSecondary);

  const handleTurnAction = async (kind: 'undo' | 'reapply') => {
    if (!activeDetail) return;
    setMutating(true);
    try {
      if (kind === 'undo') await props.onUndoTurn?.(activeDetail.id);
      else await props.onReapplyTurn?.(activeDetail.id);
      if (props.onReloadDetail) setLocalDetail(await props.onReloadDetail(activeDetail.id));
    } catch (err) {
      Alert.alert(
        tMobile(language, 'mobile.projects.changeDiffTitle'),
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      setMutating(false);
    }
  };

  const handleRevertHunk = async (path: string, hunkIndex: number) => {
    if (!activeDetail || !props.onRevertHunk) return;
    setMutating(true);
    try {
      const updated = await props.onRevertHunk(activeDetail.id, path, hunkIndex);
      setLocalDetail(updated);
    } catch (err) {
      Alert.alert(
        tMobile(language, 'mobile.projects.changeDiffTitle'),
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      setMutating(false);
    }
  };

  const handleClose = () => {
    setLocalDetail(null);
    setExpandedHunks({});
    props.onClose();
  };

  return (
    <SafeModal visible={props.visible} transparent animationType="fade" onRequestClose={handleClose}>
      <View style={[styles.backdrop, { backgroundColor: MOBILE_OVERLAY_COLORS.scrimSheet }]}>
        <Pressable style={StyleSheet.absoluteFill} onPress={handleClose} />
        <View style={[styles.card, { backgroundColor: c.surfaceL3, borderColor: c.fieldBorder }]}>
          <View style={[styles.head, { borderBottomColor: c.border }]}>
            <Text style={[styles.title, { color: c.text }]}>
              {tMobile(language, 'mobile.projects.changeDiffTitle')}
            </Text>
            <View style={styles.actions}>
              {activeDetail?.botId && activeDetail?.sessionId && props.onOpenConversation ? (
                <Pressable
                  onPress={() => {
                    props.onOpenConversation?.(activeDetail.botId, activeDetail.sessionId);
                    handleClose();
                  }}
                  style={[styles.ghostBtn, { borderColor: c.border }]}
                >
                  <Text style={[styles.ghostText, { color: c.textSecondary }]}>
                    {tMobile(language, 'mobile.projects.jumpToConversation')}
                  </Text>
                </Pressable>
              ) : null}
              {activeDetail && props.canMutate && activeDetail.isReversible ? (
                <Pressable
                  disabled={mutating}
                  onPress={() => void handleTurnAction(activeDetail.workspaceState === 'applied' ? 'undo' : 'reapply')}
                  style={[styles.ctaBtn, { backgroundColor: c.ctaNeutral, opacity: mutating ? 0.55 : 1 }]}
                >
                  <Text style={[styles.ctaText, { color: c.onCtaNeutral }]}>
                    {tMobile(
                      language,
                      activeDetail.workspaceState === 'applied'
                        ? 'mobile.projects.undoChangeSet'
                        : 'mobile.projects.reapplyChangeSet',
                    )}
                  </Text>
                </Pressable>
              ) : null}
              <Pressable onPress={handleClose} hitSlop={8} style={styles.closeBtn}>
                <Reicon name="x" color={c.muted} size={16} boxSize={20} />
              </Pressable>
            </View>
          </View>

          {props.loading ? (
            <View style={styles.loadingWrap}>
              <ActivityIndicator color={c.accent} />
            </View>
          ) : (
            <ScrollView contentContainerStyle={styles.body}>
              {(activeDetail?.diffs ?? []).map((fileDiff) => (
                <View
                  key={fileDiff.path}
                  style={[styles.fileCard, { backgroundColor: c.surfaceL2, borderColor: c.border }]}
                >
                  <View style={styles.fileHead}>
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <Text style={[styles.filePath, { color: c.text }]} numberOfLines={1}>
                        {fileDiff.path}
                      </Text>
                      <Text style={[styles.meta, { color: c.muted }]}>
                        +{fileDiff.additions} / -{fileDiff.deletions}
                      </Text>
                    </View>
                    {props.onOpenFile ? (
                      <Pressable
                        onPress={() => {
                          props.onOpenFile?.(fileDiff.path);
                          handleClose();
                        }}
                        style={[styles.ghostBtn, { borderColor: c.border }]}
                      >
                        <Text style={[styles.ghostText, { color: c.textSecondary }]}>
                          {tMobile(language, 'mobile.projects.openProject')}
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>

                  {fileDiff.hunks.length > 0 ? (
                    fileDiff.hunks.map((hunk, hi) => {
                      const hunkKey = `${fileDiff.path}:${hi}`;
                      const isExpanded = Boolean(expandedHunks[hunkKey]);
                      const hasOverflow = hunk.lines.length > 60;
                      const visibleLines = isExpanded ? hunk.lines : hunk.lines.slice(0, 60);
                      return (
                        <View key={hunkKey} style={[styles.hunkBlock, { borderTopColor: c.border }]}>
                          <View style={styles.hunkHead}>
                            <Text style={[styles.codeLine, monoStyle, { color: c.muted, flex: 1 }]} numberOfLines={1}>
                              {hunk.header}
                            </Text>
                            {props.canMutate &&
                            activeDetail?.isReversible &&
                            activeDetail?.workspaceState === 'applied' &&
                            props.onRevertHunk ? (
                              <Pressable
                                disabled={mutating}
                                onPress={() => void handleRevertHunk(fileDiff.path, hi)}
                                style={[styles.hunkBtn, { borderColor: c.border, opacity: mutating ? 0.5 : 1 }]}
                                testID={`projectDiff.revertHunk.${hi}`}
                              >
                                <Text style={[styles.hunkBtnText, { color: c.textSecondary }]}>
                                  {tMobile(language, 'mobile.projects.revertHunk')}
                                </Text>
                              </Pressable>
                            ) : null}
                          </View>
                          {visibleLines.map((line, li) => (
                            <Text
                              key={`${hunkKey}-${li}`}
                              style={[styles.codeLine, monoStyle, { color: diffColor(line.type) }]}
                            >
                              {line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' '}
                              {line.text}
                            </Text>
                          ))}
                          {hasOverflow ? (
                            <Pressable
                              onPress={() => setExpandedHunks((prev) => ({ ...prev, [hunkKey]: !prev[hunkKey] }))}
                              style={{ paddingVertical: 6 }}
                            >
                              <Text style={[styles.expandLink, { color: c.accent }]}>
                                {isExpanded
                                  ? tMobile(language, 'mobile.projects.diffCollapseLines')
                                  : tMobile(language, 'mobile.projects.diffShowMoreLines', {
                                      count: hunk.lines.length - 60,
                                    })}
                              </Text>
                            </Pressable>
                          ) : null}
                        </View>
                      );
                    })
                  ) : (
                    <Text style={[styles.codeLine, monoStyle, { color: c.textSecondary }]}>{fileDiff.unifiedDiff}</Text>
                  )}
                </View>
              ))}
            </ScrollView>
          )}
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
    maxHeight: '86%',
    paddingBottom: 20,
  },
  head: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  title: { fontSize: 15, fontWeight: '600' },
  actions: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  closeBtn: { padding: 4 },
  ghostBtn: {
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  ghostText: { fontSize: 12, fontWeight: '500' },
  ctaBtn: { paddingHorizontal: 11, paddingVertical: 6, borderRadius: 999 },
  ctaText: { fontSize: 12, fontWeight: '600' },
  loadingWrap: { padding: 32, alignItems: 'center' },
  body: { padding: 14, gap: 10 },
  fileCard: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
    gap: 6,
  },
  fileHead: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  filePath: { fontSize: 13, fontWeight: '600' },
  meta: { fontSize: 11, fontVariant: ['tabular-nums'] },
  hunkBlock: { borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 6, marginTop: 4 },
  hunkHead: { flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 4 },
  hunkBtn: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  hunkBtnText: { fontSize: 11, fontWeight: '500' },
  codeLine: { fontSize: 11.5, lineHeight: 17 },
  expandLink: { fontSize: 12, fontWeight: '500' },
});
