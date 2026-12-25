import type { ControlActionGroupSummary } from '@tidehand/i18n';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { MobileProjectedAppliedActionItem } from '../features/bots/appliedActionPresentation';
import type { MobileControlActionRecord } from '../features/bots/controlAndInsightsStore';
import { tMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { KeyboardAwareBottomSheet } from './KeyboardAwareBottomSheet';
import { Reicon } from './Reicon';

export interface AppliedActionNavigationInfo {
  label: string;
  onPress: () => void;
}

/**
 * Bottom sheet displaying full multi-line details and comfortable per-item
 * Undo / navigation actions for a turn's collapsed control-plane receipts.
 *
 * Kept permanently mounted by `AppliedActionList` to uphold `SafeModal`'s
 * keep-mounted invariant, and queues navigation actions until `onDismiss`
 * completes so iOS never presents two native modals concurrently.
 */
export function AppliedActionsSheet(props: {
  visible: boolean;
  onClose: () => void;
  onDismiss?: () => void;
  items: readonly MobileProjectedAppliedActionItem[];
  groupSummary: ControlActionGroupSummary;
  language: MobileLanguage;
  canUndo: boolean;
  canInspectMemory?: boolean;
  onInspectMemory?: (botId: string, memoryId: string) => void;
  pendingId: string | null;
  feedback?: { text: string; tone: 'info' | 'error' } | null;
  resolveNavigation: (action: MobileControlActionRecord) => AppliedActionNavigationInfo | null;
  onScheduleNavigate: (run: () => void) => void;
  onUndo: (action: MobileControlActionRecord) => Promise<void>;
}) {
  const { theme } = useMobileTheme();
  const insets = useSafeAreaInsets();

  return (
    <KeyboardAwareBottomSheet
      visible={props.visible}
      onClose={props.onClose}
      onDismiss={props.onDismiss}
      maxHeightRatio={0.74}
      maxWidth={560}
      testID="appliedActionsSheet"
    >
      <View style={styles.container}>
        <View style={styles.grabberWrap}>
          <View style={[styles.grabber, { backgroundColor: theme.colors.border }]} />
        </View>

        <View style={[styles.header, { borderBottomColor: theme.colors.border }]}>
          <View style={styles.headerText}>
            <Text style={[styles.title, { color: theme.colors.text }]}>
              {tMobile(props.language, 'controlActions.sheetTitle')}
            </Text>
            <Text style={[styles.subtitle, { color: theme.colors.muted }]} numberOfLines={2}>
              {props.groupSummary.title}
            </Text>
          </View>
          <Pressable
            onPress={props.onClose}
            accessibilityRole="button"
            accessibilityLabel={tMobile(props.language, 'common.action.close')}
            style={[styles.closeBtn, { backgroundColor: theme.colors.quiet }]}
            hitSlop={8}
          >
            <Reicon name="x" color={theme.colors.textSecondary} size={16} boxSize={20} />
          </Pressable>
        </View>

        {props.feedback ? (
          <View
            style={[
              styles.feedbackBar,
              {
                backgroundColor: props.feedback.tone === 'error' ? theme.colors.dangerBg : theme.colors.quiet,
                borderBottomColor: theme.colors.border,
              },
            ]}
          >
            <Text
              style={{
                color: props.feedback.tone === 'error' ? theme.colors.dangerFg : theme.colors.textSecondary,
                fontSize: 12.5,
                lineHeight: 18,
              }}
            >
              {props.feedback.text}
            </Text>
          </View>
        ) : null}

        <ScrollView
          style={styles.scroll}
          contentContainerStyle={[styles.scrollContent, { paddingBottom: Math.max(20, insets.bottom + 12) }]}
          showsVerticalScrollIndicator={false}
        >
          {props.items.map((item, index) => {
            const { action, icon, summaryText, undoState } = item;
            const blockedByNewer = undoState.status === 'blocked_by_newer';
            const nav = !action.undone ? props.resolveNavigation(action) : null;
            const busy = props.pendingId === action.id;
            const anyPending = props.pendingId !== null;
            const isMemorySave = action.kind === 'save_memory';
            const isMemoryUpdate = isMemorySave && action.summaryMeta?.op === 'updated';
            const memoryPreviousText =
              isMemoryUpdate && typeof action.summaryMeta?.previousText === 'string'
                ? action.summaryMeta.previousText.trim()
                : '';
            const undoLabel = isMemorySave
              ? isMemoryUpdate
                ? tMobile(props.language, 'mobile.bots.memoryRevertAutoUpdate')
                : tMobile(props.language, 'mobile.bots.memoryDismissAuto')
              : tMobile(props.language, 'mobile.bots.undo');
            const undoneLabel = isMemorySave
              ? isMemoryUpdate
                ? tMobile(props.language, 'mobile.bots.memoryReverted')
                : tMobile(props.language, 'mobile.bots.memoryDismissed')
              : tMobile(props.language, 'mobile.bots.undone');

            return (
              <View
                key={action.id}
                testID={`controlActionSheetItem.${action.id}`}
                style={[
                  styles.item,
                  index > 0 ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border } : null,
                ]}
              >
                <View style={styles.itemIconWrap}>
                  <Reicon
                    name={icon}
                    color={action.undone ? theme.colors.muted : theme.colors.textSecondary}
                    size={16}
                    boxSize={20}
                  />
                </View>

                <View style={styles.itemBody}>
                  <Text
                    style={[
                      styles.itemSummary,
                      {
                        color: action.undone ? theme.colors.muted : theme.colors.text,
                        textDecorationLine: action.undone ? 'line-through' : 'none',
                      },
                    ]}
                    numberOfLines={4}
                  >
                    {summaryText}
                  </Text>

                  {memoryPreviousText && !action.undone ? (
                    <Text style={[styles.blockedHint, { color: theme.colors.muted }]} numberOfLines={2}>
                      {tMobile(props.language, 'mobile.bots.memoryAutoUpdatedPrevious', { text: memoryPreviousText })}
                    </Text>
                  ) : null}

                  {blockedByNewer && props.canUndo && !action.undone ? (
                    <Text style={[styles.blockedHint, { color: theme.colors.muted }]}>
                      {tMobile(props.language, 'controlActions.undoBlockedByNewerDetail')}
                    </Text>
                  ) : null}

                  <View style={styles.itemActions}>
                    {nav ? (
                      <Pressable
                        onPress={() => props.onScheduleNavigate(nav.onPress)}
                        accessibilityRole="button"
                        style={[
                          styles.actionChip,
                          { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border },
                        ]}
                        hitSlop={4}
                      >
                        <Text style={[styles.actionChipText, { color: theme.colors.text }]}>{nav.label}</Text>
                      </Pressable>
                    ) : null}

                    {action.kind === 'save_memory' &&
                    !action.undone &&
                    props.canInspectMemory &&
                    props.onInspectMemory ? (
                      <Pressable
                        onPress={() =>
                          props.onScheduleNavigate(() => props.onInspectMemory!(action.botId, action.targetId))
                        }
                        accessibilityRole="button"
                        style={[
                          styles.actionChip,
                          { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border },
                        ]}
                        hitSlop={4}
                      >
                        <Text style={[styles.actionChipText, { color: theme.colors.text }]}>
                          {tMobile(props.language, 'mobile.bots.memoryViewEdit')}
                        </Text>
                      </Pressable>
                    ) : null}

                    {action.undone ? (
                      <Text style={[styles.undoneLabel, { color: theme.colors.muted }]}>{undoneLabel}</Text>
                    ) : props.canUndo ? (
                      <Pressable
                        disabled={anyPending || blockedByNewer}
                        onPress={() => void props.onUndo(action)}
                        accessibilityRole="button"
                        accessibilityState={{ disabled: anyPending || blockedByNewer }}
                        style={[
                          styles.actionChip,
                          {
                            backgroundColor: 'transparent',
                            borderColor: theme.colors.border,
                            opacity: busy || blockedByNewer ? 0.45 : 1,
                          },
                        ]}
                        hitSlop={4}
                      >
                        <Text style={[styles.actionChipText, { color: theme.colors.textSecondary }]}>{undoLabel}</Text>
                      </Pressable>
                    ) : null}
                  </View>
                </View>
              </View>
            );
          })}
        </ScrollView>
      </View>
    </KeyboardAwareBottomSheet>
  );
}

