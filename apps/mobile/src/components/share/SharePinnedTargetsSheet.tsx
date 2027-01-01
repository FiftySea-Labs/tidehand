import React, { useEffect, useMemo, useState } from 'react';
import { Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import type { MobileBotSummary } from '../../features/bots/botChatStore';
import { MobileProjectIdentityBadge } from '../../features/projects/MobileProjectPrimitives';
import type { MobileProjectSummary } from '../../features/projects/projectClient';
import {
  makeShareTargetKey,
  type IncomingSharePinnedItem,
  type IncomingShareTargetRef,
} from '../../features/share/sharePinnedTargetsStore';
import { tMobile, type MobileLanguage } from '../../i18n';
import type { MobileTheme } from '../../theme/tokens';
import { MobileBotAvatar } from '../EntityAvatar';
import { KeyboardAwareBottomSheet } from '../KeyboardAwareBottomSheet';
import { Reicon } from '../Reicon';

/**
 * Persistently mounted sheet for managing pinned share destinations per host:
 * reorder pinned targets (`up`/`down`), remove or clear pins, optionally import
 * already-pinned sidebar BOTs, and search/toggle any writable Project or BOT.
 */
export const SharePinnedTargetsSheet = React.memo(function SharePinnedTargetsSheet(props: {
  visible: boolean;
  language: MobileLanguage;
  theme: MobileTheme;
  pinnedItems: readonly IncomingSharePinnedItem[];
  pinnedKeySet: ReadonlySet<string>;
  projects: readonly MobileProjectSummary[];
  bots: readonly MobileBotSummary[];
  botsById: ReadonlyMap<string, MobileBotSummary>;
  importableSidebarBotCount: number;
  onTogglePin: (target: IncomingShareTargetRef, name: string) => void;
  onMovePin: (target: IncomingShareTargetRef, direction: 'up' | 'down') => void;
  onClearPins: () => void;
  onImportSidebarPins: () => void;
  onClose: () => void;
}) {
  const {
    visible,
    language,
    theme,
    pinnedItems,
    pinnedKeySet,
    projects,
    bots,
    botsById,
    importableSidebarBotCount,
    onTogglePin,
    onMovePin,
    onClearPins,
    onImportSidebarPins,
    onClose,
  } = props;

  const [query, setQuery] = useState('');

  useEffect(() => {
    if (!visible) setQuery('');
  }, [visible]);

  const q = query.trim().toLowerCase();
  const filteredProjects = useMemo(() => {
    if (!q) return projects;
    return projects.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.folderLabel.toLowerCase().includes(q) ||
        (p.inboxDir ?? '').toLowerCase().includes(q),
    );
  }, [projects, q]);

  const filteredBots = useMemo(() => {
    if (!q) return bots;
    return bots.filter((b) => b.name.toLowerCase().includes(q) || (b.workspaceLabel ?? '').toLowerCase().includes(q));
  }, [bots, q]);

  const tapHaptic = () => {
    if (Platform.OS === 'ios') {
      void Haptics.selectionAsync().catch(() => {
        // Ignore haptic failures on unsupported devices.
      });
    }
  };

  return (
    <KeyboardAwareBottomSheet
      visible={visible}
      onClose={onClose}
      maxHeightRatio={0.86}
      maxWidth={560}
      testID="incomingShare.pinsSheet"
    >
      <View style={styles.sheetBody}>
        <View style={styles.grabberWrap} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
          <View style={[styles.grabber, { backgroundColor: theme.colors.fieldBorder }]} />
        </View>
        <View style={[styles.header, { borderBottomColor: theme.colors.border }]}>
          <Text style={[styles.title, { color: theme.colors.text }]} numberOfLines={1}>
            {tMobile(language, 'mobile.workspace.shareManagePinsTitle')}
          </Text>
          <Pressable
            onPress={onClose}
            hitSlop={8}
            accessibilityRole="button"
            testID="incomingShare.pinsSheet.done"
            style={({ pressed }) => [styles.doneBtn, pressed && { opacity: 0.65 }]}
          >
            <Text style={[styles.doneLabel, { color: theme.colors.accent }]}>
              {tMobile(language, 'mobile.workspace.shareDone')}
            </Text>
          </Pressable>
        </View>

        <ScrollView
          style={styles.scrollView}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={styles.scrollContent}
          showsVerticalScrollIndicator={false}
        >
          <View style={styles.section}>
            <View style={styles.sectionHeaderRow}>
              <Text style={[styles.sectionLabel, { color: theme.colors.muted }]}>
                {tMobile(language, 'mobile.workspace.sharePinnedSection')}
                {pinnedItems.length > 0 ? ` · ${pinnedItems.length}` : ''}
              </Text>
              {pinnedItems.length > 0 ? (
                <Pressable
                  onPress={() => {
                    tapHaptic();
                    onClearPins();
                  }}
                  hitSlop={8}
                  accessibilityRole="button"
                  testID="incomingShare.pinsSheet.clear"
                >
                  <Text style={[styles.clearLabel, { color: theme.colors.muted }]}>
                    {tMobile(language, 'mobile.workspace.shareClearPins')}
                  </Text>
                </Pressable>
              ) : null}
            </View>

            {pinnedItems.length === 0 ? (
              <View style={[styles.emptyPinnedBox, { borderLeftColor: theme.colors.fieldBorder }]}>
                <Text style={[styles.emptyPinnedText, { color: theme.colors.muted }]}>
                  {tMobile(language, 'mobile.workspace.sharePinnedEmpty')}
                </Text>
                {importableSidebarBotCount > 0 ? (
                  <Pressable
                    onPress={() => {
                      tapHaptic();
                      onImportSidebarPins();
                    }}
                    accessibilityRole="button"
                    testID="incomingShare.pinsSheet.importSidebar"
                    style={({ pressed }) => [
                      styles.importBtn,
                      {
                        backgroundColor: pressed ? theme.colors.selected : theme.colors.surfaceL2,
                        borderColor: theme.colors.border,
                      },
                    ]}
                  >
                    <Reicon name="pin" color={theme.colors.accent} size={13} boxSize={16} filled />
                    <Text style={[styles.importBtnLabel, { color: theme.colors.text }]}>
                      {tMobile(language, 'mobile.workspace.shareImportSidebarPins', {
                        count: importableSidebarBotCount,
                      })}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            ) : (
              <View
                style={[styles.listBlock, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
              >
                {pinnedItems.map((item, idx) => {
                  const isFirst = idx === 0;
                  const isLast = idx === pinnedItems.length - 1;
                  const name = item.kind === 'project' ? item.project.name : item.bot.name;
                  const kindLabel =
                    item.kind === 'project'
                      ? tMobile(language, 'mobile.workspace.shareKindProject')
                      : tMobile(language, 'mobile.workspace.shareKindBot');
                  const target: IncomingShareTargetRef = { kind: item.kind, id: item.id };
                  return (
                    <View
                      key={makeShareTargetKey(target)}
                      style={[
                        styles.row,
                        idx > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border },
                      ]}
                      testID={`incomingShare.pinsSheet.pinned.${item.kind}.${item.id}`}
                    >
                      {item.kind === 'project' ? (
                        <MobileProjectIdentityBadge
                          theme={theme}
                          projectId={item.project.id}
                          icon={item.project.icon}
                          color={item.project.color}
                          templateId={item.project.templateId}
                          size="sm"
                        />
                      ) : (
                        <MobileBotAvatar bot={item.bot} size={28} cutoutColor={theme.colors.surface} />
                      )}

                      <View style={styles.rowTextWrap}>
                        <Text style={[styles.rowTitle, { color: theme.colors.text }]} numberOfLines={1}>
                          {name}
                        </Text>
                        <Text style={[styles.rowSub, { color: theme.colors.muted }]} numberOfLines={1}>
                          {kindLabel}
                        </Text>
                      </View>

                      <View style={styles.orderControls}>
                        <Pressable
                          disabled={isFirst}
                          onPress={() => {
                            tapHaptic();
                            onMovePin(target, 'up');
                          }}
                          hitSlop={6}
                          accessibilityRole="button"
                          accessibilityLabel={tMobile(language, 'mobile.workspace.shareMoveUp')}
                          testID={`incomingShare.pinsSheet.up.${item.kind}.${item.id}`}
                          style={({ pressed }) => [styles.orderBtn, { opacity: isFirst ? 0.25 : pressed ? 0.6 : 1 }]}
                        >
                          <Reicon name="chevronUp" color={theme.colors.textSecondary} size={15} boxSize={20} />
                        </Pressable>

                        <Pressable
                          disabled={isLast}
                          onPress={() => {
                            tapHaptic();
                            onMovePin(target, 'down');
                          }}
                          hitSlop={6}
                          accessibilityRole="button"
                          accessibilityLabel={tMobile(language, 'mobile.workspace.shareMoveDown')}
                          testID={`incomingShare.pinsSheet.down.${item.kind}.${item.id}`}
                          style={({ pressed }) => [styles.orderBtn, { opacity: isLast ? 0.25 : pressed ? 0.6 : 1 }]}
                        >
                          <Reicon name="chevronDown" color={theme.colors.textSecondary} size={15} boxSize={20} />
                        </Pressable>

                        <Pressable
                          onPress={() => {
                            tapHaptic();
                            onTogglePin(target, name);
                          }}
                          hitSlop={6}
                          accessibilityRole="button"
                          accessibilityLabel={tMobile(language, 'mobile.workspace.shareUnpinAction')}
                          testID={`incomingShare.pinsSheet.remove.${item.kind}.${item.id}`}
                          style={({ pressed }) => [styles.orderBtn, pressed && { opacity: 0.6 }]}
                        >
                          <Reicon name="x" color={theme.colors.muted} size={14} boxSize={20} />
                        </Pressable>
                      </View>
                    </View>
                  );
                })}
              </View>
            )}
          </View>

          <View style={styles.section}>
            <Text style={[styles.sectionLabel, { color: theme.colors.muted }]}>
              {tMobile(language, 'mobile.workspace.shareAllDestinations')}
            </Text>

            <View
              style={[
                styles.searchWrap,
                {
                  backgroundColor: theme.colors.surfaceL2,
                  borderColor: theme.colors.fieldBorder,
                },
              ]}
            >
              <Reicon name="search" color={theme.colors.muted} size={14} boxSize={18} />
              <TextInput
                value={query}
                onChangeText={setQuery}
                placeholder={
                  projects.length > 0
                    ? tMobile(language, 'mobile.projects.shareSearchPlaceholder')
                    : tMobile(language, 'mobile.workspace.searchBot')
                }
                placeholderTextColor={theme.colors.muted}
                style={[styles.searchInput, { color: theme.colors.text }]}
              />
              {query.length > 0 ? (
                <Pressable onPress={() => setQuery('')} hitSlop={8} accessibilityRole="button">
                  <Reicon name="x" color={theme.colors.muted} size={13} boxSize={16} />
                </Pressable>
              ) : null}
            </View>

            {filteredProjects.length > 0 ? (
              <View style={styles.subSection}>
                <Text style={[styles.subLabel, { color: theme.colors.muted }]}>
                  {tMobile(language, 'mobile.projects.shareSectionProjects')}
                </Text>
                <View
                  style={[
                    styles.listBlock,
                    { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
                  ]}
                >
                  {filteredProjects.map((project, idx) => {
                    const target: IncomingShareTargetRef = { kind: 'project', id: project.id };
                    const pinned = pinnedKeySet.has(makeShareTargetKey(target));
                    const leadBot = botsById.get(project.leadBotId);
                    return (
                      <Pressable
                        key={project.id}
                        onPress={() => {
                          tapHaptic();
                          onTogglePin(target, project.name);
                        }}
                        accessibilityRole="button"
                        accessibilityState={{ selected: pinned }}
                        testID={`incomingShare.pinsSheet.toggle.project.${project.id}`}
                        style={({ pressed }) => [
                          styles.row,
                          idx > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border },
                          pressed && { backgroundColor: theme.colors.selected },
                        ]}
                      >
                        <MobileProjectIdentityBadge
                          theme={theme}
                          projectId={project.id}
                          icon={project.icon}
                          color={project.color}
                          templateId={project.templateId}
                          leadBot={leadBot}
                          size="sm"
                        />
                        <View style={styles.rowTextWrap}>
                          <Text style={[styles.rowTitle, { color: theme.colors.text }]} numberOfLines={1}>
                            {project.name}
                          </Text>
                        </View>
                        <Reicon
                          name="pin"
                          color={pinned ? theme.colors.accent : theme.colors.muted}
                          size={15}
                          boxSize={22}
                          filled={pinned}
                        />
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            ) : null}

            {filteredBots.length > 0 ? (
              <View style={styles.subSection}>
                <Text style={[styles.subLabel, { color: theme.colors.muted }]}>
                  {tMobile(language, 'mobile.projects.shareSectionBots')}
                </Text>
                <View
                  style={[
                    styles.listBlock,
                    { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
                  ]}
                >
                  {filteredBots.map((bot, idx) => {
                    const target: IncomingShareTargetRef = { kind: 'bot', id: bot.id };
                    const pinned = pinnedKeySet.has(makeShareTargetKey(target));
                    return (
                      <Pressable
                        key={bot.id}
                        onPress={() => {
                          tapHaptic();
                          onTogglePin(target, bot.name);
                        }}
                        accessibilityRole="button"
                        accessibilityState={{ selected: pinned }}
                        testID={`incomingShare.pinsSheet.toggle.bot.${bot.id}`}
                        style={({ pressed }) => [
                          styles.row,
                          idx > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border },
                          pressed && { backgroundColor: theme.colors.selected },
                        ]}
                      >
                        <MobileBotAvatar bot={bot} size={28} cutoutColor={theme.colors.surface} />
                        <View style={styles.rowTextWrap}>
                          <Text style={[styles.rowTitle, { color: theme.colors.text }]} numberOfLines={1}>
                            {bot.name}
                          </Text>
                        </View>
                        <Reicon
                          name="pin"
                          color={pinned ? theme.colors.accent : theme.colors.muted}
                          size={15}
                          boxSize={22}
                          filled={pinned}
                        />
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            ) : null}

            {filteredProjects.length === 0 && filteredBots.length === 0 ? (
              <Text style={[styles.emptySearchText, { color: theme.colors.muted }]}>
                {tMobile(language, 'mobile.workspace.noMatchingResults')}
              </Text>
            ) : null}
          </View>
        </ScrollView>
      </View>
    </KeyboardAwareBottomSheet>
  );
});

const styles = StyleSheet.create({
  sheetBody: {
    flexShrink: 1,
    maxHeight: '100%',
  },
  grabberWrap: {
    alignItems: 'center',
    paddingTop: 8,
    paddingBottom: 2,
  },
  grabber: {
    width: 36,
    height: 4,
    borderRadius: 999,
  },
  scrollView: {
    flexShrink: 1,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 18,
    paddingTop: 6,
    paddingBottom: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  title: {
    fontSize: 16,
    fontWeight: '600',
    flex: 1,
  },
  doneBtn: {
    paddingHorizontal: 6,
    paddingVertical: 4,
  },
  doneLabel: {
    fontSize: 15,
    fontWeight: '600',
  },
  scrollContent: {
    paddingHorizontal: 18,
    paddingTop: 14,
    paddingBottom: 24,
    gap: 20,
  },
  section: {
    gap: 10,
  },
  subSection: {
    gap: 6,
  },
  sectionHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  sectionLabel: {
    fontSize: 12.5,
    fontWeight: '600',
  },
  subLabel: {
    fontSize: 12,
    fontWeight: '500',
    paddingLeft: 2,
  },
  clearLabel: {
    fontSize: 12.5,
    fontWeight: '500',
  },
  emptyPinnedBox: {
    borderLeftWidth: 1.5,
    paddingLeft: 12,
    paddingVertical: 4,
    gap: 10,
  },
  emptyPinnedText: {
    fontSize: 13,
  },
  importBtn: {
    alignSelf: 'flex-start',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  importBtnLabel: {
    fontSize: 13,
    fontWeight: '500',
  },
  listBlock: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 14,
    borderCurve: 'continuous',
    overflow: 'hidden',
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 11,
  },
  rowTextWrap: {
    flex: 1,
    minWidth: 0,
    gap: 1,
  },
  rowTitle: {
    fontSize: 14.5,
    fontWeight: '500',
  },
  rowSub: {
    fontSize: 11.5,
  },
  orderControls: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
  },
  orderBtn: {
    width: 28,
    height: 28,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  searchWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 999,
    paddingHorizontal: 12,
    height: 38,
  },
  searchInput: {
    flex: 1,
    fontSize: 14,
    paddingVertical: 0,
  },
  emptySearchText: {
    fontSize: 13.5,
    paddingVertical: 12,
    textAlign: 'center',
  },
});
