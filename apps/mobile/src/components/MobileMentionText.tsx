import React, { useMemo } from 'react';
import { Text, type NativeSyntheticEvent, type TextLayoutEventData, type TextStyle } from 'react-native';
import { splitMentionSegments, type MentionKind } from '@tidehand/composer-kit';
import { useMobileTheme } from '../theme/ThemeProvider';
import type { MobileTheme } from '../theme/tokens';

function chipColorForKind(kind: MentionKind, theme: MobileTheme): { color: string; backgroundColor: string } {
  if (kind === 'skill') {
    return { color: theme.avatarTones.violet.fg, backgroundColor: theme.avatarTones.violet.bg };
  }
  if (kind === 'flow') {
    return { color: theme.avatarTones.amber.fg, backgroundColor: theme.avatarTones.amber.bg };
  }
  if (kind === 'session') {
    return { color: theme.avatarTones.teal.fg, backgroundColor: theme.avatarTones.teal.bg };
  }
  if (kind === 'file' || kind === 'dir') {
    return { color: theme.colors.text, backgroundColor: theme.colors.surface };
  }
  return { color: theme.colors.accent, backgroundColor: theme.colors.accentWash };
}

/**
 * Renders sent message text containing structured `@[Label](kind:id)` tokens as
 * semantic tinted inline mention spans on Mobile (1:1 BOT and Group chats).
 */
export const MobileMentionText = React.memo(function MobileMentionText(props: {
  text: string;
  style?: TextStyle;
  numberOfLines?: number;
  onTextLayout?: (e: NativeSyntheticEvent<TextLayoutEventData>) => void;
}) {
  const { theme } = useMobileTheme();
  const segments = useMemo(() => splitMentionSegments(props.text), [props.text]);

  return (
    <Text style={props.style} numberOfLines={props.numberOfLines} onTextLayout={props.onTextLayout}>
      {segments.map((seg, idx) => {
        if (seg.kind !== 'mention') {
          return <React.Fragment key={idx}>{seg.text}</React.Fragment>;
        }
        const tone = chipColorForKind(seg.mentionKind, theme);
        return (
          <Text
            key={idx}
            style={{
              color: tone.color,
              backgroundColor: tone.backgroundColor,
              fontWeight: '600',
            }}
          >
            {` ${seg.text} `}
          </Text>
        );
      })}
    </Text>
  );
});
