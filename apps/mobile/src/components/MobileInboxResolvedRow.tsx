import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import {
  estimateTextLineOverflow,
  formatLocalizedInboxTitle,
  resolveInboxItemKindLabelKey,
  type ResolvedInboxItem,
} from '@tidehand/remote-protocol';
import { tMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { Reicon } from './Reicon';

/**
 * Handled/resolved audit row for Mobile Unified Inbox with inline text expansion
 * and contextual Rollback / Restore actions.
 */
export const MobileInboxResolvedRow = React.memo(function MobileInboxResolvedRow(props: {
  item: ResolvedInboxItem;
  language: MobileLanguage;
  expanded: boolean;
  busy: boolean;
  isFirst: boolean;
  isLast: boolean;
  onToggleExpand: () => void;
  onRollbackFlow: () => void;
  onRollbackSkill: () => void;
  onRestore: () => void;
}) {
  const { theme } = useMobileTheme();
  const tInbox = (key: string, params?: Record<string, string | number>) =>
    (tMobile as (l: MobileLanguage, k: string, p?: Record<string, string | number>) => string)(
      props.language,
      key,
      params,
    );

  const h = props.item;
  const handledTitle = formatLocalizedInboxTitle(h, tInbox);
  const handledSummary = h.summary && h.summary.trim() !== handledTitle.trim() ? h.summary.trim() : '';
  const handledCanExpand = props.expanded || Boolean(handledSummary) || estimateTextLineOverflow(handledTitle, 1, 44);

  return (
    <View
      style={[
        styles.resolvedRow,
        {
          backgroundColor: theme.colors.surface,
          borderColor: theme.colors.border,
          borderLeftWidth: StyleSheet.hairlineWidth,
          borderRightWidth: StyleSheet.hairlineWidth,
          borderTopWidth: StyleSheet.hairlineWidth,
          borderBottomWidth: props.isLast ? StyleSheet.hairlineWidth : 0,
          borderTopLeftRadius: props.isFirst ? 16 : 0,
          borderTopRightRadius: props.isFirst ? 16 : 0,
          borderBottomLeftRadius: props.isLast ? 16 : 0,
          borderBottomRightRadius: props.isLast ? 16 : 0,
          borderCurve: 'continuous',
        },
      ]}
    >
      <Pressable
        disabled={!handledCanExpand || props.expanded}
        onPress={props.onToggleExpand}
        accessibilityRole={!props.expanded && handledCanExpand ? 'button' : undefined}
        accessibilityState={!props.expanded && handledCanExpand ? { expanded: false } : undefined}
        style={styles.copyCol}
      >
        <Text
          style={{ color: theme.colors.textSecondary, fontSize: 13.5, lineHeight: 19 }}
          numberOfLines={props.expanded ? undefined : 1}
          selectable={props.expanded}
        >
          {handledTitle}
        </Text>
        {props.expanded && handledSummary ? (
          <Text style={{ color: theme.colors.muted, fontSize: 12.5, lineHeight: 18 }} selectable>
            {handledSummary}
          </Text>
        ) : null}
        <Text style={{ color: theme.colors.muted, fontSize: 11.5 }} numberOfLines={1}>
          {h.entity.name} · {tInbox(resolveInboxItemKindLabelKey(h))}
        </Text>
        {props.expanded ? (
          <Pressable
            hitSlop={10}
            onPress={props.onToggleExpand}
            accessibilityRole="button"
            accessibilityState={{ expanded: true }}
            style={styles.collapseBtn}
          >
            <Reicon name="chevronUp" size={12} boxSize={14} color={theme.colors.muted} />
            <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '500' }}>
              {tInbox('inbox.action.showLess')}
            </Text>
          </Pressable>
        ) : null}
      </Pressable>

      {h.kind === 'flow_optimization' && h.status === 'applied' ? (
        <Pressable
          disabled={props.busy}
          onPress={props.onRollbackFlow}
          style={[styles.chipBtn, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
        >
          <Text style={[styles.chipText, { color: theme.colors.text }]}>{tInbox('inbox.flowOpt.rollback')}</Text>
        </Pressable>
      ) : h.kind === 'skill_learning_suggestion' && h.status === 'applied' && h.rollbackActionId ? (
        <Pressable
          disabled={props.busy}
          onPress={props.onRollbackSkill}
          style={[styles.chipBtn, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
        >
          <Text style={[styles.chipText, { color: theme.colors.text }]}>{tInbox('inbox.flowOpt.rollback')}</Text>
        </Pressable>
      ) : h.restorable ? (
        <Pressable
          disabled={props.busy}
          onPress={props.onRestore}
          style={[styles.chipBtn, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
        >
          <Text style={[styles.chipText, { color: theme.colors.text }]}>{tInbox('inbox.action.restore')}</Text>
        </Pressable>
      ) : (
        <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '500' }}>
          {h.status === 'applied'
            ? tInbox('inbox.flowOpt.status.applied')
            : h.status === 'rolled_back'
              ? tInbox('inbox.flowOpt.status.rolled_back')
              : h.status === 'handed_off'
                ? tInbox('inbox.flowOpt.status.handed_off')
                : h.status === 'dismissed'
                  ? tInbox('inbox.flowOpt.status.dismissed')
                  : h.status === 'stale'
                    ? tInbox('inbox.status.stale')
                    : h.status}
        </Text>
      )}
    </View>
  );
});

const styles = StyleSheet.create({
  resolvedRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  copyCol: { flex: 1, gap: 3 },
  collapseBtn: { flexDirection: 'row', alignItems: 'center', gap: 4, paddingTop: 2, alignSelf: 'flex-start' },
  chipBtn: {
    minHeight: 32,
    paddingHorizontal: 12,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  chipText: { fontSize: 12, fontWeight: '500' },
});