const styles = StyleSheet.create({
  container: {
    flexShrink: 1,
    minHeight: 160,
  },
  grabberWrap: {
    alignItems: 'center',
    paddingTop: 8,
    paddingBottom: 4,
  },
  grabber: {
    width: 36,
    height: 4,
    borderRadius: 999,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 12,
    paddingHorizontal: 20,
    paddingTop: 8,
    paddingBottom: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerText: {
    flex: 1,
    minWidth: 0,
    gap: 4,
  },
  title: {
    fontSize: 16,
    fontWeight: '600',
    lineHeight: 22,
  },
  subtitle: {
    fontSize: 12.5,
    lineHeight: 18,
    fontVariant: ['tabular-nums'],
  },
  closeBtn: {
    width: 28,
    height: 28,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  feedbackBar: {
    paddingHorizontal: 20,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  scroll: {
    flexShrink: 1,
  },
  scrollContent: {
    paddingHorizontal: 20,
  },
  item: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 12,
    paddingVertical: 12,
  },
  itemIconWrap: {
    paddingTop: 2,
    flexShrink: 0,
  },
  itemBody: {
    flex: 1,
    minWidth: 0,
    gap: 8,
  },
  itemSummary: {
    fontSize: 14,
    lineHeight: 20,
  },
  blockedHint: {
    fontSize: 12,
    lineHeight: 16,
  },
  itemActions: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 8,
  },
  actionChip: {
    minHeight: 32,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  actionChipText: {
    fontSize: 12.5,
    fontWeight: '500',
  },
  undoneLabel: {
    fontSize: 12,
    lineHeight: 20,
  },
});
