import { createSignal, For, onCleanup, Show } from 'solid-js';
import type { UpdateChannel, UpdateSourceMode } from '../../../shared/update-policy';
import { createHostAction, createHostQuery, invoke, refreshHostViews } from '../../app/host';
import { RemoteLockBox } from '../../app/remote-context';
import {
  APP_SHORTCUT_DEFINITIONS,
  eventToShortcutChord,
  formatShortcutDisplay,
  resolveShortcutChord,
  syncShortcutOverrides,
  type AppShortcutId,
  type ShortcutOverrides,
} from '../../app/shortcuts';
import { usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup, KeyValues } from '../../ui/components';
import { ErrorNotice, Loading, SwitchField } from '../../ui/live';

export interface DesktopSettingsData {
  version: number;
  dataPath: string;
  botWorkspacesRoot?: string;
  notifications: { approval: boolean; completion: boolean; failure: boolean; sound?: boolean; summarize?: boolean };
  behavior?: { keepRunningInBackground: boolean; preventSleepDuringRuns: boolean; remoteChatContentEnabled?: boolean };
  sidebarPins?: Array<{ kind: 'bot' | 'flow'; id: string }>;
  shortcuts?: ShortcutOverrides;
  loginItem?: { supported: boolean; enabled: boolean };
  scheduleRunning: boolean;
  recoveryPending?: boolean;
}

interface UpdateStateData {
  currentVersion: string;
  status:
    | 'idle'
    | 'checking'
    | 'up_to_date'
    | 'available'
    | 'downloading'
    | 'downloaded'
    | 'superseding'
    | 'installing'
    | 'error'
    | 'unsupported';
  nativeSupported: boolean;
  preferences: {
    sourceMode: UpdateSourceMode;
    customFeedUrl?: string;
    autoCheck: boolean;
    autoDownload: boolean;
    autoInstallOnIdle: boolean;
    channel: UpdateChannel;
  };
  availableRelease?: { version: string; releaseUrl?: string; publishedAt?: string; notes?: string };
  downloadedRelease?: { version: string; releaseUrl?: string; publishedAt?: string; notes?: string };
  downloadProgress?: { percent: number; transferredBytes: number; totalBytes: number; bytesPerSecond: number };
  lastCheckedAt?: number;
  errorMessage?: string;
  errorCode?: string;
  activeRunCount: number;
  activeFileTransferCount: number;
  activeRuntimeDownloadCount: number;
  blockerReasons: string[];
  previousFailedVersion?: string | null;
  autoInstallSuppressed?: boolean;
  requiredUpdate?: { required: boolean; minimumVersion?: string; latestVersion?: string; installUrl?: string };
}

