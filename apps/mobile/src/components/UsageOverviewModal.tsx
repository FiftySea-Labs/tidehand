import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import type {
  MobileUsageBreakdownRow,
  MobileUsageQuotasResult,
  MobileUsageSummary,
} from '../features/bots/controlAndInsightsStore';
import { formatRemoteErrorMessage } from '../features/security/aclPermissions';
import { tMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { Reicon } from './Reicon';
import { AdaptiveSheetModal } from './AdaptiveSheetFrame';

function clampPercentWidth(numerator: number, denominator: number, minPct = 0): `${number}%` {
  if (!Number.isFinite(numerator) || numerator <= 0 || !Number.isFinite(denominator) || denominator <= 0) {
    return '0%';
  }
  const pct = Math.max(minPct, Math.min(100, Math.round((numerator / denominator) * 100)));
  return `${pct}%`;
}

type UsageRangeKey = 'today' | '7d' | '30d' | 'all';

const RANGES: readonly UsageRangeKey[] = ['today', '7d', '30d', 'all'];

function formatTokens(n?: number | null): string {
  const value = typeof n === 'number' && Number.isFinite(n) ? n : 0;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return String(Math.round(value));
}

function formatUsd(n?: number | null): string {
  const value = typeof n === 'number' && Number.isFinite(n) ? n : 0;
  if (value === 0) return '$0.00';
  if (value < 0.01) return `$${value.toFixed(4)}`;
  return `$${value.toFixed(2)}`;
}

function rangeLabel(range: UsageRangeKey, lang: MobileLanguage): string {
  if (range === 'today') return tMobile(lang, 'common.time.today');
  if (range === '7d') return tMobile(lang, 'mobile.bots.7d');
  if (range === '30d') return tMobile(lang, 'mobile.bots.30d');
  return tMobile(lang, 'mobile.inbox.all');
}

export interface UsageOverviewContentProps {
  active: boolean;
  language: MobileLanguage;
  /** Stable active host identifier; switching hosts clears stale data and reloads. */
  hostKey?: string;
  /** Connection online flag; reconnecting triggers an automatic reload. */
  isOnline?: boolean;
  refreshSignal?: number;
  onLoadSummary: (range: UsageRangeKey) => Promise<MobileUsageSummary | null>;
  onLoadBreakdown: (range: UsageRangeKey) => Promise<{
    model: MobileUsageBreakdownRow[];
    executor: MobileUsageBreakdownRow[];
  }>;
  onLoadQuotas: (forceRefresh?: boolean) => Promise<MobileUsageQuotasResult | null>;
}

/**
 * Reusable Usage & Quotas content surface shared by `/settings/usage`,
 * iPad split settings, and `UsageOverviewModal`.
 */
export function UsageOverviewContent(props: UsageOverviewContentProps) {
  const { theme } = useMobileTheme();
  const [range, setRange] = useState<UsageRangeKey>('7d');
  const [loading, setLoading] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [summary, setSummary] = useState<MobileUsageSummary | null>(null);
  const [breakdown, setBreakdown] = useState<{
    model: MobileUsageBreakdownRow[];
    executor: MobileUsageBreakdownRow[];
  }>({ model: [], executor: [] });
  const [quotas, setQuotas] = useState<MobileUsageQuotasResult | null>(null);
  const reqSeqRef = useRef(0);
  const lastHostKeyRef = useRef<string | undefined>(props.hostKey);
  const lastRefreshSignalRef = useRef<number>(props.refreshSignal ?? 0);

  const loadAll = useCallback(
    async (activeRange: UsageRangeKey, forceQuotas = false) => {
      const seq = ++reqSeqRef.current;
      setLoading(true);
      setErrorText(null);
      try {
        const [sum, bd, qt] = await Promise.all([
          props.onLoadSummary(activeRange),
          props.onLoadBreakdown(activeRange),
          props.onLoadQuotas(forceQuotas),
        ]);
        if (reqSeqRef.current !== seq) return;
        setSummary(sum);
        setBreakdown(bd);
        setQuotas(qt);
      } catch (err) {
        if (reqSeqRef.current !== seq) return;
        setErrorText(formatRemoteErrorMessage(err, props.language));
      } finally {
        if (reqSeqRef.current === seq) setLoading(false);
      }
    },
    [props.language, props.onLoadBreakdown, props.onLoadQuotas, props.onLoadSummary],
  );

  useEffect(() => {
    const hostChanged = lastHostKeyRef.current !== props.hostKey;
    lastHostKeyRef.current = props.hostKey;

    const currentSignal = props.refreshSignal ?? 0;
    const isManualRefresh = currentSignal > lastRefreshSignalRef.current;
    lastRefreshSignalRef.current = currentSignal;

    if (!props.active || hostChanged) {
      reqSeqRef.current += 1;
      setSummary(null);
      setBreakdown({ model: [], executor: [] });
      setQuotas(null);
      setErrorText(null);
      if (!props.active) return;
    }
    if (props.isOnline === false) {
      setLoading(false);
      return;
    }
    void loadAll(range, isManualRefresh);
  }, [props.active, props.hostKey, props.isOnline, props.refreshSignal, range, loadAll]);

  const totals = summary?.totals;
  const maxModelTokens = Math.max(1, ...breakdown.model.map((r) => (Number.isFinite(r.tokens) ? r.tokens : 0)));
  const maxExecTokens = Math.max(1, ...breakdown.executor.map((r) => (Number.isFinite(r.tokens) ? r.tokens : 0)));

  return (
    <View style={styles.contentWrap}>
      <View style={[styles.rangeTrack, { backgroundColor: theme.colors.quiet, borderRadius: theme.radius.pill }]}>
        {RANGES.map((key) => {
          const active = range === key;
          return (
            <Pressable
              key={key}
              onPress={() => setRange(key)}
              style={[
                styles.rangeBtn,
                {
                  backgroundColor: active ? theme.colors.surface : 'transparent',
                  borderRadius: theme.radius.pill,
                },
              ]}
            >
              <Text
                style={{
                  color: active ? theme.colors.text : theme.colors.muted,
                  fontSize: 13,
                  fontWeight: active ? '600' : '500',
                }}
              >
                {rangeLabel(key, props.language)}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {errorText ? (
        <View
          style={{
            backgroundColor: theme.colors.dangerBg,
            borderRadius: 12,
            paddingHorizontal: 12,
            paddingVertical: 9,
          }}
        >
          <Text style={{ color: theme.colors.dangerFg, fontSize: 12.5, lineHeight: 18 }}>{errorText}</Text>
        </View>
      ) : null}

      {loading && !summary ? (
        <View style={styles.centerBox}>
          <ActivityIndicator color={theme.colors.accent} />
        </View>
      ) : (
        <>
          {/* KPI Grid */}
          <View style={styles.kpiGrid}>
            <View style={[styles.kpiCell, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}>
              <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
                {tMobile(props.language, 'mobile.bots.totalTokens')}
              </Text>
              <Text style={{ color: theme.colors.text, fontSize: 22, fontWeight: '700' }}>
                {formatTokens(totals?.totalTokens)}
              </Text>
            </View>
            <View style={[styles.kpiCell, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}>
              <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
                {tMobile(props.language, 'mobile.bots.estApiCost')}
              </Text>
              <Text style={{ color: theme.colors.text, fontSize: 22, fontWeight: '700' }}>
                {formatUsd(totals?.apiCostUsd)}
              </Text>
            </View>
            <View style={[styles.kpiCell, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}>
              <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
                {tMobile(props.language, 'mobile.bots.runs')}
              </Text>
              <Text style={{ color: theme.colors.text, fontSize: 20, fontWeight: '700' }}>{totals?.runCount ?? 0}</Text>
            </View>
            <View style={[styles.kpiCell, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}>
              <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
                {tMobile(props.language, 'mobile.bots.cacheHit')}
              </Text>
              <Text style={{ color: theme.colors.text, fontSize: 20, fontWeight: '700' }}>
                {typeof totals?.cacheHitRate === 'number' ? `${Math.round(totals.cacheHitRate * 100)}%` : '—'}
              </Text>
            </View>
          </View>

          {/* Quotas Section */}
          {quotas?.scope === 'member' ? (
            <View style={[styles.section, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}>
              <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '600' }}>
                {tMobile(props.language, 'mobile.bots.myPersonalQuota')}
              </Text>
              <View style={{ gap: 10 }}>
                <View style={{ gap: 4 }}>
                  <View style={styles.rowBetween}>
                    <Text style={{ color: theme.colors.textSecondary, fontSize: 13 }}>
                      {tMobile(props.language, 'mobile.bots.dailyTokens')}
                    </Text>
                    <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '600' }}>
                      {formatTokens(quotas.dailyTokensUsed)}
                      {quotas.dailyTokenLimit ? ` / ${formatTokens(quotas.dailyTokenLimit)}` : ''}
                    </Text>
                  </View>
                  {quotas.dailyTokenLimit ? (
                    <View style={[styles.barTrack, { backgroundColor: theme.colors.quiet }]}>
                      <View
                        style={[
                          styles.barFill,
                          {
                            backgroundColor:
                              quotas.dailyTokensUsed >= quotas.dailyTokenLimit
                                ? theme.colors.danger
                                : theme.colors.accent,
                            width: `${Math.min(100, Math.round((quotas.dailyTokensUsed / quotas.dailyTokenLimit) * 100))}%`,
                          },
                        ]}
                      />
                    </View>
                  ) : null}
                </View>
                {quotas.monthlyUsdHardCap || quotas.monthlyUsdSoftCap ? (
                  <View style={{ gap: 4 }}>
                    <View style={styles.rowBetween}>
                      <Text style={{ color: theme.colors.textSecondary, fontSize: 13 }}>
                        {tMobile(props.language, 'mobile.bots.monthlySpend')}
                      </Text>
                      <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '600' }}>
                        {formatUsd(quotas.monthlyUsdSpent)} /{' '}
                        {formatUsd(quotas.monthlyUsdHardCap ?? quotas.monthlyUsdSoftCap)}
                      </Text>
                    </View>
                    <View style={[styles.barTrack, { backgroundColor: theme.colors.quiet }]}>
                      <View
                        style={[
                          styles.barFill,
                          {
                            backgroundColor: theme.colors.accent,
                            width: `${Math.min(
                              100,
                              Math.round(
                                (quotas.monthlyUsdSpent /
                                  Math.max(0.01, quotas.monthlyUsdHardCap ?? quotas.monthlyUsdSoftCap ?? 1)) *
                                  100,
                              ),
                            )}%`,
                          },
                        ]}
                      />
                    </View>
                  </View>
                ) : null}
              </View>
            </View>
          ) : quotas?.scope === 'owner' && quotas.connections.length > 0 ? (
            <View style={[styles.section, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}>
              <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '600' }}>
                {tMobile(props.language, 'mobile.bots.accountQuotas')}
              </Text>
              {quotas.connections.map((conn) => (
                <View key={conn.connectionId} style={{ gap: 6 }}>
                  <Text style={{ color: theme.colors.text, fontSize: 13.5, fontWeight: '600' }}>
                    {conn.connectionName}
                    {conn.accountLabel ? ` · ${conn.accountLabel}` : ''}
                  </Text>
                  {conn.windows.length === 0 ? (
                    <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
                      {tMobile(props.language, 'mobile.bots.noQuotaWindowData')}
                    </Text>
                  ) : (
                    conn.windows.map((win, idx) => (
                      <View key={`${conn.connectionId}:${idx}`} style={{ gap: 4 }}>
                        <View style={styles.rowBetween}>
                          <Text style={{ color: theme.colors.textSecondary, fontSize: 12 }}>{win.label}</Text>
                          <Text style={{ color: theme.colors.text, fontSize: 12, fontWeight: '600' }}>
                            {Math.round(win.remaining)}%
                          </Text>
                        </View>
                        <View style={[styles.barTrack, { backgroundColor: theme.colors.quiet }]}>
                          <View
                            style={[
                              styles.barFill,
                              {
                                backgroundColor:
                                  win.remaining <= 15
                                    ? theme.colors.danger
                                    : win.remaining <= 35
                                      ? theme.colors.warning
                                      : theme.colors.accent,
                                width: `${Math.max(0, Math.min(100, Math.round(win.remaining)))}%`,
                              },
                            ]}
                          />
                        </View>
                      </View>
                    ))
                  )}
                </View>
              ))}
            </View>
          ) : null}

          {/* Model Breakdown */}
          {breakdown.model.length > 0 ? (
            <View style={[styles.section, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}>
              <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '600' }}>
                {tMobile(props.language, 'mobile.bots.byModel')}
              </Text>
              {breakdown.model.slice(0, 8).map((row) => (
                <View key={row.key} style={{ gap: 4 }}>
                  <View style={styles.rowBetween}>
                    <Text style={{ color: theme.colors.text, fontSize: 13.5, flex: 1 }} numberOfLines={1}>
                      {row.label}
                    </Text>
                    <Text style={{ color: theme.colors.textSecondary, fontSize: 12.5 }}>
                      {formatTokens(row.tokens)} · {row.runs}x
                    </Text>
                  </View>
                  <View style={[styles.barTrack, { backgroundColor: theme.colors.quiet }]}>
                    <View
                      style={[
                        styles.barFill,
                        {
                          backgroundColor: theme.colors.accent,
                          width: clampPercentWidth(row.tokens, maxModelTokens, 3),
                        },
                      ]}
                    />
                  </View>
                </View>
              ))}
            </View>
          ) : null}

          {/* Executor Breakdown */}
          {breakdown.executor.length > 0 ? (
            <View style={[styles.section, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}>
              <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '600' }}>
                {tMobile(props.language, 'mobile.bots.byBotFlow')}
              </Text>
              {breakdown.executor.slice(0, 8).map((row) => (
                <View key={row.key} style={{ gap: 4 }}>
                  <View style={styles.rowBetween}>
                    <Text style={{ color: theme.colors.text, fontSize: 13.5, flex: 1 }} numberOfLines={1}>
                      {row.label}
                    </Text>
                    <Text style={{ color: theme.colors.textSecondary, fontSize: 12.5 }}>
                      {formatTokens(row.tokens)} · {row.runs}x
                    </Text>
                  </View>
                  <View style={[styles.barTrack, { backgroundColor: theme.colors.quiet }]}>
                    <View
                      style={[
                        styles.barFill,
                        {
                          backgroundColor: theme.colors.textSecondary,
                          width: clampPercentWidth(row.tokens, maxExecTokens, 3),
                        },
                      ]}
                    />
                  </View>
                </View>
              ))}
            </View>
          ) : null}
        </>
      )}
    </View>
  );
}

/**
 * Read-only Usage & Quotas overview modal (`usage-v1`).
 * Host Owner sees host-wide token/cost breakdown and upstream account quotas;
 * non-owner members strictly see only their own usage and assigned M18 quota limits.
 */
export function UsageOverviewModal(props: {
  visible: boolean;
  language: MobileLanguage;
  onLoadSummary: (range: UsageRangeKey) => Promise<MobileUsageSummary | null>;
  onLoadBreakdown: (range: UsageRangeKey) => Promise<{
    model: MobileUsageBreakdownRow[];
    executor: MobileUsageBreakdownRow[];
  }>;
  onLoadQuotas: (forceRefresh?: boolean) => Promise<MobileUsageQuotasResult | null>;
  onClose: () => void;
}) {
  const { theme } = useMobileTheme();
  const [refreshSignal, setRefreshSignal] = useState(0);

  return (
    <AdaptiveSheetModal visible={props.visible} onClose={props.onClose} maxWidth={780}>
      <View style={[styles.header, { borderBottomColor: theme.colors.border }]}>
        <Text style={{ color: theme.colors.text, fontSize: 18, fontWeight: '700', flex: 1 }}>
          {tMobile(props.language, 'mobile.settings.usageQuotas')}
        </Text>
        <Pressable
          onPress={() => setRefreshSignal((v) => v + 1)}
          hitSlop={8}
          style={{ paddingHorizontal: 6, paddingVertical: 4 }}
        >
          <Text style={{ color: theme.colors.accent, fontSize: 13.5, fontWeight: '600' }}>
            {tMobile(props.language, 'common.action.refresh')}
          </Text>
        </Pressable>
        <Pressable onPress={props.onClose} hitSlop={8} style={{ padding: 4 }}>
          <Reicon name="x" color={theme.colors.muted} size={18} />
        </Pressable>
      </View>

      <ScrollView contentContainerStyle={styles.body}>
        <UsageOverviewContent
          active={props.visible}
          language={props.language}
          refreshSignal={refreshSignal}
          onLoadSummary={props.onLoadSummary}
          onLoadBreakdown={props.onLoadBreakdown}
          onLoadQuotas={props.onLoadQuotas}
        />
      </ScrollView>
    </AdaptiveSheetModal>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 18,
    paddingTop: Platform.OS === 'ios' ? 18 : 20,
    paddingBottom: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  body: {
    padding: 16,
    gap: 16,
    paddingBottom: 40,
  },
  contentWrap: {
    gap: 16,
  },
  rangeTrack: {
    flexDirection: 'row',
    padding: 3,
  },
  rangeBtn: {
    flex: 1,
    alignItems: 'center',
    paddingVertical: 7,
  },
  centerBox: {
    alignItems: 'center',
    paddingVertical: 60,
  },
  kpiGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 10,
  },
  kpiCell: {
    width: '48%',
    flexGrow: 1,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 16,
    padding: 14,
    gap: 4,
  },
  section: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 18,
    padding: 16,
    gap: 12,
  },
  rowBetween: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  barTrack: {
    height: 6,
    borderRadius: 3,
    overflow: 'hidden',
  },
  barFill: {
    height: '100%',
    borderRadius: 3,
  },
});
