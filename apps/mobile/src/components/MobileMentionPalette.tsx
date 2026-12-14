import { AvatarReference } from './avatar/AvatarReference';
import React from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import {
  getFileVisualKind,
  type MentionCandidate,
  type MentionFilterCategory,
  type RankedMentionCandidate,
  type SlashCommandId,
  type SlashCommandSpec,
  type SlashSkillItem,
} from '@tidehand/composer-kit';
import { tMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { MOBILE_OVERLAY_COLORS, type MobileTheme } from '../theme/tokens';
import { Reicon, type ReiconName } from './Reicon';
import { fileVisualMobileColor, mentionKindToMobileIcon } from './WebBrandIcon';

function slashDescKey(id: SlashCommandId) {
  if (id === 'new') return 'common.composer.slash.new' as const;
  if (id === 'compact') return 'common.composer.slash.compact' as const;
  if (id === 'model') return 'common.composer.slash.model' as const;
  if (id === 'plan') return 'common.composer.slash.plan' as const;
  if (id === 'export') return 'common.composer.slash.export' as const;
  if (id === 'side') return 'common.composer.slash.side' as const;
  if (id === 'to-flow') return 'common.composer.slash.toFlow' as const;
  return 'common.composer.slash.help' as const;
}

function kindBadgeKey(kind: MentionCandidate['kind']) {
  if (kind === 'bot') return 'common.composer.mention.kindBot' as const;
  if (kind === 'all') return 'common.composer.mention.kindAll' as const;
  if (kind === 'file') return 'common.composer.mention.kindFile' as const;
  if (kind === 'dir') return 'common.composer.mention.kindDir' as const;
  if (kind === 'attachment') return 'common.composer.mention.kindAttachment' as const;
  if (kind === 'skill') return 'common.composer.mention.kindSkill' as const;
  if (kind === 'flow') return 'common.composer.mention.kindFlow' as const;
  return 'common.composer.mention.kindSession' as const;
}

function kindIcon(item: MentionCandidate): ReiconName {
  const fileVisual =
    item.kind === 'file' || item.kind === 'attachment'
      ? getFileVisualKind({ name: item.relPath ?? item.label, mimeType: item.mimeType })
      : undefined;
  return mentionKindToMobileIcon(item.kind, fileVisual);
}

function kindColors(kind: MentionCandidate['kind'], theme: MobileTheme): { bg: string; fg: string } {
  if (kind === 'bot' || kind === 'all') {
    return { bg: theme.colors.accentWash, fg: theme.colors.accent };
  }
  if (kind === 'skill') {
    return { bg: theme.avatarTones.violet.bg, fg: theme.avatarTones.violet.fg };
  }
  if (kind === 'flow') {
    return { bg: theme.avatarTones.amber.bg, fg: theme.avatarTones.amber.fg };
  }
  if (kind === 'session') {
    return { bg: theme.avatarTones.teal.bg, fg: theme.avatarTones.teal.fg };
  }
  return { bg: theme.colors.quiet, fg: theme.colors.textSecondary };
}

function HighlightedLabel({
  label,
  ranges,
  textColor,
  accentColor,
}: {
  label: string;
  ranges: ReadonlyArray<readonly [number, number]>;
  textColor: string;
  accentColor: string;
}) {
  if (!ranges.length) {
    return (
      <Text style={[styles.itemTitle, { color: textColor }]} numberOfLines={1}>
        {label}
      </Text>
    );
  }
  const parts: Array<{ text: string; hit: boolean }> = [];
  let cursor = 0;
  for (const [start, end] of ranges) {
    const s = Math.max(cursor, Math.min(start, label.length));
    const e = Math.max(s, Math.min(end, label.length));
    if (s > cursor) parts.push({ text: label.slice(cursor, s), hit: false });
    if (e > s) parts.push({ text: label.slice(s, e), hit: true });
    cursor = e;
  }
  if (cursor < label.length) parts.push({ text: label.slice(cursor), hit: false });

  return (
    <Text style={[styles.itemTitle, { color: textColor }]} numberOfLines={1}>
      {parts.map((part, idx) =>
        part.hit ? (
          <Text key={idx} style={{ color: accentColor, fontWeight: '700' }}>
            {part.text}
          </Text>
        ) : (
          <React.Fragment key={idx}>{part.text}</React.Fragment>
        ),
      )}
    </Text>
  );
}

/**
 * Floating minimalist palette rendered above the mobile composer inside `KeyboardStickyView`.
 * Mirrors Desktop's `UnifiedMentionPalette` with horizontal category pills, directory drill-down,
 * 48px touch rows, haptic feedback, and `keyboardShouldPersistTaps="always"`.
 */
export const MobileMentionPalette = React.memo(function MobileMentionPalette(props: {
  mode: 'mention' | 'slash';
  isGroupChat?: boolean;
  hasWorkspace?: boolean;
  language: MobileLanguage;
  category: MentionFilterCategory;
  onCategoryChange: (cat: MentionFilterCategory) => void;
  drillDir?: string;
  onStepBackDir: () => void;
  onDrillDir: (relPath: string) => void;
  mentionItems: readonly RankedMentionCandidate[];
  slashItems: readonly SlashCommandSpec[];
  slashSkills?: readonly SlashSkillItem[];
  loading?: boolean;
  onSelectMention: (item: MentionCandidate) => void;
  onSelectSlash: (cmd: SlashCommandSpec) => void;
  onSelectSlashSkill?: (skill: SlashSkillItem) => void;
  onSwitchMode?: (mode: 'mention' | 'slash') => void;
  onDismiss: () => void;
}) {
  const { theme } = useMobileTheme();
  const { language } = props;

  const categories: Array<{ id: MentionFilterCategory; label: string }> = [
    { id: 'all', label: tMobile(language, 'common.composer.mention.tabAll') },
    ...(props.isGroupChat
      ? [{ id: 'members' as const, label: tMobile(language, 'common.composer.mention.tabMembers') }]
      : []),
    ...(props.hasWorkspace
      ? [{ id: 'files' as const, label: tMobile(language, 'common.composer.mention.tabFiles') }]
      : []),
    ...(!props.isGroupChat
      ? [{ id: 'bots' as const, label: tMobile(language, 'common.composer.mention.tabBots') }]
      : []),
    { id: 'skills', label: tMobile(language, 'common.composer.mention.tabSkills') },
    { id: 'flows_sessions', label: tMobile(language, 'common.composer.mention.tabFlowsSessions') },
  ];

  const formatSubtitle = (item: MentionCandidate): string | undefined => {
    if (item.kind === 'all') {
      const count = Number(item.subtitle || 0);
      return count > 0 ? tMobile(language, 'common.composer.mention.allSubtitle', { count }) : undefined;
    }
    if (item.kind === 'file' || item.kind === 'dir') {
      return item.relPath ?? item.subtitle;
    }
    return item.subtitle;
  };

  return (
    <View
      style={[
        styles.container,
        {
          backgroundColor: theme.colors.raised,
          borderColor: theme.colors.border,
        },
      ]}
    >
      {props.mode === 'mention' ? (
        <View
          style={[styles.tabsBar, { borderBottomColor: theme.colors.border, backgroundColor: theme.colors.surface }]}
        >
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            keyboardShouldPersistTaps="always"
            style={styles.tabsScroll}
            contentContainerStyle={styles.tabsRow}
          >
            {categories.map((tab) => {
              const active = props.category === tab.id;
              return (
                <Pressable
                  key={tab.id}
                  onPress={() => {
                    void Haptics.selectionAsync().catch(() => {});
                    props.onCategoryChange(tab.id);
                  }}
                  style={[
                    styles.tabPill,
                    {
                      backgroundColor: active ? theme.colors.text : 'transparent',
                    },
                  ]}
                >
                  <Text
                    style={{
                      fontSize: 12,
                      fontWeight: active ? '600' : '500',
                      color: active ? theme.colors.surface : theme.colors.muted,
                    }}
                  >
                    {tab.label}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>
          {props.onSwitchMode ? (
            <Pressable
              onPress={() => {
                void Haptics.selectionAsync().catch(() => {});
                props.onSwitchMode?.('slash');
              }}
              hitSlop={6}
              style={[styles.modeSwitchChip, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
            >
              <Text style={{ fontSize: 11.5, fontWeight: '600', color: theme.colors.textSecondary }}>
                {tMobile(language, 'common.composer.trigger.switchSlash')}
              </Text>
            </Pressable>
          ) : null}
          <Pressable onPress={props.onDismiss} hitSlop={8} style={styles.dismissBtn}>
            <Reicon name="x" color={theme.colors.muted} size={15} boxSize={20} />
          </Pressable>
        </View>
      ) : (
        <View
          style={[styles.tabsBar, { borderBottomColor: theme.colors.border, backgroundColor: theme.colors.surface }]}
        >
          <Text style={[styles.slashHeadTitle, { color: theme.colors.textSecondary }]} numberOfLines={1}>
            {tMobile(language, 'common.composer.slash.title')}
          </Text>
          {props.onSwitchMode ? (
            <Pressable
              onPress={() => {
                void Haptics.selectionAsync().catch(() => {});
                props.onSwitchMode?.('mention');
              }}
              hitSlop={6}
              style={[styles.modeSwitchChip, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
            >
              <Text style={{ fontSize: 11.5, fontWeight: '600', color: theme.colors.textSecondary }}>
                {tMobile(language, 'common.composer.trigger.switchMention')}
              </Text>
            </Pressable>
          ) : null}
          <Pressable onPress={props.onDismiss} hitSlop={8} style={styles.dismissBtn}>
            <Reicon name="x" color={theme.colors.muted} size={15} boxSize={20} />
          </Pressable>
        </View>
      )}

      {props.mode === 'mention' && props.drillDir ? (
        <View
          style={[styles.dirCrumb, { borderBottomColor: theme.colors.border, backgroundColor: theme.colors.quiet }]}
        >
          <Pressable
            onPress={() => {
              void Haptics.selectionAsync().catch(() => {});
              props.onStepBackDir();
            }}
            style={[styles.dirBackBtn, { backgroundColor: theme.colors.raised, borderColor: theme.colors.border }]}
          >
            <Reicon name="back" color={theme.colors.text} size={13} boxSize={16} />
            <Text style={{ color: theme.colors.text, fontSize: 11.5, fontWeight: '600' }}>
              {tMobile(language, 'common.composer.mention.backDir')}
            </Text>
          </Pressable>
          <Text style={[styles.dirPath, { color: theme.colors.textSecondary }]} numberOfLines={1}>
            {props.drillDir}/
          </Text>
        </View>
      ) : null}

      <ScrollView
        style={styles.listScroll}
        contentContainerStyle={styles.listContent}
        keyboardShouldPersistTaps="always"
        nestedScrollEnabled
      >
        {props.mode === 'slash' ? (
          props.slashItems.length > 0 || (props.slashSkills && props.slashSkills.length > 0) ? (
            <>
              {props.slashItems.map((cmd) => (
                <Pressable
                  key={cmd.id}
                  onPress={() => {
                    void Haptics.selectionAsync().catch(() => {});
                    props.onSelectSlash(cmd);
                  }}
                  style={({ pressed }) => [
                    styles.row,
                    pressed ? { backgroundColor: theme.colors.selected } : undefined,
                  ]}
                >
                  <View style={[styles.leadBox, { backgroundColor: theme.colors.quiet }]}>
                    <Text style={{ color: theme.colors.accent, fontSize: 14, fontWeight: '700' }}>/</Text>
                  </View>
                  <View style={styles.rowCopy}>
                    <Text style={[styles.itemTitle, { color: theme.colors.text }]} numberOfLines={1}>
                      /{cmd.id}
                    </Text>
                    <Text style={[styles.itemSub, { color: theme.colors.muted }]} numberOfLines={1}>
                      {tMobile(language, slashDescKey(cmd.id))}
                    </Text>
                  </View>
                </Pressable>
              ))}
              {props.slashSkills && props.slashSkills.length > 0 ? (
                <>
                  {props.slashItems.length > 0 ? (
                    <View style={[styles.sectionDivider, { borderTopColor: theme.colors.border }]}>
                      <Text style={{ color: theme.colors.muted, fontSize: 11, fontWeight: '600' }}>
                        {tMobile(language, 'common.composer.mention.tabSkills')}
                      </Text>
                    </View>
                  ) : null}
                  {props.slashSkills.map((skill) => {
                    const tone = kindColors('skill', theme);
                    return (
                      <Pressable
                        key={`skill:${skill.id}`}
                        onPress={() => {
                          void Haptics.selectionAsync().catch(() => {});
                          props.onSelectSlashSkill?.(skill);
                        }}
                        style={({ pressed }) => [
                          styles.row,
                          pressed ? { backgroundColor: theme.colors.selected } : undefined,
                        ]}
                      >
                        <View style={[styles.leadBox, { backgroundColor: tone.bg }]}>
                          <Reicon name="sparkles" color={tone.fg} size={15} boxSize={20} />
                        </View>
                        <View style={styles.rowCopy}>
                          <Text style={[styles.itemTitle, { color: theme.colors.text }]} numberOfLines={1}>
                            /{skill.slug}
                          </Text>
                          {skill.description ? (
                            <Text style={[styles.itemSub, { color: theme.colors.muted }]} numberOfLines={1}>
                              {skill.description}
                            </Text>
                          ) : null}
                        </View>
                        <View style={[styles.kindBadge, { backgroundColor: tone.bg }]}>
                          <Text style={{ color: tone.fg, fontSize: 10.5, fontWeight: '600' }}>
                            {skill.origin === 'workspace'
                              ? tMobile(language, 'mobile.bots.workspaceSkillBadge')
                              : tMobile(language, 'common.composer.mention.kindSkill')}
                          </Text>
                        </View>
                      </Pressable>
                    );
                  })}
                </>
              ) : null}
            </>
          ) : (
            <View style={styles.emptyBox}>
              <Text style={{ color: theme.colors.muted, fontSize: 12.5 }}>
                {tMobile(language, 'common.composer.mention.empty')}
              </Text>
            </View>
          )
        ) : props.mentionItems.length > 0 ? (
          props.mentionItems.map((ranked) => {
            const { item, matchRanges } = ranked;
            const tone = kindColors(item.kind, theme);
            const subtitle = formatSubtitle(item);
            const fileVisual =
              item.kind === 'file' || item.kind === 'attachment'
                ? getFileVisualKind({ name: item.relPath ?? item.label, mimeType: item.mimeType })
                : undefined;
            const iconTint = fileVisual ? fileVisualMobileColor(fileVisual, theme) : tone.fg;
            return (
              <Pressable
                key={`${item.kind}:${item.id}`}
                onPress={() => {
                  void Haptics.selectionAsync().catch(() => {});
                  props.onSelectMention(item);
                }}
                style={({ pressed }) => [styles.row, pressed ? { backgroundColor: theme.colors.selected } : undefined]}
              >
                {item.kind === 'bot' || item.kind === 'flow' ? (
                  <AvatarReference kind={item.kind} id={item.id} size={28} />
                ) : (
                  <View style={[styles.leadBox, { backgroundColor: tone.bg }]}>
                    <Reicon name={kindIcon(item)} color={iconTint} size={15} boxSize={20} />
                  </View>
                )}
                <View style={styles.rowCopy}>
                  <HighlightedLabel
                    label={item.kind === 'all' ? '@all' : item.label}
                    ranges={item.kind === 'all' ? [] : matchRanges}
                    textColor={theme.colors.text}
                    accentColor={theme.colors.accent}
                  />
                  {subtitle ? (
                    <Text style={[styles.itemSub, { color: theme.colors.muted }]} numberOfLines={1}>
                      {subtitle}
                    </Text>
                  ) : null}
                </View>
                <View style={styles.rowTail}>
                  <View style={[styles.kindBadge, { backgroundColor: tone.bg }]}>
                    <Text style={{ color: tone.fg, fontSize: 10.5, fontWeight: '600' }}>
                      {tMobile(language, kindBadgeKey(item.kind))}
                    </Text>
                  </View>
                  {item.kind === 'dir' ? (
                    <Pressable
                      onPress={(e) => {
                        e.stopPropagation();
                        void Haptics.selectionAsync().catch(() => {});
                        props.onDrillDir(item.relPath ?? item.id);
                      }}
                      hitSlop={8}
                      style={[styles.drillBtn, { backgroundColor: theme.colors.quiet }]}
                    >
                      <Reicon name="chevronRight" color={theme.colors.textSecondary} size={14} boxSize={20} />
                    </Pressable>
                  ) : null}
                </View>
              </Pressable>
            );
          })
        ) : (
          <View style={styles.emptyBox}>
            <Text style={{ color: theme.colors.muted, fontSize: 12.5 }}>
              {props.loading
                ? tMobile(language, 'common.composer.mention.searching')
                : tMobile(language, 'common.composer.mention.empty')}
            </Text>
          </View>
        )}
      </ScrollView>
    </View>
  );
});

const styles = StyleSheet.create({
  container: {
    marginHorizontal: 12,
    marginBottom: 8,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
    shadowColor: MOBILE_OVERLAY_COLORS.shadow,
    shadowOpacity: 0.08,
    shadowRadius: 14,
    shadowOffset: { width: 0, height: 4 },
    elevation: 4,
  },
  tabsBar: {
    flexDirection: 'row',
    alignItems: 'center',
    borderBottomWidth: StyleSheet.hairlineWidth,
    paddingVertical: 6,
    paddingLeft: 8,
    paddingRight: 8,
    gap: 8,
  },
  tabsScroll: {
    flex: 1,
    minWidth: 0,
  },
  tabsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingRight: 16,
  },
  tabPill: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
  },
  dismissBtn: {
    flexShrink: 0,
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  slashHeadTitle: {
    flex: 1,
    fontSize: 12.5,
    fontWeight: '600',
    paddingLeft: 4,
  },
  modeSwitchChip: {
    flexShrink: 0,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  dirCrumb: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  dirBackBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  dirPath: {
    flex: 1,
    fontSize: 12,
  },
  listScroll: {
    maxHeight: 244,
  },
  listContent: {
    padding: 6,
    gap: 2,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 48,
    paddingHorizontal: 8,
    paddingVertical: 6,
    borderRadius: 10,
    gap: 10,
  },
  leadBox: {
    width: 30,
    height: 30,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
  },
  rowCopy: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  itemTitle: {
    fontSize: 14,
    fontWeight: '600',
  },
  itemSub: {
    fontSize: 12,
  },
  rowTail: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  kindBadge: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 999,
  },
  drillBtn: {
    width: 28,
    height: 28,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  emptyBox: {
    paddingVertical: 18,
    paddingHorizontal: 12,
    alignItems: 'center',
  },
  sectionDivider: {
    borderTopWidth: StyleSheet.hairlineWidth,
    marginTop: 4,
    paddingTop: 6,
    paddingHorizontal: 10,
    paddingBottom: 2,
  },
});
