import { formatCompactTokens, formatCurrencyBalance, formatQuotaBalance } from '@tidehand/i18n';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, AppState, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import type {
  MobileUsageBreakdownRow,
  MobileUsageQuotasRequest,
  MobileUsageQuotasResult,
  MobileUsageSummary,
} from '../features/bots/controlAndInsightsStore';
import { formatRemoteErrorMessage } from '../features/security/aclPermissions';
import { tapSettingsHaptic } from '../features/settings/components/SettingsPrimitives';
import { createMobileQuotaController, type MobileQuotaController } from '../features/usage/quotaRefreshState';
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
  return formatCompactTokens(n, { millionDecimals: 2, thousandDecimals: 1, zeroFallback: '0' });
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

function formatQuotaUpdatedAt(observedAt: number | undefined, now: number, lang: MobileLanguage): string {
  if (!observedAt || !Number.isFinite(observedAt)) return '';
  const diffMs = Math.max(0, now - observedAt);
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 1) return tMobile(lang, 'mobile.bots.quotaUpdatedJustNow');
  if (mins < 60) return tMobile(lang, 'mobile.bots.quotaUpdatedMinutesAgo', { mins });
  const hours = Math.floor(mins / 60);
  if (hours < 24) return tMobile(lang, 'mobile.bots.quotaUpdatedHoursAgo', { hours });
  const days = Math.floor(hours / 24);
  return tMobile(lang, 'mobile.bots.quotaUpdatedDaysAgo', { days });
}

function formatQuotaAge(observedAt: number | undefined, now: number, lang: MobileLanguage): string {
  if (!observedAt || !Number.isFinite(observedAt)) return '';
  const diffMs = Math.max(0, now - observedAt);
  const mins = Math.max(1, Math.floor(diffMs / 60_000));
  if (mins < 60) return tMobile(lang, 'mobile.bots.quotaAgeMinutes', { mins });
  const hours = Math.floor(mins / 60);
  if (hours < 24) return tMobile(lang, 'mobile.bots.quotaAgeHours', { hours });
  const days = Math.floor(hours / 24);
  return tMobile(lang, 'mobile.bots.quotaAgeDays', { days });
}

function formatQuotaResetIn(resetsAt: number | undefined, now: number, lang: MobileLanguage): string {
  if (!resetsAt || resetsAt <= now) return '';
  const diffMin = Math.max(1, Math.round((resetsAt - now) / 60_000));
  if (diffMin < 60) return tMobile(lang, 'mobile.bots.quotaResetsInM', { mins: diffMin });
  const hours = Math.floor(diffMin / 60);
  const mins = diffMin % 60;
  if (hours < 24) return tMobile(lang, 'mobile.bots.quotaResetsInHM', { hours, mins });
  const days = Math.floor(hours / 24);
  const remH = hours % 24;
  return tMobile(lang, 'mobile.bots.quotaResetsInDH', { days, hours: remH });
}

