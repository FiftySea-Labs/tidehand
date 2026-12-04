import { resolveClientConnectionIndicator } from '@tidehand/remote-protocol';
import { createSignal, Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import {
  formatAppVersion,
  formatVersionWithCommit,
  getInjectedAppVersion,
  getInjectedGitCommit,
  normalizeGitCommit,
  UNKNOWN_GIT_COMMIT,
} from '../../../shared/build-info';
import type { DiagnosticsState, LogLevel, RetentionDays } from '../../../shared/diagnostics';
import type { TelemetryPublicState, TelemetryUpdatePatch } from '../../../shared/telemetry';
import { createHostAction, createHostQuery, invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import {
  createPreviewRemoteClientsState,
  type RemoteClientsPublicState,
  type RemoteHostPublicEntry,
} from '../remote/remote-clients-types';
import { Action, ChoiceGroup, KeyValues, Modal, PageHead } from '../../ui/components';
import { ConnectionDot, connectionStatusLabel } from '../../ui/ConnectionDot';
import { CommandButton, ErrorNotice, Loading, SwitchField } from '../../ui/live';
import { FeedbackBundleModal } from './FeedbackBundleModal';
import { LiveLogViewer } from './LiveLogViewer';
import './diagnostics.css';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function DiagnosticsSettings(props: { desktop?: boolean }) {
  const { t } = usePreferences();
  const stateQuery = createHostQuery<DiagnosticsState>(
    'diagnostics.getState',
    () => (props.desktop ? {} : undefined),
    false,
  );
  const remoteClientsQuery = createHostQuery<RemoteClientsPublicState>(
    'remoteClients.getState',
    () => (props.desktop ? {} : undefined),
    true,
  );
  const telemetryQuery = createHostQuery<TelemetryPublicState>(
    'telemetry.getState',
    () => (props.desktop ? {} : undefined),
    false,
  );
  const update = createHostAction();
  const telemetryUpdate = createHostAction();
  const [feedbackOpen, setFeedbackOpen] = createSignal(false);
  const [recentReportsOpen, setRecentReportsOpen] = createSignal(false);
  const [reportsCopied, setReportsCopied] = createSignal(false);
  const [toast, setToast] = createSignal('');

  const previewRemoteMode =
    typeof window !== 'undefined' ? new URLSearchParams(window.location.search).get('previewRemoteHosts') : null;
  const previewTelemetryMode =
    typeof window !== 'undefined' ? new URLSearchParams(window.location.search).get('previewTelemetry') : null;
  const previewReportsMode =
    typeof window !== 'undefined' ? new URLSearchParams(window.location.search).get('previewReports') : null;
  const previewRemoteState: RemoteClientsPublicState = createPreviewRemoteClientsState(
    previewRemoteMode === 'offline' ? 'offline' : previewRemoteMode === '1' ? 'multi' : 'empty',
  );
  const previewTelemetryState: TelemetryPublicState = {
    configured: previewTelemetryMode === '1',
    sentryConfigured: previewTelemetryMode === '1',
    anyConfigured: previewTelemetryMode === '1',
    envDisabled: false,
    regionRestricted: false,
    diagnosticsEnabled: previewTelemetryMode === '1',
    diagnosticsCustomized: false,
    crashReportsEnabled: false,
    crashReportsCustomized: false,
    noticeAcknowledged: true,
    installIdPreview: 'a4f2c910…',
    recentDispatched:
      previewTelemetryMode === '1' && previewReportsMode === '1'
        ? [
            {
              dispatchedAt: 1_764_756_000_000,
              kind: 'telemetry',
              payload: {
                schemaVersion: 1,
                surface: 'desktop_main',
                surfaceSchemaVersion: 1,
                installId: 'a4f2c910-0000-4000-8000-000000000001',
                appVersion: '0.1.0',
                gitCommit: '115734e',
                buildChannel: 'stable',
                os: 'darwin',
                osVersionMajor: '24',
                arch: 'arm64',
                localeLang: 'en',
                events: [
                  {
                    name: 'health_startup',
                    ts: 1_764_755_998_000,
                    props: { startKind: 'cold', readyMs: 1180, rosetta: false },
                  },
                  { name: 'app_active', ts: 1_764_755_999_000, props: { trigger: 'launch' } },
                ],
              },
            },
          ]
        : [],
  };

  const previewState: DiagnosticsState = {
    config: { level: 'info', retentionDays: 14, maxTotalMb: 100, developerMode: false },
    effectiveLevel: 'info',
    protocolTraceActive: false,
    logDir: '~/Library/Application Support/TideHand/logs',
    diskUsageBytes: 245_760,
    fileCount: 4,
    droppedCount: 0,
    recentCrashDumps: [],
    rosettaTranslated: false,
    appVersion: getInjectedAppVersion() ?? '0.1.0',
    gitCommit: getInjectedGitCommit() ?? UNKNOWN_GIT_COMMIT,
    platform: 'darwin',
    arch: 'arm64',
  };

  const state = () => (props.desktop ? stateQuery.data() : previewState);
  const remoteClientsState = () => (props.desktop ? remoteClientsQuery.data() : previewRemoteState);
  const telemetryState = () => (props.desktop ? telemetryQuery.data() : previewTelemetryState);
  const activeRemoteHost = (): RemoteHostPublicEntry | undefined => {
    const clients = remoteClientsState();
    if (!clients || clients.activeHostId === 'local') return undefined;
    return clients.hosts.find((host) => host.hostId === clients.activeHostId);
  };

  function copyBuildIdentifier(text: string) {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(text).catch(() => {});
    }
    setToast(t('desktop.usage.buildVersionCopied'));
    setTimeout(() => setToast(''), 2_000);
  }

  function formatRemoteRoute(host: RemoteHostPublicEntry): string {
    return connectionStatusLabel(resolveClientConnectionIndicator(host.connectionState).status);
  }

  function formatRemoteHostVersionText(host: RemoteHostPublicEntry): string {
    const hostLabel = host.alias || host.hostName;
    const versionPart = host.hostVersion ? formatAppVersion(host.hostVersion) : t('desktop.usage.versionPending');
    return `${hostLabel} · ${versionPart} · ${formatRemoteRoute(host)}`;
  }

  const levelChoices = () => [
    { value: 'warn' as LogLevel, label: 'Warn' },
    { value: 'info' as LogLevel, label: t('desktop.usage.infoDefault') },
    { value: 'debug' as LogLevel, label: 'Debug' },
    { value: 'trace' as LogLevel, label: 'Trace' },
  ];

  const retentionChoices = () => [
    { value: '7', label: t('desktop.usage.7Days') },
    { value: '14', label: t('desktop.usage.14Days') },
    { value: '30', label: t('desktop.usage.30Days') },
  ];

  function patchTelemetry(patch: TelemetryUpdatePatch) {
    if (!props.desktop) return;
    void telemetryUpdate.execute(
      () => invoke<TelemetryPublicState>('telemetry.updatePreferences', patch as Record<string, unknown>),
      () => {
        telemetryQuery.refresh();
        setToast(t('desktop.usage.diagnosticsPreferencesSaved'));
        setTimeout(() => setToast(''), 2_000);
      },
    );
  }

  function resetTelemetryInstallId() {
    if (!props.desktop) return;
    void telemetryUpdate.execute(
      () => invoke<TelemetryPublicState>('telemetry.resetInstallId', {}),
      () => {
        telemetryQuery.refresh();
        setToast(t('desktop.usage.anonymousIdReset'));
        setTimeout(() => setToast(''), 2_000);
      },
    );
  }

  async function openTelemetryPolicy() {
    if (!props.desktop) return;
    await invoke('telemetry.openPolicy', {});
  }

  function patchConfig(patch: Record<string, unknown>) {
    if (!props.desktop) return;
    void update.execute(
      () => invoke<DiagnosticsState>('diagnostics.updateConfig', patch),
      () => {
        stateQuery.refresh();
        setToast(t('desktop.usage.diagnosticsPreferencesSaved'));
        setTimeout(() => setToast(''), 2_000);
      },
    );
  }

  function exitReportSummary(current: DiagnosticsState) {
    const report = current.lastExitReport;
    if (!report) return t('desktop.usage.clean');
    switch (report.kind) {
      case 'clean':
        return t('desktop.usage.cleanExit');
      case 'sleep-os-reboot':
        return t('desktop.usage.osRebootedDuringSleep');
      case 'shutdown-incomplete':
        return t('desktop.usage.previousShutdownDidNotFinish');
      case 'abnormal-crash-or-hang':
        return t('desktop.usage.previousSessionExitedUnexpectedly');
      case 'still-running':
        return t('desktop.usage.anotherInstanceDetected');
    }
  }

  function protocolTraceMinutesLeft(current: DiagnosticsState): number {
    const until = current.config.protocolTraceUntil;
    if (!current.protocolTraceActive || !until) return 0;
    return Math.max(1, Math.ceil((until - Date.now()) / 60_000));
  }

  async function openLogsFolder() {
    if (!props.desktop) return;
    await invoke('diagnostics.openLogsDir', {});
  }

  return (
    <div class="diag-page">
      <PageHead
        title={t('desktop.usage.diagnosticsLogs')}
        actions={
          <>
            <Action icon="folder" disabled={!props.desktop} onClick={() => void openLogsFolder()}>
              {t('desktop.usage.openLogsFolder')}
            </Action>
            <span data-setting-target="diagnostics.export">
              <Action icon="upload" primary onClick={() => setFeedbackOpen(true)}>
                {t('desktop.usage.reportIssueExportBundle')}
              </Action>
            </span>
          </>
        }
      />

      <Loading active={Boolean(props.desktop && stateQuery.loading())} />
      <ErrorNotice error={stateQuery.error()} onRetry={stateQuery.refresh} />
      <ErrorNotice error={update.error()} />

      <Show when={state()}>
        {(current) => (
          <>
            <Show when={current().lastExitReport?.kind === 'abnormal-crash-or-hang'}>
              <div class="diag-banner danger" role="status">
                <span>{t('desktop.usage.tidehandExitedUnexpectedlyInThe')}</span>
                <Action onClick={() => setFeedbackOpen(true)}>{t('desktop.usage.exportDiagnostics')}</Action>
              </div>
            </Show>

            <Show when={current().rosettaTranslated}>
              <div class="diag-banner" role="status">
                <span>{t('desktop.usage.runningX64BuildUnderRosetta')}</span>
              </div>
            </Show>

            <div class="diag-section" data-setting-target="diagnostics.health">
              <div class="diag-section-head">
                <h3>{t('desktop.usage.healthLocalStorage')}</h3>
                <Show when={toast()}>
                  <span class="diag-status-note">{toast()}</span>
                </Show>
              </div>
              <KeyValues
                items={(() => {
                  const cur = current();
                  const localCommit = normalizeGitCommit(cur.gitCommit) ?? UNKNOWN_GIT_COMMIT;
                  const localBuildCopy = formatVersionWithCommit({
                    appVersion: cur.appVersion,
                    gitCommit: localCommit,
                  });
                  const remote = activeRemoteHost();
                  const buildRows: [string, JSX.Element][] = [
                    [
                      remote ? t('desktop.usage.localClient') : t('desktop.usage.version'),
                      <span class="diag-build-value">
                        <span>
                          {formatAppVersion(cur.appVersion)} · {cur.platform}/{cur.arch}
                        </span>
                        <button
                          type="button"
                          class="diag-ref-pill"
                          title={t('desktop.usage.copy', { localBuildCopy })}
                          onClick={() => copyBuildIdentifier(localBuildCopy)}
                        >
                          {localCommit}
                        </button>
                      </span>,
                    ],
                  ];
                  if (remote) {
                    const remoteCommit = normalizeGitCommit(remote.hostCommit);
                    const remoteCopyText = remote.hostVersion
                      ? formatVersionWithCommit({
                          appVersion: remote.hostVersion,
                          gitCommit: remoteCommit ?? UNKNOWN_GIT_COMMIT,
                        })
                      : undefined;
                    buildRows.push([
                      t('desktop.usage.remoteHost'),
                      <span class="diag-build-value">
                        <ConnectionDot status={resolveClientConnectionIndicator(remote.connectionState).status} />
                        <span>{formatRemoteHostVersionText(remote)}</span>
                        <Show when={remoteCopyText}>
                          {(copyText) => (
                            <button
                              type="button"
                              class="diag-ref-pill"
                              title={t('desktop.usage.copy2', { p0: copyText() })}
                              onClick={() => copyBuildIdentifier(copyText())}
                            >
                              {remoteCommit ?? UNKNOWN_GIT_COMMIT}
                            </button>
                          )}
                        </Show>
                      </span>,
                    ]);
                  }
                  return [
                    ...buildRows,
                    [t('desktop.usage.previousExit'), exitReportSummary(cur)],
                    [t('desktop.usage.effectiveLogLevel'), <span class="diag-badge info">{cur.effectiveLevel}</span>],
                    [
                      t('desktop.usage.logStorage'),
                      `${cur.fileCount} ${t('desktop.usage.files')} · ${formatBytes(cur.diskUsageBytes)} / ${cur.config.maxTotalMb} MB`,
                    ],
                    [
                      t('desktop.usage.localCrashDumps'),
                      cur.recentCrashDumps.length > 0
                        ? `${cur.recentCrashDumps.length} ${t('desktop.usage.recentNotExportedByDefault')}`
                        : t('desktop.usage.noneInLast14Days'),
                    ],
                    [t('desktop.usage.logsFolder'), cur.logDir],
                  ];
                })()}
              />
            </div>

            <div class="diag-section">
              <div class="diag-section-head">
                <h3>{t('desktop.usage.loggingPreferences')}</h3>
                <Show when={props.desktop}>
                  <CommandButton
                    action="diagnostics.clearLogs"
                    label={t('desktop.usage.clearOldLogs')}
                    confirm={t('desktop.usage.deleteHistoricalLogFilesActive')}
                    onSuccess={() => stateQuery.refresh()}
                    input={() => ({})}
                  />
                </Show>
              </div>

              <div class="settings-rows">
                <div class="setting-row" data-setting-target="diagnostics.logLevel">
                  <span>{t('desktop.usage.logLevel')}</span>
                  <ChoiceGroup
                    label={t('desktop.usage.logLevel')}
                    items={levelChoices()}
                    value={current().config.level}
                    onChange={(level) => patchConfig({ level })}
                  />
                </div>
                <div class="setting-row">
                  <span>{t('desktop.usage.retentionPeriod')}</span>
                  <ChoiceGroup
                    label={t('desktop.usage.retentionPeriod')}
                    items={retentionChoices()}
                    value={String(current().config.retentionDays)}
                    onChange={(days) => patchConfig({ retentionDays: Number(days) as RetentionDays })}
                  />
                </div>
                <div data-setting-target="diagnostics.developerMode">
                  <SwitchField
                    label={t('desktop.usage.developerDiagnosticsMode')}
                    description={t('desktop.usage.keepVerboseTroubleshootingControlsVisible')}
                    checked={current().config.developerMode}
                    disabled={!props.desktop || update.pending()}
                    onChange={(developerMode) => patchConfig({ developerMode })}
                  />
                </div>
                <SwitchField
                  label={
                    current().protocolTraceActive
                      ? t('desktop.usage.protocolWireTraceAutoOff', { p0: protocolTraceMinutesLeft(current()) })
                      : t('desktop.usage.protocolWireTrace30mAuto')
                  }
                  description={t('desktop.usage.recordsLocalOnlySanitizedModel')}
                  checked={current().protocolTraceActive}
                  disabled={!props.desktop || update.pending()}
                  onChange={(enabled) => patchConfig({ protocolTraceEnabled: enabled, protocolTraceMinutes: 30 })}
                />
              </div>
            </div>

            <Show when={telemetryState()?.anyConfigured}>
              {(() => {
                const currentTel = () => telemetryState()!;
                return (
                  <div class="diag-section" data-setting-target="diagnostics.telemetry">
                    <div class="diag-section-head">
                      <h3>{t('desktop.usage.privacyDiagnosticsSharing')}</h3>
                    </div>
                    <Show when={currentTel().envDisabled}>
                      <p class="muted diag-telemetry-note">{t('desktop.usage.telemetryEnvDisabledNote')}</p>
                    </Show>
                    <div class="settings-rows">
                      <Show when={currentTel().configured}>
                        <SwitchField
                          label={t('desktop.usage.shareAnonymousDiagnostics')}
                          description={t('desktop.usage.shareAnonymousDiagnosticsDesc')}
                          checked={currentTel().diagnosticsEnabled}
                          disabled={!props.desktop || currentTel().envDisabled || telemetryUpdate.pending()}
                          onChange={(diagnosticsEnabled) => patchTelemetry({ diagnosticsEnabled })}
                        />
                      </Show>
                      <Show when={currentTel().sentryConfigured}>
                        <SwitchField
                          label={t('desktop.usage.sendCrashReports')}
                          description={t('desktop.usage.sendCrashReportsDesc')}
                          checked={currentTel().crashReportsEnabled}
                          disabled={!props.desktop || currentTel().envDisabled || telemetryUpdate.pending()}
                          onChange={(crashReportsEnabled) => patchTelemetry({ crashReportsEnabled })}
                        />
                      </Show>
                    </div>
                    <div class="diag-telemetry-meta">
                      <span class="muted">
                        {t('desktop.usage.anonymousInstallId')}: <code>{currentTel().installIdPreview}</code>
                      </span>
                      <div class="diag-telemetry-actions">
                        <Action
                          disabled={!props.desktop || telemetryUpdate.pending()}
                          onClick={() => resetTelemetryInstallId()}
                        >
                          {t('desktop.usage.resetAnonymousId')}
                        </Action>
                        <Action
                          onClick={() => {
                            if (props.desktop) telemetryQuery.refresh();
                            setRecentReportsOpen(true);
                          }}
                        >
                          {t('desktop.usage.viewRecentReports')}
                        </Action>
                        <Action disabled={!props.desktop} onClick={() => void openTelemetryPolicy()}>
                          {t('desktop.usage.telemetryPolicy')}
                        </Action>
                      </div>
                    </div>
                  </div>
                );
              })()}
            </Show>

            <LiveLogViewer desktop={props.desktop} />
          </>
        )}
      </Show>

      <Show when={recentReportsOpen()}>
        <Modal title={t('desktop.usage.recentReportsTitle')} onClose={() => setRecentReportsOpen(false)}>
          <div class="diag-reports-head">
            <p class="muted">{t('desktop.usage.recentReportsSubtitle')}</p>
            <Show when={(telemetryState()?.recentDispatched.length ?? 0) > 0}>
              <Action
                onClick={() => {
                  const raw = JSON.stringify(telemetryState()?.recentDispatched ?? [], null, 2);
                  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
                    void navigator.clipboard.writeText(raw).catch(() => {});
                  }
                  setReportsCopied(true);
                  setTimeout(() => setReportsCopied(false), 2_000);
                }}
              >
                {reportsCopied() ? t('desktop.usage.recentReportsCopied') : t('desktop.usage.copyRecentReportsJson')}
              </Action>
            </Show>
          </div>
          <Show
            when={(telemetryState()?.recentDispatched.length ?? 0) > 0}
            fallback={<p class="muted">{t('desktop.usage.noRecentReportsYet')}</p>}
          >
            <pre class="diag-reports-pre">{JSON.stringify(telemetryState()?.recentDispatched ?? [], null, 2)}</pre>
          </Show>
        </Modal>
      </Show>

      <Show when={feedbackOpen()}>
        <FeedbackBundleModal mode="standard" desktop={props.desktop} onClose={() => setFeedbackOpen(false)} />
      </Show>
    </div>
  );
}
