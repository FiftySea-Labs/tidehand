import { AvatarReference } from './avatar/AvatarReference';
import React, { useMemo } from 'react';
import {
  StyleSheet,
  Text,
  View,
  type NativeSyntheticEvent,
  type TextLayoutEventData,
  type TextStyle,
} from 'react-native';
import { getFileVisualKind, splitMentionSegments, type MentionKind } from '@tidehand/composer-kit';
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
    return {
      color: theme.colors.text,
      backgroundColor: theme.colors.surfaceL2,
      borderColor: theme.colors.border,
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
 * Renders sent message text containing structured `@[Label](kind:id)` tokens as
 * typed inline reference pills with per-kind icons on Mobile (1:1 BOT and Group chats).
 */
export const MobileMentionText = React.memo(function MobileMentionText(props: {
  text: string;
  style?: TextStyle;
  numberOfLines?: number;
  selectable?: boolean;
  highlightAllBroadcast?: boolean;
  onTextLayout?: (e: NativeSyntheticEvent<TextLayoutEventData>) => void;
}) {
  const { theme } = useMobileTheme();
  const segments = useMemo(
    () => splitMentionSegments(props.text, { highlightAllBroadcast: props.highlightAllBroadcast }),
    [props.text, props.highlightAllBroadcast],
  );
  const baseFontSize = typeof props.style?.fontSize === 'number' ? props.style.fontSize : theme.typography.base;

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
        const tone = chipToneForKind(seg.mentionKind, theme);
        const fileVisual =
          seg.mentionKind === 'attachment'
            ? getFileVisualKind({ name: seg.label })
            : seg.mentionKind === 'file'
              ? getFileVisualKind({ name: seg.id || seg.label })
              : undefined;
        const iconName = mentionKindToMobileIcon(seg.mentionKind, fileVisual);
        const iconColor = fileVisual ? fileVisualMobileColor(fileVisual, theme) : tone.iconColor;
        return (
          <View
            key={idx}
            pointerEvents="none"
            style={[
              styles.mentionPill,
              {
                backgroundColor: tone.backgroundColor,
                borderColor: tone.borderColor,
              },
            ]}
          >
            {seg.mentionKind === 'bot' || seg.mentionKind === 'flow' ? (
              <AvatarReference kind={seg.mentionKind} id={seg.id} size={14} />
            ) : (
              <Reicon name={iconName} color={iconColor} size={11.5} boxSize={13} />
            )}
            <Text
              numberOfLines={1}
              style={{
                flexShrink: 1,
                color: tone.color,
                fontSize: Math.max(12, baseFontSize - 1),
                fontWeight:
                  seg.mentionKind === 'file' || seg.mentionKind === 'dir' || seg.mentionKind === 'attachment'
                    ? '500'
                    : '600',
                lineHeight: 16,
              }}
            >
              {seg.text}
            </Text>
          </View>
        );
      })}
    </AndroidSelectionMenuText>
  );
});

const styles = StyleSheet.create({
  mentionPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3.5,
    paddingHorizontal: 6,
    paddingVertical: 1.5,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
    marginHorizontal: 1.5,
    transform: [{ translateY: 2.5 }],
  },
});
