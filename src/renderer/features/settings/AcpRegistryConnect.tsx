import { createMemo, createSignal, For, Show } from 'solid-js';
import { createHostAction, createHostQuery, invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Action, Empty } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { ErrorNotice, Loading } from '../../ui/live';

type AcpRegistryAgentView = {
  id: string;
  name: string;
  version: string;
  description: string;
  repository?: string;
  distributionKind: 'binary' | 'npx' | 'uvx' | 'unsupported';
  canOneClickInstall: boolean;
  prerequisite: 'none' | 'node' | 'uv';
  prerequisiteReady: boolean;
  installHint?: string;
  builtinSupported: boolean;
  installed: boolean;
  installedExecutable?: string;
  connectionId?: string;
};

type AcpRegistryListResult = {
  agents: AcpRegistryAgentView[];
  source: 'live' | 'cache' | 'fallback';
  fetchedAt?: number;
  error?: string;
};

type InstallAcpRegistryResult = {
  connection: { id: string; name: string };
  distributionKind: 'binary' | 'npx' | 'uvx';
  discoveredModelCount: number;
};

function formatVersionLabel(version: string): string {
  return /^\d/u.test(version) ? `v${version}` : version;
}

/**
 * Searchable official ACP Registry directory with one-click binary installation
 * and local npx/uvx agent onboarding, plus a clean jump to custom manual entry.
 */
export function AcpRegistryConnect(props: {
  onClose: () => void;
  onConnected?: (connectionId: string) => void;
  onSwitchCustom: () => void;
}) {
  const { t } = usePreferences();
  const [query, setQuery] = createSignal('');
  const [installingId, setInstallingId] = createSignal<string>();
  const [pendingSetup, setPendingSetup] = createSignal<{ id: string; name: string }>();
  const action = createHostAction();
  const registry = createHostQuery<AcpRegistryListResult>('models.listAcpRegistry');

  const filtered = createMemo(() => {
    const items = registry.data()?.agents ?? [];
    const term = query().trim().toLocaleLowerCase();
    if (!term) return items;
    return items.filter((item) => [item.id, item.name, item.description].join(' ').toLocaleLowerCase().includes(term));
  });

  const sourceLabel = () => {
    const src = registry.data()?.source;
    if (src === 'live') return t('desktop.settingsModels.acpRegistrySourceLive');
    if (src === 'cache') return t('desktop.settingsModels.acpRegistrySourceCache');
    return t('desktop.settingsModels.acpRegistrySourceFallback');
  };

  function refreshRegistry() {
    void action.execute(async () => {
      await invoke('models.listAcpRegistry', { refresh: true });
      await registry.refresh();
    });
  }

  function installAgent(agent: AcpRegistryAgentView) {
    setInstallingId(agent.id);
    setPendingSetup(undefined);
    void action.execute(
      async () => {
        try {
          return await invoke<InstallAcpRegistryResult>('models.installAcpRegistryAgent', { agentId: agent.id });
        } finally {
          setInstallingId(undefined);
        }
      },
      (result) => {
        if (result && result.discoveredModelCount === 0) {
          setPendingSetup({ id: result.connection.id, name: result.connection.name });
          void registry.refresh();
          return;
        }
        if (result?.connection.id) {
          props.onConnected?.(result.connection.id);
        }
        props.onClose();
      },
    );
  }

  function statusPill(agent: AcpRegistryAgentView) {
    if (agent.installed) {
      return { tone: 'passed', label: t('desktop.settingsModels.acpRegistryInstalled') };
    }
    if (agent.distributionKind === 'unsupported') {
      return { tone: 'muted', label: t('desktop.settingsModels.acpRegistryUnsupportedPlatform') };
    }
    if (!agent.prerequisiteReady && agent.prerequisite === 'node') {
      return { tone: 'warn', label: t('desktop.settingsModels.acpRegistryNeedsNode') };
    }
    if (!agent.prerequisiteReady && agent.prerequisite === 'uv') {
      return { tone: 'warn', label: t('desktop.settingsModels.acpRegistryNeedsUv') };
    }
    return { tone: 'muted', label: agent.distributionKind.toUpperCase() };
  }

  return (
    <div class="provider-connect" data-testid="acp-registry-connect">
      <div class="acp-registry-toolbar">
        <label class="search-field compact-search">
          <Icon name="search" />
          <input
            type="search"
            aria-label={t('desktop.settingsModels.acpRegistrySearchPlaceholder')}
            placeholder={t('desktop.settingsModels.acpRegistrySearchPlaceholder')}
            value={query()}
            onInput={(event) => setQuery(event.currentTarget.value)}
          />
        </label>
        <Action icon="refresh" disabled={registry.loading() || action.pending()} onClick={refreshRegistry}>
          {t('common.action.refresh')}
        </Action>
      </div>

      <div class="acp-registry-meta">
        <span class="status-chip">{sourceLabel()}</span>
        <button type="button" class="text-link" onClick={props.onSwitchCustom}>
          {t('desktop.settingsModels.acpRegistryManualLink')}
        </button>
      </div>

      <ErrorNotice error={action.error()} showCode={false} />

      <Show when={pendingSetup()}>
        {(setup) => (
          <div class="guidance-note">
            <p class="muted">{t('desktop.settingsModels.acpRegistryConnectedNoModels', { name: setup().name })}</p>
            <div class="actions">
              <Action
                primary
                onClick={() => {
                  props.onConnected?.(setup().id);
                  props.onClose();
                }}
              >
                {t('desktop.settingsModels.acpRegistryOpenConnection')}
              </Action>
            </div>
          </div>
        )}
      </Show>

      <Show when={!registry.loading()} fallback={<Loading active={true} />}>
        <Show
          when={filtered().length > 0}
          fallback={<Empty icon="search" compact label={t('desktop.base.noMatches')} />}
        >
          <div class="acp-registry-list">
            <For each={filtered()}>
              {(agent) => {
                const pill = statusPill(agent);
                const busy = () => installingId() === agent.id;
                return (
                  <div class="acp-registry-row">
                    <div class="acp-registry-copy">
                      <div class="acp-registry-title-line">
                        <strong>{agent.name}</strong>
                        <span class="muted acp-registry-version">{formatVersionLabel(agent.version)}</span>
                        <span class={`status-chip ${pill.tone}`}>{pill.label}</span>
                        <Show when={agent.builtinSupported}>
                          <span class="status-chip muted">
                            {t('desktop.settingsModels.acpRegistryBuiltInAvailable')}
                          </span>
                        </Show>
                      </div>
                      <Show when={agent.description}>
                        <span class="muted acp-registry-desc">{agent.description}</span>
                      </Show>
                    </div>
                    <div class="acp-registry-action">
                      <Action
                        disabled={!agent.canOneClickInstall || action.pending()}
                        onClick={() => installAgent(agent)}
                      >
                        {busy()
                          ? t('common.state.loading')
                          : agent.distributionKind === 'binary' && !agent.installed
                            ? t('desktop.settingsModels.acpRegistryInstallAndConnect')
                            : t('desktop.settingsModels.acpRegistryConnect')}
                      </Action>
                    </div>
                  </div>
                );
              }}
            </For>
          </div>
        </Show>
      </Show>
    </div>
  );
}
