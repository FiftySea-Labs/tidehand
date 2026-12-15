import React, { useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { formatCardActionSingleLineSummary, type MessageCardActionMeta } from '@tidehand/remote-protocol';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { Reicon } from '../Reicon';

const DEFAULT_VISIBLE_FIELDS = 4;
const LONG_FIELD_VALUE_CHARS = 120;

export interface MobileCardActionUserBubbleProps {
  meta: MessageCardActionMeta;
  language: MobileLanguage;
  selectable?: boolean;
  isShareSelecting?: boolean;
}

/**
 * Calm editorial mobile user-bubble body for A2UI interactive card submissions.
 * Mirrors Desktop `CardActionUserBubble`: optional quiet card-title eyebrow,
 * readable action headline, and frameless 1.5px left-rail field list (>4 items fold).
 */
export const MobileCardActionUserBubble = React.memo(function MobileCardActionUserBubble(
  props: MobileCardActionUserBubbleProps,
) {
  const { theme } = useMobileTheme();
  const { meta, language, selectable = true, isShareSelecting = false } = props;
  const [expanded, setExpanded] = useState(false);

  const fields = meta.fields ?? [];
  const hasLongField = useMemo(
    () => fields.some((f) => f.valueText.length > LONG_FIELD_VALUE_CHARS || f.valueText.includes('\n')),
    [fields],
  );
  const canFold = fields.length > DEFAULT_VISIBLE_FIELDS || hasLongField;
  const visibleFields =
    expanded || fields.length <= DEFAULT_VISIBLE_FIELDS ? fields : fields.slice(0, DEFAULT_VISIBLE_FIELDS);
  const showInlineCheck = !meta.cardTitle && fields.length === 0;
  const accessibleSummary = useMemo(
    () => formatCardActionSingleLineSummary(meta, { locale: language, includeCardTitle: true }),
    [language, meta],
  );

  return (
    <View style={styles.root} testID="mobile.cardActionReply" accessibilityLabel={accessibleSummary}>
      {meta.cardTitle ? (
        <View style={styles.eyebrow}>
          <Reicon name="sparkles" color={theme.colors.textSecondary} size={12} boxSize={14} />
          <Text
            style={[styles.eyebrowText, { color: theme.colors.textSecondary }]}
            numberOfLines={1}
            ellipsizeMode="tail"
          >
            {meta.cardTitle}
          </Text>
        </View>
      ) : null}

      <View style={styles.headlineRow}>
        {showInlineCheck ? <Reicon name="check" color={theme.colors.textSecondary} size={14} boxSize={16} /> : null}
        <Text
          selectable={selectable && !isShareSelecting}
          style={[
            styles.headlineText,
            { color: theme.colors.text, fontSize: theme.typography.base + 1, lineHeight: 22 },
          ]}
        >
          {meta.actionLabel}
        </Text>
      </View>

      {fields.length > 0 ? (
        <View style={[styles.fieldsRail, { borderLeftColor: theme.colors.border }]}>
          {visibleFields.map((field) => (
            <View key={field.id} style={styles.fieldItem}>
              <Text style={[styles.fieldLabel, { color: theme.colors.muted }]} numberOfLines={1}>
                {field.label}
              </Text>
              <Text
                selectable={selectable && !isShareSelecting}
                numberOfLines={!expanded && canFold ? 2 : undefined}
                style={[styles.fieldValue, { color: theme.colors.text }]}
              >
                {field.valueText}
              </Text>
            </View>
          ))}
        </View>
      ) : null}

      {canFold && !isShareSelecting ? (
        <Pressable onPress={() => setExpanded((v) => !v)} hitSlop={6} accessibilityRole="button" style={styles.foldBtn}>
          <Text style={[styles.foldText, { color: theme.colors.textSecondary }]} numberOfLines={1}>
            {expanded
              ? tMobile(language, 'common.longMsg.collapse')
              : fields.length > DEFAULT_VISIBLE_FIELDS
                ? tMobile(language, 'common.cardAction.expandItems', { count: fields.length })
                : tMobile(language, 'common.cardAction.expandMore')}
          </Text>
          <Reicon
            name={expanded ? 'chevronUp' : 'chevronDown'}
            color={theme.colors.textSecondary}
            size={12}
            boxSize={14}
          />
        </Pressable>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  root: {
    gap: 2,
  },
  eyebrow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  eyebrowText: {
    fontSize: 12,
    lineHeight: 16,
    fontWeight: '500',
    flexShrink: 1,
  },
  headlineRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  headlineText: {
    fontWeight: '500',
    flexShrink: 1,
  },
  fieldsRail: {
    marginTop: 6,
    paddingLeft: 10,
    borderLeftWidth: 1.5,
    gap: 5,
  },
  fieldItem: {
    gap: 1,
  },
  fieldLabel: {
    fontSize: 12,
    lineHeight: 16,
    fontWeight: '500',
  },
  fieldValue: {
    fontSize: 13.5,
    lineHeight: 19,
    fontVariant: ['tabular-nums'],
  },
  foldBtn: {
    alignSelf: 'flex-end',
    marginTop: 4,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  foldText: {
    fontSize: 12,
    fontWeight: '500',
  },
});
