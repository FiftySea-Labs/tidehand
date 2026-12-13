import { useEffect, useRef, useState } from 'react';
import { Platform, StyleSheet, Text, View } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import Constants from 'expo-constants';
import * as FileSystem from 'expo-file-system';
import * as Network from 'expo-network';
import * as Sharing from 'expo-sharing';
import {
  OFFICIAL_RELAY_URLS,
  resolveClientConnectionIndicator,
  type MobileNetworkKind,
  type RelayEnvironment,
} from '@tidehand/remote-protocol';
import { mobileConnectionStatusLabel } from '../../../components/ConnectionDot';
import { useMobileUpdates } from '../../../context/MobileUpdateContext';
import { useRemoteActions } from '../../../context/RemoteAppContext';
import { tMobile, translateMobile } from '../../../i18n';
import { useHostSessionStore } from '../../../stores/remoteStores';
import { useMobileTheme } from '../../../theme/ThemeProvider';
import { formatMobileClientBuild, formatRemoteHostBuild } from '../../diagnostics/buildInfo';
import { buildRedactedMobileDiagnostics } from '../../diagnostics/connectionDiagnostics';
import {
  runConnectivityProbe,
  type ConnectivityVerdictCode,
  type RedactedConnectivityProbeSummary,
} from '../../diagnostics/connectivityProbe';
import { resolveMobileEffectiveRelayUrl } from '../../testing/testEnvironment';
import { getAclRoleLabel } from '../../security/aclPermissions';
import {
  SettingsActionRow,
  SettingsInfoRow,
  SettingsSection,
  SettingsSegmentedControl,
} from '../components/SettingsPrimitives';

/**
 * Connection diagnostics summary, recent security events, redacted JSON export,
 * and non-production Relay environment switcher (`testEntryEnabled`).
 */
