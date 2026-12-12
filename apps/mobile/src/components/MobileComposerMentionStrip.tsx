import { AvatarReference } from './avatar/AvatarReference';
import React, { useMemo } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { getFileVisualKind, type TrackedDraftMention } from '@tidehand/composer-kit';
import { useMobileTheme } from '../theme/ThemeProvider';
import { Reicon } from './Reicon';
import { fileVisualMobileColor, mentionKindToMobileIcon } from './WebBrandIcon';

/**
 * Compact typed-icon reference strip shown directly above Mobile `<TextInput>` when
 * inline `@` references exist in the draft. Because React Native `<TextInput>` cannot
 * safely embed SVG views inside editable text, this strip pairs exact per-kind icons
 * with the inline `@filename` / `@entity` spans highlighted inside the input sentence.
 */
export const MobileComposerMentionStrip = React.memo(function MobileComposerMentionStrip(props: {
  mentions: readonly TrackedDraftMention[];
  attachmentMimeById?: ReadonlyMap<string, string>;
}) {
  const { theme } = useMobileTheme();
  const uniqueMentions = useMemo(() => {
    const seen = new Set<string>();
    const out: TrackedDraftMention[] = [];
    for (const item of props.mentions) {
      const key = `${item.kind}:${item.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(item);
    }
    return out;
  }, [props.mentions]);

  if (uniqueMentions.length === 0) return null;

  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      keyboardShouldPersistTaps="always"
      contentContainerStyle={styles.strip}
    >
      {uniqueMentions.map((item) => {
        const fileVisual =
          item.kind === 'attachment'
            ? getFileVisualKind({
                name: item.label,
                mimeType: props.attachmentMimeById?.get(item.id),
              })
            : item.kind === 'file'
              ? getFileVisualKind({ name: item.id || item.label })
              : undefined;
        const iconName = mentionKindToMobileIcon(item.kind, fileVisual);
        const bg =
          item.kind === 'skill'
            ? theme.avatarTones.violet.bg
            : item.kind === 'flow'
              ? theme.avatarTones.amber.bg
              : item.kind === 'session'
                ? theme.avatarTones.teal.bg
                : item.kind === 'bot' || item.kind === 'all'
                  ? theme.colors.accentWash
                  : theme.colors.surfaceL2;
        const fg =
          item.kind === 'skill'
            ? theme.avatarTones.violet.fg
            : item.kind === 'flow'
              ? theme.avatarTones.amber.fg
              : item.kind === 'session'
                ? theme.avatarTones.teal.fg
                : item.kind === 'bot' || item.kind === 'all'
                  ? theme.colors.accent
                  : theme.colors.text;
        const iconColor = fileVisual ? fileVisualMobileColor(fileVisual, theme) : fg;
        const borderColor =
          item.kind === 'file' || item.kind === 'dir' || item.kind === 'attachment'
            ? theme.colors.border
            : 'transparent';

        return (
          <View key={`${item.kind}:${item.id}`} style={[styles.chip, { backgroundColor: bg, borderColor }]}>
            {item.kind === 'bot' || item.kind === 'flow' ? (
              <AvatarReference kind={item.kind} id={item.id} size={14} />
            ) : (
              <Reicon name={iconName} color={iconColor} size={12} boxSize={14} />
            )}
            <Text style={[styles.label, { color: fg }]} numberOfLines={1}>
              {item.displayText}
            </Text>
          </View>
        );
      })}
    </ScrollView>
  );
});

const styles = StyleSheet.create({
  strip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 2,
    paddingBottom: 6,
  },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 7,
    paddingVertical: 3,
    borderRadius: 7,
    borderWidth: StyleSheet.hairlineWidth,
    maxWidth: 180,
  },
  label: {
    fontSize: 11.5,
    fontWeight: '500',
    flexShrink: 1,
  },
});
