import { createMemo, createSignal, For, Show } from 'solid-js';
import type { PluginCatalogItem } from '../../../shared/plugins';
import { resolveScenarioPackLabel, type ScenarioPackSummary } from '../../../shared/scenario-packs';
import type { ToolPackCatalogItem } from '../../../shared/tool-packs';
import { createHostQuery, invoke, refreshHostViews } from '../../app/host';
import { RemoteLockBox, useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Action, Empty, Modal } from '../../ui/components';
import { ErrorNotice, Loading } from '../../ui/live';
import { toast } from '../../ui/toast';

export function HostProjectExtensionsSettings() {
  const { t, language } = usePreferences();
  const remote = useRemoteContext();
  const [busyPluginId, setBusyPluginId] = createSignal<string | null>(null);
  const [busyToolPackId, setBusyToolPackId] = createSignal<string | null>(null);
  const [busyPackId, setBusyPackId] = createSignal<string | null>(null);
  const [toolPackEnvDrafts, setToolPackEnvDrafts] = createSignal<Record<string, Record<string, string>>>({});
  const [packImportOpen, setPackImportOpen] = createSignal(false);
  const [packImportJson, setPackImportJson] = createSignal('');
  const [importingPack, setImportingPack] = createSignal(false);

  const localQueryArg = () => (remote.isRemote() ? undefined : {});

  const pluginsQuery = createHostQuery<{ plugins: PluginCatalogItem[] }>('plugins.catalog.list', localQueryArg, false);
  const toolPacksQuery = createHostQuery<{ toolPacks: ToolPackCatalogItem[] }>(
    'toolPacks.catalog.list',
    localQueryArg,
    false,
  );
  const packsQuery = createHostQuery<{ templates: ScenarioPackSummary[] }>(
    'projects.templates.list',
    localQueryArg,
    false,
  );

  const customPacks = createMemo(() => (packsQuery.data()?.templates ?? []).filter((p) => p.source !== 'builtin'));

  function setEnvField(packId: string, key: string, value: string) {
    setToolPackEnvDrafts((prev) => ({
      ...prev,
      [packId]: { ...(prev[packId] ?? {}), [key]: value },
    }));
  }

  async function handlePluginAction(item: PluginCatalogItem, action: 'install' | 'toggle' | 'uninstall') {
    setBusyPluginId(item.id);
    try {
      if (action === 'install') {
        await invoke('plugins.install', { pluginId: item.id });
        toast.success(t('desktop.projects.pluginInstalledToast', { name: item.name }));
      } else if (action === 'toggle') {
        await invoke('plugins.toggle', { pluginId: item.id, enabled: !item.enabled });
      } else {
        await invoke('plugins.uninstall', { pluginId: item.id });
        toast.success(t('desktop.projects.pluginUninstalledToast', { name: item.name }));
      }
      pluginsQuery.refresh();
      refreshHostViews();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyPluginId(null);
    }
  }

  async function handleToolPackAction(item: ToolPackCatalogItem, action: 'install' | 'uninstall') {
    setBusyToolPackId(item.id);
    try {
      if (action === 'install') {
        const draft = toolPackEnvDrafts()[item.id] ?? {};
        const env: Record<string, string> = {};
        const secrets: Record<string, string> = {};
        for (const field of item.envFields) {
          const val = (draft[field.key] ?? '').trim();
          if (!val) continue;
          if (field.secret) secrets[field.key] = val;
          else env[field.key] = val;
        }
        await invoke('toolPacks.install', { packId: item.id, env, secrets });
        toast.success(t('desktop.projects.pluginInstalledToast', { name: item.name }));
      } else {
        await invoke('toolPacks.uninstall', { packId: item.id });
        toast.success(t('desktop.projects.pluginUninstalledToast', { name: item.name }));
      }
      toolPacksQuery.refresh();
      refreshHostViews();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyToolPackId(null);
    }
  }

  async function handleImportScenarioPack(e: Event) {
    e.preventDefault();
    if (!packImportJson().trim() || importingPack()) return;
    setImportingPack(true);
    try {
      const parsed = JSON.parse(packImportJson());
      const res = await invoke<{ pack?: { name?: string } }>('projects.templates.importPack', { bundle: parsed });
      setPackImportJson('');
      setPackImportOpen(false);
      packsQuery.refresh();
      refreshHostViews();
      toast.success(t('desktop.projects.packImportedToast', { name: res?.pack?.name ?? 'Pack' }));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setImportingPack(false);
    }
  }

  async function handleDeleteCustomPack(pack: ScenarioPackSummary) {
    setBusyPackId(pack.id);
    try {
      await invoke('projects.templates.deletePack', { templateId: pack.id });
      packsQuery.refresh();
      refreshHostViews();
      toast.success(t('desktop.projects.saved'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyPackId(null);
    }
  }

  return (
    <RemoteLockBox class="host-extensions-settings">
      <section class="settings-rows" data-setting-target="mcp.projectExtensions">
        <header class="settings-section-head">
          <h3>{t('desktop.projects.pluginsSectionTitle')}</h3>
        </header>
        <ErrorNotice error={pluginsQuery.error()} onRetry={pluginsQuery.refresh} />
        <Loading active={pluginsQuery.loading() && !pluginsQuery.data()} />
        <Show
          when={(pluginsQuery.data()?.plugins ?? []).length > 0}
          fallback={
            <Show when={!pluginsQuery.loading()}>
              <Empty icon="layers" compact label={t('desktop.settingsCapabilities.noPluginsAvailable')} />
            </Show>
          }
        >
          <ul class="live-rows">
            <For each={pluginsQuery.data()?.plugins ?? []}>
              {(item) => {
                const busy = () => busyPluginId() === item.id;
                return (
                  <li class="live-row">
                    <div class="live-step-head">
                      <div class="apps-catalog-title">
                        <strong>{item.name}</strong>
                        <span class="muted">{item.extensions.join(' · ')}</span>
                      </div>
                      <div class="perm-grant-actions">
                        <Show
                          when={item.installed}
                          fallback={
                            <Action disabled={busy()} onClick={() => void handlePluginAction(item, 'install')}>
                              {t('desktop.projects.pluginInstallBtn')}
                            </Action>
                          }
                        >
                          <Action disabled={busy()} onClick={() => void handlePluginAction(item, 'toggle')}>
                            {item.enabled
                              ? t('desktop.projects.pluginDisableBtn')
                              : t('desktop.projects.pluginEnableBtn')}
                          </Action>
                          <Action disabled={busy()} onClick={() => void handlePluginAction(item, 'uninstall')}>
                            {t('desktop.projects.pluginUninstallBtn')}
                          </Action>
                        </Show>
                      </div>
                    </div>
                  </li>
                );
              }}
            </For>
          </ul>
        </Show>
      </section>

      <section class="settings-rows">
        <header class="settings-section-head settings-subsection-head">
          <h3>{t('desktop.projects.toolPacksSectionTitle')}</h3>
        </header>
        <ErrorNotice error={toolPacksQuery.error()} onRetry={toolPacksQuery.refresh} />
        <Show
          when={(toolPacksQuery.data()?.toolPacks ?? []).length > 0}
          fallback={
            <Show when={!toolPacksQuery.loading()}>
              <Empty icon="plug" compact label={t('desktop.settingsCapabilities.noToolPacksAvailable')} />
            </Show>
          }
        >
          <ul class="live-rows">
            <For each={toolPacksQuery.data()?.toolPacks ?? []}>
              {(pack) => {
                const busy = () => busyToolPackId() === pack.id;
                return (
                  <li class="live-row">
                    <div class="live-step-head">
                      <div class="apps-catalog-title">
                        <strong>{pack.name}</strong>
                        <span class="muted">
                          {pack.binaries.map((b) => `${b.bin}: ${b.available ? 'OK' : '—'}`).join(' · ')}
                        </span>
                      </div>
                      <Show
                        when={pack.installed}
                        fallback={
                          <Action disabled={busy()} onClick={() => void handleToolPackAction(pack, 'install')}>
                            {t('desktop.projects.pluginInstallBtn')}
                          </Action>
                        }
                      >
                        <Action disabled={busy()} onClick={() => void handleToolPackAction(pack, 'uninstall')}>
                          {t('desktop.projects.pluginUninstallBtn')}
                        </Action>
                      </Show>
                    </div>
                    <Show when={!pack.installed && pack.envFields.length > 0}>
                      <div class="host-toolpack-env-grid">
                        <For each={pack.envFields}>
                          {(field) => (
                            <input
                              type={field.secret ? 'password' : 'text'}
                              class="field-input"
                              placeholder={`${field.label}${field.placeholder ? ` (${field.placeholder})` : ''}`}
                              value={toolPackEnvDrafts()[pack.id]?.[field.key] ?? ''}
                              onInput={(e) => setEnvField(pack.id, field.key, e.currentTarget.value)}
                            />
                          )}
                        </For>
                      </div>
                    </Show>
                  </li>
                );
              }}
            </For>
          </ul>
        </Show>
      </section>

      <section class="settings-rows">
        <header class="settings-section-head settings-subsection-head">
          <h3>{t('desktop.settingsCapabilities.scenarioPackLibraryTitle')}</h3>
          <Action icon="plus" onClick={() => setPackImportOpen(true)}>
            {t('desktop.projects.packImportBtn')}
          </Action>
        </header>
        <Show
          when={customPacks().length > 0}
          fallback={<Empty icon="sparkles" compact label={t('desktop.settingsCapabilities.noCustomScenarioPacks')} />}
        >
          <ul class="live-rows">
            <For each={customPacks()}>
              {(pack) => (
                <li class="live-row">
                  <div class="live-step-head">
                    <div class="apps-catalog-title">
                      <strong>{resolveScenarioPackLabel(language(), pack.nameKey, pack.name)}</strong>
                      <span class="muted">{pack.category}</span>
                    </div>
                    <Action disabled={busyPackId() === pack.id} onClick={() => void handleDeleteCustomPack(pack)}>
                      {t('common.action.delete')}
                    </Action>
                  </div>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </section>

      <Show when={packImportOpen()}>
        <Modal title={t('desktop.projects.packImportBtn')} onClose={() => setPackImportOpen(false)}>
          <form class="form" onSubmit={(e) => void handleImportScenarioPack(e)}>
            <textarea
              class="field-input"
              rows={8}
              value={packImportJson()}
              placeholder={t('desktop.projects.packImportPlaceholder')}
              onInput={(e) => setPackImportJson(e.currentTarget.value)}
              required
            />
            <div class="modal-actions">
              <Action onClick={() => setPackImportOpen(false)}>{t('common.action.cancel')}</Action>
              <button type="submit" class="button primary" disabled={importingPack() || !packImportJson().trim()}>
                {t('desktop.projects.packImportBtn')}
              </button>
            </div>
          </form>
        </Modal>
      </Show>
    </RemoteLockBox>
  );
}
