import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import type {
  MobileUsageBreakdownRow,
  MobileUsageQuotasResult,
  MobileUsageSummary,
} from '../features/bots/controlAndInsightsStore';
import { formatRemoteErrorMessage } from '../features/security/aclPermissions';
import type { MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { Reicon } from './Reicon';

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
  if (range === 'today') return lang === 'zh-CN' ? '今天' : 'Today';
  if (range === '7d') return lang === 'zh-CN' ? '7 天' : '7d';
  if (range === '30d') return lang === 'zh-CN' ? '30 天' : '30d';
  return lang === 'zh-CN' ? '全部' : 'All';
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
    if (!props.visible) {
      reqSeqRef.current += 1;
      setSummary(null);
      setBreakdown({ model: [], executor: [] });
      setQuotas(null);
      setErrorText(null);
      return;
    }
    void loadAll(range, false);
  }, [props.visible, range, loadAll]);

  const totals = summary?.totals;
  const maxModelTokens = Math.max(1, ...breakdown.model.map((r) => (Number.isFinite(r.tokens) ? r.tokens : 0)));
  const maxExecTokens = Math.max(1, ...breakdown.executor.map((r) => (Number.isFinite(r.tokens) ? r.tokens : 0)));

  return (
    <Modal
      visible={props.visible}
      animationType="slide"
      presentationStyle={Platform.OS === 'ios' ? 'pageSheet' : 'fullScreen'}
      onRequestClose={props.onClose}
    >
      <SafeAreaView style={[styles.screen, { backgroundColor: theme.colors.background }]} edges={['top', 'bottom']}>
        <View style={[styles.header, { borderBottomColor: theme.colors.border }]}>
          <Text style={{ color: theme.colors.text, fontSize: 18, fontWeight: '700', flex: 1 }}>
            {props.language === 'zh-CN' ? '用量与配额' : 'Usage & Quotas'}
          </Text>
          <Pressable
            onPress={() => void loadAll(range, true)}
            hitSlop={8}
            style={{ paddingHorizontal: 6, paddingVertical: 4 }}
          >
            <Text style={{ color: theme.colors.accent, fontSize: 13.5, fontWeight: '600' }}>
              {props.language === 'zh-CN' ? '刷新' : 'Refresh'}
            </Text>
          </Pressable>
          <Pressable onPress={props.onClose} hitSlop={8} style={{ padding: 4 }}>
            <Reicon name="x" color={theme.colors.muted} size={18} />
          </Pressable>
        </View>

        <ScrollView contentContainerStyle={styles.body}>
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
                <View
                  style={[styles.kpiCell, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
                >
                  <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
                    {props.language === 'zh-CN' ? '总 Token' : 'Total Tokens'}
                  </Text>
                  <Text style={{ color: theme.colors.text, fontSize: 22, fontWeight: '700' }}>
                    {formatTokens(totals?.totalTokens)}
                  </Text>
                </View>
                <View
                  style={[styles.kpiCell, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
                >
                  <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
                    {props.language === 'zh-CN' ? '预估 API 费用' : 'Est. API Cost'}
                  </Text>
                  <Text style={{ color: theme.colors.text, fontSize: 22, fontWeight: '700' }}>
                    {formatUsd(totals?.apiCostUsd)}
                  </Text>
                </View>
                <View
                  style={[styles.kpiCell, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
                >
                  <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
                    {props.language === 'zh-CN' ? '执行次数' : 'Runs'}
                  </Text>
                  <Text style={{ color: theme.colors.text, fontSize: 20, fontWeight: '700' }}>
                    {totals?.runCount ?? 0}
                  </Text>
                </View>
                <View
                  style={[styles.kpiCell, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
                >
                  <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
                    {props.language === 'zh-CN' ? '缓存命中' : 'Cache Hit'}
                  </Text>
                  <Text style={{ color: theme.colors.text, fontSize: 20, fontWeight: '700' }}>
                    {typeof totals?.cacheHitRate === 'number' ? `${Math.round(totals.cacheHitRate * 100)}%` : '—'}
                  </Text>
                </View>
              </View>

              {/* Quotas Section */}
              {quotas?.scope === 'member' ? (
                <View
                  style={[styles.section, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '600' }}>
                    {props.language === 'zh-CN' ? '我的个人配额' : 'My Personal Quota'}
                  </Text>
                  <View style={{ gap: 10 }}>
                    <View style={{ gap: 4 }}>
                      <View style={styles.rowBetween}>
                        <Text style={{ color: theme.colors.textSecondary, fontSize: 13 }}>
                          {props.language === 'zh-CN' ? '今日 Token' : 'Daily Tokens'}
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
                            {props.language === 'zh-CN' ? '本月费用' : 'Monthly Spend'}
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
                <View
                  style={[styles.section, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '600' }}>
                    {props.language === 'zh-CN' ? '模型账号配额' : 'Account Quotas'}
                  </Text>
                  {quotas.connections.map((conn) => (
                    <View key={conn.connectionId} style={{ gap: 6 }}>
                      <Text style={{ color: theme.colors.text, fontSize: 13.5, fontWeight: '600' }}>
                        {conn.connectionName}
                        {conn.accountLabel ? ` · ${conn.accountLabel}` : ''}
                      </Text>
                      {conn.windows.length === 0 ? (
                        <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
                          {props.language === 'zh-CN' ? '暂无窗口配额数据' : 'No quota window data'}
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
                <View
                  style={[styles.section, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '600' }}>
                    {props.language === 'zh-CN' ? '按模型分布' : 'By Model'}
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
                <View
                  style={[styles.section, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '600' }}>
                    {props.language === 'zh-CN' ? '按 BOT / 流程分布' : 'By BOT / Flow'}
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
        </ScrollView>
      </SafeAreaView>
    </Modal>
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
