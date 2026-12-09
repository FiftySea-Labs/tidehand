import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Pressable, StyleSheet, Text, View } from 'react-native';
import { type Href, useRouter } from 'expo-router';
import { useRemoteActions } from '../../context/RemoteAppContext';
import { buildFlowPrivilegeSaveInput } from '../../features/flows/flowPrivilegeHelpers';
import type { MobileScheduleReadinessReport } from '../../features/flows/flowStore';
import {
  dedupeScheduleUpgradeTargets,
  formatScheduleReadinessBlockerMessage,
  type ScheduleUpgradeTarget,
} from '../../features/schedules/scheduleReadiness';
import {
  canElevateRemotePrivilege,
  formatRemoteErrorMessage,
  isOwnerAcl,
} from '../../features/security/aclPermissions';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useFlowStore, useHostSessionStore, useRosterStore } from '../../stores/remoteStores';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { Reicon } from '../Reicon';

/**
 * Calm L2 readiness banner querying `schedules.readiness` for a BOT or Flow
 * schedule target, exposing one-tap L3-confirmed Trusted upgrades and
 * workspace-skill trust links when blockers exist.
 */
export function MobileScheduleReadinessBanner(props: {
  target: { kind: 'bot' | 'flow'; id: string } | null;
  language: MobileLanguage;
  active?: boolean;
  showWhenReady?: boolean;
  onUpgraded?: () => void;
  onBeforeNavigate?: (navigate: () => void) => void;
}) {
  const { theme } = useMobileTheme();
  const router = useRouter();
  const effectiveAcl = useHostSessionStore((s) => s.effectiveAcl);
  const hostCapabilities = useHostSessionStore((s) => s.hostCapabilities);
  const bots = useRosterStore((s) => s.bots);
  const flows = useFlowStore((s) => s.flows);
  const { checkScheduleReadiness, updateBot, saveFlow, getFlow } = useRemoteActions();

  const [report, setReport] = useState<MobileScheduleReadinessReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [upgradingKey, setUpgradingKey] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const reqSeqRef = useRef(0);

  const isOwner = isOwnerAcl(effectiveAcl);
  const canElevate = canElevateRemotePrivilege(effectiveAcl, hostCapabilities);
  const targetKind = props.target?.kind;
  const targetId = props.target?.id;

  const refresh = useCallback(async () => {
    const seq = ++reqSeqRef.current;
    if (!targetKind || !targetId || !isOwner || props.active === false) {
      setReport(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    setErrorText(null);
    try {
      const res = await checkScheduleReadiness({ kind: targetKind, id: targetId });
      if (reqSeqRef.current !== seq) return;
      setReport(res);
    } catch {
      // Older hosts without schedules.readiness degrade cleanly without blocking editing.
      if (reqSeqRef.current !== seq) return;
      setReport(null);
    } finally {
      if (reqSeqRef.current === seq) setLoading(false);
    }
  }, [checkScheduleReadiness, isOwner, props.active, targetId, targetKind]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const upgradeTargets = useMemo(() => dedupeScheduleUpgradeTargets(report), [report]);
  const untrustedSkillExecutors = useMemo(() => {
    if (!report) return [];
    const seen = new Set<string>();
    return report.blockers.filter((b) => {
      if (b.code !== 'WORKSPACE_SKILLS_UNTRUSTED') return false;
      const key = `${b.executor.kind}:${b.executor.id}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }, [report]);

  const handleUpgrade = useCallback(
    (target: ScheduleUpgradeTarget) => {
      if (!canElevate || upgradingKey) return;
      Alert.alert(
        tMobile(props.language, 'mobile.flows.scheduleReadinessUpgradeConfirmTitle', { name: target.name }),
        tMobile(props.language, 'mobile.flows.scheduleReadinessUpgradeConfirmBody'),
        [
          { text: tMobile(props.language, 'common.action.cancel'), style: 'cancel' },
          {
            text: tMobile(props.language, 'common.action.confirm'),
            onPress: () => {
              const key = `${target.kind}:${target.id}`;
              setUpgradingKey(key);
              setErrorText(null);
              void (async () => {
                try {
                  if (target.kind === 'bot') {
                    const bot = bots.find((b) => b.id === target.id);
                    await updateBot(target.id, bot?.version, {
                      permissionPolicy: 'trusted',
                      confirmedHighRisk: true,
                    });
                  } else {
                    const flowObj = flows.find((f) => f.id === target.id) ?? (await getFlow(target.id));
                    if (flowObj) {
                      await saveFlow(
                        buildFlowPrivilegeSaveInput(flowObj, {
                          permissionPolicy: 'trusted',
                          confirmedHighRisk: true,
                        }),
                      );
                    }
                  }
                  props.onUpgraded?.();
                  await refresh();
                } catch (err) {
                  setErrorText(formatRemoteErrorMessage(err, props.language));
                } finally {
                  setUpgradingKey(null);
                }
              })();
            },
          },
        ],
      );
    },
    [bots, canElevate, flows, getFlow, props, refresh, saveFlow, updateBot, upgradingKey],
  );

  if (!isOwner || !targetKind || !targetId) return null;
  if (loading && !report) {
    return (
      <View style={[styles.loadingStrip, { borderColor: theme.colors.border, backgroundColor: theme.colors.quiet }]}>
        <ActivityIndicator size="small" color={theme.colors.muted} />
      </View>
    );
  }
  if (!report) return null;
  if (report.blockers.length === 0) {
    if (!props.showWhenReady) return null;
    return (
      <View style={[styles.readyRow, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}>
        <View style={[styles.dot, { backgroundColor: theme.colors.success }]} />
        <Text style={{ color: theme.colors.textSecondary, fontSize: 12.5, fontWeight: '500', flex: 1 }}>
          {tMobile(props.language, 'mobile.flows.scheduleReadinessReady')}
        </Text>
      </View>
    );
  }

  const hasBlocking = report.blockers.some((b) => b.severity === 'blocking');
  const stripeColor = hasBlocking ? theme.colors.danger : theme.colors.warning;

  return (
    <View
      testID="schedule.readinessBanner"
      style={[
        styles.card,
        {
          backgroundColor: theme.colors.surface,
          borderColor: theme.colors.border,
          borderLeftColor: stripeColor,
        },
      ]}
    >
      <View style={styles.titleRow}>
        <Reicon name="alertCircle" color={stripeColor} size={15} boxSize={18} />
        <Text style={{ color: theme.colors.text, fontSize: 13.5, fontWeight: '600', flex: 1 }}>
          {tMobile(
            props.language,
            hasBlocking ? 'mobile.flows.scheduleReadinessBlockedTitle' : 'mobile.flows.scheduleReadinessWarningTitle',
          )}
        </Text>
      </View>

      <View style={{ gap: 6 }}>
        {report.blockers.map((blocker, idx) => (
          <View key={`${blocker.code}:${blocker.executor.id}:${idx}`} style={styles.blockerLine}>
            <View
              style={[
                styles.dot,
                {
                  marginTop: 6,
                  backgroundColor: blocker.severity === 'blocking' ? theme.colors.danger : theme.colors.warning,
                },
              ]}
            />
            <Text style={{ color: theme.colors.textSecondary, fontSize: 12.5, lineHeight: 18, flex: 1 }}>
              {formatScheduleReadinessBlockerMessage(blocker, props.language)}
            </Text>
          </View>
        ))}
      </View>

      {errorText ? (
        <Text style={{ color: theme.colors.dangerFg, fontSize: 12, lineHeight: 17 }}>{errorText}</Text>
      ) : null}

      {canElevate && upgradeTargets.length > 0 ? (
        <View style={styles.actionsWrap}>
          {upgradeTargets.map((target) => {
            const key = `${target.kind}:${target.id}`;
            const busy = upgradingKey === key;
            return (
              <Pressable
                key={key}
                disabled={Boolean(upgradingKey)}
                onPress={() => handleUpgrade(target)}
                style={[styles.ctaBtn, { backgroundColor: theme.colors.ctaNeutral, opacity: busy ? 0.6 : 1 }]}
              >
                <Text style={{ color: theme.colors.onCtaNeutral, fontSize: 12.5, fontWeight: '600' }}>
                  {tMobile(props.language, 'mobile.flows.scheduleReadinessUpgradeAction', { name: target.name })}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}

      {untrustedSkillExecutors.length > 0 ? (
        <View style={styles.actionsWrap}>
          {untrustedSkillExecutors.map((blocker) => (
            <Pressable
              key={`skills:${blocker.executor.kind}:${blocker.executor.id}`}
              onPress={() => {
                const href = (
                  blocker.executor.kind === 'bot'
                    ? `/bots/${encodeURIComponent(blocker.executor.id)}`
                    : `/flows/${encodeURIComponent(blocker.executor.id)}`
                ) as Href;
                if (props.onBeforeNavigate) {
                  props.onBeforeNavigate(() => router.push(href));
                } else {
                  router.push(href);
                }
              }}
              style={[styles.secondaryBtn, { borderColor: theme.colors.border, backgroundColor: theme.colors.quiet }]}
            >
              <Text style={{ color: theme.colors.accent, fontSize: 12.5, fontWeight: '600' }}>
                {tMobile(props.language, 'mobile.flows.scheduleReadinessOpenSkills')}
              </Text>
            </Pressable>
          ))}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  loadingStrip: {
    paddingVertical: 10,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
  },
  readyRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
  },
  card: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    borderLeftWidth: 2,
    paddingHorizontal: 14,
    paddingVertical: 12,
    gap: 10,
  },
  titleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  blockerLine: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  actionsWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginTop: 2,
  },
  ctaBtn: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 999,
  },
  secondaryBtn: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
});
