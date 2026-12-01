import { createSignal, For, Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import {
  formatAppVersion,
  formatVersionWithCommit,
  getInjectedAppVersion,
  getInjectedGitCommit,
  normalizeGitCommit,
  UNKNOWN_GIT_COMMIT,
} from '../../../shared/build-info';
import type { DiagnosticsState, LogLevel, RetentionDays, WorkspaceBackupInfo } from '../../../shared/diagnostics';
import { createHostAction, createHostQuery, invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import {
  createPreviewRemoteClientsState,
  type RemoteClientsPublicState,
  type RemoteHostPublicEntry,
} from '../remote/remote-clients-types';
import { Action, ChoiceGroup, KeyValues, PageHead } from '../../ui/components';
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
  const backupsQuery = createHostQuery<WorkspaceBackupInfo[]>(
    'diagnostics.listBackups',
    () => (props.desktop ? {} : undefined),
    false,
  );
  const remoteClientsQuery = createHostQuery<RemoteClientsPublicState>(
    'remoteClients.getState',
    () => (props.desktop ? {} : undefined),
    true,
  );
  const update = createHostAction();
  const backupAction = createHostAction();
  const [feedbackOpen, setFeedbackOpen] = createSignal(false);
  const [toast, setToast] = createSignal('');
  const [restoreNotice, setRestoreNotice] = createSignal('');

  const previewRemoteMode =
    typeof window !== 'undefined' ? new URLSearchParams(window.location.search).get('previewRemoteHosts') : null;
  const previewRemoteState: RemoteClientsPublicState = createPreviewRemoteClientsState(
    previewRemoteMode === 'offline' ? 'offline' : previewRemoteMode === '1' ? 'multi' : 'empty',
  );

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
    if (host.connectionState.kind === 'online') {
      if (host.connectionState.route === 'lan') return t('desktop.usage.lanDirect');
      if (host.connectionState.route === 'overlay') return t('desktop.usage.overlayDirect');
      return t('desktop.usage.e2eeRelay');
    }
    return t('desktop.nav.offline');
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

  function createBackupNow() {
    if (!props.desktop) return;
    void backupAction.execute(
      () => invoke('diagnostics.createBackup', {}),
      () => {
        backupsQuery.refresh();
        setToast(t('desktop.usage.localWorkspaceBackupCreated'));
        setTimeout(() => setToast(''), 2_500);
      },
    );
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
            <Action icon="upload" primary onClick={() => setFeedbackOpen(true)}>
              {t('desktop.usage.reportIssueExportBundle')}
            </Action>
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

            <div class="diag-section">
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
                <div class="setting-row">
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
                <SwitchField
                  label={t('desktop.usage.developerDiagnosticsMode')}
                  description={t('desktop.usage.keepVerboseTroubleshootingControlsVisible')}
                  checked={current().config.developerMode}
                  disabled={!props.desktop || update.pending()}
                  onChange={(developerMode) => patchConfig({ developerMode })}
                />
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

            <div class="diag-section">
              <div class="diag-section-head">
                <h3>{t('desktop.usage.localWorkspaceBackups')}</h3>
                <Show when={props.desktop}>
                  <Action disabled={backupAction.pending()} onClick={createBackupNow}>
                    {t('desktop.usage.createBackupNow')}
                  </Action>
                </Show>
              </div>
              <ErrorNotice error={backupAction.error()} />
              <Show when={restoreNotice()}>
                <div class="diag-banner" role="status">
                  <span>{restoreNotice()}</span>
                </div>
              </Show>
              <Show
                when={(backupsQuery.data() ?? []).length > 0}
                fallback={<p class="muted">{t('desktop.usage.noLocalSnapshotsYetSnapshots')}</p>}
              >
                <div class="settings-rows">
                  <For each={(backupsQuery.data() ?? []).slice(0, 8)}>
                    {(item) => (
                      <div class="setting-row">
                        <span>
                          {new Date(item.createdAt).toLocaleString()} ·{' '}
                          {item.kind === 'manual' ? t('desktop.usage.manual') : t('desktop.usage.migration')} ·{' '}
                          {formatBytes(item.sqliteBytes)}
                        </span>
                        <CommandButton
                          action="diagnostics.restoreBackup"
                          label={t('desktop.usage.restore')}
                          confirm={t('desktop.usage.restoreThisSnapshotYourCurrent')}
                          onSuccess={() => {
                            backupsQuery.refresh();
                            setRestoreNotice(t('desktop.usage.backupRestoredPleaseQuitAnd'));
                          }}
                          input={() => ({ backupId: item.id })}
                        />
                      </div>
                    )}
                  </For>
                </div>
              </Show>
            </div>

            <LiveLogViewer desktop={props.desktop} />
          </>
        )}
      </Show>

      <Show when={feedbackOpen()}>
        <FeedbackBundleModal mode="standard" desktop={props.desktop} onClose={() => setFeedbackOpen(false)} />
      </Show>
    </div>
  );
}
