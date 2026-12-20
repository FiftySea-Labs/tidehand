import type { AvatarToneId, EntityAvatarConfig } from '@tidehand/avatar-kit';
import * as Haptics from 'expo-haptics';
import { useEffect, useState } from 'react';
import { type LayoutChangeEvent, Pressable, StyleSheet, Text, View } from 'react-native';
import Animated, { useAnimatedStyle, useSharedValue, withSpring, withTiming } from 'react-native-reanimated';
import { MobileBotAvatar } from '../../components/EntityAvatar';
import { Reicon, type ReiconName } from '../../components/Reicon';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMotionConfig } from '../../theme/motion';
import type { MobileTheme } from '../../theme/tokens';
import type { MobileProjectDetail, MobileProjectQuickAction, MobileProjectSummary } from './projectClient';

const TONE_IDS: readonly AvatarToneId[] = ['coral', 'cobalt', 'sage', 'amber', 'violet', 'teal', 'rose', 'ink'];

const ICON_MAP: Record<string, ReiconName> = {
  folder: 'folder',
  chart: 'activity',
  compass: 'globe',
  sparkles: 'sparkles',
  layers: 'layers',
  library: 'library',
  feather: 'edit',
  globe: 'globe',
  cpu: 'laptop',
  database: 'database',
  home: 'star',
  inbox: 'inbox',
};

function hashSeed(seed: string): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

const LEGACY_MOBILE_TONES: Record<string, AvatarToneId> = {
  stone: 'ink',
  indigo: 'cobalt',
  plum: 'violet',
  slate: 'cobalt',
};

export function resolveMobileProjectTone(color: string | undefined, seed: string): AvatarToneId {
  if (color && (TONE_IDS as readonly string[]).includes(color)) return color as AvatarToneId;
  if (color && LEGACY_MOBILE_TONES[color]) return LEGACY_MOBILE_TONES[color];
  return TONE_IDS[hashSeed(seed) % TONE_IDS.length] ?? 'coral';
}

export function resolveMobileProjectIcon(icon: string | undefined, templateId?: string): ReiconName {
  if (icon && ICON_MAP[icon]) return ICON_MAP[icon];
  if (templateId === 'investing-v1') return 'activity';
  return 'folder';
}

export function MobileProjectIdentityBadge(props: {
  theme: MobileTheme;
  projectId: string;
  icon?: string;
  color?: string;
  templateId?: string;
  leadBot?: { id: string; name?: string; avatarColor?: string; avatar?: EntityAvatarConfig };
  size?: 'sm' | 'md' | 'lg';
  pending?: boolean;
}) {
  const tone = resolveMobileProjectTone(props.color, props.projectId);
  const palette = props.theme.avatarTones[tone] ?? props.theme.avatarTones.coral;
  const iconName = resolveMobileProjectIcon(props.icon, props.templateId);
  const size = props.size ?? 'md';
  const dim = size === 'sm' ? 26 : size === 'lg' ? 48 : 38;
  const radius = size === 'sm' ? 8 : size === 'lg' ? 14 : 11;
  const iconPx = size === 'sm' ? 13 : size === 'lg' ? 22 : 17;

  return (
    <View
      style={[
        styles.badge,
        {
          width: dim,
          height: dim,
          borderRadius: radius,
          backgroundColor: palette.bg,
          borderColor: props.theme.colors.border,
        },
      ]}
    >
      <Reicon name={iconName} color={palette.fg} size={iconPx} boxSize={iconPx + 4} />
      {props.leadBot && size !== 'sm' ? (
        <View
          style={[
            styles.leadCutout,
            {
              backgroundColor: props.theme.colors.surface,
              borderColor: props.theme.colors.surface,
            },
          ]}
        >
          <MobileBotAvatar bot={props.leadBot} size={size === 'lg' ? 18 : 15} />
        </View>
      ) : null}
      {props.pending ? (
        <View
          style={[
            styles.pendingDot,
            { backgroundColor: props.theme.colors.warning, borderColor: props.theme.colors.surface },
          ]}
        />
      ) : null}
    </View>
  );
}

/**
 * Expressive Reanimated spring-gliding segmented control tailored for Project Studio.
 */
