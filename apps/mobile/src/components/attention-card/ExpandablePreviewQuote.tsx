import React, { useEffect, useState } from 'react';
import { LayoutAnimation, Platform, Pressable, StyleSheet, Text } from 'react-native';
import { estimateInboxCopyOverflow } from '@tidehand/remote-protocol';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { Reicon } from '../Reicon';
import { attentionCardStyles as styles } from './styles';

/**
 * Tap-to-expand quote preview box for long outbound/generic previews inside AttentionCard.
 */
export const ExpandablePreviewQuote = React.memo(function ExpandablePreviewQuote(props: {
  resetKey: string;
  text: string;
  language: MobileLanguage;
  tone?: 'primary' | 'secondary';
  maxLines?: number;
}) {
  const { theme } = useMobileTheme();
  const maxLines = props.maxLines ?? 4;
  const [expanded, setExpanded] = useState(false);
  const [clipped, setClipped] = useState(false);

  useEffect(() => {
    setExpanded(false);
    setClipped(false);
  }, [props.resetKey]);

  const canExpand =
    expanded || clipped || estimateInboxCopyOverflow('', props.text, { maxSummaryChars: 112, maxLines });

  const toggle = () => {
    if (!canExpand) return;
    if (!theme.reduceMotion && Platform.OS === 'ios') {
      LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
    }
    setExpanded((prev) => !prev);
  };

  const tInbox = (key: string) => (tMobile as (l: MobileLanguage, k: string) => string)(props.language, key);

  return (
    <Pressable
      disabled={!canExpand || expanded}
      onPress={toggle}
      accessibilityRole={!expanded && canExpand ? 'button' : undefined}
      accessibilityState={!expanded && canExpand ? { expanded: false } : undefined}
      style={[styles.quoteBox, { borderLeftColor: theme.colors.fieldBorder }]}
    >
      <Text
        style={{
          color: props.tone === 'secondary' ? theme.colors.textSecondary : theme.colors.text,
          fontSize: props.tone === 'secondary' ? 13 : 13.5,
          lineHeight: props.tone === 'secondary' ? 19 : 20,
        }}
        numberOfLines={expanded ? undefined : maxLines}
        selectable={expanded}
        onTextLayout={(e) => {
          if (!expanded && e.nativeEvent.lines.length > maxLines) {
            setClipped(true);
          }
        }}
      >
        {props.text}
      </Text>
      {canExpand ? (
        <Pressable
          hitSlop={10}
          onPress={toggle}
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          style={quoteStyles.toggleRow}
        >
          <Reicon
            name={expanded ? 'chevronUp' : 'chevronDown'}
            size={12}
            boxSize={14}
            color={expanded ? theme.colors.muted : theme.colors.accent}
          />
          <Text style={[quoteStyles.toggleText, { color: expanded ? theme.colors.muted : theme.colors.accent }]}>
            {tInbox(expanded ? 'inbox.action.showLess' : 'inbox.action.showMore')}
          </Text>
        </Pressable>
      ) : null}
    </Pressable>
  );
});

const quoteStyles = StyleSheet.create({
  toggleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    marginTop: 4,
    alignSelf: 'flex-start',
  },
  toggleText: {
    fontSize: 12,
    fontWeight: '500',
  },
});
