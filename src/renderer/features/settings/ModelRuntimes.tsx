import { createMemo, createSignal, For, onCleanup, Show } from 'solid-js';
import {
  isManagedRuntime,
  type ManagedRuntime,
  type RuntimeSourcePreference,
  type RuntimesInventoryResponse,
  type RuntimeStatus,
  type ToolRuntimeId,
  type ToolRuntimeSnapshot,
} from '../../../shared/model-runtimes';
import { createHostAction, createHostQuery, desktopBridge, invoke } from '../../app/host';
import { RemoteLockBox, useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Action } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { ErrorNotice, Loading, SwitchField } from '../../ui/live';
import { ModelSettingsHeader } from './ModelSectionTabs';
import {
  type FailedRuntimeAction,
  resolveFailedActionToolName,
  resolveRuntimeStatusKey,
} from './model-runtimes-helpers';
import { RuntimeProgress } from './RuntimePreparation';

const WORKING_PHASES = new Set(['locating', 'downloading', 'verifying', 'installing']);

export function ModelRuntimes() {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const query = createHostQuery<RuntimesInventoryResponse>(
    'models.runtimesInventory',
    () => (remote.isRemote() ? undefined : { checkUpdates: false }),
    true,
  );
  const action = createHostAction();
  const [checking, setChecking] = createSignal(false);
  const [checkingId, setCheckingId] = createSignal<ToolRuntimeId | undefined>();
  const [updatingId, setUpdatingId] = createSignal<ToolRuntimeId | undefined>();
  const [copiedId, setCopiedId] = createSignal<ToolRuntimeId | undefined>();
  const [openMenuId, setOpenMenuId] = createSignal<ToolRuntimeId | undefined>();
  const [notice, setNotice] = createSignal('');
  const [liveRuntimes, setLiveRuntimes] = createSignal<Partial<Record<ManagedRuntime, RuntimeStatus>>>({});
  const [lastFailedAction, setLastFailedAction] = createSignal<FailedRuntimeAction | undefined>();

  const unsubscribe = desktopBridge()?.subscribe((event) => {
    if (event.runtime && 'phase' in event.runtime) {
      const next = event.runtime;
      setLiveRuntimes((prev) => ({ ...prev, [next.kind]: next }));
      if (next.phase === 'ready' || next.phase === 'failed') {
        void query.refresh();
      }
    }
  });
  onCleanup(() => unsubscribe?.());

  if (typeof window !== 'undefined') {
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null;
      if (!target?.closest('.runtime-menu-wrap')) {
        setOpenMenuId(undefined);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpenMenuId(undefined);
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    onCleanup(() => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    });
  }

  const tools = createMemo(() => query.data()?.tools ?? []);
  const harnesses = createMemo(() => tools().filter((item) => item.group === 'harness'));
  const toolchains = createMemo(() => tools().filter((item) => item.group === 'toolchain'));
  const managedUpdatesCount = createMemo(
    () => tools().filter((item) => item.canManage && item.source === 'managed' && item.updateAvailable).length,
  );
  const totalUpdatesCount = createMemo(() => query.data()?.updatesAvailableCount ?? 0);

  function liveStatusFor(tool: ToolRuntimeSnapshot): RuntimeStatus | undefined {
    if (!isManagedRuntime(tool.id)) return undefined;
    const live = liveRuntimes()[tool.id];
    if (live && WORKING_PHASES.has(live.phase)) return live;
    if (WORKING_PHASES.has(tool.phase)) {
      return {
        kind: tool.id,
        phase: tool.phase as RuntimeStatus['phase'],
        received: tool.received,
        total: tool.total,
        version: tool.installedVersion,
      };
    }
    return undefined;
  }

  function displayNameFor(id: ToolRuntimeId): string {
    return tools().find((item) => item.id === id)?.displayName ?? id;
  }

  async function checkUpdates(ids?: ToolRuntimeId[]) {
    setNotice('');
    setOpenMenuId(undefined);
    if (ids?.length === 1) setCheckingId(ids[0]);
    else setChecking(true);
    try {
      await action.execute(async () => {
        setLastFailedAction(undefined);
        try {
          await invoke('models.runtimesInventory', { checkUpdates: true, force: true, ...(ids ? { ids } : {}) });
          await query.refresh();
        } catch (err) {
          setLastFailedAction({
            kind: 'check',
            ...(ids ? { ids } : {}),
            ...(ids?.length === 1 ? { displayName: displayNameFor(ids[0]) } : {}),
          });
          throw err;
        }
      });
    } finally {
      setChecking(false);
      setCheckingId(undefined);
    }
  }

  async function updateManaged(id: ManagedRuntime, mode: 'latest' | 'pinned' = 'latest') {
    setNotice('');
    setOpenMenuId(undefined);
    setUpdatingId(id);
    const displayName = displayNameFor(id);
    try {
      await action.execute(async () => {
        setLastFailedAction(undefined);
        try {
          await invoke('models.updateRuntime', { id, mode });
        } catch (err) {
          const code = err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : '';
          if (code === 'MODEL_RUNTIME_UPDATE_UNVERIFIED') {
            setNotice(t('desktop.settingsModels.runtimesUpdateUnverified'));
            return;
          }
          setLastFailedAction({ kind: 'update', id, mode, displayName });
          throw err;
        }
        await query.refresh();
      });
    } finally {
      setUpdatingId(undefined);
    }
  }

  async function updateAll() {
    setNotice('');
    setOpenMenuId(undefined);
    await action.execute(async () => {
      setLastFailedAction(undefined);
      try {
        const res = await invoke<{
          updated: ManagedRuntime[];
          skipped: ManagedRuntime[];
          failed: Array<{ id: ManagedRuntime; error: string }>;
        }>('models.updateAllRuntimes', {});
        if (res.failed.some((item) => item.error === 'MODEL_RUNTIME_UPDATE_UNVERIFIED')) {
          setNotice(t('desktop.settingsModels.runtimesUpdateUnverified'));
        }
        await query.refresh();
      } catch (err) {
        setLastFailedAction({ kind: 'updateAll' });
        throw err;
      }
    });
  }

  function updatePreferences(patch: { autoCheck?: boolean; autoUpdateManaged?: boolean }) {
    setNotice('');
    void action.execute(async () => {
      setLastFailedAction(undefined);
      try {
        await invoke('models.updateRuntimePreferences', patch);
        await query.refresh();
      } catch (err) {
        setLastFailedAction({ kind: 'prefs', patch });
        throw err;
      }
    });
  }

  function setSource(id: ManagedRuntime, preference: RuntimeSourcePreference) {
    setNotice('');
    setOpenMenuId(undefined);
    const displayName = displayNameFor(id);
    void action.execute(async () => {
      setLastFailedAction(undefined);
      try {
        await invoke('models.setRuntimeSource', { id, preference });
        await query.refresh();
      } catch (err) {
        setLastFailedAction({ kind: 'source', id, preference, displayName });
        throw err;
      }
    });
  }

  function retryLastError() {
    if (query.error()) {
      void query.refresh();
      return;
    }
    const failed = lastFailedAction();
    if (!failed) {
      action.clearError();
      void query.refresh();
      return;
    }
    switch (failed.kind) {
      case 'update':
        void updateManaged(failed.id, failed.mode);
        break;
      case 'updateAll':
        void updateAll();
        break;
      case 'check':
        void checkUpdates(failed.ids);
        break;
      case 'source':
        setSource(failed.id, failed.preference);
        break;
      case 'prefs':
        updatePreferences(failed.patch);
        break;
    }
  }

  const errorPrefix = createMemo(() => {
    const failedToolName = resolveFailedActionToolName(query.error(), action.error(), lastFailedAction());
    return failedToolName ? t('desktop.settingsModels.runtimesActionErrorPrefix', { name: failedToolName }) : undefined;
  });

  function copyCommand(tool: ToolRuntimeSnapshot) {
    if (!tool.upgradeCommand) return;
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(tool.upgradeCommand).catch(() => {});
    }
    setCopiedId(tool.id);
    setTimeout(() => {
      if (copiedId() === tool.id) setCopiedId(undefined);
    }, 2_000);
  }

  function openReleaseNotes(tool: ToolRuntimeSnapshot) {
    setOpenMenuId(undefined);
    if (!tool.releaseUrl) return;
    void invoke('links.open', { url: tool.releaseUrl }).catch(() => {});
  }

  function sourceLabel(source: ToolRuntimeSnapshot['source']): string {
    switch (source) {
      case 'managed':
        return t('desktop.settingsModels.runtimesSourceManaged');
      case 'local':
        return t('desktop.settingsModels.runtimesSourceLocal');
      case 'override':
        return t('desktop.settingsModels.runtimesSourceOverride');
      default:
        return t('desktop.settingsModels.runtimesSourceMissing');
    }
  }

  function statusSummary(tool: ToolRuntimeSnapshot): { text: string; tone: 'muted' | 'accent' | 'danger' } {
    const status = resolveRuntimeStatusKey(tool, {
      checkingAll: checking(),
      checkingId: checkingId(),
      liveStatus: isManagedRuntime(tool.id) ? liveRuntimes()[tool.id] : undefined,
    });
    switch (status.kind) {
      case 'checking':
        return { text: t('desktop.settingsModels.runtimesChecking'), tone: status.tone };
      case 'pending_apply':
        return { text: t('desktop.settingsModels.runtimesPendingApply'), tone: status.tone };
      case 'install_failed':
        return { text: t('desktop.settingsModels.runtimesInstallFailed'), tone: status.tone };
      case 'update_failed':
        return { text: t('desktop.settingsModels.runtimesUpdateFailed'), tone: status.tone };
      case 'update_available':
        return {
          text: t('desktop.settingsModels.runtimesUpdateAvailable', { version: status.version }),
          tone: status.tone,
        };
      case 'check_failed':
        return { text: t('desktop.settingsModels.runtimesCheckFailed'), tone: status.tone };
      case 'up_to_date':
        return { text: t('desktop.settingsModels.runtimesUpToDate'), tone: status.tone };
      case 'not_checked':
        return { text: t('desktop.settingsModels.runtimesNotChecked'), tone: status.tone };
      case 'empty':
        return { text: '', tone: status.tone };
    }
  }

  function renderToolRow(tool: ToolRuntimeSnapshot) {
    const live = () => liveStatusFor(tool);
    const status = () => statusSummary(tool);
    const busy = () => action.pending() || updatingId() === tool.id || Boolean(live());
    const menuOpen = () => openMenuId() === tool.id;

    return (
      <div class="runtime-tool-item" data-runtime-id={tool.id} data-setting-target={`runtimes.tool.${tool.id}`}>
        <div class="runtime-tool-row">
          <div class="runtime-tool-main">
            <div class="runtime-tool-title">
              <strong>{tool.displayName}</strong>
              <span class="runtime-version-mono">{tool.installedVersion ? `v${tool.installedVersion}` : '—'}</span>
              <span class="runtime-source-chip" data-source={tool.source}>
                {sourceLabel(tool.source)}
              </span>
            </div>
            <Show when={status().text || tool.executablePath}>
              <div class="runtime-tool-meta">
                <Show when={status().text}>
                  <span class={`runtime-status-text tone-${status().tone}`}>{status().text}</span>
                </Show>
                <Show when={tool.executablePath}>
                  <span class="runtime-path-text muted" title={tool.executablePath}>
                    {tool.executablePath}
                  </span>
                </Show>
              </div>
            </Show>
          </div>

          <div class="runtime-tool-actions">
            <Show when={tool.canManage && isManagedRuntime(tool.id) && tool.source === 'missing'}>
              <Action disabled={busy()} onClick={() => void updateManaged(tool.id as ManagedRuntime, 'latest')}>
                {t('desktop.settingsModels.runtimesInstall')}
              </Action>
            </Show>
            <Show
              when={tool.canManage && isManagedRuntime(tool.id) && tool.source === 'managed' && tool.updateAvailable}
            >
              <Action primary disabled={busy()} onClick={() => void updateManaged(tool.id as ManagedRuntime, 'latest')}>
                {t('desktop.settingsModels.runtimesUpdate')}
              </Action>
            </Show>
            <Show when={tool.source !== 'managed' && tool.updateAvailable && tool.upgradeCommand}>
              <Action icon={copiedId() === tool.id ? 'check' : 'copy'} onClick={() => copyCommand(tool)}>
                {copiedId() === tool.id
                  ? t('desktop.settingsModels.runtimesCopied')
                  : t('desktop.settingsModels.runtimesCopyCommand')}
              </Action>
            </Show>

            <div class="runtime-menu-wrap">
              <button
                type="button"
                class="icon-button runtime-menu-trigger"
                aria-label={t('desktop.settingsModels.runtimesMoreActions')}
                aria-haspopup="menu"
                aria-expanded={menuOpen() ? 'true' : 'false'}
                onClick={() => setOpenMenuId(menuOpen() ? undefined : tool.id)}
              >
                <Icon name="more" />
              </button>
              <Show when={menuOpen()}>
                <div class="runtime-overflow-menu" role="menu">
                  <button
                    type="button"
                    role="menuitem"
                    disabled={checking() || checkingId() === tool.id}
                    onClick={() => void checkUpdates([tool.id])}
                  >
                    <Icon name="refresh" size="sm" />
                    <span>{t('desktop.settingsModels.runtimesCheckUpdates')}</span>
                  </button>

                  <Show when={tool.canSwitchSource && isManagedRuntime(tool.id)}>
                    <div class="runtime-menu-sep" role="separator" />
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={(tool.sourcePreference ?? 'auto') === 'auto' ? 'true' : 'false'}
                      onClick={() => setSource(tool.id as ManagedRuntime, 'auto')}
                    >
                      <Icon name={(tool.sourcePreference ?? 'auto') === 'auto' ? 'check' : 'layers'} size="sm" />
                      <span>{t('desktop.settingsModels.runtimesSourceAuto')}</span>
                    </button>
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={tool.sourcePreference === 'local' ? 'true' : 'false'}
                      onClick={() => setSource(tool.id as ManagedRuntime, 'local')}
                    >
                      <Icon name={tool.sourcePreference === 'local' ? 'check' : 'terminal'} size="sm" />
                      <span>{t('desktop.settingsModels.runtimesSourcePreferLocal')}</span>
                    </button>
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={tool.sourcePreference === 'managed' ? 'true' : 'false'}
                      onClick={() => setSource(tool.id as ManagedRuntime, 'managed')}
                    >
                      <Icon name={tool.sourcePreference === 'managed' ? 'check' : 'download'} size="sm" />
                      <span>{t('desktop.settingsModels.runtimesSourcePreferManaged')}</span>
                    </button>
                  </Show>

                  <Show
                    when={tool.canManage && isManagedRuntime(tool.id) && tool.canRestorePinned && tool.pinnedVersion}
                  >
                    <div class="runtime-menu-sep" role="separator" />
                    <button
                      type="button"
                      role="menuitem"
                      disabled={busy()}
                      onClick={() => void updateManaged(tool.id as ManagedRuntime, 'pinned')}
                    >
                      <Icon name="history" size="sm" />
                      <span>
                        {t('desktop.settingsModels.runtimesRestorePinned', { version: tool.pinnedVersion ?? '' })}
                      </span>
                    </button>
                  </Show>

                  <Show when={tool.upgradeCommand}>
                    <button type="button" role="menuitem" onClick={() => copyCommand(tool)}>
                      <Icon name="copy" size="sm" />
                      <span>{t('desktop.settingsModels.runtimesCopyCommand')}</span>
                    </button>
                  </Show>

                  <Show when={tool.releaseUrl}>
                    <button type="button" role="menuitem" onClick={() => openReleaseNotes(tool)}>
                      <Icon name="arrowUpRight" size="sm" />
                      <span>{t('desktop.settingsModels.runtimesReleaseNotes')}</span>
                    </button>
                  </Show>
                </div>
              </Show>
            </div>
          </div>
        </div>

        <Show when={live()}>
          {(statusValue) => (
            <div class="runtime-tool-progress">
              <RuntimeProgress status={statusValue()} />
            </div>
          )}
        </Show>
      </div>
    );
  }

  return (
    <>
      <ModelSettingsHeader
        active="runtimes"
        updatesCount={totalUpdatesCount()}
        actions={
          <RemoteLockBox>
            <div class="actions">
              <Action icon="refresh" disabled={checking() || action.pending()} onClick={() => void checkUpdates()}>
                {checking()
                  ? t('desktop.settingsModels.runtimesChecking')
                  : t('desktop.settingsModels.runtimesCheckUpdates')}
              </Action>
              <Show when={managedUpdatesCount() > 0}>
                <Action primary disabled={checking() || action.pending()} onClick={() => void updateAll()}>
                  {t('desktop.settingsModels.runtimesUpdateAll', { count: managedUpdatesCount() })}
                </Action>
              </Show>
            </div>
          </RemoteLockBox>
        }
      />

      <Show
        when={!remote.isRemote()}
        fallback={
          <RemoteLockBox>
            <p class="muted">{t('desktop.base.settingsRemoteRuntimesLocked')}</p>
          </RemoteLockBox>
        }
      >
        <Loading active={query.loading()} />
        <ErrorNotice error={query.error() ?? action.error()} prefix={errorPrefix()} onRetry={retryLastError} />
        <Show when={notice()}>
          <p class="muted runtime-notice" role="status">
            {notice()}
          </p>
        </Show>

        <Show when={query.data()}>
          {(inv) => (
            <RemoteLockBox>
              <div class="settings-rows runtime-prefs-section">
                <div class="setting-row" data-setting-target="runtimes.autoCheck">
                  <SwitchField
                    label={t('desktop.settingsModels.runtimesAutoCheck')}
                    checked={inv().preferences.autoCheck}
                    disabled={action.pending()}
                    onChange={(autoCheck) => updatePreferences({ autoCheck })}
                  />
                </div>
                <div class="setting-row" data-setting-target="runtimes.autoUpdate">
                  <SwitchField
                    label={t('desktop.settingsModels.runtimesAutoUpdateManaged')}
                    checked={inv().preferences.autoUpdateManaged}
                    disabled={action.pending()}
                    onChange={(autoUpdateManaged) => updatePreferences({ autoUpdateManaged })}
                  />
                </div>
              </div>

              <div class="settings-rows runtime-group-section" data-setting-target="runtimes.list">
                <h3>{t('desktop.settingsModels.runtimesHarnessesGroup')}</h3>
                <div class="runtime-tool-list">
                  <For each={harnesses()}>{(tool) => renderToolRow(tool)}</For>
                </div>
              </div>

              <div class="settings-rows runtime-group-section">
                <h3>{t('desktop.settingsModels.runtimesToolchainGroup')}</h3>
                <div class="runtime-tool-list">
                  <For each={toolchains()}>{(tool) => renderToolRow(tool)}</For>
                </div>
              </div>
            </RemoteLockBox>
          )}
        </Show>
      </Show>
    </>
  );
}