export function MobileSlidingSegmentedControl<T extends string>(props: {
  theme: MobileTheme;
  options: readonly { value: T; label: string; dot?: boolean }[];
  value: T;
  onChange: (value: T) => void;
}) {
  const { reduceMotion } = useMotionConfig();
  const [trackWidth, setTrackWidth] = useState(0);
  const activeIdx = Math.max(
    0,
    props.options.findIndex((o) => o.value === props.value),
  );
  const translateX = useSharedValue(0);
  const count = Math.max(1, props.options.length);
  const innerWidth = Math.max(0, trackWidth - 6 - 2 * StyleSheet.hairlineWidth);
  const segWidth = innerWidth > 0 ? innerWidth / count : 0;

  useEffect(() => {
    if (segWidth <= 0) return;
    const target = activeIdx * segWidth;
    if (reduceMotion) {
      translateX.value = withTiming(target, { duration: 0 });
    } else {
      translateX.value = withSpring(target, { damping: 20, stiffness: 280, mass: 0.72 });
    }
  }, [activeIdx, reduceMotion, segWidth, translateX]);

  const indicatorStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: translateX.value }],
  }));

  const onLayout = (e: LayoutChangeEvent) => {
    const w = e.nativeEvent.layout.width;
    if (w > 0 && Math.abs(w - trackWidth) > 1) {
      setTrackWidth(w);
      const nextInner = Math.max(0, w - 6 - 2 * StyleSheet.hairlineWidth);
      translateX.value = activeIdx * (nextInner / count);
    }
  };

  const pillBg = props.theme.scheme === 'dark' ? props.theme.colors.raised : props.theme.colors.surface;

  return (
    <View
      onLayout={onLayout}
      style={[styles.segTrack, { backgroundColor: props.theme.colors.quiet, borderColor: props.theme.colors.border }]}
    >
      {segWidth > 0 ? (
        <Animated.View
          pointerEvents="none"
          style={[
            styles.segIndicator,
            {
              width: segWidth,
              backgroundColor: pillBg,
              borderColor: props.theme.colors.border,
            },
            indicatorStyle,
          ]}
        />
      ) : null}
      {props.options.map((opt) => {
        const active = opt.value === props.value;
        return (
          <Pressable
            key={opt.value}
            onPress={() => {
              if (!active) {
                void Haptics.selectionAsync().catch(() => {});
                props.onChange(opt.value);
              }
            }}
            style={styles.segBtn}
          >
            <Text
              style={[
                styles.segLabel,
                {
                  color: active ? props.theme.colors.text : props.theme.colors.muted,
                  fontWeight: active ? '600' : '500',
                },
              ]}
              numberOfLines={1}
            >
              {opt.label}
            </Text>
            {opt.dot ? <View style={[styles.segDot, { backgroundColor: props.theme.colors.warning }]} /> : null}
          </Pressable>
        );
      })}
    </View>
  );
}

