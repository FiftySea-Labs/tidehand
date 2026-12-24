import { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import {
  formatOverviewCost,
  formatOverviewTokens,
  type RemoteOverviewAttentionItem,
  type RemoteSettingsOverviewSnapshot,
} from '@tidehand/remote-protocol';
import { tMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { Reicon } from './Reicon';

interface HostOverviewCardProps {
  language: MobileLanguage;
  snapshot: RemoteSettingsOverviewSnapshot;
  refreshing?: boolean;
  /** When true (default in `/settings/host`), allows expanding past 3 attention items inline. */
  expandable?: boolean;
  onRefresh: () => void;
  onOpenUsage?: () => void;
  onOpenCapabilities?: () => void;
  onOpenHostUpdate?: () => void;
}

function formatAttentionTitle(language: MobileLanguage, item: RemoteOverviewAttentionItem): string {
  const p = item.params;
  switch (item.code) {
    case 'model_no_provider':
      return tMobile(language, 'mobile.settings.hostOverviewGapNoProvider');
    case 'model_missing_credential':
      return tMobile(language, 'mobile.settings.hostOverviewGapMissingKey', {
        provider: String(p.providerName ?? ''),
      });
    case 'model_auth_expired':
      return tMobile(language, 'mobile.settings.hostOverviewGapAuthExpired', {
        provider: String(p.providerName ?? ''),
      });
    case 'channel_disconnected':
      return tMobile(language, 'mobile.settings.hostOverviewGapChannelDown', {
        channel: String(p.channelName ?? ''),
        status: String(p.status ?? ''),
      });
    case 'runtime_missing_required':
      return tMobile(language, 'mobile.settings.hostOverviewGapRuntimeMissing', {
        runtime: String(p.runtimeName ?? ''),
      });
    case 'runtime_updates_available':
      return tMobile(language, 'mobile.settings.hostOverviewGapRuntimeUpdates', {
        count: Number(p.count ?? 1),
      });
    case 'app_update_ready':
      return tMobile(language, 'mobile.settings.hostOverviewGapAppUpdate', {
        version: String(p.version ?? ''),
      });
    case 'login_item_approval':
      return tMobile(language, 'mobile.settings.hostOverviewGapLoginApproval');
    case 'usage_budget_alert':
      return p.state === 'exceeded'
        ? tMobile(language, 'mobile.settings.hostOverviewGapBudgetExceeded')
        : tMobile(language, 'mobile.settings.hostOverviewGapBudgetWarning');
    case 'remote_pending_pairing':
      return tMobile(language, 'mobile.settings.hostOverviewGapPendingPairing', {
        count: Number(p.count ?? 1),
      });
    case 'system_permission_missing':
      return tMobile(language, 'mobile.settings.hostOverviewGapSystemPermissions', {
        count: Number(p.count ?? 1),
      });
    default:
      return tMobile(language, 'mobile.settings.hostOverviewDesktopHint');
  }
}

/**
 * Compact owner-only host health & workspace overview card for Mobile Settings.
 * Reuses the desktop `settings.getOverview` aggregator without adding nested boxes
 * or hardcoded colors.
 */
export function HostOverviewCard({
  language,
  snapshot,
  refreshing = false,
  expandable = true,
  onRefresh,
  onOpenUsage,
  onOpenCapabilities,
  onOpenHostUpdate,
}: HostOverviewCardProps) {
  const { theme } = useMobileTheme();
  const [expanded, setExpanded] = useState(false);
  const canExpand = expandable && snapshot.attention.length > 3;
  const visibleAttention = canExpand && expanded ? snapshot.attention : snapshot.attention.slice(0, 3);
  const hiddenCount = Math.max(0, snapshot.attention.length - visibleAttention.length);
  const isHealthy = snapshot.attention.length === 0;

  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: theme.colors.surface,
          borderColor: theme.colors.border,
          borderRadius: theme.radius.lg,
        },
      ]}
      testID="settings.hostOverviewCard"
    >
      {/* Header row */}
      <View
        style={[
          styles.headerRow,
          { borderBottomColor: theme.colors.border, borderBottomWidth: StyleSheet.hairlineWidth },
        ]}
      >
        <View style={styles.headerLeft}>
          <View
            style={[
              styles.healthDot,
              {
                backgroundColor: isHealthy
                  ? theme.colors.success
                  : snapshot.attention[0]?.severity === 'error'
                    ? theme.colors.danger
                    : snapshot.attention[0]?.severity === 'warning'
                      ? theme.colors.warning
                      : theme.colors.info,
              },
            ]}
          />
          <Text style={[styles.headerTitle, { color: theme.colors.text }]} numberOfLines={1}>
            {isHealthy
              ? tMobile(language, 'mobile.settings.hostOverviewHealthy')
              : tMobile(
                  language,
                  snapshot.attention.length === 1
                    ? 'mobile.settings.hostOverviewAttentionCountOne'
                    : 'mobile.settings.hostOverviewAttentionCount',
                  {
                    count: snapshot.attention.length,
                  },
                )}
          </Text>
        </View>
        <Pressable
          onPress={onRefresh}
          disabled={refreshing}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel={tMobile(language, 'mobile.settings.hostOverviewTitle')}
          style={[styles.refreshBtn, { opacity: refreshing ? 0.45 : 1 }]}
        >
          <Reicon name="refresh" color={theme.colors.muted} size={15} boxSize={20} />
        </Pressable>
      </View>

      {/* Attention rows (at most 3) */}
      {visibleAttention.map((item) => {
        const toneColor =
          item.severity === 'error'
            ? theme.colors.danger
            : item.severity === 'warning'
              ? theme.colors.warning
              : theme.colors.info;
        const canOpenUsage = item.code === 'usage_budget_alert' && Boolean(onOpenUsage);
        const canOpenHostUpdate = item.code === 'app_update_ready' && Boolean(onOpenHostUpdate);
        const canPress = canOpenUsage || canOpenHostUpdate;
        return (
          <Pressable
            key={item.id}
            disabled={!canPress}
            onPress={canOpenUsage ? onOpenUsage : canOpenHostUpdate ? onOpenHostUpdate : undefined}
            style={[
              styles.row,
              { borderBottomColor: theme.colors.border, borderBottomWidth: StyleSheet.hairlineWidth },
            ]}
          >
            <Reicon name="alertCircle" color={toneColor} size={15} boxSize={18} />
            <Text style={[styles.attentionText, { color: theme.colors.text }]} numberOfLines={2}>
              {formatAttentionTitle(language, item)}
            </Text>
            {canPress ? (
              <Reicon name="chevronRight" color={theme.colors.muted} size={14} boxSize={16} />
            ) : (
              <Text style={[styles.desktopHint, { color: theme.colors.muted }]} numberOfLines={1}>
                {tMobile(language, 'mobile.settings.hostOverviewDesktopHint')}
              </Text>
            )}
          </Pressable>
        );
      })}

      {hiddenCount > 0 || (canExpand && expanded) ? (
        canExpand ? (
          <Pressable
            onPress={() => setExpanded((v) => !v)}
            style={[
              styles.moreRow,
              { borderBottomColor: theme.colors.border, borderBottomWidth: StyleSheet.hairlineWidth },
            ]}
          >
            <Text style={[styles.metaText, { color: theme.colors.accent, fontWeight: '600' }]}>
              {expanded
                ? tMobile(language, 'mobile.settings.hostOverviewShowFewerGaps')
                : tMobile(language, 'mobile.settings.hostOverviewShowAllGaps', { count: snapshot.attention.length })}
            </Text>
          </Pressable>
        ) : (
          <View
            style={[
              styles.moreRow,
              { borderBottomColor: theme.colors.border, borderBottomWidth: StyleSheet.hairlineWidth },
            ]}
          >
            <Text style={[styles.metaText, { color: theme.colors.muted }]}>
              {tMobile(language, 'mobile.settings.hostOverviewMoreGaps', { count: hiddenCount })}
            </Text>
          </View>
        )
      ) : null}

      {/* Compact host status summary rows */}
      <View
        style={[styles.row, { borderBottomColor: theme.colors.border, borderBottomWidth: StyleSheet.hairlineWidth }]}
      >
        <Reicon name="sliders" color={theme.colors.textSecondary} size={16} boxSize={20} />
        <View style={styles.rowCopy}>
          <Text style={[styles.rowTitle, { color: theme.colors.text }]}>
            {tMobile(language, 'mobile.settings.hostOverviewModels')}
          </Text>
          <Text style={[styles.metaText, { color: theme.colors.muted }]} numberOfLines={1}>
            {tMobile(language, 'mobile.settings.hostOverviewModelsSummary', {
              models: snapshot.models.usableModelsCount,
              providers: snapshot.models.activeConnectionsCount,
              routes: snapshot.models.routesCount,
            })}
          </Text>
        </View>
      </View>

      <Pressable
        disabled={!onOpenCapabilities}
        onPress={onOpenCapabilities}
        style={[
          styles.row,
          snapshot.usage7d
            ? { borderBottomColor: theme.colors.border, borderBottomWidth: StyleSheet.hairlineWidth }
            : undefined,
        ]}
      >
        <Reicon name="sparkles" color={theme.colors.textSecondary} size={16} boxSize={20} />
        <View style={styles.rowCopy}>
          <Text style={[styles.rowTitle, { color: theme.colors.text }]}>
            {tMobile(language, 'mobile.settings.hostOverviewChannelsCaps')}
          </Text>
          <Text style={[styles.metaText, { color: theme.colors.muted }]} numberOfLines={1}>
            {tMobile(language, 'mobile.settings.hostOverviewChannelsCapsSummary', {
              channels: snapshot.channels.connectedCount,
              mcp: snapshot.capabilities.connectedMcpCount,
              skills: snapshot.capabilities.enabledSkillsCount,
            })}
          </Text>
        </View>
        {onOpenCapabilities ? <Reicon name="chevronRight" color={theme.colors.muted} size={14} boxSize={16} /> : null}
      </Pressable>

      {snapshot.usage7d ? (
        <Pressable disabled={!onOpenUsage} onPress={onOpenUsage} style={styles.row}>
          <Reicon name="clock" color={theme.colors.textSecondary} size={16} boxSize={20} />
          <View style={styles.rowCopy}>
            <Text style={[styles.rowTitle, { color: theme.colors.text }]}>
              {tMobile(language, 'mobile.settings.hostOverviewUsage7d')}
            </Text>
            <Text style={[styles.metaText, { color: theme.colors.muted }]} numberOfLines={1}>
              {tMobile(language, 'mobile.settings.hostOverviewUsage7dSummary', {
                tokens: formatOverviewTokens(snapshot.usage7d.totalTokens),
                cost: formatOverviewCost(snapshot.usage7d.apiCostUsd, snapshot.usage7d.currency),
                today: formatOverviewTokens(snapshot.usage7d.todayTokens),
              })}
            </Text>
          </View>
          {onOpenUsage ? <Reicon name="chevronRight" color={theme.colors.muted} size={14} boxSize={16} /> : null}
        </Pressable>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 12,
    gap: 12,
  },
  headerLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flex: 1,
    minWidth: 0,
  },
  healthDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  headerTitle: {
    fontSize: 13.5,
    fontWeight: '600',
    flex: 1,
  },
  refreshBtn: {
    padding: 4,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 12,
    gap: 12,
  },
  moreRow: {
    paddingHorizontal: 16,
    paddingVertical: 8,
  },
  rowCopy: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  rowTitle: {
    fontSize: 14.5,
    fontWeight: '500',
  },
  attentionText: {
    flex: 1,
    fontSize: 13.5,
    fontWeight: '500',
    lineHeight: 18,
  },
  metaText: {
    fontSize: 12,
  },
  desktopHint: {
    fontSize: 11.5,
  },
});
