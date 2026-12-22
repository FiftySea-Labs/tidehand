import { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import type { FlowMapItemStatus, FlowMapProgress } from '@tidehand/remote-protocol';
import { tMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';

const FOLD_THRESHOLD = 8;

function formatMs(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms)) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${Math.round(ms / 100) / 10}s`;
}

function itemDotColor(
  status: FlowMapItemStatus['status'],
  colors: { success: string; danger: string; accent: string; muted: string },
): string {
  if (status === 'succeeded') return colors.success;
  if (status === 'failed') return colors.danger;
  if (status === 'running') return colors.accent;
  return colors.muted;
}

/**
 * Editorial L1 frameless `1.5px` left-rail item progress display for Mobile DAG `map` steps.
 */
export function FlowMapProgressSection(props: { progress: FlowMapProgress; language: MobileLanguage }) {
  const { theme } = useMobileTheme();
  const [expanded, setExpanded] = useState(false);

  const items = props.progress.items ?? [];
  const visible = expanded || items.length <= FOLD_THRESHOLD ? items : items.slice(0, FOLD_THRESHOLD);
  const pct =
    props.progress.total > 0
      ? Math.min(100, Math.max(0, Math.round((props.progress.completed / props.progress.total) * 100)))
      : 100;

  return (
    <View style={styles.wrap}>
      <View style={styles.metaRow}>
        <Text style={[styles.ratio, { color: theme.colors.text }]}>
          {`${props.progress.completed} / ${props.progress.total}`}
        </Text>
        {props.progress.failed > 0 ? (
          <Text style={[styles.failed, { color: theme.colors.dangerFg }]}>
            {`· ${tMobile(props.language, 'mobile.flows.mapProgressFailed', { failed: props.progress.failed })}`}
          </Text>
        ) : null}
        <Text style={[styles.concurrency, { color: theme.colors.muted }]}>{`· ×${props.progress.concurrency}`}</Text>
      </View>

      {props.progress.total > 0 ? (
        <View style={[styles.track, { backgroundColor: theme.colors.border }]}>
          <View
            style={[
              styles.fill,
              {
                width: `${pct}%`,
                backgroundColor: props.progress.failed > 0 ? theme.colors.warning : theme.colors.accent,
              },
            ]}
          />
        </View>
      ) : null}

      {items.length > 0 ? (
        <View style={[styles.rail, { borderLeftColor: theme.colors.border }]}>
          {visible.map((item) => (
            <View key={`map-item-${item.index}`} style={styles.itemRow}>
              <View style={[styles.dot, { backgroundColor: itemDotColor(item.status, theme.colors) }]} />
              <Text style={[styles.label, { color: theme.colors.text }]} numberOfLines={1}>
                {item.label}
              </Text>
              {item.error ? (
                <Text style={[styles.error, { color: theme.colors.dangerFg }]} numberOfLines={1}>
                  {item.error}
                </Text>
              ) : null}
              {item.durationMs !== undefined ? (
                <Text style={[styles.dur, { color: theme.colors.muted }]}>{formatMs(item.durationMs)}</Text>
              ) : null}
            </View>
          ))}
        </View>
      ) : null}

      {items.length > FOLD_THRESHOLD ? (
        <Pressable onPress={() => setExpanded((v) => !v)} hitSlop={6}>
          <Text style={[styles.toggleText, { color: theme.colors.accent }]}>
            {expanded
              ? tMobile(props.language, 'mobile.flows.mapItemsCollapse')
              : tMobile(props.language, 'mobile.flows.mapItemsShowAll', { total: items.length })}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    gap: 7,
  },
  metaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  ratio: {
    fontSize: 12,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },
  failed: {
    fontSize: 12,
    fontWeight: '500',
    fontVariant: ['tabular-nums'],
  },
  concurrency: {
    fontSize: 11.5,
    fontVariant: ['tabular-nums'],
  },
  track: {
    height: 2,
    width: '100%',
    borderRadius: 2,
    overflow: 'hidden',
  },
  fill: {
    height: '100%',
  },
  rail: {
    borderLeftWidth: 1.5,
    paddingLeft: 10,
    gap: 5,
  },
  itemRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  label: {
    flex: 1,
    fontSize: 12,
  },
  error: {
    maxWidth: '42%',
    fontSize: 11.5,
  },
  dur: {
    fontSize: 11,
    fontVariant: ['tabular-nums'],
  },
  toggleText: {
    fontSize: 12,
    fontWeight: '500',
  },
});
