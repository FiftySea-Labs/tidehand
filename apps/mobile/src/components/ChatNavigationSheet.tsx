import React, { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import { FlatList, Pressable, StyleSheet, Text, View } from 'react-native';
import type { OutlineEntry, TurnNavEntry } from '@tidehand/composer-kit';
import type { MobileChatNavController } from '../features/bots/useMobileChatNavigation';
import { tMobile, type MobileLanguage } from '../i18n';
import { CENTERED_MODAL_MIN_WIDTH } from '../theme/adaptiveLayout';
import { useMobileTheme } from '../theme/ThemeProvider';
import { KeyboardAwareBottomSheet } from './KeyboardAwareBottomSheet';
import { Reicon } from './Reicon';
import { useReliableWindowDimensions } from './ResponsiveLayout';

function formatTurnTime(timestamp: number | undefined, language: MobileLanguage): string {
  if (!timestamp || !Number.isFinite(timestamp)) return '';
  try {
    return new Intl.DateTimeFormat(language || undefined, {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(timestamp));
  } catch {
    return '';
  }
}

/**
 * Dual-tab mobile conversation navigation sheet (Phone bottom sheet / iPad centered card):
 * - Tab 1: Current long reply H1-H4 outline + quick "Back to start of reply" jump.
 * - Tab 2: All loaded conversation turns (number, time, prompt, answer excerpt) + "Load earlier".
 *
 * Reuses `KeyboardAwareBottomSheet` (`SafeModal` + Escape key + tablet centered modal) so
 * zero native dependencies are added and full voice/keyboard accessibility is preserved.
 */
export const ChatNavigationSheet = React.memo(function ChatNavigationSheet(props: {
  controller: MobileChatNavController;
  language: MobileLanguage;
  hasMore?: boolean;
  loadingOlder?: boolean;
  onLoadOlder?: () => void;
}) {
  const { controller, language, hasMore = false, loadingOlder = false, onLoadOlder } = props;
  const { theme } = useMobileTheme();
  const { width } = useReliableWindowDimensions();
  const isCenteredCard = width >= CENTERED_MODAL_MIN_WIDTH;

  const sheetState = useSyncExternalStore(controller.subscribe, controller.getSheetState, controller.getSheetState);
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const turns = controller.getTurns();

  const outlineListRef = useRef<FlatList<OutlineEntry> | null>(null);
  const turnListRef = useRef<FlatList<TurnNavEntry> | null>(null);

  const hasOutline = snapshot.activeOutline.length >= 2;
  const hasTurns = turns.length >= 1;
  const showTabs = hasOutline && hasTurns;
  const activeTab = sheetState.tab === 'outline' && hasOutline ? 'outline' : hasTurns ? 'turns' : 'outline';

  // Auto-scroll active section or turn into view when opening the sheet.
  useEffect(() => {
    if (!sheetState.open) return;
    const timer = setTimeout(() => {
      if (activeTab === 'outline' && snapshot.activeSectionIndex >= 0 && hasOutline) {
        outlineListRef.current?.scrollToIndex({
          index: Math.min(snapshot.activeSectionIndex, snapshot.activeOutline.length - 1),
          viewPosition: 0.35,
          animated: false,
        });
      } else if (activeTab === 'turns' && snapshot.activeTurnIndex >= 0 && hasTurns) {
        turnListRef.current?.scrollToIndex({
          index: Math.min(snapshot.activeTurnIndex, turns.length - 1),
          viewPosition: 0.4,
          animated: false,
        });
      }
    }, 50);
    return () => clearTimeout(timer);
  }, [
    activeTab,
    hasOutline,
    hasTurns,
    sheetState.open,
    snapshot.activeOutline.length,
    snapshot.activeSectionIndex,
    snapshot.activeTurnIndex,
    turns.length,
  ]);

  const handleSelectSection = useCallback(
    (sectionIndex: number) => {
      controller.closeSheet();
      controller.jumpToSection(sectionIndex);
    },
    [controller],
  );

  const handleBackToStart = useCallback(() => {
    controller.closeSheet();
    controller.jumpToReplyStart();
  }, [controller]);

  const handleSelectTurn = useCallback(
    (turnIndex: number) => {
      controller.closeSheet();
      controller.jumpToTurn(turnIndex);
    },
    [controller],
  );

  const renderOutlineItem = useCallback(
    ({ item }: { item: OutlineEntry }) => {
      const isCurrent = item.index === snapshot.activeSectionIndex;
      const indent = item.depth * 14;
      return (
        <Pressable
          onPress={() => handleSelectSection(item.index)}
          accessibilityRole="button"
          accessibilityState={{ selected: isCurrent }}
          testID={`mobile.chatNavSheet.section.${item.index}`}
          style={({ pressed }) => [
            styles.outlineRow,
            {
              paddingLeft: 16 + indent,
              backgroundColor: pressed ? theme.colors.quiet : 'transparent',
            },
          ]}
        >
          <View style={styles.dotSlot}>
            {isCurrent ? <View style={[styles.activeDot, { backgroundColor: theme.colors.accent }]} /> : null}
          </View>
          <Text
            style={{
              flex: 1,
              color: isCurrent ? theme.colors.text : theme.colors.textSecondary,
              fontSize: item.depth === 0 ? theme.typography.base + 0.5 : theme.typography.base - 0.5,
              fontWeight: isCurrent ? '600' : item.depth === 0 ? '500' : '400',
              lineHeight: 20,
            }}
            numberOfLines={2}
          >
            {item.text}
          </Text>
        </Pressable>
      );
    },
    [
      handleSelectSection,
      snapshot.activeSectionIndex,
      theme.colors.accent,
      theme.colors.quiet,
      theme.colors.text,
      theme.colors.textSecondary,
      theme.typography.base,
    ],
  );

  const renderTurnItem = useCallback(
    ({ item, index }: { item: TurnNavEntry; index: number }) => {
      const isCurrent = index === snapshot.activeTurnIndex;
      const timeText = formatTurnTime(item.createdAt, language);
      const promptText =
        item.promptPreview ||
        (item.attachmentsOnly
          ? tMobile(language, 'common.turnNav.attachmentOnly', { count: item.attachmentsOnly })
          : `#${item.turnNumber}`);
      return (
        <Pressable
          onPress={() => handleSelectTurn(index)}
          accessibilityRole="button"
          accessibilityState={{ selected: isCurrent }}
          testID={`mobile.chatNavSheet.turn.${index}`}
          style={({ pressed }) => [
            styles.turnRow,
            {
              backgroundColor: pressed ? theme.colors.quiet : 'transparent',
              borderBottomColor: theme.colors.border,
            },
          ]}
        >
          <View style={styles.turnMetaRow}>
            <View style={styles.turnMetaLeft}>
              {isCurrent ? <View style={[styles.activeDot, { backgroundColor: theme.colors.accent }]} /> : null}
              <Text
                style={{
                  color: isCurrent ? theme.colors.accent : theme.colors.muted,
                  fontSize: 12,
                  fontWeight: '600',
                  fontVariant: ['tabular-nums'],
                }}
              >
                #{item.turnNumber}
              </Text>
              {item.senderLabel ? (
                <Text style={{ color: theme.colors.muted, fontSize: 12 }} numberOfLines={1}>
                  · {item.senderLabel}
                </Text>
              ) : null}
            </View>
            {timeText ? (
              <Text style={{ color: theme.colors.muted, fontSize: 11.5, fontVariant: ['tabular-nums'] }}>
                {timeText}
              </Text>
            ) : null}
          </View>
          <Text
            style={{
              color: theme.colors.text,
              fontSize: theme.typography.base,
              fontWeight: isCurrent ? '600' : '500',
              lineHeight: 20,
            }}
            numberOfLines={1}
          >
            {promptText}
          </Text>
          {item.answerExcerpt ? (
            <Text
              style={{
                color: theme.colors.textSecondary,
                fontSize: theme.typography.base - 1.5,
                lineHeight: 18,
              }}
              numberOfLines={2}
            >
              {item.answerExcerpt}
            </Text>
          ) : null}
        </Pressable>
      );
    },
    [
      handleSelectTurn,
      language,
      snapshot.activeTurnIndex,
      theme.colors.accent,
      theme.colors.border,
      theme.colors.muted,
      theme.colors.quiet,
      theme.colors.text,
      theme.colors.textSecondary,
      theme.typography.base,
    ],
  );

  return (
    <KeyboardAwareBottomSheet
      visible={sheetState.open}
      onClose={controller.closeSheet}
      maxHeightRatio={0.62}
      maxWidth={460}
      testID="mobile.chatNavSheet"
    >
      <View style={styles.container}>
        {!isCenteredCard ? (
          <View style={styles.grabberWrap}>
            <View style={[styles.grabber, { backgroundColor: theme.colors.border }]} />
          </View>
        ) : null}

        <View style={[styles.header, { borderBottomColor: theme.colors.border }]}>
          {showTabs ? (
            <View style={[styles.segmentBar, { backgroundColor: theme.colors.quiet }]}>
              <Pressable
                onPress={() => controller.setSheetTab('outline')}
                accessibilityRole="tab"
                accessibilityState={{ selected: activeTab === 'outline' }}
                testID="mobile.chatNavSheet.tabOutline"
                style={[
                  styles.segmentBtn,
                  activeTab === 'outline' ? { backgroundColor: theme.colors.raised } : undefined,
                ]}
              >
                <Text
                  style={{
                    color: activeTab === 'outline' ? theme.colors.text : theme.colors.textSecondary,
                    fontSize: 13,
                    fontWeight: activeTab === 'outline' ? '600' : '500',
                  }}
                  numberOfLines={1}
                >
                  {tMobile(language, 'common.reading.outline')} ({snapshot.activeOutline.length})
                </Text>
              </Pressable>
              <Pressable
                onPress={() => controller.setSheetTab('turns')}
                accessibilityRole="tab"
                accessibilityState={{ selected: activeTab === 'turns' }}
                testID="mobile.chatNavSheet.tabTurns"
                style={[
                  styles.segmentBtn,
                  activeTab === 'turns' ? { backgroundColor: theme.colors.raised } : undefined,
                ]}
              >
                <Text
                  style={{
                    color: activeTab === 'turns' ? theme.colors.text : theme.colors.textSecondary,
                    fontSize: 13,
                    fontWeight: activeTab === 'turns' ? '600' : '500',
                  }}
                  numberOfLines={1}
                >
                  {tMobile(language, 'common.turnNav.turnsTitle')} ({turns.length})
                </Text>
              </Pressable>
            </View>
          ) : (
            <Text style={[styles.singleTitle, { color: theme.colors.text }]} numberOfLines={1}>
              {activeTab === 'outline'
                ? `${tMobile(language, 'common.reading.outline')} (${snapshot.activeOutline.length})`
                : `${tMobile(language, 'common.turnNav.turnsTitle')} (${turns.length})`}
            </Text>
          )}

          <Pressable
            onPress={controller.closeSheet}
            hitSlop={10}
            accessibilityRole="button"
            accessibilityLabel={tMobile(language, 'common.action.dismiss')}
            style={[styles.closeBtn, { backgroundColor: theme.colors.quiet }]}
          >
            <Reicon name="x" color={theme.colors.textSecondary} size={15} boxSize={18} />
          </Pressable>
        </View>

        {activeTab === 'outline' ? (
          <FlatList
            ref={outlineListRef}
            data={snapshot.activeOutline as OutlineEntry[]}
            keyExtractor={(item) => `${item.index}-${item.blockIndex ?? 0}`}
            renderItem={renderOutlineItem}
            style={styles.list}
            contentContainerStyle={styles.listContent}
            onScrollToIndexFailed={() => {}}
            ListHeaderComponent={
              <Pressable
                onPress={handleBackToStart}
                accessibilityRole="button"
                testID="mobile.chatNavSheet.backToStart"
                style={({ pressed }) => [
                  styles.actionHeaderRow,
                  {
                    borderBottomColor: theme.colors.border,
                    backgroundColor: pressed ? theme.colors.quiet : 'transparent',
                  },
                ]}
              >
                <Reicon name="arrowUp" color={theme.colors.accent} size={15} boxSize={18} />
                <Text style={{ color: theme.colors.text, fontSize: theme.typography.base, fontWeight: '500' }}>
                  {tMobile(language, 'common.reading.backToStart')}
                </Text>
              </Pressable>
            }
          />
        ) : (
          <FlatList
            ref={turnListRef}
            data={turns as TurnNavEntry[]}
            keyExtractor={(item) => item.id}
            renderItem={renderTurnItem}
            style={styles.list}
            contentContainerStyle={styles.listContent}
            onScrollToIndexFailed={() => {}}
            ListHeaderComponent={
              hasMore && onLoadOlder ? (
                <Pressable
                  onPress={onLoadOlder}
                  disabled={loadingOlder}
                  accessibilityRole="button"
                  testID="mobile.chatNavSheet.loadEarlier"
                  style={({ pressed }) => [
                    styles.actionHeaderRow,
                    {
                      borderBottomColor: theme.colors.border,
                      backgroundColor: pressed ? theme.colors.quiet : 'transparent',
                    },
                  ]}
                >
                  <Reicon name="arrowUp" color={theme.colors.accent} size={15} boxSize={18} />
                  <Text style={{ color: theme.colors.accent, fontSize: theme.typography.base, fontWeight: '600' }}>
                    {loadingOlder ? '…' : tMobile(language, 'common.turnNav.loadEarlier')}
                  </Text>
                </Pressable>
              ) : null
            }
          />
        )}
      </View>
    </KeyboardAwareBottomSheet>
  );
});

const styles = StyleSheet.create({
  container: {
    flexShrink: 1,
  },
  grabberWrap: {
    alignItems: 'center',
    paddingTop: 8,
    paddingBottom: 2,
  },
  grabber: {
    width: 36,
    height: 4,
    borderRadius: 2,
    opacity: 0.8,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  segmentBar: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: 12,
    padding: 3,
    gap: 2,
  },
  segmentBtn: {
    flex: 1,
    minHeight: 34,
    paddingHorizontal: 10,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
  },
  singleTitle: {
    flex: 1,
    fontSize: 16,
    fontWeight: '600',
  },
  closeBtn: {
    width: 30,
    height: 30,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
  },
  list: {
    flexGrow: 0,
  },
  listContent: {
    paddingBottom: 16,
  },
  actionHeaderRow: {
    minHeight: 46,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  outlineRow: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingRight: 16,
    paddingVertical: 10,
  },
  dotSlot: {
    width: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  activeDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  turnRow: {
    minHeight: 56,
    paddingHorizontal: 16,
    paddingVertical: 10,
    gap: 4,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  turnMetaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  turnMetaLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flex: 1,
  },
});
