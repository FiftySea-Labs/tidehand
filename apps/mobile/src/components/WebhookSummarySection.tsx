import { useState } from 'react';
import { ActivityIndicator, Alert, Pressable, StyleSheet, Text, View } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import type {
  InboundWebhookSummary,
  WebhookDeliveryLogPublic,
  WebhookProviderPreset,
  WebhookRelayStatusSummary,
} from '@tidehand/remote-protocol';
import { useRemoteActions } from '../context/RemoteAppContext';
import { formatRemoteErrorMessage } from '../features/security/aclPermissions';
import { tMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { CompactSwitch } from './CompactSwitch';
import { Reicon } from './Reicon';

function formatPresetBadge(preset: WebhookProviderPreset): string {
  switch (preset) {
    case 'github':
      return 'GitHub';
    case 'stripe':
      return 'Stripe';
    case 'linear':
      return 'Linear';
    case 'slack':
      return 'Slack';
    case 'feishu':
      return 'Feishu';
    case 'standard_webhooks':
      return 'Standard';
    case 'header_token':
      return 'Token';
    case 'custom_hmac':
      return 'Custom HMAC';
    default:
      return 'TideHand';
  }
}

export function WebhookSummarySection(props: {
  language: MobileLanguage;
  webhooks: readonly InboundWebhookSummary[];
  relayStatus?: WebhookRelayStatusSummary | null;
  canManage: boolean;
  busy?: boolean;
  onToggleEnabled?: (webhookId: string, enabled: boolean) => Promise<void>;
  onRotateUrl?: (webhookId: string) => Promise<void>;
  onLoadDeliveries?: (webhookId: string, limit?: number) => Promise<WebhookDeliveryLogPublic[]>;
  onNotice?: (message: string) => void;
}) {
  const { theme } = useMobileTheme();
  const { listWebhookDeliveries } = useRemoteActions();
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [expandedDeliveriesId, setExpandedDeliveriesId] = useState<string | null>(null);
  const [deliveriesById, setDeliveriesById] = useState<Record<string, WebhookDeliveryLogPublic[]>>({});
  const [loadingDeliveriesId, setLoadingDeliveriesId] = useState<string | null>(null);
  const loadDeliveriesFn = props.onLoadDeliveries ?? listWebhookDeliveries;

  async function handleToggleDeliveries(hook: InboundWebhookSummary) {
    if (expandedDeliveriesId === hook.id) {
      setExpandedDeliveriesId(null);
      return;
    }
    setExpandedDeliveriesId(hook.id);
    if (!loadDeliveriesFn) return;
    setLoadingDeliveriesId(hook.id);
    try {
      const rows = await loadDeliveriesFn(hook.id, 12);
      setDeliveriesById((prev) => ({ ...prev, [hook.id]: Array.isArray(rows) ? rows : [] }));
    } catch (err) {
      reportError(err);
    } finally {
      setLoadingDeliveriesId((cur) => (cur === hook.id ? null : cur));
    }
  }

  if (props.webhooks.length === 0) return null;

  const relayStatus = props.relayStatus;
  const showQuota = Boolean(
    relayStatus?.dailyLimit &&
      relayStatus.dailyUsed !== undefined &&
      relayStatus.dailyUsed / relayStatus.dailyLimit >= 0.7,
  );
  const droppedCount = relayStatus?.droppedSinceLastDrain ?? 0;

  async function handleCopyUrl(hook: InboundWebhookSummary) {
    const url = hook.publicUrl ?? hook.localUrl;
    if (!url) return;
    await Clipboard.setStringAsync(url).catch(() => {});
    setCopiedId(hook.id);
    props.onNotice?.(tMobile(props.language, 'mobile.bots.webhookUrlCopied'));
    setTimeout(() => {
      setCopiedId((cur) => (cur === hook.id ? null : cur));
    }, 1600);
  }

  function reportError(err: unknown) {
    const message = formatRemoteErrorMessage(err, props.language);
    if (props.onNotice) {
      props.onNotice(message);
    } else {
      Alert.alert(tMobile(props.language, 'mobile.bots.webhooks'), message);
    }
  }

  async function handleToggle(hook: InboundWebhookSummary, nextEnabled: boolean) {
    if (!props.onToggleEnabled || pendingId) return;
    setPendingId(hook.id);
    try {
      await props.onToggleEnabled(hook.id, nextEnabled);
    } catch (err) {
      reportError(err);
    } finally {
      setPendingId(null);
    }
  }

  function confirmRotate(hook: InboundWebhookSummary) {
    if (!props.onRotateUrl || pendingId) return;
    Alert.alert(
      tMobile(props.language, 'mobile.bots.webhookRotateConfirmTitle'),
      tMobile(props.language, 'mobile.bots.webhookRotateConfirmBody', { name: hook.name }),
      [
        { text: tMobile(props.language, 'common.action.cancel'), style: 'cancel' },
        {
          text: tMobile(props.language, 'mobile.bots.webhookRotateUrl'),
          style: 'destructive',
          onPress: () => {
            setPendingId(hook.id);
            void props.onRotateUrl!(hook.id)
              .then(() => {
                props.onNotice?.(tMobile(props.language, 'mobile.bots.webhookUrlRotated'));
              })
              .catch((err) => {
                reportError(err);
              })
              .finally(() => setPendingId(null));
          },
        },
      ],
    );
  }

  return (
    <View style={styles.root}>
      {showQuota || droppedCount > 0 ? (
        <View style={[styles.noticeRow, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}>
          <Reicon name="alertCircle" color={theme.colors.muted} size={14} boxSize={18} />
          <Text style={[styles.noticeText, { color: theme.colors.muted }]}>
            {[
              showQuota
                ? tMobile(props.language, 'mobile.bots.webhookQuotaNotice', {
                    used: relayStatus?.dailyUsed ?? 0,
                    limit: relayStatus?.dailyLimit ?? 0,
                  })
                : null,
              droppedCount > 0
                ? tMobile(props.language, 'mobile.bots.webhookDroppedNotice', { count: droppedCount })
                : null,
            ]
              .filter(Boolean)
              .join(' · ')}
          </Text>
        </View>
      ) : null}

      {props.webhooks.map((hook, idx) => {
        const isPublic = hook.accessMode === 'public_relay';
        const relayOnline = Boolean(
          relayStatus?.relayConnected && relayStatus?.relaySupportsWebhooks && hook.publicUrl,
        );
        const statusText = !hook.enabled
          ? tMobile(props.language, 'mobile.bots.webhookPaused')
          : isPublic
            ? relayOnline
              ? tMobile(props.language, 'mobile.bots.webhookPublicOnline')
              : tMobile(props.language, 'mobile.bots.webhookRelayOffline')
            : tMobile(props.language, 'mobile.bots.webhookLocalOnly');
        const copyTarget = hook.publicUrl ?? hook.localUrl;
        const rowBusy = Boolean(props.busy || pendingId === hook.id);

        return (
          <View
            key={hook.id}
            style={[
              styles.row,
              idx > 0 ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border } : null,
            ]}
          >
            <View style={styles.rowHeader}>
              <View style={styles.titleCol}>
                <Text style={[styles.name, { color: theme.colors.text }]} numberOfLines={1}>
                  {hook.name}
                </Text>
                <Text style={[styles.meta, { color: theme.colors.muted }]} numberOfLines={1}>
                  {statusText} · {formatPresetBadge(hook.providerPreset)} · {hook.triggerCount}
                </Text>
              </View>
              {props.canManage && props.onToggleEnabled ? (
                <CompactSwitch
                  size="sm"
                  accessibilityLabel={hook.name}
                  value={hook.enabled}
                  disabled={rowBusy}
                  onValueChange={(next) => void handleToggle(hook, next)}
                />
              ) : null}
            </View>

            <View style={styles.actionsRow}>
              {copyTarget ? (
                <Pressable
                  disabled={rowBusy}
                  onPress={() => void handleCopyUrl(hook)}
                  style={[styles.pillBtn, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
                >
                  <Reicon
                    name={copiedId === hook.id ? 'check' : 'copy'}
                    color={copiedId === hook.id ? theme.colors.accent : theme.colors.textSecondary}
                    size={13}
                    boxSize={16}
                  />
                  <Text
                    style={{
                      color: copiedId === hook.id ? theme.colors.accent : theme.colors.textSecondary,
                      fontSize: 12,
                      fontWeight: '600',
                    }}
                  >
                    {copiedId === hook.id
                      ? tMobile(props.language, 'mobile.bots.webhookUrlCopied')
                      : tMobile(props.language, 'mobile.bots.webhookCopyUrl')}
                  </Text>
                </Pressable>
              ) : null}

              {props.canManage && isPublic && props.onRotateUrl ? (
                <Pressable
                  disabled={rowBusy}
                  onPress={() => confirmRotate(hook)}
                  style={[styles.pillBtn, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
                >
                  <Reicon name="refresh" color={theme.colors.textSecondary} size={13} boxSize={16} />
                  <Text style={{ color: theme.colors.textSecondary, fontSize: 12, fontWeight: '600' }}>
                    {tMobile(props.language, 'mobile.bots.webhookRotateUrl')}
                  </Text>
                </Pressable>
              ) : null}

              <Pressable
                testID={`webhook.deliveries.${hook.id}`}
                disabled={rowBusy}
                onPress={() => void handleToggleDeliveries(hook)}
                style={[styles.pillBtn, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
              >
                <Reicon
                  name={expandedDeliveriesId === hook.id ? 'chevronDown' : 'clock'}
                  color={theme.colors.textSecondary}
                  size={13}
                  boxSize={16}
                />
                <Text style={{ color: theme.colors.textSecondary, fontSize: 12, fontWeight: '600' }}>
                  {tMobile(props.language, 'mobile.bots.webhookDeliveries')}
                </Text>
              </Pressable>
            </View>

            {expandedDeliveriesId === hook.id ? (
              <View style={[styles.deliveriesBox, { borderLeftColor: theme.colors.border }]}>
                {loadingDeliveriesId === hook.id ? (
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                    <ActivityIndicator size="small" color={theme.colors.accent} />
                    <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
                      {tMobile(props.language, 'mobile.bots.webhookDeliveriesLoading')}
                    </Text>
                  </View>
                ) : (deliveriesById[hook.id]?.length ?? 0) === 0 ? (
                  <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
                    {tMobile(props.language, 'mobile.bots.webhookDeliveriesEmpty')}
                  </Text>
                ) : (
                  (deliveriesById[hook.id] ?? []).slice(0, 8).map((entry) => {
                    const isOk =
                      entry.outcome === 'accepted' || entry.outcome === 'ping' || entry.outcome === 'challenge';
                    const isWarn =
                      entry.outcome === 'deduplicated' || entry.outcome === 'filtered' || entry.outcome === 'throttled';
                    const dotColor = isOk ? theme.colors.success : isWarn ? theme.colors.warning : theme.colors.danger;
                    return (
                      <View key={entry.id} style={styles.deliveryItem}>
                        <View style={[styles.deliveryDot, { backgroundColor: dotColor }]} />
                        <Text
                          style={{
                            color: theme.colors.textSecondary,
                            fontSize: 11.5,
                            flex: 1,
                            fontVariant: ['tabular-nums'],
                          }}
                          numberOfLines={1}
                        >
                          {[
                            entry.outcome,
                            entry.httpStatus ? `HTTP ${entry.httpStatus}` : null,
                            entry.summary,
                            new Date(entry.receivedAt).toLocaleTimeString(),
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </Text>
                      </View>
                    );
                  })
                )}
              </View>
            ) : null}
          </View>
        );
      })}

      <Text style={[styles.hint, { color: theme.colors.muted }]}>
        {tMobile(props.language, 'mobile.bots.webhookEditOnMac')}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    gap: 8,
  },
  noticeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  noticeText: {
    flex: 1,
    fontSize: 12,
    lineHeight: 16,
  },
  row: {
    paddingVertical: 8,
    gap: 8,
  },
  rowHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  titleCol: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  name: {
    fontSize: 14,
    fontWeight: '600',
  },
  meta: {
    fontSize: 12,
  },
  actionsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 8,
  },
  pillBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  hint: {
    fontSize: 12,
    lineHeight: 16,
  },
  deliveriesBox: {
    borderLeftWidth: 1.5,
    paddingLeft: 10,
    marginTop: 6,
    gap: 5,
  },
  deliveryItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  deliveryDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
});
