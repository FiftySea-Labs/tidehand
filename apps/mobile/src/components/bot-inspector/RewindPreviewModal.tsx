import { useEffect, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Switch, Text, View } from 'react-native';
import {
  resolveDefaultRewindRestoreFiles,
  type MobileRewindPreview,
} from '../../features/bots/controlAndInsightsStore';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { KeyboardAwareBottomSheet } from '../KeyboardAwareBottomSheet';
import { Reicon } from '../Reicon';
import { useRetainedModalValue } from '../SafeModal';
import { botInspectorStyles as styles } from './botInspectorStyles';

const INITIAL_FILE_LIMIT = 12;

function statusBadgeCode(status: 'added' | 'modified' | 'deleted'): string {
  if (status === 'added') return 'A';
  if (status === 'deleted') return 'D';
  return 'M';
}

/**
 * Confirmation sheet for `conversations.rewindPreview` -> `conversations.rewindCommit`.
 * Provides a workspace file-revert switch (defaulting OFF whenever conflicts exist),
 * F17 memory/candidate invalidation warnings, full file overflow expansion, and
 * inline commit error recovery without dismissing the preview context.
 */
export function RewindPreviewModal(props: {
  preview: MobileRewindPreview | null;
  language: MobileLanguage;
  committing: boolean;
  commitError?: string | null;
  onClearCommitError?: () => void;
  onConfirm: (options: { restoreFiles: boolean }) => Promise<void>;
  onClose: () => void;
  onDismiss?: () => void;
}) {
  const { theme } = useMobileTheme();
  const [preview, clearRetainedPreview] = useRetainedModalValue(props.preview);
  const [restoreFiles, setRestoreFiles] = useState<boolean>(() => resolveDefaultRewindRestoreFiles(props.preview));
  const [showAllFiles, setShowAllFiles] = useState(false);

  const previewTargetKey = props.preview
    ? `${props.preview.sessionId}:${props.preview.targetMessageId}:${props.preview.filesToRevert.length}:${props.preview.hasConflicts ? 1 : 0}`
    : '';

  useEffect(() => {
    setRestoreFiles(resolveDefaultRewindRestoreFiles(props.preview));
    setShowAllFiles(false);
  }, [previewTargetKey, props.preview]);

  const hasFiles = Boolean(preview && preview.filesToRevert.length > 0);
  const effectiveRestoreFiles = hasFiles && restoreFiles;
  const conflictOverwriteArmed = Boolean(preview?.hasConflicts && effectiveRestoreFiles);
  const affectedMemories = preview?.affectedMemoryIds?.length ?? 0;
  const affectedCandidates = preview?.affectedCandidateIds?.length ?? 0;
  const hasMemoryImpact = affectedMemories > 0 || affectedCandidates > 0;

  const visibleFiles = preview
    ? showAllFiles
      ? preview.filesToRevert
      : preview.filesToRevert.slice(0, INITIAL_FILE_LIMIT)
    : [];
  const hiddenFileCount = preview ? Math.max(0, preview.filesToRevert.length - visibleFiles.length) : 0;

  const confirmLabel = props.committing
    ? '…'
    : conflictOverwriteArmed
      ? tMobile(props.language, 'mobile.bots.rewindConfirmOverwrite')
      : effectiveRestoreFiles
        ? tMobile(props.language, 'mobile.bots.rewindConfirmChatAndFiles')
        : tMobile(props.language, 'mobile.bots.rewindConfirmChatOnly');

  return (
    <KeyboardAwareBottomSheet
      visible={Boolean(props.preview)}
      onClose={props.onClose}
      onDismiss={() => {
        clearRetainedPreview();
        props.onDismiss?.();
      }}
      maxHeightRatio={0.82}
    >
      <View style={[styles.sheetHead, { borderBottomColor: theme.colors.border }]}>
        <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '700', flex: 1 }}>
          {tMobile(props.language, 'mobile.bots.confirmConversationRewind')}
        </Text>
        <Pressable onPress={props.onClose} hitSlop={8}>
          <Reicon name="x" color={theme.colors.muted} size={17} />
        </Pressable>
      </View>

      {preview ? (
        <ScrollView style={{ flexShrink: 1 }} contentContainerStyle={{ padding: 18, gap: 14 }} nestedScrollEnabled>
          {/* Target user turn anchor excerpt */}
          {preview.targetMessageText?.trim() ? (
            <View
              style={{
                borderLeftWidth: 2,
                borderLeftColor: theme.colors.border,
                paddingLeft: 10,
                paddingVertical: 2,
              }}
            >
              <Text style={{ color: theme.colors.textSecondary, fontSize: 13, lineHeight: 18 }} numberOfLines={2}>
                {preview.targetMessageText.trim()}
              </Text>
            </View>
          ) : null}

          <Text style={{ color: theme.colors.text, fontSize: 14, lineHeight: 20, fontVariant: ['tabular-nums'] }}>
            {tMobile(props.language, 'mobile.bots.thisWillRemoveLaterMessages', {
              removedMessageCount: preview.removedMessageCount,
              removedUserTurns: preview.removedUserTurns,
            })}
          </Text>

          {preview.crossEngineRewind?.crossed ? (
            <View
              style={{
                borderLeftWidth: 2,
                borderLeftColor: theme.colors.border,
                paddingLeft: 10,
                paddingVertical: 2,
              }}
            >
              <Text style={{ color: theme.colors.muted, fontSize: 12.5, lineHeight: 18 }}>
                {tMobile(props.language, 'mobile.bots.rewindCrossEngineNote')}
              </Text>
            </View>
          ) : null}

          {/* Workspace file-revert switch & file preview */}
          {hasFiles ? (
            <View
              style={{
                borderRadius: 14,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surfaceL2,
                padding: 12,
                gap: 10,
              }}
            >
              <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                  <Text style={{ color: theme.colors.text, fontSize: 13.5, fontWeight: '600' }}>
                    {tMobile(props.language, 'mobile.bots.rewindRestoreFilesToggle')}
                  </Text>
                  <Text style={{ color: theme.colors.muted, fontSize: 12, lineHeight: 16 }}>
                    {preview.hasConflicts && !effectiveRestoreFiles
                      ? tMobile(props.language, 'mobile.bots.rewindConflictDefaultOffHint')
                      : tMobile(props.language, 'mobile.bots.rewindRestoreFilesHint', {
                          count: preview.filesToRevert.length,
                        })}
                  </Text>
                </View>
                <Switch
                  testID="rewind.restoreFilesSwitch"
                  value={restoreFiles}
                  disabled={props.committing}
                  onValueChange={(next) => {
                    setRestoreFiles(next);
                    props.onClearCommitError?.();
                  }}
                  trackColor={{ false: theme.colors.border, true: theme.colors.accent }}
                />
              </View>

              {effectiveRestoreFiles ? (
                <View
                  style={{
                    gap: 6,
                    borderTopWidth: StyleSheet.hairlineWidth,
                    borderTopColor: theme.colors.border,
                    paddingTop: 10,
                  }}
                >
                  {visibleFiles.map((f) => {
                    const badgeTone =
                      f.status === 'added'
                        ? theme.colors.successFg
                        : f.status === 'deleted'
                          ? theme.colors.dangerFg
                          : theme.colors.warningFg;
                    return (
                      <View key={f.path} style={{ gap: 2 }}>
                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                          <Text
                            style={{
                              color: badgeTone,
                              fontSize: 11,
                              fontWeight: '700',
                              fontFamily: theme.typography.fontMono,
                              width: 14,
                              textAlign: 'center',
                            }}
                          >
                            {statusBadgeCode(f.status)}
                          </Text>
                          <Text
                            style={{
                              flex: 1,
                              color: f.conflict ? theme.colors.dangerFg : theme.colors.textSecondary,
                              fontSize: 12.5,
                              fontFamily: theme.typography.fontMono,
                            }}
                            numberOfLines={1}
                          >
                            {f.path}
                          </Text>
                          {f.conflict ? (
                            <Reicon name="alertCircle" color={theme.colors.dangerFg} size={13} boxSize={16} />
                          ) : null}
                        </View>
                        {f.conflict && f.conflictReason ? (
                          <Text style={{ color: theme.colors.dangerFg, fontSize: 11.5, paddingLeft: 20 }}>
                            {f.conflictReason}
                          </Text>
                        ) : null}
                      </View>
                    );
                  })}

                  {hiddenFileCount > 0 ? (
                    <Pressable onPress={() => setShowAllFiles(true)} hitSlop={6}>
                      <Text style={{ color: theme.colors.accent, fontSize: 12.5, fontWeight: '600', paddingTop: 2 }}>
                        {tMobile(props.language, 'mobile.bots.rewindMoreFiles', { count: hiddenFileCount })}
                      </Text>
                    </Pressable>
                  ) : preview.filesToRevert.length > INITIAL_FILE_LIMIT ? (
                    <Pressable onPress={() => setShowAllFiles(false)} hitSlop={6}>
                      <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '500', paddingTop: 2 }}>
                        {tMobile(props.language, 'mobile.bots.rewindCollapseFiles')}
                      </Text>
                    </Pressable>
                  ) : null}
                </View>
              ) : null}
            </View>
          ) : (
            <Text style={{ color: theme.colors.muted, fontSize: 12.5, lineHeight: 18 }}>
              {tMobile(props.language, 'mobile.bots.rewindNoFileChanges')}
            </Text>
          )}

          {/* Escalated conflict overwrite warning (shown only when armed) */}
          {conflictOverwriteArmed ? (
            <View
              testID="rewind.conflictOverwriteWarn"
              style={{
                borderRadius: 14,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: theme.colors.border,
                borderLeftWidth: 2,
                borderLeftColor: theme.colors.danger,
                backgroundColor: theme.colors.surfaceL2,
                padding: 12,
                flexDirection: 'row',
                alignItems: 'flex-start',
                gap: 8,
              }}
            >
              <Reicon name="alertCircle" color={theme.colors.dangerFg} size={16} boxSize={18} />
              <Text style={{ color: theme.colors.dangerFg, fontSize: 12.5, lineHeight: 18, flex: 1 }}>
                {tMobile(props.language, 'mobile.bots.rewindConflictOverwriteWarn')}
              </Text>
            </View>
          ) : null}

          {/* F17 Memory & Candidate invalidation warning */}
          {hasMemoryImpact ? (
            <View
              testID="rewind.memoryImpactWarn"
              style={{
                borderRadius: 14,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: theme.colors.border,
                borderLeftWidth: 2,
                borderLeftColor: theme.colors.warning,
                backgroundColor: theme.colors.surfaceL2,
                padding: 12,
              }}
            >
              <Text style={{ color: theme.colors.textSecondary, fontSize: 12.5, lineHeight: 18 }}>
                {tMobile(props.language, 'mobile.bots.rewindMemoryImpact', {
                  memories: affectedMemories,
                  candidates: affectedCandidates,
                })}
              </Text>
            </View>
          ) : null}

          {/* Inline commit error so user can toggle restoreFiles OFF and retry in place */}
          {props.commitError ? (
            <View
              testID="rewind.commitError"
              style={{
                borderRadius: 12,
                backgroundColor: theme.colors.dangerBg,
                padding: 10,
              }}
            >
              <Text style={{ color: theme.colors.dangerFg, fontSize: 12.5, lineHeight: 18 }}>{props.commitError}</Text>
            </View>
          ) : null}

          <View style={{ flexDirection: 'row', gap: 10 }}>
            <Pressable
              onPress={props.onClose}
              style={[
                styles.secondaryBtn,
                { flex: 1, backgroundColor: theme.colors.quiet, borderColor: theme.colors.border },
              ]}
            >
              <Text style={{ color: theme.colors.text, fontSize: 14, fontWeight: '600' }}>
                {tMobile(props.language, 'common.action.cancel')}
              </Text>
            </Pressable>
            <Pressable
              testID="rewind.confirmBtn"
              disabled={props.committing}
              onPress={() => void props.onConfirm({ restoreFiles: effectiveRestoreFiles })}
              style={[
                styles.secondaryBtn,
                {
                  flex: 1,
                  backgroundColor: conflictOverwriteArmed ? theme.colors.danger : theme.colors.ctaNeutral,
                  borderColor: conflictOverwriteArmed ? theme.colors.danger : theme.colors.ctaNeutral,
                  opacity: props.committing ? 0.6 : 1,
                },
              ]}
            >
              <Text
                style={{
                  color: conflictOverwriteArmed ? theme.colors.onAction : theme.colors.onCtaNeutral,
                  fontSize: 14,
                  fontWeight: '600',
                }}
              >
                {confirmLabel}
              </Text>
            </Pressable>
          </View>
        </ScrollView>
      ) : null}
    </KeyboardAwareBottomSheet>
  );
}
