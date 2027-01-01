import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import type { MobileBotSummary } from '../../features/bots/botChatStore';
import { MobileProjectIdentityBadge } from '../../features/projects/MobileProjectPrimitives';
import type { MobileProjectSummary } from '../../features/projects/projectClient';
import {
  makeShareTargetKey,
  type IncomingSharePartitionResult,
  type IncomingShareTargetRef,
} from '../../features/share/sharePinnedTargetsStore';
import { tMobile, type MobileLanguage } from '../../i18n';
import type { MobileTheme } from '../../theme/tokens';
import { MobileBotAvatar } from '../EntityAvatar';
import { Reicon } from '../Reicon';

/**
 * Renders the searchable/filterable Projects and BOTs destination sections for
 * `/incoming-share` with real entity avatars, project identity badges, and quiet
 * trailing inline pin toggles.
 */
export const IncomingShareDestinationLists = React.memo(function IncomingShareDestinationLists(props: {
  partition: IncomingSharePartitionResult;
  hasWritableProjects: boolean;
  botsById: ReadonlyMap<string, MobileBotSummary>;
  language: MobileLanguage;
  theme: MobileTheme;
  formatDestinationLabel: (project: MobileProjectSummary) => string;
  onSelectProject: (projectId: string) => void;
  onSelectBot: (botId: string) => void;
  onTogglePin: (target: IncomingShareTargetRef, name: string) => void;
}) {
  const {
    partition,
    hasWritableProjects,
    botsById,
    language,
    theme,
    formatDestinationLabel,
    onSelectProject,
    onSelectBot,
    onTogglePin,
  } = props;

  const showProjectsSection = partition.projects.length > 0;
  const showBotsSection = partition.isSearching
    ? partition.bots.length > 0
    : partition.bots.length > 0 || (partition.pinnedItems.length === 0 && !hasWritableProjects);

  return (
    <>
      {showProjectsSection ? (
        <View style={styles.sectionWrap}>
          <Text style={[styles.sectionLabel, { color: theme.colors.muted }]}>
            {tMobile(language, 'mobile.projects.shareSectionProjects')}
          </Text>
          <View style={[styles.listCard, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}>
            {partition.projects.map((project, idx) => {
              const target: IncomingShareTargetRef = { kind: 'project', id: project.id };
              const pinned = partition.pinnedKeySet.has(makeShareTargetKey(target));
              return (
                <View
                  key={project.id}
                  style={[
                    styles.rowOuter,
                    idx > 0 && {
                      borderTopWidth: StyleSheet.hairlineWidth,
                      borderTopColor: theme.colors.border,
                    },
                  ]}
                >
                  <Pressable
                    onPress={() => onSelectProject(project.id)}
                    accessibilityRole="button"
                    testID={`incomingShare.project.${project.id}`}
                    style={({ pressed }) => [styles.rowMain, pressed && { backgroundColor: theme.colors.selected }]}
                  >
                    <MobileProjectIdentityBadge
                      theme={theme}
                      projectId={project.id}
                      icon={project.icon}
                      color={project.color}
                      templateId={project.templateId}
                      leadBot={botsById.get(project.leadBotId)}
                      size="md"
                    />
                    <View style={styles.rowTextWrap}>
                      <Text style={[styles.rowTitle, { color: theme.colors.text }]} numberOfLines={1}>
                        {project.name}
                      </Text>
                      <Text style={[styles.rowSub, { color: theme.colors.muted }]} numberOfLines={1}>
                        {formatDestinationLabel(project)}
                      </Text>
                    </View>
                  </Pressable>

                  <Pressable
                    onPress={() => onTogglePin(target, project.name)}
                    hitSlop={8}
                    accessibilityRole="button"
                    accessibilityLabel={
                      pinned
                        ? tMobile(language, 'mobile.workspace.shareUnpinAction')
                        : tMobile(language, 'mobile.workspace.sharePinAction')
                    }
                    testID={`incomingShare.pinToggle.project.${project.id}`}
                    style={({ pressed }) => [styles.rowPinBtn, pressed && { backgroundColor: theme.colors.quiet }]}
                  >
                    <Reicon
                      name="pin"
                      color={pinned ? theme.colors.accent : theme.colors.muted}
                      size={15}
                      boxSize={20}
                      filled={pinned}
                    />
                  </Pressable>

                  <Pressable
                    onPress={() => onSelectProject(project.id)}
                    accessibilityElementsHidden
                    importantForAccessibility="no-hide-descendants"
                    style={styles.rowChevronWrap}
                  >
                    <Reicon name="chevronRight" color={theme.colors.muted} size={14} boxSize={16} />
                  </Pressable>
                </View>
              );
            })}
          </View>
        </View>
      ) : null}

      {showBotsSection ? (
        <View style={styles.sectionWrap}>
          <Text style={[styles.sectionLabel, { color: theme.colors.muted }]}>
            {hasWritableProjects
              ? tMobile(language, 'mobile.projects.shareSectionBots')
              : tMobile(language, 'mobile.workspace.chooseDestinationBot')}
          </Text>

          <View style={[styles.listCard, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}>
            {partition.bots.length === 0 ? (
              <Text style={[styles.emptyRowText, { color: theme.colors.muted }]}>
                {tMobile(language, 'mobile.workspace.noWritableBotsAvailable')}
              </Text>
            ) : (
              partition.bots.map((bot, idx) => {
                const target: IncomingShareTargetRef = { kind: 'bot', id: bot.id };
                const pinned = partition.pinnedKeySet.has(makeShareTargetKey(target));
                const hasSubtitle = Boolean(bot.workspaceLabel && bot.workspaceLabel !== bot.id);
                return (
                  <View
                    key={bot.id}
                    style={[
                      styles.rowOuter,
                      idx > 0 && {
                        borderTopWidth: StyleSheet.hairlineWidth,
                        borderTopColor: theme.colors.border,
                      },
                    ]}
                  >
                    <Pressable
                      onPress={() => onSelectBot(bot.id)}
                      accessibilityRole="button"
                      testID={`incomingShare.bot.${bot.id}`}
                      style={({ pressed }) => [styles.rowMain, pressed && { backgroundColor: theme.colors.selected }]}
                    >
                      <MobileBotAvatar bot={bot} size={40} cutoutColor={theme.colors.surface} />
                      <View style={styles.rowTextWrap}>
                        <Text style={[styles.rowTitle, { color: theme.colors.text }]} numberOfLines={1}>
                          {bot.name}
                        </Text>
                        {hasSubtitle ? (
                          <Text style={[styles.rowSub, { color: theme.colors.muted }]} numberOfLines={1}>
                            {bot.workspaceLabel}
                          </Text>
                        ) : null}
                      </View>
                    </Pressable>

                    <Pressable
                      onPress={() => onTogglePin(target, bot.name)}
                      hitSlop={8}
                      accessibilityRole="button"
                      accessibilityLabel={
                        pinned
                          ? tMobile(language, 'mobile.workspace.shareUnpinAction')
                          : tMobile(language, 'mobile.workspace.sharePinAction')
                      }
                      testID={`incomingShare.pinToggle.bot.${bot.id}`}
                      style={({ pressed }) => [styles.rowPinBtn, pressed && { backgroundColor: theme.colors.quiet }]}
                    >
                      <Reicon
                        name="pin"
                        color={pinned ? theme.colors.accent : theme.colors.muted}
                        size={15}
                        boxSize={20}
                        filled={pinned}
                      />
                    </Pressable>

                    <Pressable
                      onPress={() => onSelectBot(bot.id)}
                      accessibilityElementsHidden
                      importantForAccessibility="no-hide-descendants"
                      style={styles.rowChevronWrap}
                    >
                      <Reicon name="chevronRight" color={theme.colors.muted} size={14} boxSize={16} />
                    </Pressable>
                  </View>
                );
              })
            )}
          </View>
        </View>
      ) : null}

      {partition.isSearching && partition.projects.length === 0 && partition.bots.length === 0 ? (
        <Text style={[styles.emptySearchText, { color: theme.colors.muted }]}>
          {tMobile(language, 'mobile.workspace.noMatchingResults')}
        </Text>
      ) : null}
    </>
  );
});

const styles = StyleSheet.create({
  sectionWrap: {
    gap: 8,
  },
  sectionLabel: {
    fontSize: 12.5,
    fontWeight: '600',
    paddingHorizontal: 2,
  },
  listCard: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 14,
    borderCurve: 'continuous',
    overflow: 'hidden',
  },
  rowOuter: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  rowMain: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingLeft: 14,
    paddingRight: 6,
    paddingVertical: 12,
  },
  rowTextWrap: {
    flex: 1,
    minWidth: 0,
  },
  rowTitle: {
    fontSize: 15,
    fontWeight: '600',
  },
  rowSub: {
    fontSize: 12,
    marginTop: 2,
  },
  rowPinBtn: {
    width: 32,
    height: 32,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 2,
  },
  rowChevronWrap: {
    paddingRight: 12,
    paddingLeft: 2,
    height: 40,
    justifyContent: 'center',
  },
  emptyRowText: {
    fontSize: 13.5,
    padding: 16,
  },
  emptySearchText: {
    fontSize: 13.5,
    textAlign: 'center',
    paddingVertical: 20,
  },
});
