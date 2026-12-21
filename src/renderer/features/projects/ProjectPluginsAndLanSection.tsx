import { createSignal, For, Show } from 'solid-js';
import type { PluginCatalogItem } from '../../../shared/plugins';
import type { ToolPackCatalogItem } from '../../../shared/tool-packs';
import type { TrustedLanEndpoint } from '../../../shared/trusted-lan';
import { createHostQuery, invoke, refreshHostViews } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { SelectMenu } from '../../ui/SelectMenu';
import { toast } from '../../ui/toast';

export function ProjectPluginsAndLanSection(props: { canManage: boolean }) {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const [busyPluginId, setBusyPluginId] = createSignal<string | null>(null);
  const [busyToolPackId, setBusyToolPackId] = createSignal<string | null>(null);
  const [toolPackEnvDrafts, setToolPackEnvDrafts] = createSignal<Record<string, Record<string, string>>>({});
  const [lanLabel, setLanLabel] = createSignal('');
  const [lanScheme, setLanScheme] = createSignal<'http' | 'https'>('http');
  const [lanHost, setLanHost] = createSignal('');
  const [lanPort, setLanPort] = createSignal('7125');
  const [lanPathPrefix, setLanPathPrefix] = createSignal('');
  const [savingLan, setSavingLan] = createSignal(false);
  const [packImportOpen, setPackImportOpen] = createSignal(false);
  const [packImportJson, setPackImportJson] = createSignal('');
  const [importingPack, setImportingPack] = createSignal(false);

  const isLocalOwner = () => props.canManage && !remote.isRemote();

  const pluginsQuery = createHostQuery<{ plugins: PluginCatalogItem[] }>(
    'plugins.catalog.list',
    () => (isLocalOwner() ? {} : undefined),
    false,
  );

  const toolPacksQuery = createHostQuery<{ toolPacks: ToolPackCatalogItem[] }>(
    'toolPacks.catalog.list',
    () => (isLocalOwner() ? {} : undefined),
    false,
  );

  const lanQuery = createHostQuery<{ endpoints: TrustedLanEndpoint[] }>(
    'trustedLan.list',
    () => (isLocalOwner() ? {} : undefined),
    false,
  );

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
      refreshHostViews();
      toast.success(t('desktop.projects.packImportedToast', { name: res?.pack?.name ?? 'Pack' }));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setImportingPack(false);
    }
  }

  async function handleAddLan(e: Event) {
    e.preventDefault();
    if (!lanLabel().trim() || !lanHost().trim() || savingLan()) return;
    setSavingLan(true);
    try {
      await invoke('trustedLan.save', {
        label: lanLabel().trim(),
        scheme: lanScheme(),
        host: lanHost().trim(),
        port: Number(lanPort()),
        ...(lanPathPrefix().trim() ? { allowedPathPrefixes: [lanPathPrefix().trim()] } : {}),
      });
      setLanLabel('');
      setLanHost('');
      setLanPathPrefix('');
      lanQuery.refresh();
      refreshHostViews();
      toast.success(t('desktop.projects.saved'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingLan(false);
    }
  }

  async function handleDeleteLan(id: string) {
    try {
      await invoke('trustedLan.delete', { id });
      lanQuery.refresh();
      refreshHostViews();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <Show when={isLocalOwner()}>
      <div class="project-settings-section">
        <div
          style={{
            display: 'flex',
            'align-items': 'center',
            'justify-content': 'space-between',
            'margin-bottom': '8px',
          }}
        >
          <div class="project-settings-section-title" style={{ margin: 0 }}>
            {t('desktop.projects.pluginsSectionTitle')}
          </div>
          <button type="button" class="project-ghost-btn" onClick={() => setPackImportOpen((v) => !v)}>
            <Icon name="plus" size="xs" />
            <span>{t('desktop.projects.packImportBtn')}</span>
          </button>
        </div>
        <Show when={packImportOpen()}>
          <form onSubmit={(e) => void handleImportScenarioPack(e)} style={{ 'margin-bottom': '10px' }}>
            <textarea
              class="project-editor-textarea"
              style={{ 'min-height': '100px', 'margin-bottom': '6px' }}
              value={packImportJson()}
              placeholder={t('desktop.projects.packImportPlaceholder')}
              onInput={(e) => setPackImportJson(e.currentTarget.value)}
            />
            <div style={{ display: 'flex', 'justify-content': 'flex-end', gap: '6px' }}>
              <button type="button" class="project-ghost-btn" onClick={() => setPackImportOpen(false)}>
                {t('desktop.projects.cancelEdit')}
              </button>
              <button type="submit" class="project-neutral-cta" disabled={importingPack() || !packImportJson().trim()}>
                {t('desktop.projects.packImportBtn')}
              </button>
            </div>
          </form>
        </Show>
        <div style={{ display: 'flex', 'flex-direction': 'column', gap: '8px' }}>
          <For each={pluginsQuery.data()?.plugins ?? []}>
            {(item) => {
              const busy = () => busyPluginId() === item.id;
              return (
                <div class="project-plugin-row">
                  <div style={{ flex: 1, 'min-width': 0 }}>
                    <div style={{ 'font-size': '13px', 'font-weight': 500 }}>{item.name}</div>
                    <div class="project-conv-meta" style={{ 'white-space': 'normal' }}>
                      {item.extensions.join(' · ')}
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: '6px', 'flex-shrink': 0 }}>
                    <Show
                      when={item.installed}
                      fallback={
                        <button
                          type="button"
                          class="project-ghost-btn"
                          disabled={busy()}
                          onClick={() => void handlePluginAction(item, 'install')}
                        >
                          {t('desktop.projects.pluginInstallBtn')}
                        </button>
                      }
                    >
                      <button
                        type="button"
                        class="project-ghost-btn"
                        disabled={busy()}
                        onClick={() => void handlePluginAction(item, 'toggle')}
                      >
                        {item.enabled ? t('desktop.projects.pluginDisableBtn') : t('desktop.projects.pluginEnableBtn')}
                      </button>
                      <button
                        type="button"
                        class="project-ghost-btn"
                        disabled={busy()}
                        onClick={() => void handlePluginAction(item, 'uninstall')}
                      >
                        {t('desktop.projects.pluginUninstallBtn')}
                      </button>
                    </Show>
                  </div>
                </div>
              );
            }}
          </For>
        </div>
      </div>

      <div class="project-settings-section">
        <div class="project-settings-section-title">{t('desktop.projects.toolPacksSectionTitle')}</div>
        <div style={{ display: 'flex', 'flex-direction': 'column', gap: '10px' }}>
          <For each={toolPacksQuery.data()?.toolPacks ?? []}>
            {(pack) => {
              const busy = () => busyToolPackId() === pack.id;
              return (
                <div style={{ 'padding-bottom': '8px', 'border-bottom': '1px solid var(--line)' }}>
                  <div class="project-plugin-row" style={{ border: 'none', padding: '0 0 4px' }}>
                    <div style={{ flex: 1, 'min-width': 0 }}>
                      <div style={{ 'font-size': '13px', 'font-weight': 500 }}>{pack.name}</div>
                      <div class="project-conv-meta" style={{ 'white-space': 'normal' }}>
                        {pack.binaries.map((b) => `${b.bin}: ${b.available ? 'OK' : '—'}`).join(' · ')}
                      </div>
                    </div>
                    <Show
                      when={pack.installed}
                      fallback={
                        <button
                          type="button"
                          class="project-ghost-btn"
                          disabled={busy()}
                          onClick={() => void handleToolPackAction(pack, 'install')}
                        >
                          {t('desktop.projects.pluginInstallBtn')}
                        </button>
                      }
                    >
                      <button
                        type="button"
                        class="project-ghost-btn"
                        disabled={busy()}
                        onClick={() => void handleToolPackAction(pack, 'uninstall')}
                      >
                        {t('desktop.projects.pluginUninstallBtn')}
                      </button>
                    </Show>
                  </div>
                  <Show when={!pack.installed && pack.envFields.length > 0}>
                    <div style={{ display: 'flex', 'flex-direction': 'column', gap: '6px', 'margin-top': '6px' }}>
                      <For each={pack.envFields}>
                        {(field) => (
                          <input
                            type={field.secret ? 'password' : 'text'}
                            class="project-inline-input"
                            placeholder={`${field.label}${field.placeholder ? ` (${field.placeholder})` : ''}`}
                            value={toolPackEnvDrafts()[pack.id]?.[field.key] ?? ''}
                            onInput={(e) => setEnvField(pack.id, field.key, e.currentTarget.value)}
                          />
                        )}
                      </For>
                    </div>
                  </Show>
                </div>
              );
            }}
          </For>
        </div>
      </div>

      <div class="project-settings-section">
        <div class="project-settings-section-title">{t('desktop.projects.trustedLanSectionTitle')}</div>
        <Show when={(lanQuery.data()?.endpoints ?? []).length > 0}>
          <div style={{ display: 'flex', 'flex-direction': 'column', gap: '6px', 'margin-bottom': '10px' }}>
            <For each={lanQuery.data()?.endpoints ?? []}>
              {(ep) => (
                <div class="project-plugin-row">
                  <div style={{ flex: 1, 'min-width': 0 }}>
                    <div style={{ 'font-size': '13px', 'font-weight': 500 }}>{ep.label}</div>
                    <div class="project-conv-meta" style={{ 'font-variant-numeric': 'tabular-nums' }}>
                      {ep.scheme}://{ep.host}:{ep.port}
                      {ep.allowedPathPrefixes?.length ? ` (${ep.allowedPathPrefixes.join(', ')})` : ''}
                    </div>
                  </div>
                  <button
                    type="button"
                    class="project-ghost-btn"
                    aria-label={t('desktop.projects.trustedLanDeleteBtn')}
                    onClick={() => void handleDeleteLan(ep.id)}
                  >
                    <Icon name="close" size="xs" />
                  </button>
                </div>
              )}
            </For>
          </div>
        </Show>
        <form
          onSubmit={(e) => void handleAddLan(e)}
          style={{ display: 'flex', 'flex-direction': 'column', gap: '8px' }}
        >
          <div style={{ display: 'flex', gap: '6px' }}>
            <input
              type="text"
              class="project-inline-input"
              style={{ flex: 1 }}
              value={lanLabel()}
              placeholder={t('desktop.projects.trustedLanLabelPlaceholder')}
              onInput={(e) => setLanLabel(e.currentTarget.value)}
            />
            <div style={{ width: '96px' }}>
              <SelectMenu
                value={lanScheme()}
                options={[
                  { value: 'http', label: 'http' },
                  { value: 'https', label: 'https' },
                ]}
                onChange={(v) => setLanScheme(v === 'https' ? 'https' : 'http')}
                ariaLabel="Scheme"
              />
            </div>
          </div>
          <div style={{ display: 'flex', gap: '6px' }}>
            <input
              type="text"
              class="project-inline-input"
              style={{ flex: 2 }}
              value={lanHost()}
              placeholder="192.168.1.50 / octopi.local"
              onInput={(e) => setLanHost(e.currentTarget.value)}
            />
            <input
              type="number"
              class="project-inline-input"
              style={{ width: '88px' }}
              value={lanPort()}
              min={1}
              max={65535}
              placeholder="7125"
              onInput={(e) => setLanPort(e.currentTarget.value)}
            />
          </div>
          <div style={{ display: 'flex', gap: '6px', 'align-items': 'center' }}>
            <input
              type="text"
              class="project-inline-input"
              style={{ flex: 1 }}
              value={lanPathPrefix()}
              placeholder={t('desktop.projects.trustedLanPathPlaceholder')}
              onInput={(e) => setLanPathPrefix(e.currentTarget.value)}
            />
            <button
              type="submit"
              class="project-ghost-btn"
              disabled={savingLan() || !lanLabel().trim() || !lanHost().trim()}
            >
              <Icon name="plus" size="xs" />
              <span>{t('desktop.projects.trustedLanAddBtn')}</span>
            </button>
          </div>
        </form>
      </div>
    </Show>
  );
}
