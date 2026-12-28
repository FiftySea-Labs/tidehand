import './data-backup/data-backup.css';
import { createSignal, For, Show } from 'solid-js';
import type {
  BackupLocationPickResult,
  BackupLocationState,
  BackupLocationUpdateResult,
  WorkspaceBackupInfo,
  WorkspaceStorageOverview,
} from '../../../shared/diagnostics';
import { createHostAction, createHostQuery, invoke, refreshHostViews } from '../../app/host';
import { RemoteLockBox, useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Action } from '../../ui/components';
import { CommandButton, ErrorNotice, Loading } from '../../ui/live';
import { SelectMenu } from '../../ui/SelectMenu';
import { BackupLocationModal, type PendingBackupLocationChange } from './data-backup/BackupLocationModal';
import { formatStorageBytes } from './data-backup/format-bytes';
import { StorageOverviewSection } from './data-backup/StorageOverviewSection';
import { WorkspaceMigrationSection } from './data-backup/WorkspaceMigrationSection';
import type { DesktopSettingsData } from './DesktopPreferences';

export function DataBackupSettings(props: { desktop?: boolean }) {
  const { t, formatError } = usePreferences();
  const remote = useRemoteContext();
  const localOnly = () => (props.desktop && !remote.isRemote() ? {} : undefined);
  const data = createHostQuery<DesktopSettingsData>('settings.get', localOnly, true);
  const backupsQuery = createHostQuery<WorkspaceBackupInfo[]>('diagnostics.listBackups', localOnly, false);
  const backupLocationQuery = createHostQuery<BackupLocationState>('diagnostics.getBackupLocation', localOnly, false);
  const storageOverviewQuery = createHostQuery<WorkspaceStorageOverview>(
    'diagnostics.getStorageOverview',
    localOnly,
    false,
  );
  const botsList = createHostQuery<Array<{ id: string; name: string }>>('bots.list', localOnly, false);
  const flowsList = createHostQuery<Array<{ id: string; name: string }>>('flows.list', localOnly, false);
  const action = createHostAction();
  const backupAction = createHostAction();
  const locationAction = createHostAction();
  const [portabilityNotice, setPortabilityNotice] = createSignal('');
  const [exportTarget, setExportTarget] = createSignal('');
  const [copiedPath, setCopiedPath] = createSignal('');
  const [restoreNotice, setRestoreNotice] = createSignal('');
  const [locationNotice, setLocationNotice] = createSignal('');
  const [locationError, setLocationError] = createSignal('');
  const [showAllBackups, setShowAllBackups] = createSignal(false);
  const [includeBotWorkspaces, setIncludeBotWorkspaces] = createSignal(false);
  const [pendingLocationChange, setPendingLocationChange] = createSignal<PendingBackupLocationChange | null>(null);

  function refreshAllBackupViews() {
    backupsQuery.refresh();
    backupLocationQuery.refresh();
    storageOverviewQuery.refresh();
  }

  async function copyPath(value: string) {
    try {
      await navigator.clipboard?.writeText(value);
      setCopiedPath(value);
      setTimeout(() => setCopiedPath(''), 1500);
    } catch {
      // Ignore clipboard failures.
    }
  }

  function revealFolder(target: 'data' | 'workspaces') {
    void action.execute(() => invoke('settings.revealData', { target }));
  }

  function openBackupFolder() {
    setLocationError('');
    void locationAction.execute(() => invoke('diagnostics.openBackupLocation', {}));
  }

  function applyBackupLocation(target: PendingBackupLocationChange, mode: 'move' | 'new_only') {
    setLocationError('');
    setLocationNotice('');
    void locationAction.execute(
      () =>
        target.kind === 'reset'
          ? invoke<BackupLocationUpdateResult>('diagnostics.resetBackupLocation', { mode })
          : invoke<BackupLocationUpdateResult>('diagnostics.setBackupLocation', { dirPath: target.targetDir, mode }),
      (res) => {
        setPendingLocationChange(null);
        setLocationNotice(
          res.movedCount > 0
            ? t('desktop.usage.snapshotLocationMovedNotice', { count: res.movedCount })
            : t('desktop.usage.snapshotLocationUpdatedNotice'),
        );
        refreshAllBackupViews();
      },
    );
  }

  function pickBackupLocation() {
    setLocationError('');
    setLocationNotice('');
    void locationAction.execute(
      () => invoke<BackupLocationPickResult>('diagnostics.pickBackupLocation', {}),
      (picked) => {
        if (picked.canceled) return;
        if (picked.errorCode || !picked.resolvedPath) {
          setLocationError(formatError(picked.errorCode ?? 'BACKUP_PATH_INVALID').message);
          return;
        }
        const pending: PendingBackupLocationChange = {
          kind: 'custom',
          targetDir: picked.resolvedPath,
          willUseSubdir: picked.willUseSubdir,
          existingBackupCount: picked.existingBackupCount ?? 0,
        };
        if (pending.existingBackupCount > 0 || pending.willUseSubdir) {
          setPendingLocationChange(pending);
        } else {
          applyBackupLocation(pending, 'new_only');
        }
      },
    );
  }

  function requestResetBackupLocation() {
    const loc = backupLocationQuery.data();
    if (!loc?.isCustom) return;
    setLocationError('');
    setLocationNotice('');
    const pending: PendingBackupLocationChange = {
      kind: 'reset',
      targetDir: loc.defaultDir,
      existingBackupCount: loc.existingBackupCount,
    };
    if (pending.existingBackupCount > 0) {
      setPendingLocationChange(pending);
    } else {
      applyBackupLocation(pending, 'new_only');
    }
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
      setPortabilityNotice(t('desktop.bots.exported', { fileName: res.fileName }));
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
        t('desktop.settingsGeneral.importedEntity', {
          kind: res.kind === 'bot' ? t('domain.nav.bot') : t('domain.nav.flows'),
          name: res.entity.name,
        }),
      );
    });
  }

  function createBackupNow() {
    setRestoreNotice('');
    void backupAction.execute(
      () => invoke('diagnostics.createBackup', { reason: 'manual', includeBotWorkspaces: includeBotWorkspaces() }),
      () => refreshAllBackupViews(),
    );
  }

  function formatBackupSummary(item: WorkspaceBackupInfo): string {
    const parts = [
      new Date(item.createdAt).toLocaleString(),
      item.kind === 'manual' ? t('desktop.usage.manual') : t('desktop.usage.migration'),
      formatStorageBytes(item.totalBytes ?? item.sqliteBytes),
    ];
    if (item.attachmentCount && item.attachmentCount > 0) {
      parts.push(t('desktop.usage.backupAttachmentCount', { count: item.attachmentCount }));
    }
    if (item.includesBotWorkspaces) {
      parts.push(t('desktop.usage.backupIncludesBotWorkspaces'));
    }
    if (item.verified) {
      parts.push(t('desktop.usage.backupVerifiedTag'));
    }
    return parts.join(' · ');
  }

  return (
    <>
      <h2>{t('desktop.base.data')}</h2>
      <Show
        when={!remote.isRemote()}
        fallback={
          <RemoteLockBox>
            <p class="muted">{t('desktop.base.settingsRemoteDataLocked')}</p>
          </RemoteLockBox>
        }
      >
        <Show when={props.desktop} fallback={<p class="muted">{t('desktop.base.unavailable')}</p>}>
          <Loading active={data.loading()} />
          <ErrorNotice error={data.error() ?? action.error()} onRetry={data.refresh} />
          <Show when={data.data()}>
            {(settings) => (
              <div class="settings-rows">
                <StorageOverviewSection
                  overview={storageOverviewQuery.data()}
                  loading={storageOverviewQuery.loading()}
                  onRefresh={() => storageOverviewQuery.refresh()}
                />

                <h3>{t('desktop.base.localData')}</h3>
                <div class="setting-row" data-setting-target="data.location">
                  <div class="setting-label">
                    <span>{t('desktop.base.dataLocation')}</span>
                    <small class="muted settings-path-value">{settings().dataPath}</small>
                  </div>
                  <div class="live-actions setting-inline-control">
                    <Action disabled={action.pending()} onClick={() => revealFolder('data')}>
                      {t('desktop.settingsGeneral.openInFinder')}
                    </Action>
                    <Action onClick={() => void copyPath(settings().dataPath)}>
                      {copiedPath() === settings().dataPath
                        ? t('common.action.copied')
                        : t('desktop.settingsGeneral.copyPath')}
                    </Action>
                  </div>
                </div>
                <Show when={settings().botWorkspacesRoot}>
                  {(workspacesRoot) => (
                    <div class="setting-row" data-setting-target="data.botWorkspaces">
                      <div class="setting-label">
                        <span>{t('desktop.settingsGeneral.defaultBotWorkspaces')}</span>
                        <small class="muted settings-path-value">{workspacesRoot()}</small>
                      </div>
                      <div class="live-actions setting-inline-control">
                        <Action disabled={action.pending()} onClick={() => revealFolder('workspaces')}>
                          {t('desktop.settingsGeneral.openInFinder')}
                        </Action>
                        <Action onClick={() => void copyPath(workspacesRoot())}>
                          {copiedPath() === workspacesRoot()
                            ? t('common.action.copied')
                            : t('desktop.settingsGeneral.copyPath')}
                        </Action>
                      </div>
                    </div>
                  )}
                </Show>
                <div class="setting-row">
                  <span>{t('desktop.base.schedules')}</span>
                  <span class="muted">
                    {settings().recoveryPending
                      ? t('desktop.settingsGeneral.waitingForAPreviousLocal')
                      : settings().scheduleRunning
                        ? t('domain.status.running')
                        : t('desktop.base.paused')}
                  </span>
                </div>

                <header
                  class="settings-section-head settings-subsection-head"
                  data-setting-target="data.workspaceBackups"
                >
                  <h3>{t('desktop.usage.localWorkspaceBackups')}</h3>
                  <Action
                    disabled={backupAction.pending() || backupLocationQuery.data()?.available === false}
                    onClick={createBackupNow}
                  >
                    {t('desktop.usage.createBackupNow')}
                  </Action>
                </header>
                <p class="muted backup-retention-hint">{t('desktop.usage.backupRetentionHint')}</p>

                <Show when={backupLocationQuery.data()}>
                  {(loc) => (
                    <div class="setting-row" data-setting-target="data.backupLocation">
                      <div class="setting-label">
                        <span>
                          {t('desktop.usage.snapshotLocation')} ·{' '}
                          <span class="muted">
                            {loc().isCustom
                              ? t('desktop.usage.snapshotLocationCustomTag')
                              : t('desktop.usage.snapshotLocationDefaultTag')}
                          </span>
                        </span>
                        <small class="muted settings-path-value">{loc().activeDir}</small>
                        <Show when={!loc().available}>
                          <small class="backup-inline-warning">{t('desktop.usage.snapshotLocationUnavailable')}</small>
                        </Show>
                      </div>
                      <div class="live-actions setting-inline-control">
                        <Action disabled={locationAction.pending()} onClick={pickBackupLocation}>
                          {t('desktop.usage.snapshotLocationChange')}
                        </Action>
                        <Action disabled={locationAction.pending() || !loc().available} onClick={openBackupFolder}>
                          {t('desktop.usage.snapshotLocationOpen')}
                        </Action>
                        <Show when={loc().isCustom}>
                          <Action disabled={locationAction.pending()} onClick={requestResetBackupLocation}>
                            {t('desktop.usage.snapshotLocationReset')}
                          </Action>
                        </Show>
                      </div>
                    </div>
                  )}
                </Show>

                <label class="backup-checkbox-row backup-inline-optin">
                  <input
                    type="checkbox"
                    checked={includeBotWorkspaces()}
                    onChange={(e) => setIncludeBotWorkspaces(e.currentTarget.checked)}
                  />
                  <span class="muted">{t('desktop.usage.includeBotWorkspacesOption')}</span>
                </label>

                <ErrorNotice error={backupAction.error() ?? locationAction.error()} />
                <Show when={locationError()}>{(err) => <p class="backup-inline-error">{err()}</p>}</Show>
                <Show when={locationNotice()}>
                  {(msg) => (
                    <p class="muted" role="status">
                      {msg()}
                    </p>
                  )}
                </Show>
                <Show when={restoreNotice()}>
                  <p class="muted" role="status">
                    {restoreNotice()}
                  </p>
                </Show>
                <Show
                  when={(backupsQuery.data() ?? []).length > 0}
                  fallback={
                    <p class="muted">
                      {backupLocationQuery.data()?.available === false
                        ? t('desktop.usage.snapshotLocationUnavailableListHint')
                        : t('desktop.usage.noLocalSnapshotsYetSnapshots')}
                    </p>
                  }
                >
                  <For each={showAllBackups() ? (backupsQuery.data() ?? []) : (backupsQuery.data() ?? []).slice(0, 8)}>
                    {(item) => (
                      <div class="setting-row backup-snapshot-row">
                        <span class="backup-snapshot-summary">{formatBackupSummary(item)}</span>
                        <div class="live-actions">
                          <CommandButton
                            action="diagnostics.restoreBackup"
                            label={t('desktop.usage.restore')}
                            confirm={t('desktop.usage.restoreThisSnapshotYourCurrent')}
                            onSuccess={() => {
                              refreshAllBackupViews();
                              setRestoreNotice(t('desktop.usage.backupRestoredPleaseQuitAnd'));
                            }}
                            input={() => ({ backupId: item.id })}
                          />
                          <Show when={item.kind === 'manual'}>
                            <CommandButton
                              action="diagnostics.deleteBackup"
                              label={t('common.action.delete')}
                              confirm={t('desktop.usage.deleteThisBackupConfirm')}
                              onSuccess={() => refreshAllBackupViews()}
                              input={() => ({ backupId: item.id })}
                            />
                          </Show>
                        </div>
                      </div>
                    )}
                  </For>
                  <Show when={!showAllBackups() && (backupsQuery.data()?.length ?? 0) > 8}>
                    <button type="button" class="text-link backup-show-all-btn" onClick={() => setShowAllBackups(true)}>
                      {t('desktop.usage.showAllBackups', { count: backupsQuery.data()?.length ?? 0 })}
                    </button>
                  </Show>
                </Show>

                <h3 data-setting-target="data.workspaceMigration">{t('desktop.usage.workspaceMigrationTitle')}</h3>
                <WorkspaceMigrationSection onImported={() => refreshAllBackupViews()} />

                <h3 data-setting-target="data.portableZip">{t('desktop.settingsGeneral.portablePackagesZip')}</h3>
                <RemoteLockBox>
                  <div class="setting-row">
                    <div class="setting-label">
                      <span>{t('desktop.settingsGeneral.exportBotOrFlow')}</span>
                      <small class="muted">{t('desktop.settingsGeneral.stripsLocalPathsModelIds')}</small>
                    </div>
                    <div class="live-actions setting-inline-control">
                      <SelectMenu
                        variant="compact"
                        align="end"
                        class="setting-select portable-export-select"
                        ariaLabel={t('desktop.settingsGeneral.selectBotOrFlowTo')}
                        value={exportTarget()}
                        options={[
                          { value: '', label: t('desktop.settingsGeneral.chooseItem') },
                          ...(botsList.data() ?? []).map((b) => ({ value: `bot:${b.id}`, label: `BOT · ${b.name}` })),
                          ...(flowsList.data() ?? []).map((item) => ({
                            value: `flow:${item.id}`,
                            label: `Flow · ${item.name}`,
                          })),
                        ]}
                        onChange={(next) => setExportTarget(next)}
                      />
                      <Action disabled={!exportTarget() || action.pending()} onClick={() => void handleExportZip()}>
                        {t('desktop.settingsGeneral.exportZip')}
                      </Action>
                    </div>
                  </div>
                  <div class="setting-row">
                    <span>{t('desktop.settingsGeneral.importZipPackage')}</span>
                    <div class="live-actions setting-inline-control">
                      <label class="action">
                        {t('desktop.settingsGeneral.chooseZip')}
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

                <BackupLocationModal
                  pending={pendingLocationChange()}
                  busy={locationAction.pending()}
                  error={locationAction.error()}
                  onClose={() => setPendingLocationChange(null)}
                  onConfirm={(mode) => {
                    const current = pendingLocationChange();
                    if (current) applyBackupLocation(current, mode);
                  }}
                />
              </div>
            )}
          </Show>
        </Show>
      </Show>
    </>
  );
}
