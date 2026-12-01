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
  const { tr } = usePreferences();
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
    setToast(tr('Build version copied.', '已复制版本号与 Commit。'));
    setTimeout(() => setToast(''), 2_000);
  }

  function formatRemoteRoute(host: RemoteHostPublicEntry): string {
    if (host.connectionState.kind === 'online') {
      if (host.connectionState.route === 'lan') return tr('LAN direct', '局域网直连');
      if (host.connectionState.route === 'overlay') return tr('Overlay direct', '虚拟内网直连');
      return tr('E2EE relay', '加密中继');
    }
    return tr('Offline', '离线');
  }

  function formatRemoteHostVersionText(host: RemoteHostPublicEntry): string {
    const hostLabel = host.alias || host.hostName;
    const versionPart = host.hostVersion ? formatAppVersion(host.hostVersion) : tr('Version pending', '等待连接同步');
    return `${hostLabel} · ${versionPart} · ${formatRemoteRoute(host)}`;
  }

  const levelChoices = () => [
    { value: 'warn' as LogLevel, label: 'Warn' },
    { value: 'info' as LogLevel, label: tr('Info (Default)', 'Info（默认）') },
    { value: 'debug' as LogLevel, label: 'Debug' },
    { value: 'trace' as LogLevel, label: 'Trace' },
  ];

  const retentionChoices = () => [
    { value: '7', label: tr('7 days', '7 天') },
    { value: '14', label: tr('14 days', '14 天') },
    { value: '30', label: tr('30 days', '30 天') },
  ];

  function patchConfig(patch: Record<string, unknown>) {
    if (!props.desktop) return;
    void update.execute(
      () => invoke<DiagnosticsState>('diagnostics.updateConfig', patch),
      () => {
        stateQuery.refresh();
        setToast(tr('Diagnostics preferences saved.', '诊断配置已保存。'));
        setTimeout(() => setToast(''), 2_000);
      },
    );
  }

  function exitReportSummary(current: DiagnosticsState) {
    const report = current.lastExitReport;
    if (!report) return tr('Clean', '正常');
    switch (report.kind) {
      case 'clean':
        return tr('Clean exit', '上次正常退出');
      case 'sleep-os-reboot':
        return tr('OS rebooted during sleep', '休眠期间系统重启');
      case 'shutdown-incomplete':
        return tr('Previous shutdown did not finish', '上次退出未完整结束');
      case 'abnormal-crash-or-hang':
        return tr('Previous session exited unexpectedly', '上次运行异常中断或卡死');
      case 'still-running':
        return tr('Another instance detected', '检测到并存实例');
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
        setToast(tr('Local workspace backup created.', '已创建本地数据快照备份。'));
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
        title={tr('Diagnostics & logs', '诊断与日志')}
        actions={
          <>
            <Action icon="folder" disabled={!props.desktop} onClick={() => void openLogsFolder()}>
              {tr('Open logs folder', '打开日志目录')}
            </Action>
            <Action icon="upload" primary onClick={() => setFeedbackOpen(true)}>
              {tr('Report issue / Export bundle', '反馈与导出诊断包')}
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
                <span>
                  {tr(
                    'TideHand exited unexpectedly in the previous session. You can export a sanitized diagnostic bundle to investigate.',
                    '检测到搭把手上一次运行意外中断，可一键导出脱敏诊断包辅助排查。',
                  )}
                </span>
                <Action onClick={() => setFeedbackOpen(true)}>{tr('Export diagnostics', '导出诊断包')}</Action>
              </div>
            </Show>

            <Show when={current().rosettaTranslated}>
              <div class="diag-banner" role="status">
                <span>
                  {tr(
                    'Running x64 build under Rosetta translation on Apple Silicon — install the native arm64 build for best performance.',
                    '当前正在 Apple Silicon 上通过 Rosetta 转译运行 x64 版本，建议改用原生 arm64 安装包以获得最佳性能。',
                  )}
                </span>
              </div>
            </Show>

            <div class="diag-section">
              <div class="diag-section-head">
                <h3>{tr('Health & local storage', '运行状态与日志留存')}</h3>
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
                      remote ? tr('Local client', '本机客户端') : tr('Version', '版本'),
                      <span class="diag-build-value">
                        <span>
                          {formatAppVersion(cur.appVersion)} · {cur.platform}/{cur.arch}
                        </span>
                        <button
                          type="button"
                          class="diag-ref-pill"
                          title={tr(`Copy ${localBuildCopy}`, `复制 ${localBuildCopy}`)}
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
                      tr('Remote host', '远端宿主'),
                      <span class="diag-build-value">
                        <span>{formatRemoteHostVersionText(remote)}</span>
                        <Show when={remoteCopyText}>
                          {(copyText) => (
                            <button
                              type="button"
                              class="diag-ref-pill"
                              title={tr(`Copy ${copyText()}`, `复制 ${copyText()}`)}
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
                    [tr('Previous exit', '上次退出状态'), exitReportSummary(cur)],
                    [
                      tr('Effective log level', '当前生效级别'),
                      <span class="diag-badge info">{cur.effectiveLevel}</span>,
                    ],
                    [
                      tr('Log storage', '日志占用'),
                      `${cur.fileCount} ${tr('files', '个文件')} · ${formatBytes(cur.diskUsageBytes)} / ${cur.config.maxTotalMb} MB`,
                    ],
                    [
                      tr('Local crash dumps', '本地崩溃转储 (.dmp)'),
                      cur.recentCrashDumps.length > 0
                        ? `${cur.recentCrashDumps.length} ${tr('recent (not exported by default)', '份（默认不随诊断包导出）')}`
                        : tr('None in last 14 days', '近 14 天无记录'),
                    ],
                    [tr('Logs folder', '日志目录'), cur.logDir],
                  ];
                })()}
              />
            </div>

            <div class="diag-section">
              <div class="diag-section-head">
                <h3>{tr('Logging preferences', '日志与调试设置')}</h3>
                <Show when={props.desktop}>
                  <CommandButton
                    action="diagnostics.clearLogs"
                    label={tr('Clear old logs', '清理历史日志')}
                    confirm={tr(
                      'Delete historical log files (active files are kept)?',
                      '确认清理历史日志文件（保留当前活跃文件）？',
                    )}
                    onSuccess={() => stateQuery.refresh()}
                    input={() => ({})}
                  />
                </Show>
              </div>

              <div class="settings-rows">
                <div class="setting-row">
                  <span>{tr('Log level', '日志级别')}</span>
                  <ChoiceGroup
                    label={tr('Log level', '日志级别')}
                    items={levelChoices()}
                    value={current().config.level}
                    onChange={(level) => patchConfig({ level })}
                  />
                </div>
                <div class="setting-row">
                  <span>{tr('Retention period', '保留天数')}</span>
                  <ChoiceGroup
                    label={tr('Retention period', '保留天数')}
                    items={retentionChoices()}
                    value={String(current().config.retentionDays)}
                    onChange={(days) => patchConfig({ retentionDays: Number(days) as RetentionDays })}
                  />
                </div>
                <SwitchField
                  label={tr('Developer diagnostics mode', '开发者诊断模式')}
                  description={tr(
                    'Keep verbose troubleshooting controls visible in run details and error notices.',
                    '在运行详情与错误提示中常驻展开参考码与诊断排障操作。',
                  )}
                  checked={current().config.developerMode}
                  disabled={!props.desktop || update.pending()}
                  onChange={(developerMode) => patchConfig({ developerMode })}
                />
                <SwitchField
                  label={
                    current().protocolTraceActive
                      ? tr(
                          `Protocol wire trace (auto-off in ${protocolTraceMinutesLeft(current())}m)`,
                          `协议详细抓包（${protocolTraceMinutesLeft(current())} 分钟后自动关闭）`,
                        )
                      : tr('Protocol wire trace (30m auto-off)', '协议详细抓包（30 分钟自动关闭）')
                  }
                  description={tr(
                    'Records local-only sanitized model/MCP protocol frames for troubleshooting. Strictly stripped from exported diagnostic bundles.',
                    '仅在本机记录脱敏后的模型/MCP 协议元信息，自动在 30 分钟后关闭，导出诊断包时强制剥离。',
                  )}
                  checked={current().protocolTraceActive}
                  disabled={!props.desktop || update.pending()}
                  onChange={(enabled) => patchConfig({ protocolTraceEnabled: enabled, protocolTraceMinutes: 30 })}
                />
              </div>
            </div>

            <div class="diag-section">
              <div class="diag-section-head">
                <h3>{tr('Local workspace backups', '本地数据快照备份')}</h3>
                <Show when={props.desktop}>
                  <Action disabled={backupAction.pending()} onClick={createBackupNow}>
                    {tr('Create backup now', '立即创建备份')}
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
                fallback={
                  <p class="muted">
                    {tr(
                      'No local snapshots yet. Snapshots are created automatically before schema upgrades or on demand here (up to 15 retained).',
                      '暂无本地备份。数据库升级前会自动创建快照，也可随时在此手动备份（自动轮转保留最新 15 份）。',
                    )}
                  </p>
                }
              >
                <div class="settings-rows">
                  <For each={(backupsQuery.data() ?? []).slice(0, 8)}>
                    {(item) => (
                      <div class="setting-row">
                        <span>
                          {new Date(item.createdAt).toLocaleString()} ·{' '}
                          {item.kind === 'manual' ? tr('Manual', '手动') : tr('Migration', '升级前')} ·{' '}
                          {formatBytes(item.sqliteBytes)}
                        </span>
                        <CommandButton
                          action="diagnostics.restoreBackup"
                          label={tr('Restore', '还原')}
                          confirm={tr(
                            'Restore this snapshot? Your current workspace will be archived under pre-restore backups, and a restart is required.',
                            '确认还原此快照？当前数据会先自动归档到 pre-restore 备份目录，还原后需重启应用生效。',
                          )}
                          onSuccess={() => {
                            backupsQuery.refresh();
                            setRestoreNotice(
                              tr(
                                'Backup restored. Please quit and reopen TideHand to load the restored workspace.',
                                '备份已还原，请退出并重新打开搭把手以加载还原后的数据。',
                              ),
                            );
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