export function DiagnosticsSectionContent(props?: { autoRunCheck?: boolean }) {
  const { theme } = useMobileTheme();
  const language = useHostSessionStore((s) => s.language);
  const testEntryEnabled = useHostSessionStore((s) => s.testEntryEnabled);
  const relayEnv = useHostSessionStore((s) => s.relayEnv);
  const activeHost = useHostSessionStore((s) => s.activeHost);
  const hostSummary = useHostSessionStore((s) => s.hostSummary);
  const effectiveAcl = useHostSessionStore((s) => s.effectiveAcl);
  const securityEvents = useHostSessionStore((s) => s.securityEvents);
  const hostPoolEntries = useHostSessionStore((s) => s.hostPoolEntries);
  const pushStatus = useHostSessionStore((s) => s.pushStatus);
  const connectionState = useHostSessionStore((s) => s.connectionState);
  const { snapshot: updateSnapshot } = useMobileUpdates();
  const { setRelayEnv, probeRelayEnv } = useRemoteActions();

  const [diagNotice, setDiagNotice] = useState<string | null>(null);
  const diagTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const probeAbortRef = useRef<AbortController | null>(null);
  const autoCheckedRef = useRef(false);
  const [checkingConnectivity, setCheckingConnectivity] = useState(false);
  const [connectivityResult, setConnectivityResult] = useState<RedactedConnectivityProbeSummary | null>(null);
  const [probingEnv, setProbingEnv] = useState(false);
  const [envProbeText, setEnvProbeText] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    return () => {
      if (diagTimerRef.current) clearTimeout(diagTimerRef.current);
      probeAbortRef.current?.abort();
    };
  }, []);

  async function resolveCurrentNetworkKind(): Promise<MobileNetworkKind> {
    try {
      const state = await Network.getNetworkStateAsync();
      if (!state.isConnected) return 'none';
      return state.type === Network.NetworkStateType.WIFI || state.type === Network.NetworkStateType.ETHERNET
        ? 'wifi'
        : 'cellular';
    } catch {
      return 'wifi';
    }
  }

  function formatConnectivityVerdict(summary: RedactedConnectivityProbeSummary): {
    tone: 'success' | 'danger';
    text: string;
  } {
    const verdictKeyMap: Record<
      ConnectivityVerdictCode,
      | 'mobile.settings.diagVerdictOffline'
      | 'mobile.settings.diagVerdictDirectOnly'
      | 'mobile.settings.diagVerdictProxyStall'
      | 'mobile.settings.diagVerdictNetworkBlocked'
      | 'mobile.settings.diagVerdictWsBlocked'
      | 'mobile.settings.diagVerdictHealthy'
    > = {
      network_offline: 'mobile.settings.diagVerdictOffline',
      direct_ok_relay_blocked: 'mobile.settings.diagVerdictDirectOnly',
      proxy_or_crossborder_stall: 'mobile.settings.diagVerdictProxyStall',
      dns_or_network_blocked: 'mobile.settings.diagVerdictNetworkBlocked',
      http_ok_ws_blocked: 'mobile.settings.diagVerdictWsBlocked',
      relay_healthy: 'mobile.settings.diagVerdictHealthy',
    };
    const baseText = tMobile(language, verdictKeyMap[summary.verdict]);
    const latencySuffix =
      summary.verdict === 'relay_healthy' && summary.httpsLatencyMs !== undefined
        ? ` · ${summary.httpsLatencyMs} ms`
        : summary.verdict === 'direct_ok_relay_blocked' && summary.directLatencyMs !== undefined
          ? ` · ${summary.directLatencyMs} ms`
          : '';
    return {
      tone: summary.verdict === 'relay_healthy' || summary.verdict === 'direct_ok_relay_blocked' ? 'success' : 'danger',
      text: `${baseText}${latencySuffix}`,
    };
  }

  async function handleRunConnectivityCheck() {
    if (checkingConnectivity) return;
    probeAbortRef.current?.abort();
    const ctrl = new AbortController();
    probeAbortRef.current = ctrl;
    setCheckingConnectivity(true);
    try {
      const networkKind = await resolveCurrentNetworkKind();
      // Preserve strict zero-official-traffic isolation when paired in `lan_only` mode (`activeHost.relayUrl === ''`).
      const targetRelayUrl = activeHost
        ? activeHost.relayUrl
          ? resolveMobileEffectiveRelayUrl(activeHost.relayUrl, testEntryEnabled, relayEnv)
          : ''
        : OFFICIAL_RELAY_URLS[relayEnv];
      const activePoolProfile = activeHost
        ? hostPoolEntries.find((entry) => entry.profile.hostId === activeHost.hostId)?.profile
        : undefined;
      const lanCandidates = [activePoolProfile?.dynamicLanHint, activePoolProfile?.lanHint, activeHost?.lanHint].filter(
        (h): h is string => Boolean(h?.trim()),
      );
      const overlayCandidates = [
        ...(activePoolProfile?.overlayHints ?? []),
        ...(activeHost?.overlayHints ?? []),
      ].filter((h): h is string => Boolean(h?.trim()));
      const directHints =
        networkKind === 'wifi' ? [...lanCandidates, ...overlayCandidates] : [...overlayCandidates, ...lanCandidates];

      const summary = await runConnectivityProbe({
        relayUrl: targetRelayUrl,
        ...(activeHost?.relayPin ? { relayPin: activeHost.relayPin } : {}),
        networkKind,
        directHints,
        isIos: Platform.OS === 'ios',
        signal: ctrl.signal,
      });
      if (!ctrl.signal.aborted) {
        setConnectivityResult(summary);
      }
    } catch {
      if (!ctrl.signal.aborted) {
        setConnectivityResult({
          at: new Date().toISOString(),
          verdict: 'dns_or_network_blocked',
          networkKind: 'wifi',
          httpsOk: false,
        });
      }
    } finally {
      if (probeAbortRef.current === ctrl) {
        probeAbortRef.current = null;
        setCheckingConnectivity(false);
      }
    }
  }

  useEffect(() => {
    if (props?.autoRunCheck && !autoCheckedRef.current) {
      autoCheckedRef.current = true;
      void handleRunConnectivityCheck();
    }
  }, [props?.autoRunCheck]);

  function showTransientNotice(message: string) {
    setDiagNotice(message);
    if (diagTimerRef.current) clearTimeout(diagTimerRef.current);
    diagTimerRef.current = setTimeout(() => setDiagNotice(null), 2_500);
  }

  const clientBuildLabel = formatMobileClientBuild({
    appVersion: updateSnapshot.appVersion,
    buildNumber: updateSnapshot.buildNumber,
    gitCommit: updateSnapshot.gitCommit,
  });
  const otaTagLabel =
    updateSnapshot.currentUpdateId && !updateSnapshot.isEmbeddedLaunch
      ? `${translateMobile(language, 'updateOtaPatch')} ${updateSnapshot.currentUpdateId.slice(0, 8)}`
      : translateMobile(language, 'updateOtaEmbedded');
  const remoteHostBuildLabel = formatRemoteHostBuild(hostSummary);
  const diagnosticActiveHost = activeHost
    ? {
        ...activeHost,
        hostVersion: hostSummary?.hostVersion,
        hostCommit: hostSummary?.hostCommit,
      }
    : null;

  function buildReport(): string {
    const configRuntime = Constants.expoConfig?.runtimeVersion;
    const runtimeVersion =
      updateSnapshot.runtimeVersion?.trim() || (typeof configRuntime === 'string' ? configRuntime : 'unknown');
    const normalizedOtaUpdateId = updateSnapshot.isEmbeddedLaunch
      ? 'embedded'
      : (updateSnapshot.currentUpdateId ?? 'embedded');
    return buildRedactedMobileDiagnostics({
      appVersion: updateSnapshot.appVersion,
      buildNumber: updateSnapshot.buildNumber,
      gitCommit: updateSnapshot.gitCommit,
      runtimeVersion,
      otaUpdateId: normalizedOtaUpdateId,
      platform: Platform.OS,
      language,
      relayEnv,
      connectionState,
      activeHost: diagnosticActiveHost,
      hostCount: hostPoolEntries.length,
      effectiveAcl,
      pushStatus,
      events: securityEvents,
      lastConnectivityProbe: connectivityResult,
    });
  }

  return (
    <View style={styles.stack}>
      <SettingsSection title={tMobile(language, 'mobile.settings.sectionDiagnosticsSummary')}>
        <SettingsInfoRow
          label={tMobile(language, 'mobile.settings.clientVersionLabel')}
          value={`${clientBuildLabel} · ${otaTagLabel}`}
        />
        <SettingsInfoRow
          label={tMobile(language, 'mobile.settings.diagHostLabel')}
          value={
            activeHost
              ? `${activeHost.hostName}${remoteHostBuildLabel ? ` · ${remoteHostBuildLabel}` : ''}`
              : tMobile(language, 'mobile.settings.unpaired')
          }
        />
        <SettingsInfoRow
          label={tMobile(language, 'mobile.settings.diagRoleLabel')}
          value={getAclRoleLabel(effectiveAcl, language)}
        />
        <SettingsInfoRow
          label={tMobile(language, 'mobile.settings.diagRouteLabel')}
          value={mobileConnectionStatusLabel(language, resolveClientConnectionIndicator(connectionState).status)}
        />
        <SettingsInfoRow
          label={tMobile(language, 'mobile.settings.diagHostKeyLabel')}
          value={
            activeHost?.hostPubKey
              ? `${activeHost.hostPubKey.slice(0, 14)}…`
              : tMobile(language, 'mobile.settings.unpaired')
          }
        />
        <SettingsInfoRow
          label={tMobile(language, 'mobile.settings.diagDeviceIdLabel')}
          value={activeHost?.deviceId ?? tMobile(language, 'mobile.settings.unassigned')}
        />
      </SettingsSection>

      <SettingsSection
        title={tMobile(language, 'mobile.settings.sectionDiagnosticsActions')}
        messages={[
          connectivityResult ? formatConnectivityVerdict(connectivityResult) : null,
          diagNotice ? { text: diagNotice, tone: 'success' } : null,
        ]}
      >
        <SettingsActionRow
          icon="wifi"
          title={
            checkingConnectivity
              ? tMobile(language, 'mobile.settings.checkingConnectivity')
              : tMobile(language, 'mobile.settings.checkConnectivity')
          }
          tone="accent"
          disabled={checkingConnectivity}
          onPress={() => {
            void handleRunConnectivityCheck();
          }}
        />
        <SettingsActionRow
          icon="copy"
          title={tMobile(language, 'mobile.settings.copyDiagnostics')}
          onPress={() => {
            const report = buildReport();
            void Clipboard.setStringAsync(report)
              .catch(() => {})
              .finally(() => {
                showTransientNotice(tMobile(language, 'mobile.settings.redactedDiagnosticsCopied'));
              });
          }}
        />
        <SettingsActionRow
          icon="share"
          title={tMobile(language, 'mobile.settings.exportJson')}
          onPress={() => {
            void (async () => {
              const report = buildReport();
              const target = `${FileSystem.cacheDirectory ?? ''}tidehand-diagnostics-${Date.now()}.json`;
              await FileSystem.writeAsStringAsync(target, report).catch(() => {});
              if (await Sharing.isAvailableAsync().catch(() => false)) {
                await Sharing.shareAsync(target, { mimeType: 'application/json' }).catch(() => {});
              } else {
                await Clipboard.setStringAsync(report).catch(() => {});
                showTransientNotice(tMobile(language, 'mobile.settings.copiedToClipboard'));
              }
            })();
          }}
        />
      </SettingsSection>

      <SettingsSection title={tMobile(language, 'mobile.settings.sectionSecurityEvents')}>
        {securityEvents.length === 0 ? (
          <View style={styles.emptyPad}>
            <Text style={{ color: theme.colors.muted, fontSize: 13 }}>
              {tMobile(language, 'mobile.settings.noSecurityEvents')}
            </Text>
          </View>
        ) : (
          securityEvents.slice(0, 20).map((ev, idx) => (
            <View key={`${ev.at}-${idx}`} style={styles.eventRow}>
              <Text
                style={{
                  color: theme.colors.textSecondary,
                  fontSize: 12,
                  lineHeight: 18,
                  fontFamily: theme.typography.fontMono,
                }}
              >
                {`${new Date(ev.at).toLocaleTimeString()} · [${ev.route}] ${ev.event}`}
              </Text>
            </View>
          ))
        )}
      </SettingsSection>

      {testEntryEnabled ? (
        <SettingsSection
          testID="mobile-test-env-entry"
          title={`${translateMobile(language, 'testEntryTitle')} · ${translateMobile(language, 'testEntryRelayEnv')}`}
          footer={OFFICIAL_RELAY_URLS[relayEnv]}
          messages={[
            envProbeText
              ? {
                  text: envProbeText.text,
                  tone: envProbeText.ok ? 'success' : 'danger',
                }
              : null,
          ]}
        >
          <View style={styles.segPad}>
            <SettingsSegmentedControl<RelayEnvironment>
              value={relayEnv}
              options={[
                { value: 'production', label: translateMobile(language, 'testEntryEnvProduction') },
                { value: 'staging', label: translateMobile(language, 'testEntryEnvStaging') },
              ]}
              onChange={(next) => {
                setEnvProbeText(null);
                void setRelayEnv(next);
              }}
            />
          </View>
          <SettingsActionRow
            icon="wifi"
            title={
              probingEnv ? translateMobile(language, 'testEntryProbing') : translateMobile(language, 'testEntryProbe')
            }
            tone="accent"
            disabled={probingEnv}
            onPress={() => {
              void (async () => {
                setProbingEnv(true);
                try {
                  const res = await probeRelayEnv(relayEnv);
                  setEnvProbeText(
                    res.ok
                      ? {
                          ok: true,
                          text: `${translateMobile(language, 'testEntryProbeOk')} · v${res.protocolVersion ?? 1} · ${res.latencyMs ?? 0} ms`,
                        }
                      : {
                          ok: false,
                          text: `${translateMobile(language, 'testEntryProbeFail')} (${res.url})`,
                        },
                  );
                } catch {
                  setEnvProbeText({
                    ok: false,
                    text: `${translateMobile(language, 'testEntryProbeFail')} (${OFFICIAL_RELAY_URLS[relayEnv]})`,
                  });
                } finally {
                  setProbingEnv(false);
                }
              })();
            }}
          />
        </SettingsSection>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  stack: { gap: 20 },
  emptyPad: {
    paddingHorizontal: 16,
    paddingVertical: 14,
  },
  eventRow: {
    paddingHorizontal: 16,
    paddingVertical: 10,
  },
  segPad: {
    paddingHorizontal: 16,
    paddingVertical: 12,
  },
});
