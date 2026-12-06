import { Pressable, ScrollView, Text, View } from 'react-native';
import type { MobileRewindPreview } from '../../features/bots/controlAndInsightsStore';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { KeyboardAwareBottomSheet } from '../KeyboardAwareBottomSheet';
import { Reicon } from '../Reicon';
import { useRetainedModalValue } from '../SafeModal';
import { botInspectorStyles as styles } from './botInspectorStyles';

/**
 * Confirmation sheet for `conversations.rewindPreview` -> `conversations.rewindCommit`.
 */
export function RewindPreviewModal(props: {
  preview: MobileRewindPreview | null;
  language: MobileLanguage;
  committing: boolean;
  onConfirm: () => Promise<void>;
  onClose: () => void;
  onDismiss?: () => void;
}) {
  const { theme } = useMobileTheme();
  const [preview, clearRetainedPreview] = useRetainedModalValue(props.preview);

  return (
    <KeyboardAwareBottomSheet
      visible={Boolean(props.preview)}
      onClose={props.onClose}
      onDismiss={() => {
        clearRetainedPreview();
        props.onDismiss?.();
      }}
      maxHeightRatio={0.78}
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
          <Text style={{ color: theme.colors.text, fontSize: 14, lineHeight: 20 }}>
            {tMobile(props.language, 'mobile.bots.thisWillRemoveLaterMessages', {
              removedMessageCount: preview.removedMessageCount,
              removedUserTurns: preview.removedUserTurns,
            })}
          </Text>

          {preview.filesToRevert.length > 0 ? (
            <View style={{ gap: 6 }}>
              <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                {tMobile(props.language, 'mobile.bots.filesToRevert', { count: preview.filesToRevert.length })}
              </Text>
              {preview.filesToRevert.slice(0, 12).map((f) => (
                <Text
                  key={f.path}
                  style={{
                    color: f.conflict ? theme.colors.dangerFg : theme.colors.textSecondary,
                    fontSize: 12.5,
                    fontFamily: theme.typography.fontMono,
                  }}
                >
                  [{f.status}] {f.path}
                  {f.conflict ? ' (!)' : ''}
                </Text>
              ))}
            </View>
          ) : null}

          {preview.hasConflicts ? (
            <View style={[styles.noticeBar, { backgroundColor: theme.colors.dangerBg, borderRadius: 12 }]}>
              <Text style={{ color: theme.colors.dangerFg, fontSize: 12.5, lineHeight: 18 }}>
                {tMobile(props.language, 'mobile.bots.someWorkspaceFilesWereModified')}
              </Text>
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
              disabled={props.committing}
              onPress={() => void props.onConfirm()}
              style={[
                styles.secondaryBtn,
                { flex: 1, backgroundColor: theme.colors.danger, borderColor: theme.colors.danger },
              ]}
            >
              <Text style={{ color: theme.colors.onAction, fontSize: 14, fontWeight: '600' }}>
                {props.committing ? '…' : tMobile(props.language, 'mobile.bots.confirmRewind')}
              </Text>
            </Pressable>
          </View>
        </ScrollView>
      ) : null}
    </KeyboardAwareBottomSheet>
  );
}