export function DataSettings() {
  const { t, tr, setRemoteChatContentEnabled } = usePreferences();
  const data = createHostQuery<DesktopSettingsData>('settings.get', () => ({}), true);
  const updates = createHostQuery<UpdateStateData>('updates.getState', () => ({}), true);
  const action = createHostAction();
  const [installGuardNotice, setInstallGuardNotice] = createSignal('');
  const [canForceInstall, setCanForceInstall] = createSignal(false);
  const [recordingId, setRecordingId] = createSignal<AppShortcutId | null>(null);
  const [portabilityNotice, setPortabilityNotice] = createSignal('');
  const [exportTarget, setExportTarget] = createSignal('');
  const botsList = createHostQuery<Array<{ id: string; name: string }>>('bots.list', () => ({}), false);
  const flowsList = createHostQuery<Array<{ id: string; name: string }>>('flows.list', () => ({}), false);

  function stopRecording() {
    setRecordingId(null);
    delete document.body.dataset.shortcutRecording;
  }

  function saveShortcuts(next: ShortcutOverrides) {
    void action.execute(
      () => invoke<DesktopSettingsData>('settings.updateShortcuts', { shortcuts: next }),
      (saved) => {
        syncShortcutOverrides(saved?.shortcuts ?? next);
        data.refresh();
      },
    );
  }

  function startRecording(id: AppShortcutId) {
    setRecordingId(id);
    document.body.dataset.shortcutRecording = 'true';
    const onKey = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'Escape') {
        cleanup();
        return;
      }
      const chord = eventToShortcutChord(event);
      if (!chord) return;
      cleanup();
      const current = { ...(data.data()?.shortcuts ?? {}) };
      current[id] = chord;
      saveShortcuts(current);
    };
    const cleanup = () => {
      window.removeEventListener('keydown', onKey, true);
      stopRecording();
    };
    window.addEventListener('keydown', onKey, true);
    onCleanup(() => cleanup());
  }

  async function handleExportZip() {
    const val = exportTarget();
    if (!val) return;
    const [kind, id] = val.split(':') as ['bot' | 'flow', string];
    setPortabilityNotice('');
    void action.execute(async () => {
      const res = await invoke<{ fileName: string; zipBase64: string; name: string }>('portability.exportEntity', {
        kind,
        id,
      });
      const raw = atob(res.zipBase64);
      const bytes = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
      const blob = new Blob([bytes], { type: 'application/zip' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = res.fileName;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      setPortabilityNotice(tr(`Exported ${res.fileName}`, `已导出 ${res.fileName}`));
    });
  }

  function handleImportZip(file: File | undefined) {
    if (!file) return;
    setPortabilityNotice('');
    void action.execute(async () => {
      const buf = new Uint8Array(await file.arrayBuffer());
      let bin = '';
      for (let i = 0; i < buf.length; i += 0x8000) {
        bin += String.fromCharCode(...buf.subarray(i, Math.min(buf.length, i + 0x8000)));
      }
      const res = await invoke<{ kind: 'bot' | 'flow'; entity: { name: string } }>('portability.importEntity', {
        zipBase64: btoa(bin),
      });
      refreshHostViews();
      botsList.refresh();
      flowsList.refresh();
      setPortabilityNotice(
        tr(
          `Imported ${res.kind.toUpperCase()} "${res.entity.name}"`,
          `已导入 ${res.kind === 'bot' ? 'BOT' : '流程'}「${res.entity.name}」`,
        ),
      );
    });
  }

  function updateBehavior(
    patch: Partial<{
      keepRunningInBackground: boolean;
      preventSleepDuringRuns: boolean;
      remoteChatContentEnabled: boolean;
    }>,
  ) {
    const current = data.data();
    if (!current) return;
    if (typeof patch.remoteChatContentEnabled === 'boolean') {
      setRemoteChatContentEnabled(patch.remoteChatContentEnabled);
    }
    void action.execute(
      () =>
        invoke('settings.updateBehavior', {
          expectedVersion: current.version,
          behavior: {
            keepRunningInBackground: current.behavior?.keepRunningInBackground ?? true,
            preventSleepDuringRuns: current.behavior?.preventSleepDuringRuns ?? true,
            remoteChatContentEnabled: current.behavior?.remoteChatContentEnabled ?? false,
            ...patch,
          },
        }),
      () => data.refresh(),
    );
  }

  function toggleLoginItem(enabled: boolean) {
    void action.execute(
      () => invoke('settings.setLaunchAtLogin', { enabled }),
      () => data.refresh(),
    );
  }

  function updatePrefs(
    patch: Partial<{
      autoCheck: boolean;
      autoDownload: boolean;
      autoInstallOnIdle: boolean;
      channel: UpdateChannel;
    }>,
  ) {
    void action.execute(
      () => invoke('updates.setPreferences', patch),
      () => updates.refresh(),
    );
  }

  function checkUpdates() {
    setInstallGuardNotice('');
    setCanForceInstall(false);
    void action.execute(
      () => invoke('updates.check', {}),
      () => updates.refresh(),
    );
  }

  function downloadUpdate() {
    setInstallGuardNotice('');
    void action.execute(
      () => invoke('updates.download', {}),
      () => updates.refresh(),
    );
  }

  function installUpdate(force = false) {
    setInstallGuardNotice('');
    setCanForceInstall(false);
    void action.execute(
      async () => {
        const res = await invoke<{
          started: boolean;
          blocked?: boolean;
          activeRunCount?: number;
          reasons?: string[];
          reason?: string;
        }>('updates.installAndRestart', { force });
        if (res.blocked) {
          if (res.reason === 'UPDATE_MOVE_TO_APPLICATIONS_REQUIRED') {
            setCanForceInstall(false);
            setInstallGuardNotice(
              tr(
                'Move TideHand into the Applications folder before installing automatic updates.',
                '请先将搭把手拖入「应用程序」文件夹，再执行自动更新安装。',
              ),
            );
          } else {
            setCanForceInstall(true);
            const parts: string[] = [];
            if ((res.activeRunCount ?? 0) > 0) {
              parts.push(tr(`${res.activeRunCount} active run(s)`, `${res.activeRunCount} 项活跃运行`));
            }
            if (res.reasons?.includes('active_file_transfers')) {
              parts.push(tr('active mobile file transfer', '手机文件传输进行中'));
            }
            if (res.reasons?.includes('runtime_download')) {
              parts.push(tr('model runtime download', '模型运行时下载中'));
            }
            const summary = parts.length > 0 ? parts.join(' · ') : tr('active background work', '后台任务执行中');
            setInstallGuardNotice(
              tr(
                `Paused restart (${summary}). Wait for work to finish or restart anyway.`,
                `已暂停重启（${summary}），建议等待完成后再安装，或确认强制重启。`,
              ),
            );
          }
        }
        return res;
      },
      () => updates.refresh(),
    );
  }

  function updateErrorSummary(code?: string): string {
    switch (code) {
      case 'UPDATE_NOT_PUBLISHED':
        return tr('No public update has been published yet.', '暂未发布可自动更新的公开版本。');
      case 'UPDATE_NETWORK_UNREACHABLE':
        return tr(
          'Unable to reach the update server. Check your network connection.',
          '无法连接更新服务器，请检查网络后重试。',
        );
      case 'UPDATE_CHECK_TIMEOUT':
      case 'UPDATE_DOWNLOAD_TIMEOUT':
        return tr('Update request timed out. Try again shortly.', '更新请求超时，请稍后重试。');
      case 'UPDATE_SIGNATURE_INVALID':
        return tr('Update package signature verification failed.', '更新包签名校验未通过，已中止安装。');
      case 'UPDATE_RATE_LIMITED':
        return tr('Update server rate limit reached. Try again later.', '更新检查过于频繁，请稍后再试。');
      case 'UPDATE_SERVER_ERROR':
        return tr('Update server is temporarily unavailable.', '更新服务暂时不可用，请稍后重试。');
      case 'UPDATE_DOWNLOAD_FAILED':
        return tr('Failed to download the update package.', '更新包下载失败，请稍后重试。');
      default:
        return tr('Could not check for updates right now. Try again later.', '暂时无法检查更新，请稍后重试。');
    }
  }

  function updateStatusLabel(state: UpdateStateData): string {
    switch (state.status) {
      case 'checking':
        return tr('Checking for updates…', '正在检查更新…');
      case 'up_to_date':
        return tr('Up to date', '已是最新版本');
      case 'available':
        return tr(
          `Version ${state.availableRelease?.version ?? ''} available`,
          `发现新版本 ${state.availableRelease?.version ?? ''}`,
        );
      case 'downloading': {
        const pct = state.downloadProgress ? ` ${Math.round(state.downloadProgress.percent)}%` : '';
        return tr(`Downloading update${pct}…`, `正在下载更新${pct}…`);
      }
      case 'superseding': {
        const pct = state.downloadProgress ? ` ${Math.round(state.downloadProgress.percent)}%` : '';
        return tr(
          `Downloading newer version ${state.availableRelease?.version ?? ''}${pct}…`,
          `正在静默下载更新的版本 ${state.availableRelease?.version ?? ''}${pct}…`,
        );
      }
      case 'downloaded':
        return tr(
          `Version ${state.downloadedRelease?.version ?? state.availableRelease?.version ?? ''} ready to install`,
          `新版本 ${state.downloadedRelease?.version ?? state.availableRelease?.version ?? ''} 已就绪，可重启安装`,
        );
      case 'installing':
        return tr('Restarting to install…', '正在重启并安装…');
      case 'error':
        return tr('Update check failed', '更新检查失败');
      case 'unsupported':
        return tr('Development build (read-only release check)', '开发构建（仅只读版本检查）');
      default:
        return tr('Ready', '就绪');
    }
  }

  return (
    <>
      <Loading active={data.loading()} />
      <ErrorNotice error={data.error() ?? updates.error() ?? action.error()} onRetry={data.refresh} />
      <Show when={data.data()}>
        {(settings) => (
          <div class="settings-rows">
            <h3>{tr('Desktop lifecycle', '后台运行与启动')}</h3>
            <div class="setting-row">
              <SwitchField
                label={tr('Keep running in background', '关闭窗口后在菜单栏/托盘保持运行')}
                description={tr(
                  'Keeps schedules, IM channels, and mobile remote access online after closing the window.',
                  '关闭窗口后继续保持定时、IM 渠道与手机远程连接在线。',
                )}
                checked={settings().behavior?.keepRunningInBackground ?? true}
                disabled={action.pending()}
                onChange={(checked) => updateBehavior({ keepRunningInBackground: checked })}
              />
            </div>
            <div class="setting-row">
              <SwitchField
                label={tr('Load remote content in chats automatically', '自动加载对话中的远程外链内容')}
                description={tr(
                  'Off by default to prevent tracking pixels and external IP leaks; external chat images load only after you click them.',
                  '默认关闭以防止外链追踪像素与 IP 泄漏；关闭时对话中的外部图片需点击后才会加载。',
                )}
                checked={settings().behavior?.remoteChatContentEnabled ?? false}
                disabled={action.pending()}
                onChange={(checked) => updateBehavior({ remoteChatContentEnabled: checked })}
              />
            </div>
            <div class="setting-row">
              <SwitchField
                label={tr('Prevent system sleep during active runs', '运行期间阻止系统自动休眠')}
                description={tr(
                  'Allows the display to dim and lock normally while keeping active BOT or Flow runs uninterrupted.',
                  '仅在 BOT 或流程执行期间阻止系统休眠，屏幕仍可正常熄屏锁屏。',
                )}
                checked={settings().behavior?.preventSleepDuringRuns ?? true}
                disabled={action.pending()}
                onChange={(checked) => updateBehavior({ preventSleepDuringRuns: checked })}
              />
            </div>
            <div class="setting-row">
              <SwitchField
                label={tr('Launch at login', '开机自动启动')}
                description={
                  settings().loginItem?.supported
                    ? tr('Automatically start TideHand when you sign in.', '登录系统时自动启动搭把手。')
                    : tr('Available in packaged desktop builds.', '仅在正式打包后的桌面应用中生效。')
                }
                checked={settings().loginItem?.enabled ?? false}
                disabled={!settings().loginItem?.supported || action.pending()}
                onChange={(checked) => toggleLoginItem(checked)}
              />
            </div>

            <Show when={updates.data()}>
              {(upd) => (
                <>
                  <h3>{tr('Software updates', '软件更新')}</h3>
                  <div class="setting-row">
                    <div class="setting-label">
                      <span>{tr(`Version ${upd().currentVersion}`, `当前版本 ${upd().currentVersion}`)}</span>
                      <small class="muted">{updateStatusLabel(upd())}</small>
                    </div>
                    <div class="live-actions">
                      <Action disabled={action.pending() || upd().status === 'checking'} onClick={checkUpdates}>
                        {tr('Check now', '检查更新')}
                      </Action>
                      <Show when={upd().status === 'available' && upd().nativeSupported}>
                        <Action primary disabled={action.pending()} onClick={downloadUpdate}>
                          {tr('Download', '下载更新')}
                        </Action>
                      </Show>
                      <Show when={upd().status === 'downloaded' && upd().nativeSupported}>
                        <Action primary disabled={action.pending()} onClick={() => installUpdate(false)}>
                          {tr('Restart & install', '重启并安装')}
                        </Action>
                      </Show>
                      <Show
                        when={
                          (upd().status === 'available' && !upd().nativeSupported) || upd().requiredUpdate?.required
                        }
                      >
                        <Action
                          primary
                          disabled={action.pending()}
                          onClick={() => void action.execute(() => invoke('updates.openReleasePage', {}))}
                        >
                          {tr('View release', '查看发布页')}
                        </Action>
                      </Show>
                    </div>
                  </div>
                  <Show when={upd().status === 'error'}>
                    <div class="setting-row">
                      <small class="danger-link">{updateErrorSummary(upd().errorCode ?? upd().errorMessage)}</small>
                    </div>
                  </Show>
                  <Show when={upd().previousFailedVersion}>
                    <div class="setting-row">
                      <small class="danger-link">
                        {tr(
                          `Previous restart to ${upd().previousFailedVersion} did not apply. Try again or download manually from Releases.`,
                          `上次重启更新至 ${upd().previousFailedVersion} 未生效，可重试或前往发布页手动安装。`,
                        )}
                      </small>
                    </div>
                  </Show>
                  <Show when={upd().requiredUpdate?.required}>
                    <div class="setting-row">
                      <small class="danger-link">
                        {tr(
                          `Version ${upd().requiredUpdate?.minimumVersion} or newer is recommended for compatibility and security.`,
                          `为保证兼容与安全，建议尽快升级至 ${upd().requiredUpdate?.minimumVersion} 或更高版本。`,
                        )}
                      </small>
                    </div>
                  </Show>
                  <Show when={installGuardNotice()}>
                    <div class="setting-row">
                      <small class="danger-link">{installGuardNotice()}</small>
                      <Show when={canForceInstall()}>
                        <Action disabled={action.pending()} onClick={() => installUpdate(true)}>
                          {tr('Restart anyway', '强制重启安装')}
                        </Action>
                      </Show>
                    </div>
                  </Show>
                  <div class="setting-row">
                    <SwitchField
                      label={tr('Check for updates automatically', '定期自动检查更新')}
                      checked={upd().preferences.autoCheck}
                      disabled={action.pending()}
                      onChange={(autoCheck) => updatePrefs({ autoCheck })}
                    />
                  </div>
                  <div class="setting-row">
                    <SwitchField
                      label={tr('Download updates in background', '发现更新后静默后台下载')}
                      checked={upd().preferences.autoDownload}
                      disabled={action.pending()}
                      onChange={(autoDownload) => updatePrefs({ autoDownload })}
                    />
                  </div>
                  <div class="setting-row">
                    <SwitchField
                      label={tr('Install automatically when idle', '电脑闲置时自动重启安装')}
                      description={tr(
                        'Only restarts after 10 minutes of inactivity when no BOT runs or transfers are active.',
                        '仅在闲置满 10 分钟且无活跃运行、审批或文件传输时执行重启。',
                      )}
                      checked={upd().preferences.autoInstallOnIdle}
                      disabled={action.pending()}
                      onChange={(autoInstallOnIdle) => updatePrefs({ autoInstallOnIdle })}
                    />
                  </div>
                  <div class="setting-row">
                    <span>{tr('Update channel', '更新通道')}</span>
                    <ChoiceGroup
                      label={tr('Update channel', '更新通道')}
                      value={upd().preferences.channel}
                      items={[
                        { value: 'stable', label: tr('Stable', '稳定版') },
                        { value: 'beta', label: tr('Beta', '预览版') },
                      ]}
                      onChange={(channel) => updatePrefs({ channel })}
                    />
                  </div>
                </>
              )}
            </Show>

            <h3>{tr('Keyboard shortcuts', '快捷键')}</h3>
            <For each={APP_SHORTCUT_DEFINITIONS}>
              {(def) => {
                const currentChord = () => resolveShortcutChord(def.id, settings().shortcuts ?? {});
                const isCustomized = () => Object.hasOwn(settings().shortcuts ?? {}, def.id);
                return (
                  <div class="setting-row">
                    <span>{tr(def.labelEn, def.labelZh)}</span>
                    <div class="live-actions setting-inline-control">
                      <span class="shortcut-key-pill">
                        {recordingId() === def.id
                          ? tr('Press shortcut…', '请按下组合键…')
                          : formatShortcutDisplay(currentChord(), tr)}
                      </span>
                      <Action disabled={action.pending()} onClick={() => startRecording(def.id)}>
                        {recordingId() === def.id ? tr('Cancel', '取消') : tr('Record', '自定义')}
                      </Action>
                      <Show when={isCustomized()}>
                        <Action
                          disabled={action.pending()}
                          onClick={() => {
                            const next = { ...(settings().shortcuts ?? {}) };
                            delete next[def.id];
                            saveShortcuts(next);
                          }}
                        >
                          {tr('Reset', '恢复默认')}
                        </Action>
                      </Show>
                    </div>
                  </div>
                );
              }}
            </For>
            <Show when={Object.keys(settings().shortcuts ?? {}).length > 0}>
              <div class="setting-row">
                <span class="muted">{tr('Restore all default shortcuts', '全部快捷键恢复默认')}</span>
                <Action disabled={action.pending()} onClick={() => saveShortcuts({})}>
                  {tr('Reset all', '恢复全部默认')}
                </Action>
              </div>
            </Show>

            <h3>{tr('Portable packages (.zip)', 'BOT / 流程便携导入导出（.zip）')}</h3>
            <RemoteLockBox>
              <div class="setting-row">
                <div class="setting-label">
                  <span>{tr('Export BOT or Flow', '导出 BOT 或流程')}</span>
                  <small class="muted">
                    {tr(
                      'Strips local paths, model IDs, and credentials automatically.',
                      '自动剥离本机路径、模型连接与敏感凭据。',
                    )}
                  </small>
                </div>
                <div class="live-actions setting-inline-control">
                  <select
                    class="setting-select portable-export-select"
                    aria-label={tr('Select BOT or Flow to export', '选择要导出的 BOT 或流程')}
                    value={exportTarget()}
                    onChange={(e) => setExportTarget(e.currentTarget.value)}
                  >
                    <option value="">{tr('Choose item…', '选择导出项…')}</option>
                    <For each={botsList.data() ?? []}>
                      {(b) => <option value={`bot:${b.id}`}>BOT · {b.name}</option>}
                    </For>
                    <For each={flowsList.data() ?? []}>
                      {(item) => <option value={`flow:${item.id}`}>Flow · {item.name}</option>}
                    </For>
                  </select>
                  <Action disabled={!exportTarget() || action.pending()} onClick={() => void handleExportZip()}>
                    {tr('Export .zip', '导出 .zip')}
                  </Action>
                </div>
              </div>
              <div class="setting-row">
                <span>{tr('Import .zip package', '导入 .zip 便携包')}</span>
                <div class="live-actions setting-inline-control">
                  <label class="action">
                    {tr('Choose .zip…', '选择 .zip 文件…')}
                    <input
                      type="file"
                      accept=".zip,application/zip"
                      class="sr-only"
                      onChange={(e) => {
                        handleImportZip(e.currentTarget.files?.[0]);
                        e.currentTarget.value = '';
                      }}
                    />
                  </label>
                </div>
              </div>
            </RemoteLockBox>
            <Show when={portabilityNotice()}>{(msg) => <p class="muted">{msg()}</p>}</Show>

            <h3>{t('localData')}</h3>
            <KeyValues
              items={[
                [t('dataLocation'), settings().dataPath],
                ...(settings().botWorkspacesRoot
                  ? [
                      [tr('Default BOT workspaces', '默认 BOT 工作区目录'), settings().botWorkspacesRoot!] as [
                        string,
                        string,
                      ],
                    ]
                  : []),
                [
                  t('schedules'),
                  settings().recoveryPending
                    ? tr('Waiting for a previous local process to exit', '正在等待上次运行的本机进程退出')
                    : settings().scheduleRunning
                      ? tr('Running', '运行中')
                      : t('paused'),
                ],
              ]}
            />
          </div>
        )}
      </Show>
    </>
  );
}

export function DesktopNotifications() {
  const { t, tr } = usePreferences();
  const settings = createHostQuery<DesktopSettingsData>('settings.get', () => ({}), true);
  const update = createHostAction();
  const testAction = createHostAction();
  const [testNotice, setTestNotice] = createSignal('');
  const options = [
    {
      key: 'approval',
      label: () => tr('Approval and input requests', '授权和输入请求'),
      description: () =>
        tr(
          'Notify when a BOT or Flow waits for tool approval or your answer.',
          '当 BOT 或流程等待工具授权或提问输入时提醒。',
        ),
    },
    {
      key: 'completion',
      label: () => tr('Successful runs', '运行成功'),
      description: () => tr('Notify when a BOT or Flow finishes a run.', '当 BOT 或流程运行完成时提醒。'),
    },
    {
      key: 'failure',
      label: () => tr('Failed runs', '运行失败'),
      description: () => tr('Notify when a run fails and needs review.', '当运行出错需要检查时提醒。'),
    },
    {
      key: 'summarize',
      label: () => tr('Include summarized result preview', '摘要化通知内容'),
      description: () =>
        tr(
          'Show the entity name and a redacted summary in notification banners.',
          '在通知横幅中显示 BOT/流程名称与脱敏后的详情摘要。',
        ),
    },
    {
      key: 'sound',
      label: () => tr('Play subtle notification sound', '通知轻提示音'),
      description: () =>
        tr('Play a subtle system sound when a desktop notification appears.', '弹出桌面通知时播放轻提示音。'),
    },
  ] as const;

  function sendTestNotification() {
    setTestNotice('');
    void testAction.execute(
      () => invoke<{ supported: boolean; shown: boolean }>('settings.testNotification', {}),
      (res) => {
        setTestNotice(
          res.shown
            ? tr(
                'Test notification sent. Check macOS Notification Center if you did not see a banner.',
                '已发送测试通知；若未看到横幅，请检查系统通知中心权限。',
              )
            : tr('System notifications are unavailable in this environment.', '当前运行环境不支持系统通知。'),
        );
      },
    );
  }

  return (
    <>
      <header class="settings-section-head">
        <h2>{t('notifications')}</h2>
        <Action disabled={testAction.pending()} onClick={sendTestNotification}>
          {testAction.pending() ? tr('Sending…', '发送中…') : tr('Send test notification', '发送测试通知')}
        </Action>
      </header>
      <Loading active={settings.loading()} />
      <ErrorNotice error={settings.error()} onRetry={settings.refresh} />
      <ErrorNotice error={update.error() ?? testAction.error()} />
      <Show when={testNotice()}>
        {(msg) => (
          <p class="muted" role="status">
            {msg()}
          </p>
        )}
      </Show>
      <Show when={settings.data()}>
        {(current) => (
          <div class="settings-rows">
            <For each={options}>
              {(item) => {
                const checked = () => {
                  const val = current().notifications[item.key];
                  return val === undefined ? true : Boolean(val);
                };
                return (
                  <div class="setting-row">
                    <SwitchField
                      label={item.label()}
                      description={item.description()}
                      checked={checked()}
                      disabled={update.pending()}
                      onChange={(nextChecked) =>
                        void update.execute(
                          () =>
                            invoke('settings.updateNotifications', {
                              expectedVersion: current().version,
                              notifications: { ...current().notifications, [item.key]: nextChecked },
                            }),
                          () => settings.refresh(),
                        )
                      }
                    />
                  </div>
                );
              }}
            </For>
          </div>
        )}
      </Show>
    </>
  );
}
