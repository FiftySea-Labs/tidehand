import { AvatarReference } from './avatar/AvatarReference';
import React, { useMemo } from 'react';
import {
  Platform,
  StyleSheet,
  Text,
  View,
  type NativeSyntheticEvent,
  type TextLayoutEventData,
  type TextStyle,
} from 'react-native';
import { getFileVisualKind, splitMentionSegments, type MentionKind } from '@tidehand/composer-kit';
import {
  INLINE_CHIP_PADDING_VERTICAL,
  resolveInlineChipSurface,
  resolveInlineMentionMetrics,
  resolveUserBubbleTypography,
} from '../features/bots/inlineTextLayout';
import { useMobileTheme } from '../theme/ThemeProvider';
import type { MobileTheme } from '../theme/tokens';
import { Reicon } from './Reicon';
import { AndroidSelectionMenuText } from './selection/InlineSelectableTextBlock';
import { fileVisualMobileColor, mentionKindToMobileIcon } from './WebBrandIcon';

function chipToneForKind(
  kind: MentionKind,
  theme: MobileTheme,
): { color: string; backgroundColor: string; borderColor: string; iconColor: string } {
  if (kind === 'skill') {
    return {
      color: theme.avatarTones.violet.fg,
      backgroundColor: theme.avatarTones.violet.bg,
      borderColor: 'transparent',
      iconColor: theme.avatarTones.violet.fg,
    };
  }
  if (kind === 'flow') {
    return {
      color: theme.avatarTones.amber.fg,
      backgroundColor: theme.avatarTones.amber.bg,
      borderColor: 'transparent',
      iconColor: theme.avatarTones.amber.fg,
    };
  }
  if (kind === 'session') {
    return {
      color: theme.avatarTones.teal.fg,
      backgroundColor: theme.avatarTones.teal.bg,
      borderColor: 'transparent',
      iconColor: theme.avatarTones.teal.fg,
    };
  }
  if (kind === 'file' || kind === 'dir' || kind === 'attachment') {
    const surface = resolveInlineChipSurface(theme);
    return {
      color: theme.colors.text,
      backgroundColor: surface.backgroundColor,
      borderColor: surface.borderColor,
      iconColor: theme.colors.muted,
    };
  }
  return {
    color: theme.colors.accent,
    backgroundColor: theme.colors.accentWash,
    borderColor: 'transparent',
    iconColor: theme.colors.accent,
  };
}

/**
 * Reusable inline `@` mention pill rendered inside a React Native `<Text>` run.
 * Wraps the pill in a `paddingHorizontal: 2` non-collapsible container so Fabric
 * preserves horizontal breathing room against adjacent punctuation and applies the
 * platform-calibrated baseline offset reliably on both iOS and Android.
 */
export const InlineMentionPill = React.memo(function InlineMentionPill(props: {
  mentionKind: MentionKind;
  id: string;
  label: string;
  text: string;
  outerFontSize: number;
  outerLineHeight: number;
  standalone?: boolean;
  maxWidth?: number;
}) {
  const { theme } = useMobileTheme();
  const tone = chipToneForKind(props.mentionKind, theme);
  const metrics = resolveInlineMentionMetrics({
    platform: Platform.OS,
    fontSize: props.outerFontSize,
    lineHeight: props.outerLineHeight,
    standalone: props.standalone,
  });
  const fileVisual =
    props.mentionKind === 'attachment'
      ? getFileVisualKind({ name: props.label })
      : props.mentionKind === 'file'
        ? getFileVisualKind({ name: props.id || props.label })
        : undefined;
  const iconName = mentionKindToMobileIcon(props.mentionKind, fileVisual);
  const iconColor = fileVisual ? fileVisualMobileColor(fileVisual, theme) : tone.iconColor;
  const isFileRef = props.mentionKind === 'file' || props.mentionKind === 'dir' || props.mentionKind === 'attachment';

  return (
    <View
      collapsable={false}
      pointerEvents="none"
      style={[
        styles.mentionPillWrap,
        {
          transform: [{ translateY: metrics.translateY }],
        },
      ]}
    >
      <View
        style={[
          styles.mentionPill,
          {
            backgroundColor: tone.backgroundColor,
            borderColor: tone.borderColor,
            maxWidth: props.maxWidth ?? 280,
          },
        ]}
      >
        {props.mentionKind === 'bot' || props.mentionKind === 'flow' ? (
          <AvatarReference kind={props.mentionKind} id={props.id} size={metrics.avatarSize} />
        ) : (
          <Reicon name={iconName} color={iconColor} size={metrics.iconSize} boxSize={metrics.iconBoxSize} />
        )}
        <Text
          numberOfLines={1}
          style={{
            flexShrink: 1,
            color: tone.color,
            fontWeight: isFileRef ? '500' : '600',
            ...metrics.textLayout,
          }}
        >
          {props.text}
        </Text>
      </View>
    </View>
  );
});

