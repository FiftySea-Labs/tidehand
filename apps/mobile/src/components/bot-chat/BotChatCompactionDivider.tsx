import React, { useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { formatMobileCompactionDivider } from '../../features/bots/bot-chat-helpers';
import type { MobileChatMessage } from '../../features/bots/botChatStore';
import type { MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { Reicon } from '../Reicon';

/**
 * Calm editorial compaction boundary divider matching Desktop `MessageItem.tsx`:
 * renders the localized compaction label with `tabular-nums` `before → after`
 * token counts and expands the compaction summary inline inside an L1 left rail.
 */
export const BotChatCompactionDivider = React.memo(function BotChatCompactionDivider(props: {
  msg: MobileChatMessage;
  language: MobileLanguage;
}) {
  const { theme } = useMobileTheme();
  const { msg, language } = props;
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    setExpanded(false);
  }, [msg.id]);

  const divider = formatMobileCompactionDivider(language, msg.compaction);
  const summaryText = msg.text.trim();
  const canExpand = summaryText.length > 0;

  return (
    <View style={styles.root}>
      <Pressable
        disabled={!canExpand}
        onPress={() => setExpanded((v) => !v)}
        accessibilityRole="button"
        accessibilityState={{ expanded: canExpand ? expanded : undefined }}
        testID={`compaction.divider.${msg.id}`}
        style={({ pressed }) => [
          styles.pill,
          {
            borderColor: theme.colors.border,
            backgroundColor: pressed ? theme.colors.quiet : theme.colors.surface,
          },
        ]}
      >
        <Reicon name="layers" color={theme.colors.muted} size={13} boxSize={14} />
        <Text
          style={{
            color: theme.colors.muted,
            fontSize: 12,
            fontVariant: ['tabular-nums'],
            flexShrink: 1,
          }}
          numberOfLines={1}
        >
          {divider.label}
        </Text>
        {canExpand ? (
          <Reicon name={expanded ? 'chevronUp' : 'chevronDown'} color={theme.colors.muted} size={12} boxSize={14} />
        ) : null}
      </Pressable>
      {expanded && canExpand ? (
        <View
          testID={`compaction.summary.${msg.id}`}
          style={[
            styles.summaryRail,
            {
              borderLeftColor: theme.colors.border,
            },
          ]}
        >
          <Text
            selectable
            style={{
              color: theme.colors.textSecondary,
              fontSize: 12.5,
              lineHeight: 19,
            }}
          >
            {summaryText}
          </Text>
        </View>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  root: {
    marginVertical: 6,
    alignItems: 'center',
    gap: 8,
  },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    maxWidth: '100%',
  },
  summaryRail: {
    width: '100%',
    borderLeftWidth: 1.5,
    paddingLeft: 12,
    paddingVertical: 4,
  },
});
