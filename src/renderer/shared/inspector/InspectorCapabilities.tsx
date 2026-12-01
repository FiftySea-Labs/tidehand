import { createSignal, For, Show } from 'solid-js';
import type { BrowserProfileBinding } from '../../../shared/browser';
import type { ObjectRef } from '../../../shared/host';
import { createHostQuery, invoke, refreshHostViews } from '../../app/host';
import { href } from '../../app/navigation';
import { RemoteLockBox, useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { ErrorNotice, SwitchControl } from '../../ui/live';
import type {
  BrowserSettingsState,
  ChannelItem,
  ComputerUseSettingsState,
  Grant,
  McpServer,
  Skill,
} from '../../features/settings/capability-types';

function encodeBindingValue(binding?: BrowserProfileBinding): string {
  if (!binding || binding.mode === 'default') return 'default';
  if (binding.mode === 'own') return 'own';
  if (binding.mode === 'disabled') return 'disabled';
  return `named:${binding.profileId}`;
}

function decodeBindingValue(raw: string): BrowserProfileBinding {
  if (raw === 'own') return { mode: 'own' };
  if (raw === 'disabled') return { mode: 'disabled' };
  if (raw.startsWith('named:')) {
    return { mode: 'named', profileId: raw.slice('named:'.length) };
  }
  return { mode: 'default' };
}

/**
 * Compact capability binding controls shared by BOT and Flow inspectors.
 * Always surfaces Built-in Browser Profile binding (with one-click window open
 * for signing in) alongside Controlled Shell, connected MCP apps, Computer Use,
 * and local skills.
 */
export function InspectorCapabilities(props: {
  executor: ObjectRef;
  archived?: boolean;
  allowShell?: boolean;
  browserProfile?: BrowserProfileBinding;
  hasWorkspace?: boolean;
  onToggleShell?: (checked: boolean) => void;
}) {
  const { i18nT } = usePreferences();
  const remote = useRemoteContext();
  const localOnly = () => (remote.isRemote() ? undefined : {});
  const servers = createHostQuery<McpServer[]>('tools.list', () => ({}), true);
  const optOuts = createHostQuery<Array<{ executor: ObjectRef; serverId: string }>>(
    'tools.listOptOuts',
    () => ({}),
    true,
  );
  const grants = createHostQuery<Grant[]>('grants.list', localOnly, true);
  const skills = createHostQuery<Skill[]>('skills.list', () => ({}), true);
  const browser = createHostQuery<BrowserSettingsState>('browser.settings', localOnly, true);
  const computer = createHostQuery<ComputerUseSettingsState>('computer.settings', localOnly, true);
  const channels = createHostQuery<ChannelItem[]>('channels.list', localOnly, true);
  const [busyKey, setBusyKey] = createSignal('');
  const [error, setError] = createSignal<unknown>();

  const readyServers = () =>
    (servers.data() ?? []).filter((server) => server.enabled && server.status === 'ready' && server.tools.length > 0);
  const enabledSkills = () => (skills.data() ?? []).filter((skill) => skill.enabled && skill.status === 'ready');
  const boundChannels = () =>
    props.executor.kind === 'bot'
      ? (channels.data() ?? []).filter((item) => item.enabled && item.defaultBotId === props.executor.id)
      : [];

  const browserEnabledGlobally = () => browser.data()?.enabled !== false;
  const namedProfiles = () => (browser.data()?.profiles ?? []).filter((profile) => !profile.isDefault);
  const currentBindingValue = () => encodeBindingValue(props.browserProfile);
  const browserActiveForExecutor = () => browserEnabledGlobally() && currentBindingValue() !== 'disabled';

  function isComputerBound() {
    return (grants.data() ?? []).some(
      (grant) =>
        grant.executor.kind === props.executor.kind &&
        grant.executor.id === props.executor.id &&
        (grant.toolName === 'computer_use:*' || grant.toolName.startsWith('cua_')),
    );
  }

  async function changeBrowserProfile(rawValue: string) {
    setError(undefined);
    setBusyKey('browser');
    try {
      await invoke('browser.setExecutorProfile', {
        executor: props.executor,
        binding: decodeBindingValue(rawValue),
      });
      refreshHostViews();
      browser.refresh();
    } catch (err) {
      setError(err);
    } finally {
      setBusyKey('');
    }
  }

  async function openBrowserWindow() {
    setError(undefined);
    setBusyKey('browser-open');
    try {
      await invoke('browser.openWindow', { executor: props.executor });
      browser.refresh();
    } catch (err) {
      setError(err);
    } finally {
      setBusyKey('');
    }
  }

  async function toggleComputer(checked: boolean) {
    setError(undefined);
    setBusyKey('computer');
    try {
      await invoke(checked ? 'computer.bindExecutor' : 'computer.unbindExecutor', { executor: props.executor });
      refreshHostViews();
    } catch (err) {
      setError(err);
    } finally {
      setBusyKey('');
    }
  }

  function isServerBound(server: McpServer) {
    return !(optOuts.data() ?? []).some(
      (entry) =>
        entry.executor.kind === props.executor.kind &&
        entry.executor.id === props.executor.id &&
        entry.serverId === server.id,
    );
  }

  function isSkillBound(skill: Skill) {
    return skill.bindings.some((ref) => ref.kind === props.executor.kind && ref.id === props.executor.id);
  }

  async function toggleServer(server: McpServer, checked: boolean) {
    setError(undefined);
    setBusyKey(`app:${server.id}`);
    try {
      await invoke(checked ? 'tools.bindServer' : 'tools.unbindServer', {
        serverId: server.id,
        executor: props.executor,
        ...(checked ? { access: 'write' } : {}),
      });
      refreshHostViews();
    } catch (err) {
      setError(err);
    } finally {
      setBusyKey('');
    }
  }

  async function toggleSkill(skill: Skill, checked: boolean) {
    setError(undefined);
    setBusyKey(`skill:${skill.id}`);
    try {
      await invoke(checked ? 'skills.bind' : 'skills.unbind', {
        skillId: skill.id,
        executor: props.executor,
      });
      refreshHostViews();
    } catch (err) {
      setError(err);
    } finally {
      setBusyKey('');
    }
  }

  return (
    <section class="detail-section">
      <div class="inspector-section-head">
        <h3>{i18nT('desktop.execution.appsSkills')}</h3>
        <a class="text-link" href={href('settings/mcp')}>
          {i18nT('desktop.execution.manage')}
        </a>
      </div>
      <ErrorNotice error={error()} />
      <div class="inspector-group">
        <Show when={props.onToggleShell}>
          <RemoteLockBox locked={remote.isRemote() && props.allowShell !== true}>
            <div class="inspector-group-row">
              <span class="inspector-group-label">
                <Icon name="terminal" />
                <span>{i18nT('desktop.execution.controlledShell')}</span>
              </span>
              <SwitchControl
                label={i18nT('desktop.execution.controlledShell')}
                checked={props.allowShell === true}
                disabled={props.archived || props.hasWorkspace === false}
                onChange={(checked) => props.onToggleShell?.(checked)}
              />
            </div>
          </RemoteLockBox>
        </Show>

        {/* Built-in Browser: always visible in BOT and Flow inspectors */}
        <RemoteLockBox>
          <div class="inspector-group-row inspector-browser-row">
            <span class="inspector-group-label">
              <Icon name="globe" />
              <span>{i18nT('desktop.execution.browser')}</span>
            </span>
            <Show
              when={browserEnabledGlobally()}
              fallback={
                <a class="text-link inspector-browser-off-link" href={href('settings/mcp/local')}>
                  {i18nT('desktop.execution.enable')}
                </a>
              }
            >
              <div class="inspector-browser-controls">
                <select
                  class="inspector-browser-select"
                  aria-label={i18nT('desktop.execution.browserProfile')}
                  value={namedProfiles().length >= 0 ? currentBindingValue() : 'default'}
                  disabled={props.archived || busyKey() === 'browser'}
                  onChange={(event) => void changeBrowserProfile(event.currentTarget.value)}
                >
                  <option value="default" selected={currentBindingValue() === 'default'}>
                    {i18nT('desktop.execution.defaultProfile')}
                  </option>
                  <option value="own" selected={currentBindingValue() === 'own'}>
                    {i18nT('desktop.execution.ownProfile')}
                  </option>
                  <For each={namedProfiles()}>
                    {(profile) => (
                      <option value={`named:${profile.id}`} selected={currentBindingValue() === `named:${profile.id}`}>
                        {profile.name}
                      </option>
                    )}
                  </For>
                  <option value="disabled" selected={currentBindingValue() === 'disabled'}>
                    {i18nT('common.state.off')}
                  </option>
                </select>
                <Show when={browserActiveForExecutor()}>
                  <button
                    type="button"
                    class="icon-button inspector-browser-open"
                    title={i18nT('desktop.execution.openBrowserWindow')}
                    aria-label={i18nT('desktop.execution.openBrowserWindow')}
                    disabled={busyKey() === 'browser-open'}
                    onClick={() => void openBrowserWindow()}
                  >
                    <Icon name="eye" />
                  </button>
                </Show>
              </div>
            </Show>
          </div>
        </RemoteLockBox>

        <Show when={computer.data()?.enabled}>
          <div class="inspector-group-row">
            <span class="inspector-group-label">
              <Icon name="monitor" />
              <span>{i18nT('desktop.execution.computerUse')}</span>
            </span>
            <SwitchControl
              label={i18nT('desktop.execution.computerUse')}
              checked={isComputerBound()}
              disabled={props.archived || busyKey() === 'computer'}
              onChange={(checked) => void toggleComputer(checked)}
            />
          </div>
        </Show>

        <For each={readyServers()}>
          {(server) => (
            <div class="inspector-group-row">
              <span class="inspector-group-label">
                <Icon name="plug" />
                <span class="live-wrap">{server.name}</span>
              </span>
              <SwitchControl
                label={server.name}
                checked={isServerBound(server)}
                disabled={props.archived || busyKey() === `app:${server.id}`}
                onChange={(checked) => void toggleServer(server, checked)}
              />
            </div>
          )}
        </For>

        <For each={enabledSkills()}>
          {(skill) => (
            <div class="inspector-group-row">
              <span class="inspector-group-label">
                <Icon name="sparkles" />
                <span class="live-wrap">{skill.name}</span>
              </span>
              <SwitchControl
                label={skill.name}
                checked={isSkillBound(skill)}
                disabled={props.archived || busyKey() === `skill:${skill.id}`}
                onChange={(checked) => void toggleSkill(skill, checked)}
              />
            </div>
          )}
        </For>

        <For each={boundChannels()}>
          {(channel) => (
            <a class="inspector-group-row" href={href('settings/channels')}>
              <span class="inspector-group-label">
                <Icon name="chat" />
                <span class="live-wrap">{channel.name}</span>
              </span>
              <span class="muted">
                {channel.status === 'connected' ? i18nT('domain.status.connected') : i18nT('desktop.bots.channel')}
              </span>
            </a>
          )}
        </For>

        <Show when={!readyServers().length && !enabledSkills().length && !boundChannels().length}>
          <a class="inspector-group-row" href={href('settings/mcp')}>
            <span class="inspector-group-label">
              <Icon name="plug" />
              {i18nT('desktop.execution.connectAnApp')}
            </span>
            <Icon name="next" />
          </a>
        </Show>
      </div>
    </section>
  );
}