/**
 * Renders sent message text containing structured `@[Label](kind:id)` tokens as
 * typed inline reference pills with per-kind icons on Mobile (1:1 BOT and Group chats).
 */
export const MobileMentionText = React.memo(function MobileMentionText(props: {
  text: string;
  style?: TextStyle;
  numberOfLines?: number;
  selectable?: boolean;
  highlightAllBroadcast?: boolean;
  onOpenLocalPath?: (path: string) => Promise<boolean> | boolean;
  onTextLayout?: (e: NativeSyntheticEvent<TextLayoutEventData>) => void;
}) {
  const { theme } = useMobileTheme();
  const segments = useMemo(
    () => splitMentionSegments(props.text, { highlightAllBroadcast: props.highlightAllBroadcast }),
    [props.text, props.highlightAllBroadcast],
  );
  const fallbackTypography = resolveUserBubbleTypography(theme.typography.base);
  const baseFontSize = typeof props.style?.fontSize === 'number' ? props.style.fontSize : fallbackTypography.fontSize;
  const baseLineHeight =
    typeof props.style?.lineHeight === 'number' ? props.style.lineHeight : Math.max(24, Math.round(baseFontSize) + 10);

  const isStandaloneMentionsOnly = useMemo(
    () => segments.length > 0 && segments.every((seg) => seg.kind === 'mention' || seg.text.trim().length === 0),
    [segments],
  );

  // Keep intrinsic Yoga width inside auto-sized right-aligned user bubbles (avoiding 0px
  // collapse from percentage-width native views). Android attaches native ActionMode menus
  // directly onto this TextView; iOS users can also open `More ⋯ -> Select text` for partial copy.
  return (
    <AndroidSelectionMenuText
      selectable={props.selectable}
      style={props.style}
      numberOfLines={props.numberOfLines}
      onTextLayout={props.onTextLayout}
    >
      {segments.map((seg, idx) => {
        if (seg.kind !== 'mention') {
          return <React.Fragment key={idx}>{seg.text}</React.Fragment>;
        }
        const pill = (
          <InlineMentionPill
            key={idx}
            mentionKind={seg.mentionKind}
            id={seg.id}
            label={seg.label}
            text={seg.text}
            outerFontSize={baseFontSize}
            outerLineHeight={baseLineHeight}
            standalone={isStandaloneMentionsOnly}
          />
        );
        if ((seg.mentionKind === 'file' || seg.mentionKind === 'dir') && seg.id && props.onOpenLocalPath) {
          const target = seg.mentionKind === 'dir' && !seg.id.endsWith('/') ? `${seg.id}/` : seg.id;
          return (
            <Text key={idx} onPress={() => void props.onOpenLocalPath?.(target)}>
              {pill}
            </Text>
          );
        }
        return pill;
      })}
    </AndroidSelectionMenuText>
  );
});

const styles = StyleSheet.create({
  mentionPillWrap: {
    paddingHorizontal: 2,
  },
  mentionPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3.5,
    paddingHorizontal: 6,
    paddingVertical: INLINE_CHIP_PADDING_VERTICAL,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
});