function quotaErrorMessage(code: string | undefined, lang: MobileLanguage): string | undefined {
  if (!code) return undefined;
  switch (code) {
    case 'MODEL_AUTH_REQUIRED':
    case 'MODEL_AUTH_FAILED':
    case 'MODEL_ACCOUNT_CHANGED':
      return tMobile(lang, 'mobile.bots.quotaSignInExpired');
    case 'MODEL_RUNTIME_MISSING':
      return tMobile(lang, 'mobile.bots.quotaRuntimeUnavailable');
    case 'MODEL_RATE_LIMITED':
      return tMobile(lang, 'mobile.bots.quotaRateLimited');
    case 'MODEL_QUOTA_TIMEOUT':
      return tMobile(lang, 'mobile.bots.quotaRefreshTimedOut');
    default:
      return tMobile(lang, 'mobile.bots.quotaRefreshFailed');
  }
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
  onLoadQuotas: (options?: MobileUsageQuotasRequest) => Promise<MobileUsageQuotasResult | null>;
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
  const [quotaRefreshing, setQuotaRefreshing] = useState(false);
  const [quotaErrorText, setQuotaErrorText] = useState<string | null>(null);
  const reqSeqRef = useRef(0);
  const lastHostKeyRef = useRef<string | undefined>(props.hostKey);
  const lastRefreshSignalRef = useRef<number>(props.refreshSignal ?? 0);
  const lastQuotaHostKeyRef = useRef<string | undefined>(props.hostKey);
  const lastQuotaRefreshSignalRef = useRef<number>(props.refreshSignal ?? 0);
  const prevQuotaOnlineRef = useRef<boolean | undefined>(props.isOnline);
  const onLoadQuotasRef = useRef(props.onLoadQuotas);
  onLoadQuotasRef.current = props.onLoadQuotas;
  const languageRef = useRef(props.language);
  languageRef.current = props.language;

  const quotaControllerRef = useRef<MobileQuotaController | null>(null);
  if (!quotaControllerRef.current) {
    quotaControllerRef.current = createMobileQuotaController({
      fetchQuotas: (request) => onLoadQuotasRef.current(request),
      formatError: (err) => formatRemoteErrorMessage(err, languageRef.current),
      onChange: (snap) => {
        setQuotas(snap.quotas);
        setQuotaRefreshing(snap.refreshing);
        setQuotaErrorText(snap.errorText);
      },
    });
  }

  const loadStats = useCallback(
    async (activeRange: UsageRangeKey) => {
      const seq = ++reqSeqRef.current;
      setLoading(true);
      setErrorText(null);
      try {
        const [sum, bd] = await Promise.all([props.onLoadSummary(activeRange), props.onLoadBreakdown(activeRange)]);
        if (reqSeqRef.current !== seq) return;
        setSummary(sum);
        setBreakdown(bd);
      } catch (err) {
        if (reqSeqRef.current !== seq) return;
        setErrorText(formatRemoteErrorMessage(err, props.language));
      } finally {
        if (reqSeqRef.current === seq) setLoading(false);
      }
    },
    [props.language, props.onLoadBreakdown, props.onLoadSummary],
  );

  // Stats lifecycle: reloads summary + breakdown on range/host/online/manual refresh changes.
  useEffect(() => {
    const hostChanged = lastHostKeyRef.current !== props.hostKey;
    lastHostKeyRef.current = props.hostKey;

    const currentSignal = props.refreshSignal ?? 0;
    lastRefreshSignalRef.current = currentSignal;

    if (!props.active || hostChanged) {
      reqSeqRef.current += 1;
      setSummary(null);
      setBreakdown({ model: [], executor: [] });
      setErrorText(null);
      if (!props.active) return;
    }
    if (props.isOnline === false) {
      setLoading(false);
      return;
    }
    void loadStats(range);
  }, [props.active, props.hostKey, props.isOnline, props.refreshSignal, range, loadStats]);

  // Quotas lifecycle: completely decoupled from `range` so switching time windows never
  // interrupts or stalls in-flight quota probes, and reconnecting reloads fresh quotas.
  useEffect(() => {
    const controller = quotaControllerRef.current!;
    const hostChanged = lastQuotaHostKeyRef.current !== props.hostKey;
    lastQuotaHostKeyRef.current = props.hostKey;

    const currentSignal = props.refreshSignal ?? 0;
    const isManualRefresh = currentSignal > lastQuotaRefreshSignalRef.current;
    lastQuotaRefreshSignalRef.current = currentSignal;

    const wasOffline = prevQuotaOnlineRef.current === false && props.isOnline !== false;
    prevQuotaOnlineRef.current = props.isOnline;

    if (!props.active || hostChanged) {
      controller.reset();
      if (!props.active) return;
    }
    if (props.isOnline === false) {
      controller.onOffline();
      return;
    }
    if (isManualRefresh) {
      void controller.load('force');
    } else if (wasOffline) {
      void controller.onReconnect();
    } else if (hostChanged || !controller.hasLoaded()) {
      void controller.load('cache');
    }
  }, [props.active, props.hostKey, props.isOnline, props.refreshSignal]);

  // Refresh stale owner quotas silently when the app returns to foreground while on Usage.
  useEffect(() => {
    if (!props.active || props.isOnline === false) return;
    let prevState = AppState.currentState;
    const sub = AppState.addEventListener('change', (nextState) => {
      const resumed = prevState !== 'active' && nextState === 'active';
      prevState = nextState;
      if (!resumed) return;
      void quotaControllerRef.current?.onForegroundResume();
    });
    return () => sub.remove();
  }, [props.active, props.isOnline]);

  const now = Date.now();
  const latestQuotaObservedAt =
    quotas?.scope === 'owner'
      ? quotas.connections.reduce<number | undefined>(
          (latest, conn) => (conn.observedAt && (!latest || conn.observedAt > latest) ? conn.observedAt : latest),
          undefined,
        )
      : undefined;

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
              {typeof totals?.subscriptionValueUsd === 'number' && totals.subscriptionValueUsd > 0 ? (
                <Text style={[styles.tabularText, { color: theme.colors.muted, fontSize: 11.5 }]}>
                  {tMobile(props.language, 'mobile.bots.subscriptionRefValue', {
                    value: formatUsd(totals.subscriptionValueUsd),
                  })}
                </Text>
              ) : null}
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
              <View style={styles.rowBetween}>
                <View style={styles.quotaHeaderTitleGroup}>
                  <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '600' }}>
                    {tMobile(props.language, 'mobile.bots.accountQuotas')}
                  </Text>
                  {quotaRefreshing ? (
                    <Text style={[styles.tabularText, { color: theme.colors.muted, fontSize: 12 }]}>
                      {tMobile(props.language, 'mobile.bots.refreshingQuotas')}
                    </Text>
                  ) : latestQuotaObservedAt ? (
                    <Text style={[styles.tabularText, { color: theme.colors.muted, fontSize: 12 }]}>
                      {formatQuotaUpdatedAt(latestQuotaObservedAt, now, props.language)}
                    </Text>
                  ) : null}
                </View>
                <Pressable
                  testID="usage.quotas.refresh"
                  accessibilityRole="button"
                  accessibilityLabel={tMobile(props.language, 'mobile.bots.refreshQuotas')}
                  disabled={quotaRefreshing || props.isOnline === false}
                  hitSlop={8}
                  onPress={() => {
                    tapSettingsHaptic();
                    void quotaControllerRef.current?.load('force');
                  }}
                  style={({ pressed }) => [
                    styles.quotaRefreshBtn,
                    {
                      opacity: quotaRefreshing || props.isOnline === false ? 0.5 : pressed ? 0.65 : 1,
                    },
                  ]}
                >
                  {quotaRefreshing ? (
                    <ActivityIndicator size="small" color={theme.colors.accent} />
                  ) : (
                    <Reicon name="refresh" color={theme.colors.accent} size={15} />
                  )}
                </Pressable>
              </View>
              {quotaErrorText ? (
                <Text style={{ color: theme.colors.dangerFg, fontSize: 12, lineHeight: 17 }}>{quotaErrorText}</Text>
              ) : null}
              {quotas.connections.map((conn) => {
                const connErr = quotaErrorMessage(conn.refreshError, props.language);
                const balances = conn.balances ?? [];
                const hasReadings = conn.windows.length > 0 || balances.length > 0;
                const isBalanceOnly = conn.windows.length === 0 && balances.length > 0;
                const hideSyntheticWindow =
                  balances.length > 0 &&
                  (conn.windows.length === 0 || (conn.windows.length === 1 && !conn.windows[0]?.resetsAt));
                return (
                  <View key={conn.connectionId} style={{ gap: 6 }}>
                    <View style={styles.rowBetween}>
                      <Text
                        style={{ color: theme.colors.text, fontSize: 13.5, fontWeight: '600', flex: 1 }}
                        numberOfLines={1}
                      >
                        {conn.connectionName}
                        {conn.accountLabel ? ` · ${conn.accountLabel}` : ''}
                      </Text>
                      {conn.blocked ? (
                        <Text style={{ color: theme.colors.dangerFg, fontSize: 11.5, fontWeight: '600' }}>
                          {tMobile(
                            props.language,
                            isBalanceOnly ? 'mobile.bots.balanceExhausted' : 'mobile.bots.quotaLimitReached',
                          )}
                        </Text>
                      ) : conn.stale && conn.observedAt && hasReadings ? (
                        <Text style={[styles.tabularText, { color: theme.colors.muted, fontSize: 11.5 }]}>
                          {formatQuotaAge(conn.observedAt, now, props.language)}
                        </Text>
                      ) : null}
                    </View>
                    {!hasReadings ? (
                      <Text
                        style={{
                          color: connErr ? theme.colors.dangerFg : theme.colors.muted,
                          fontSize: 12,
                          lineHeight: 17,
                        }}
                      >
                        {connErr ??
                          (quotaRefreshing && conn.reportsQuota !== false
                            ? tMobile(props.language, 'mobile.bots.refreshingQuotas')
                            : conn.reportsQuota !== false
                              ? tMobile(props.language, 'mobile.bots.tapRefreshToReadQuota')
                              : tMobile(props.language, 'mobile.bots.quotaNotReported'))}
                      </Text>
                    ) : (
                      <>
                        {balances.map((entry, idx) => {
                          const depleted = conn.blocked || entry.amount <= 0;
                          const breakdownParts: string[] = [];
                          if (typeof entry.toppedUp === 'number' && Number.isFinite(entry.toppedUp)) {
                            breakdownParts.push(
                              tMobile(props.language, 'mobile.bots.balanceToppedUp', {
                                amount: formatCurrencyBalance(entry.toppedUp, entry.currency),
                              }),
                            );
                          }
                          if (typeof entry.granted === 'number' && Number.isFinite(entry.granted)) {
                            breakdownParts.push(
                              tMobile(props.language, 'mobile.bots.balanceGranted', {
                                amount: formatCurrencyBalance(entry.granted, entry.currency),
                              }),
                            );
                          }
                          return (
                            <View key={`${conn.connectionId}:bal:${entry.currency}:${idx}`} style={{ gap: 2 }}>
                              <View style={styles.rowBetween}>
                                <Text style={{ color: theme.colors.textSecondary, fontSize: 12 }}>
                                  {tMobile(props.language, 'mobile.bots.balance')}
                                </Text>
                                <Text
                                  style={[
                                    styles.tabularText,
                                    {
                                      color: depleted ? theme.colors.dangerFg : theme.colors.text,
                                      fontSize: 12.5,
                                      fontWeight: '600',
                                    },
                                  ]}
                                >
                                  {formatQuotaBalance(entry)}
                                </Text>
                              </View>
                              {breakdownParts.length > 0 ? (
                                <Text style={[styles.tabularText, { color: theme.colors.muted, fontSize: 11 }]}>
                                  {breakdownParts.join(' · ')}
                                </Text>
                              ) : null}
                            </View>
                          );
                        })}
                        {!hideSyntheticWindow
                          ? conn.windows.map((win, idx) => {
                              const resetText = formatQuotaResetIn(win.resetsAt, now, props.language);
                              const pacePct =
                                typeof win.paceRemainingPercent === 'number' &&
                                Number.isFinite(win.paceRemainingPercent)
                                  ? Math.max(2, Math.min(98, win.paceRemainingPercent))
                                  : null;
                              return (
                                <View key={`${conn.connectionId}:${idx}`} style={{ gap: 4 }}>
                                  <View style={styles.rowBetween}>
                                    <Text style={{ color: theme.colors.textSecondary, fontSize: 12 }}>{win.label}</Text>
                                    <View style={styles.quotaWinRight}>
                                      {resetText ? (
                                        <Text
                                          style={[styles.tabularText, { color: theme.colors.muted, fontSize: 11.5 }]}
                                        >
                                          {resetText}
                                        </Text>
                                      ) : null}
                                      <Text
                                        style={[
                                          styles.tabularText,
                                          { color: theme.colors.text, fontSize: 12, fontWeight: '600' },
                                        ]}
                                      >
                                        {Math.round(win.remaining)}%
                                      </Text>
                                    </View>
                                  </View>
                                  <View
                                    style={[
                                      styles.barTrack,
                                      styles.quotaBarTrack,
                                      { backgroundColor: theme.colors.quiet },
                                    ]}
                                  >
                                    <View
                                      style={[
                                        styles.barFill,
                                        {
                                          backgroundColor:
                                            win.remaining <= 10
                                              ? theme.colors.danger
                                              : win.remaining <= 25
                                                ? theme.colors.warning
                                                : win.remaining <= 50
                                                  ? theme.colors.info
                                                  : theme.colors.success,
                                          width: `${Math.max(0, Math.min(100, Math.round(win.remaining)))}%`,
                                        },
                                      ]}
                                    />
                                    {pacePct !== null ? (
                                      <View
                                        pointerEvents="none"
                                        style={[
                                          styles.quotaPaceMarker,
                                          { left: `${pacePct}%`, backgroundColor: theme.colors.text },
                                        ]}
                                      />
                                    ) : null}
                                  </View>
                                </View>
                              );
                            })
                          : null}
                        {connErr ? (
                          <Text style={{ color: theme.colors.dangerFg, fontSize: 12, lineHeight: 17 }}>{connErr}</Text>
                        ) : null}
                      </>
                    )}
                  </View>
                );
              })}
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
  onLoadQuotas: (options?: MobileUsageQuotasRequest) => Promise<MobileUsageQuotasResult | null>;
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
  quotaBarTrack: {
    overflow: 'visible',
    position: 'relative',
  },
  barFill: {
    height: '100%',
    borderRadius: 3,
  },
  quotaPaceMarker: {
    position: 'absolute',
    top: -2,
    bottom: -2,
    width: 1.5,
    opacity: 0.6,
  },
  quotaHeaderTitleGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flex: 1,
    flexWrap: 'wrap',
  },
  quotaRefreshBtn: {
    width: 28,
    height: 28,
    alignItems: 'center',
    justifyContent: 'center',
  },
  quotaWinRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  tabularText: {
    fontVariant: ['tabular-nums'],
  },
});