export function MobileProjectStudioLanding(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  project: MobileProjectSummary;
  detail: MobileProjectDetail | null;
  leadBot?: { id: string; name?: string; avatarColor?: string; avatar?: EntityAvatarConfig };
  actions: readonly MobileProjectQuickAction[];
  onTriggerAction: (qa: MobileProjectQuickAction) => void;
  onOpenPinnedFile?: (relPath: string) => void;
}) {
  const { theme, language, project } = props;
  const memberCount =
    new Set([project.leadBotId, ...(project.memberBotIds ?? [])]).size + (project.groupChatIds?.length ?? 0);
  const pinnedFiles = props.detail?.manifest?.pinnedFiles ?? [];
  const hasStudioShortcuts = props.actions.length > 0 || (pinnedFiles.length > 0 && Boolean(props.onOpenPinnedFile));
  const folderLabel = (project.folderLabel ?? '').trim();
  const showFolderLabel = folderLabel.length > 0 && folderLabel.toLowerCase() !== project.name.trim().toLowerCase();
  const memberText = tMobile(
    language,
    memberCount === 1 ? 'mobile.projects.studioMemberSingular' : 'mobile.projects.studioMembersCount',
    { count: memberCount },
  );
  const metaLine = showFolderLabel ? `${folderLabel} · ${memberText}` : memberText;

  return (
    <View style={[styles.studioWrap, !hasStudioShortcuts ? styles.studioWrapCentered : undefined]}>
      <View style={[styles.studioHeader, !hasStudioShortcuts ? styles.studioHeaderCentered : undefined]}>
        <MobileProjectIdentityBadge
          theme={theme}
          projectId={project.id}
          icon={project.icon}
          color={project.color}
          templateId={project.templateId}
          leadBot={props.leadBot}
          size="lg"
        />
        <View style={[styles.studioTitleBlock, !hasStudioShortcuts ? styles.studioTitleBlockCentered : undefined]}>
          <Text
            style={[
              styles.studioTitle,
              !hasStudioShortcuts ? styles.studioTextCentered : undefined,
              { color: theme.colors.text },
            ]}
            numberOfLines={2}
          >
            {project.name}
          </Text>
          <Text
            style={[
              styles.studioMeta,
              !hasStudioShortcuts ? styles.studioTextCentered : undefined,
              { color: theme.colors.muted },
            ]}
            numberOfLines={1}
          >
            {metaLine}
          </Text>
        </View>
      </View>

      {!hasStudioShortcuts ? (
        <View style={styles.studioEmptyCue}>
          <View style={[styles.studioEmptyIconWrap, { backgroundColor: theme.colors.accentWash }]}>
            <Reicon name="messageSquare" color={theme.colors.accent} size={18} boxSize={22} />
          </View>
          <Text style={[styles.studioMeta, { color: theme.colors.muted }]}>
            {tMobile(language, 'mobile.projects.studioEmptyPrompt')}
          </Text>
        </View>
      ) : null}

      {props.actions.length > 0 ? (
        <View style={styles.studioSection}>
          <Text style={[styles.studioSectionLabel, { color: theme.colors.muted }]}>
            {tMobile(language, 'mobile.projects.studioQuickActions')}
          </Text>
          <View style={styles.studioGrid}>
            {props.actions.map((qa) => (
              <Pressable
                key={qa.id}
                onPress={() => {
                  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
                  props.onTriggerAction(qa);
                }}
                style={({ pressed }) => [
                  styles.studioCard,
                  {
                    backgroundColor: pressed ? theme.colors.selected : theme.colors.surfaceL2,
                    borderColor: theme.colors.border,
                    transform: [{ scale: pressed ? 0.98 : 1 }],
                  },
                ]}
              >
                <View
                  style={[
                    styles.studioCardIcon,
                    { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
                  ]}
                >
                  <Reicon
                    name={qa.kind === 'capture_modal' ? 'edit' : qa.kind === 'run_automation' ? 'clock' : 'sparkles'}
                    color={theme.colors.accent}
                    size={15}
                    boxSize={18}
                  />
                </View>
                <Text style={[styles.studioCardLabel, { color: theme.colors.text }]} numberOfLines={1}>
                  {qa.label}
                </Text>
                <Reicon name="chevronRight" color={theme.colors.muted} size={12} boxSize={16} />
              </Pressable>
            ))}
          </View>
        </View>
      ) : null}

      {pinnedFiles.length > 0 && props.onOpenPinnedFile ? (
        <View style={[styles.pinnedRail, { borderLeftColor: theme.colors.fieldBorder }]}>
          {pinnedFiles.slice(0, 4).map((relPath) => (
            <Pressable
              key={relPath}
              onPress={() => {
                void Haptics.selectionAsync().catch(() => {});
                props.onOpenPinnedFile?.(relPath);
              }}
              style={[styles.pinnedPill, { backgroundColor: theme.colors.surfaceL2, borderColor: theme.colors.border }]}
            >
              <Reicon name="pin" color={theme.colors.accent} size={11} boxSize={14} />
              <Text style={[styles.pinnedText, { color: theme.colors.textSecondary }]} numberOfLines={1}>
                {relPath.split('/').pop() ?? relPath}
              </Text>
            </Pressable>
          ))}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  badge: {
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
    position: 'relative',
  },
  leadCutout: {
    position: 'absolute',
    right: -4,
    bottom: -4,
    borderRadius: 999,
    borderWidth: 1.5,
    overflow: 'hidden',
  },
  pendingDot: {
    position: 'absolute',
    top: -2,
    right: -2,
    width: 8,
    height: 8,
    borderRadius: 4,
    borderWidth: 1.5,
  },
  segTrack: {
    flexDirection: 'row',
    borderRadius: 11,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 3,
    position: 'relative',
  },
  segIndicator: {
    position: 'absolute',
    top: 3,
    bottom: 3,
    left: 3,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  segBtn: {
    flex: 1,
    height: 30,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
    zIndex: 1,
  },
  segLabel: {
    fontSize: 13,
  },
  segDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  studioWrap: {
    paddingVertical: 20,
    paddingHorizontal: 4,
    gap: 18,
  },
  studioWrapCentered: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 32,
    gap: 22,
  },
  studioHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
  },
  studioHeaderCentered: {
    flexDirection: 'column',
    alignItems: 'center',
    gap: 12,
  },
  studioTitleBlock: {
    flex: 1,
    gap: 3,
  },
  studioTitleBlockCentered: {
    flex: 0,
    alignItems: 'center',
    gap: 4,
  },
  studioTextCentered: {
    textAlign: 'center',
  },
  studioEmptyCue: {
    alignItems: 'center',
    gap: 8,
  },
  studioEmptyIconWrap: {
    width: 38,
    height: 38,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  studioTitle: {
    fontSize: 20,
    fontWeight: '700',
    letterSpacing: -0.3,
  },
  studioMeta: {
    fontSize: 12.5,
  },
  studioSection: {
    gap: 8,
  },
  studioSectionLabel: {
    fontSize: 11.5,
    fontWeight: '600',
    textTransform: 'uppercase',
    letterSpacing: 0.4,
  },
  studioGrid: {
    gap: 8,
  },
  studioCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 11,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
  },
  studioCardIcon: {
    width: 30,
    height: 30,
    borderRadius: 9,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  studioCardLabel: {
    flex: 1,
    fontSize: 13.5,
    fontWeight: '500',
  },
  pinnedRail: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    paddingLeft: 10,
    borderLeftWidth: 1.5,
  },
  pinnedPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    maxWidth: 180,
  },
  pinnedText: {
    fontSize: 12,
    fontWeight: '500',
  },
});
