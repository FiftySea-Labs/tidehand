import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import type { InboxBatchActionType } from '@tidehand/remote-protocol';
import { tMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import type { MobileInboxUndoKind } from '../features/inbox/useMobileInboxItemActions';

export interface MobileInboxUndoBannerState {
  message: string;
  undoToken?: string;
  undoKind?: MobileInboxUndoKind;
  hostId?: string;
  secondaryAction?: { label: string; onPress: () => void };
}

interface MobileInboxFloatingDockProps {
  bottomOffset: number;
  language: MobileLanguage;
  busy: boolean;
  undoBanner: MobileInboxUndoBannerState | null;
  selectMode: boolean;
  totalSelectedCount: number;
  selectedUnreadCount: number;
  selectedItemsCount: number;
  selectedMemoryCount: number;
  selectedRetryCount: number;
  selectedDismissCount: number;
  onPressSecondaryUndo: (action: () => void) => void;
  onPressUndo: (banner: MobileInboxUndoBannerState) => void;
  onBatchAction: (action: InboxBatchActionType) => void;
}

/**
 * Shared bottom floating dock for Mobile Inbox:
 * stacks the 5-second Undo toast cleanly above the contextual batch action bar
 * so mixed multi-select actions never cover the Undo control.
 */
export const MobileInboxFloatingDock = React.memo(function MobileInboxFloatingDock({
  bottomOffset,
  language,
  busy,
  undoBanner,
  selectMode,
  totalSelectedCount,
  selectedUnreadCount,
  selectedItemsCount,
  selectedMemoryCount,
  selectedRetryCount,
  selectedDismissCount,
  onPressSecondaryUndo,
  onPressUndo,
  onBatchAction,
}: MobileInboxFloatingDockProps) {
  const { theme } = useMobileTheme();
  const showBatch = selectMode && totalSelectedCount > 0;
  if (!undoBanner && !showBatch) return null;

  const tInbox = (key: string, params?: Record<string, string | number>) =>
    (tMobile as (l: MobileLanguage, k: string, p?: Record<string, string | number>) => string)(language, key, params);

  return (
    <View pointerEvents="box-none" style={[styles.floatingDock, { bottom: bottomOffset }]}>
      {undoBanner ? (
        <View
          style={[
            styles.floatingBar,
            {
              backgroundColor: theme.colors.surface,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <Text style={{ color: theme.colors.text, fontSize: 13, flex: 1 }}>{undoBanner.message}</Text>
          {undoBanner.secondaryAction ? (
            <Pressable
              disabled={busy}
              onPress={() => onPressSecondaryUndo(undoBanner.secondaryAction!.onPress)}
              style={[styles.chipBtn, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
            >
              <Text style={{ color: theme.colors.text, fontSize: 12.5, fontWeight: '600' }}>
                {undoBanner.secondaryAction.label}
              </Text>
            </Pressable>
          ) : null}
          {undoBanner.undoToken ? (
            <Pressable
              disabled={busy}
              onPress={() => onPressUndo(undoBanner)}
              style={[styles.chipBtn, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
            >
              <Text style={{ color: theme.colors.accent, fontSize: 12.5, fontWeight: '600' }}>
                {tInbox('inbox.action.undo')}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {showBatch ? (
        <View
          style={[
            styles.floatingBar,
            {
              backgroundColor: theme.colors.surface,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '600' }}>
            {tInbox('inbox.batch.selected', { count: totalSelectedCount })}
          </Text>
          <View style={styles.actionsWrap}>
            {selectedUnreadCount > 0 ? (
              <Pressable
                disabled={busy}
                onPress={() => onBatchAction('mark_read')}
                style={
                  selectedItemsCount === 0
                    ? [styles.batchPrimary, { backgroundColor: theme.colors.action }]
                    : [styles.chipBtn, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]
                }
              >
                <Text
                  style={{
                    color: selectedItemsCount === 0 ? theme.colors.onAction : theme.colors.text,
                    fontSize: 12.5,
                    fontWeight: '600',
                  }}
                >
                  {tInbox('inbox.batch.markRead', { count: selectedUnreadCount })}
                </Text>
              </Pressable>
            ) : null}
            {selectedMemoryCount > 0 ? (
              <>
                <Pressable
                  disabled={busy}
                  onPress={() => onBatchAction('apply_memory')}
                  style={[styles.batchPrimary, { backgroundColor: theme.colors.action }]}
                >
                  <Text style={{ color: theme.colors.onAction, fontSize: 12.5, fontWeight: '600' }}>
                    {tInbox('inbox.batch.applyMemory', { count: selectedMemoryCount })}
                  </Text>
                </Pressable>
                <Pressable
                  disabled={busy}
                  onPress={() => onBatchAction('reject_memory')}
                  style={[styles.chipBtn, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 12.5, fontWeight: '600' }}>
                    {tInbox('inbox.batch.rejectMemory', { count: selectedMemoryCount })}
                  </Text>
                </Pressable>
              </>
            ) : null}
            {selectedRetryCount > 0 ? (
              <Pressable
                disabled={busy}
                onPress={() => onBatchAction('retry_run')}
                style={[styles.batchPrimary, { backgroundColor: theme.colors.action }]}
              >
                <Text style={{ color: theme.colors.onAction, fontSize: 12.5, fontWeight: '600' }}>
                  {tInbox('inbox.batch.retryRuns', { count: Math.min(selectedRetryCount, 5) })}
                </Text>
              </Pressable>
            ) : null}
            {selectedDismissCount > 0 ? (
              <Pressable
                disabled={busy}
                onPress={() => onBatchAction('dismiss')}
                style={[styles.chipBtn, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
              >
                <Text style={{ color: theme.colors.text, fontSize: 12.5, fontWeight: '600' }}>
                  {tInbox('inbox.batch.dismiss', { count: selectedDismissCount })}
                </Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  floatingDock: {
    position: 'absolute',
    left: 16,
    right: 16,
    flexDirection: 'column',
    gap: 8,
  },
  floatingBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
  },
  actionsWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  chipBtn: {
    minHeight: 32,
    paddingHorizontal: 12,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  batchPrimary: {
    minHeight: 32,
    paddingHorizontal: 14,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
