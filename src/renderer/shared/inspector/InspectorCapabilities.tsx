import { createMemo, createSignal, For, Show } from 'solid-js';
import type { BrowserProfileBinding } from '../../../shared/browser';
import type { ExecutorPermissionPolicy, ObjectRef } from '../../../shared/host';
import { createHostQuery, invoke, refreshHostViews } from '../../app/host';
import { href } from '../../app/navigation';
import { RemoteLockBox, useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Action, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { SelectMenu } from '../../ui/SelectMenu';
import { ErrorNotice, SwitchControl } from '../../ui/live';
import type {
  BrowserSettingsState,
  ChannelItem,
  ComputerUseSettingsState,
  ExecutorSkillsPayload,
  Grant,
  McpServer,
  Skill,
} from '../../features/settings/capability-types';

const FOLD_THRESHOLD = 5;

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

export interface InspectorCapabilitiesProps {
  executor: ObjectRef;
  permissionPolicy?: ExecutorPermissionPolicy;
  archived?: boolean;
  allowShell?: boolean;
  browserProfile?: BrowserProfileBinding;
  hasWorkspace?: boolean;
  onToggleShell?: (checked: boolean) => void;
}

function useCapabilitiesModel(props: InspectorCapabilitiesProps) {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const localOnly = () => (remote.isRemote() ? undefined : {});

  const servers = createHostQuery<McpServer[]>('tools.list', () => ({}), true);
  const mcpOptOuts = createHostQuery<Array<{ executor: ObjectRef; serverId: string }>>(
    'tools.listOptOuts',
    () => ({}),
    true,
  );
  const skills = createHostQuery<Skill[]>('skills.list', () => ({}), true);
  const executorSkills = createHostQuery<ExecutorSkillsPayload>(
    'skills.listForExecutor',
    () => ({ executor: props.executor }),
    true,
  );
  const skillOptOuts = createHostQuery<Array<{ executor: ObjectRef; skillId: string }>>(
    'skills.listOptOuts',
    () => ({}),
    true,
  );
  const grants = createHostQuery<Grant[]>('grants.list', () => ({}), true);
  const browser = createHostQuery<BrowserSettingsState>('browser.settings', localOnly, true);
  const computer = createHostQuery<ComputerUseSettingsState>('computer.settings', localOnly, true);
  const computerOptOuts = createHostQuery<Array<{ executor: ObjectRef }>>('computer.listOptOuts', localOnly, true);
  const channels = createHostQuery<ChannelItem[]>('channels.list', localOnly, true);

  const readyServers = createMemo(() =>
    (servers.data() ?? []).filter((server) => {
      if (!server.enabled || server.status !== 'ready') return false;
      const disabledSet = new Set(server.disabledTools ?? []);
      const enabledTools = (server.tools ?? []).filter(
        (tool) => !tool.disabled && !disabledSet.has(tool.name) && !disabledSet.has(tool.qualifiedName),
      );
      return enabledTools.length > 0;
    }),
  );
  const enabledSkills = createMemo(() =>
    (skills.data() ?? []).filter((skill) => skill.enabled && skill.status === 'ready'),
  );
  const workspaceSkills = createMemo(() => executorSkills.data()?.workspaceSkills ?? []);
  const workspaceTrustedState = (): boolean | undefined => {
    const raw = executorSkills.data()?.workspaceTrusted;
    return typeof raw === 'boolean' ? raw : undefined;
  };
  const workspaceTrusted = () => workspaceTrustedState() === true;
  const workspaceSkillCount = () => executorSkills.data()?.workspaceSkillCount ?? workspaceSkills().length;
  const canShowWorkspaceTrustToggle = () =>
    workspaceSkillCount() > 0 &&
    workspaceTrustedState() !== undefined &&
    (!remote.isRemote() || remote.canManageWorkspaceSkillTrust());
  const systemSkills = createMemo(() => executorSkills.data()?.systemSkills ?? []);
  const boundChannels = createMemo(() =>
    props.executor.kind === 'bot'
      ? (channels.data() ?? []).filter((item) => item.enabled && item.defaultBotId === props.executor.id)
      : [],
  );

  const browserEnabledGlobally = () => browser.data()?.enabled !== false;
  const namedProfiles = () => (browser.data()?.profiles ?? []).filter((profile) => !profile.isDefault);
  const currentBindingValue = () => encodeBindingValue(props.browserProfile);
  const browserActiveForExecutor = () => browserEnabledGlobally() && currentBindingValue() !== 'disabled';

  const isBot = () => props.executor.kind === 'bot';
  const usesOptOutDefaults = () => isBot() || props.permissionPolicy === 'trusted';
  const shellSupported = () => Boolean(props.onToggleShell);
  const shellActive = () =>
    props.hasWorkspace !== false && (isBot() ? props.allowShell !== false : props.allowShell === true);

  function isComputerActive(): boolean {
    if (!computer.data()?.enabled) return false;
    if (usesOptOutDefaults()) {
      return !(computerOptOuts.data() ?? []).some(
        (entry) => entry.executor.kind === props.executor.kind && entry.executor.id === props.executor.id,
      );
    }
    const now = Date.now();
    return (grants.data() ?? []).some(
      (grant) =>
        !grant.revoked &&
        (grant.expiresAt === undefined || grant.expiresAt > now) &&
        !grant.ruleId &&
        !grant.purpose &&
        grant.executor.kind === props.executor.kind &&
        grant.executor.id === props.executor.id &&
        (grant.toolName === 'computer_use:*' || grant.toolName.startsWith('cua_')),
    );
  }

  function isServerActive(server: McpServer): boolean {
    const optedOut = (mcpOptOuts.data() ?? []).some(
      (entry) =>
        entry.executor.kind === props.executor.kind &&
        entry.executor.id === props.executor.id &&
        entry.serverId === server.id,
    );
    if (optedOut) return false;
    if (usesOptOutDefaults()) return true;
    const disabledSet = new Set(server.disabledTools ?? []);
    const tools = (server.tools ?? []).filter(
      (tool) => !tool.disabled && !disabledSet.has(tool.name) && !disabledSet.has(tool.qualifiedName),
    );
    if (tools.length === 0) return false;
    const toolByQualifiedName = new Map(tools.map((tool) => [tool.qualifiedName, tool]));
    const now = Date.now();
    return (grants.data() ?? []).some((grant) => {
      if (grant.revoked) return false;
      if (grant.expiresAt !== undefined && grant.expiresAt <= now) return false;
      if (grant.ruleId || grant.purpose) return false;
      if (grant.executor.kind !== props.executor.kind || grant.executor.id !== props.executor.id) return false;
      const tool = toolByQualifiedName.get(grant.toolName);
      if (!tool) return false;
      if (server.serverIdentity && grant.serverIdentity !== server.serverIdentity) return false;
      if (
        grant.schemaDigest &&
        tool.schemaDigest &&
        grant.schemaDigest !== tool.schemaDigest &&
        !(
          tool.riskEscalated === true &&
          Boolean(tool.reviewedSchemaDigest) &&
          grant.schemaDigest === tool.reviewedSchemaDigest
        )
      ) {
        return false;
      }
      return true;
    });
  }

  function isSkillActive(skill: Skill): boolean {
    if (skill.origin === 'workspace' || skill.origin === 'system') {
      const optedOut = (skillOptOuts.data() ?? []).some(
        (entry) =>
          entry.executor.kind === props.executor.kind &&
          entry.executor.id === props.executor.id &&
          entry.skillId === skill.id,
      );
      if (optedOut) return false;
      return skill.active !== false;
    }
    if (Array.isArray(skill.optOuts)) {
      return !skill.optOuts.some((ref) => ref.kind === props.executor.kind && ref.id === props.executor.id);
    }
    return !(skillOptOuts.data() ?? []).some(
      (entry) =>
        entry.executor.kind === props.executor.kind &&
        entry.executor.id === props.executor.id &&
        entry.skillId === skill.id,
    );
  }

  const summary = createMemo(() => {
    const hasComputer = computer.data()?.enabled === true;
    const hasShellRow = shellSupported() && props.hasWorkspace !== false;
    const hasBrowserRow = browserEnabledGlobally();

    const activeMcpCount = readyServers().filter(isServerActive).length;
    const activeGlobalSkillCount = enabledSkills().filter(isSkillActive).length;
    const activeWorkspaceSkillCount = workspaceSkills().filter(isSkillActive).length;
    const activeSystemSkillCount = systemSkills().filter(isSkillActive).length;
    const activeSkillCount = activeGlobalSkillCount + activeWorkspaceSkillCount + activeSystemSkillCount;
    const totalSkillCount = enabledSkills().length + workspaceSkills().length + systemSkills().length;

    const totalCount =
      (hasShellRow ? 1 : 0) + (hasBrowserRow ? 1 : 0) + (hasComputer ? 1 : 0) + readyServers().length + totalSkillCount;

    const activeCount =
      (hasShellRow && shellActive() ? 1 : 0) +
      (hasBrowserRow && browserActiveForExecutor() ? 1 : 0) +
      (hasComputer && isComputerActive() ? 1 : 0) +
      activeMcpCount +
      activeSkillCount;

    // Count items explicitly turned off relative to executor defaults.
    const optedOutMcpCount = usesOptOutDefaults() ? readyServers().length - activeMcpCount : 0;
    const optedOutSkillCount = totalSkillCount - activeSkillCount;
    let localOnlyOptedOutCount = 0;
    if (hasShellRow && isBot() && !shellActive()) localOnlyOptedOutCount++;
    if (hasBrowserRow && !browserActiveForExecutor()) localOnlyOptedOutCount++;
    if (hasComputer && usesOptOutDefaults() && !isComputerActive()) localOnlyOptedOutCount++;
    const optedOutCount = optedOutMcpCount + optedOutSkillCount + localOnlyOptedOutCount;
    // In remote mode, local-only host capabilities (Shell re-enable, Browser, Computer Use) are
    // locked by security guardrails and cannot be bulk-restored remotely.
    const restorableOptedOutCount =
      optedOutMcpCount + optedOutSkillCount + (remote.isRemote() ? 0 : localOnlyOptedOutCount);

    const parts: string[] = [];
    if (hasShellRow && shellActive()) {
      parts.push(t('desktop.execution.summaryShell'));
    }
    if (hasBrowserRow && browserActiveForExecutor()) {
      const binding = props.browserProfile;
      if (!binding || binding.mode === 'default') {
        parts.push(t('desktop.execution.summaryBrowserDefault'));
      } else if (binding.mode === 'own') {
        parts.push(t('desktop.execution.summaryBrowserOwn'));
      } else if (binding.mode === 'named') {
        const match = namedProfiles().find((p) => p.id === binding.profileId);
        parts.push(t('desktop.execution.summaryBrowserNamed', { name: match?.name ?? binding.profileId }));
      }
    }
    if (hasComputer && isComputerActive()) {
      parts.push(t('desktop.execution.summaryComputer'));
    }
    if (activeMcpCount > 0) {
      parts.push(t('desktop.execution.summaryAppsCount', { count: activeMcpCount }));
    }
    if (activeSkillCount > 0) {
      parts.push(t('desktop.execution.summarySkillsCount', { count: activeSkillCount }));
    }

    const allActive = totalCount > 0 && activeCount === totalCount && optedOutCount === 0;
    const badgeText = allActive
      ? t('desktop.execution.allActiveCount', { count: activeCount })
      : t('desktop.execution.partialActiveCount', { active: activeCount, total: totalCount });

    const subLine = parts.length > 0 ? parts.join(' · ') : t('desktop.execution.allCapabilitiesOff');

    return {
      totalCount,
      activeCount,
      allActive,
      optedOutCount,
      restorableOptedOutCount,
      activeMcpCount,
      activeGlobalSkillCount,
      activeWorkspaceSkillCount,
      activeSystemSkillCount,
      activeSkillCount,
      badgeText,
      subLine,
    };
  });

  return {
    remote,
    browser,
    computer,
    readyServers,
    enabledSkills,
    workspaceSkills,
    workspaceTrusted,
    workspaceSkillCount,
    canShowWorkspaceTrustToggle,
    systemSkills,
    executorSkills,
    boundChannels,
    browserEnabledGlobally,
    namedProfiles,
    currentBindingValue,
    browserActiveForExecutor,
    isBot,
    usesOptOutDefaults,
    shellSupported,
    shellActive,
    isComputerActive,
    isServerActive,
    isSkillActive,
    summary,
  };
}

/**
 * Compact, quiet single-row capability summary for the Overview tab.
 * Replaces the old flat list of inline toggles with a calm status readout that
 * drills into `InspectorCapabilitiesSubpage`.
 */
export function InspectorCapabilitiesSummary(
  props: InspectorCapabilitiesProps & { embedded?: boolean; onOpenDetail: () => void },
) {
  const { t } = usePreferences();
  const model = useCapabilitiesModel(props);

  const row = (
    <button type="button" class="inspector-summary-row" onClick={() => props.onOpenDetail()}>
      <div class="inspector-summary-top">
        <span class="inspector-group-label">
          <Icon name="layers" />
          <span>{t('desktop.execution.appsSkills')}</span>
        </span>
        <span class={['inspector-summary-badge', model.summary().allActive ? 'is-all-active' : 'is-partial'].join(' ')}>
          <span class="inspector-status-dot" aria-hidden="true" />
          <span>{model.summary().badgeText}</span>
          <Icon name="next" />
        </span>
      </div>
      <span class="inspector-summary-sub">{model.summary().subLine}</span>
    </button>
  );

  if (props.embedded) return row;

  return (
    <section class="detail-section inspector-calm-section">
      <div class="inspector-section-head">
        <h3>{t('desktop.execution.capabilitiesSection')}</h3>
      </div>
      <div class="inspector-calm-list">{row}</div>
    </section>
  );
}

/**
 * Full in-inspector drill-down subpage for managing opt-out capabilities
 * (Built-in tools, ready MCP apps, enabled local Skills, and bound channels)
 * without cluttering the Overview tab.
 */
export function InspectorCapabilitiesSubpage(props: InspectorCapabilitiesProps) {
  const { t } = usePreferences();
  const model = useCapabilitiesModel(props);
  const [query, setQuery] = createSignal('');
  const [busyKey, setBusyKey] = createSignal('');
  const [error, setError] = createSignal<unknown>();
  const [confirmEnableShell, setConfirmEnableShell] = createSignal(false);
  const [confirmTrustWorkspace, setConfirmTrustWorkspace] = createSignal(false);
  const [mcpExpanded, setMcpExpanded] = createSignal(false);
  const [skillsExpanded, setSkillsExpanded] = createSignal(false);
  const [systemSkillsExpanded, setSystemSkillsExpanded] = createSignal(false);

  const needle = () => query().trim().toLowerCase();
  const matches = (...parts: Array<string | undefined>) => {
    const q = needle();
    if (!q) return true;
    return parts.some((part) => part?.toLowerCase().includes(q));
  };

  const showSearch = () =>
    (model.shellSupported() ? 1 : 0) +
      1 +
      (model.computer.data()?.enabled ? 1 : 0) +
      model.readyServers().length +
      model.enabledSkills().length +
      model.workspaceSkills().length +
      model.systemSkills().length >
    6;

  const filteredServers = createMemo(() => model.readyServers().filter((s) => matches(s.name)));
  const visibleServers = createMemo(() => {
    const list = filteredServers();
    if (needle() || mcpExpanded() || list.length <= FOLD_THRESHOLD + 1) return list;
    return list.slice(0, FOLD_THRESHOLD);
  });
  const hiddenServerCount = () => filteredServers().length - visibleServers().length;

  const filteredWorkspaceSkills = createMemo(() =>
    model.workspaceSkills().filter((s) => matches(s.name, s.description, s.sourceLabel)),
  );
  const filteredSkills = createMemo(() => model.enabledSkills().filter((s) => matches(s.name, s.description)));
  const visibleSkills = createMemo(() => {
    const list = filteredSkills();
    if (needle() || skillsExpanded() || list.length <= FOLD_THRESHOLD + 1) return list;
    return list.slice(0, FOLD_THRESHOLD);
  });
  const hiddenSkillCount = () => filteredSkills().length - visibleSkills().length;

  const filteredSystemSkills = createMemo(() =>
    model.systemSkills().filter((s) => matches(s.name, s.description, s.capabilityId)),
  );
  const visibleSystemSkills = createMemo(() => {
    const list = filteredSystemSkills();
    if (needle() || systemSkillsExpanded() || list.length <= FOLD_THRESHOLD + 1) return list;
    return list.slice(0, FOLD_THRESHOLD);
  });
  const hiddenSystemSkillCount = () => filteredSystemSkills().length - visibleSystemSkills().length;

  async function changeBrowserProfile(rawValue: string) {
    setError(undefined);
    setBusyKey('browser');
    try {
      await invoke('browser.setExecutorProfile', {
        executor: props.executor,
        binding: decodeBindingValue(rawValue),
      });
      refreshHostViews();
      model.browser.refresh();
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
      model.browser.refresh();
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

  async function toggleServer(server: McpServer, checked: boolean) {
    setError(undefined);
    setBusyKey(`app:${server.id}`);
    try {
      await invoke(checked ? 'tools.bindServer' : 'tools.unbindServer', {
        serverId: server.id,
        executor: props.executor,
        confirmedHighRisk: true,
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
        confirmedHighRisk: true,
      });
      refreshHostViews();
      model.executorSkills.refresh();
    } catch (err) {
      setError(err);
    } finally {
      setBusyKey('');
    }
  }

  function handleToggleWorkspaceTrust(trusted: boolean) {
    if (trusted && model.remote.isRemote()) {
      setConfirmTrustWorkspace(true);
      return;
    }
    void toggleWorkspaceTrust(trusted);
  }

  async function toggleWorkspaceTrust(trusted: boolean) {
    setError(undefined);
    setBusyKey('workspace-trust');
    try {
      await invoke('skills.trustWorkspace', {
        executor: props.executor,
        trusted,
        confirmedHighRisk: true,
      });
      refreshHostViews();
      model.executorSkills.refresh();
    } catch (err) {
      setError(err);
    } finally {
      setBusyKey('');
    }
  }

  async function restoreAllDefaults() {
    setError(undefined);
    setBusyKey('reset');
    try {
      const tasks: Promise<unknown>[] = [
        invoke('tools.clearOptOuts', { executor: props.executor }),
        invoke('skills.clearOptOuts', { executor: props.executor }),
      ];
      if (!model.remote.isRemote()) {
        if (model.currentBindingValue() === 'disabled') {
          tasks.push(
            invoke('browser.setExecutorProfile', {
              executor: props.executor,
              binding: { mode: 'default' },
            }),
          );
        }
        if (model.usesOptOutDefaults() && model.computer.data()?.enabled && !model.isComputerActive()) {
          tasks.push(invoke('computer.bindExecutor', { executor: props.executor }));
        }
      }
      await Promise.all(tasks);
      if (!model.remote.isRemote() && model.isBot() && props.hasWorkspace !== false && props.allowShell === false) {
        props.onToggleShell?.(true);
      }
      refreshHostViews();
    } catch (err) {
      setError(err);
    } finally {
      setBusyKey('');
    }
  }

  const showBuiltinSection = () =>
    matches(t('desktop.execution.controlledShell'), t('desktop.execution.browser'), t('desktop.execution.computerUse'));

  return (
    <div class="inspector-subpage">
      <ErrorNotice error={error()} />

      <div class="inspector-subpage-banner">
        <Show
          when={model.summary().optedOutCount > 0}
          fallback={<span>{t('desktop.execution.optOutHintDefault')}</span>}
        >
          <span>{t('desktop.execution.optOutBannerCount', { count: model.summary().optedOutCount })}</span>
          <Show when={!props.archived && model.summary().restorableOptedOutCount > 0}>
            <button
              type="button"
              class="inspector-subpage-reset"
              disabled={busyKey() === 'reset'}
              onClick={() => void restoreAllDefaults()}
            >
              {t('desktop.execution.restoreDefaults')}
            </button>
          </Show>
        </Show>
      </div>

      <Show when={showSearch()}>
        <label class="inspector-subpage-search">
          <Icon name="search" />
          <input
            type="search"
            value={query()}
            placeholder={t('desktop.execution.filterCapabilities')}
            onInput={(e) => setQuery(e.currentTarget.value)}
          />
        </label>
      </Show>

      <Show when={showBuiltinSection()}>
        <section class="inspector-subpage-group" data-inspector-target="capabilities">
          <div class="inspector-subpage-group-head">
            <h4>{t('desktop.execution.builtinCapabilities')}</h4>
          </div>
          <div class="inspector-calm-list">
            <Show when={props.onToggleShell && matches(t('desktop.execution.controlledShell'))}>
              <RemoteLockBox
                locked={model.remote.isRemote() && !model.shellActive() && !model.remote.canElevatePrivilege()}
                reason={
                  model.remote.canManage()
                    ? t('desktop.execution.upgradeHostToElevatePrivilege')
                    : t('desktop.execution.elevatingPermissionPolicyCanOnly')
                }
              >
                <div
                  class={['inspector-subpage-row', { 'is-off': !model.shellActive() }]}
                  data-inspector-target="shell"
                >
                  <span class="inspector-subpage-row-info">
                    <Icon name="terminal" />
                    <span class="inspector-subpage-row-copy">
                      <strong>{t('desktop.execution.controlledShell')}</strong>
                      <small>
                        {props.hasWorkspace === false
                          ? t('desktop.execution.shellDescNeedsWorkspace')
                          : model.shellActive()
                            ? t('desktop.execution.shellDescActive')
                            : t('desktop.execution.turnedOffHere')}
                      </small>
                    </span>
                  </span>
                  <SwitchControl
                    label={t('desktop.execution.controlledShell')}
                    checked={model.shellActive()}
                    disabled={props.archived || props.hasWorkspace === false}
                    onChange={(checked) => {
                      if (checked && model.remote.isRemote() && !model.shellActive()) {
                        if (!model.remote.canElevatePrivilege()) {
                          model.remote.notifyPrivilegeElevationUnavailable();
                          return;
                        }
                        setConfirmEnableShell(true);
                        return;
                      }
                      props.onToggleShell?.(checked);
                    }}
                  />
                </div>
              </RemoteLockBox>
            </Show>

            <Show when={matches(t('desktop.execution.browser'))}>
              <RemoteLockBox>
                <div class={['inspector-subpage-row', { 'is-off': !model.browserActiveForExecutor() }]}>
                  <span class="inspector-subpage-row-info">
                    <Icon name="globe" />
                    <span class="inspector-subpage-row-copy">
                      <strong>{t('desktop.execution.browser')}</strong>
                      <small>
                        {model.browserActiveForExecutor()
                          ? t('desktop.execution.browserDescActive')
                          : t('desktop.execution.browserDescOff')}
                      </small>
                    </span>
                  </span>
                  <Show
                    when={model.browserEnabledGlobally()}
                    fallback={
                      <a class="text-link inspector-browser-off-link" href={href('settings/mcp/local')}>
                        {t('desktop.execution.enable')}
                      </a>
                    }
                  >
                    <div class="inspector-browser-controls">
                      <SelectMenu
                        variant="compact"
                        align="end"
                        class="inspector-browser-select"
                        ariaLabel={t('desktop.execution.browserProfile')}
                        value={model.namedProfiles().length >= 0 ? model.currentBindingValue() : 'default'}
                        disabled={props.archived || busyKey() === 'browser'}
                        options={[
                          { value: 'default', label: t('desktop.execution.defaultProfile') },
                          { value: 'own', label: t('desktop.execution.ownProfile') },
                          ...model.namedProfiles().map((profile) => ({
                            value: `named:${profile.id}`,
                            label: profile.name,
                          })),
                          { value: 'disabled', label: t('common.state.off') },
                        ]}
                        onChange={(next) => void changeBrowserProfile(next)}
                      />
                      <Show when={model.browserActiveForExecutor()}>
                        <button
                          type="button"
                          class="icon-button inspector-browser-open"
                          title={t('desktop.execution.openBrowserWindow')}
                          aria-label={t('desktop.execution.openBrowserWindow')}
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
            </Show>

            <Show when={model.computer.data()?.enabled && matches(t('desktop.execution.computerUse'))}>
              <div class={['inspector-subpage-row', { 'is-off': !model.isComputerActive() }]}>
                <span class="inspector-subpage-row-info">
                  <Icon name="monitor" />
                  <span class="inspector-subpage-row-copy">
                    <strong>{t('desktop.execution.computerUse')}</strong>
                    <small>
                      {model.isComputerActive()
                        ? t('desktop.execution.computerDescActive')
                        : t('desktop.execution.turnedOffHere')}
                    </small>
                  </span>
                </span>
                <SwitchControl
                  label={t('desktop.execution.computerUse')}
                  checked={model.isComputerActive()}
                  disabled={props.archived || busyKey() === 'computer'}
                  onChange={(checked) => void toggleComputer(checked)}
                />
              </div>
            </Show>
          </div>
        </section>
      </Show>

      <Show when={filteredServers().length > 0}>
        <section class="inspector-subpage-group">
          <div class="inspector-subpage-group-head">
            <h4>{t('desktop.execution.mcpApps')}</h4>
            <span>
              {model.summary().activeMcpCount}/{model.readyServers().length}
            </span>
          </div>
          <div class="inspector-calm-list">
            <For each={visibleServers()}>
              {(server) => {
                const active = () => model.isServerActive(server);
                return (
                  <div class={['inspector-subpage-row', { 'is-off': !active() }]}>
                    <span class="inspector-subpage-row-info">
                      <Icon name="plug" />
                      <span class="inspector-subpage-row-copy">
                        <strong class="live-wrap">{server.name}</strong>
                        <small>
                          {active()
                            ? t('desktop.execution.mcpToolsCount', { count: server.tools.length })
                            : t('desktop.execution.turnedOffHere')}
                        </small>
                      </span>
                    </span>
                    <SwitchControl
                      label={server.name}
                      checked={active()}
                      disabled={props.archived || busyKey() === `app:${server.id}`}
                      onChange={(checked) => void toggleServer(server, checked)}
                    />
                  </div>
                );
              }}
            </For>
            <Show when={hiddenServerCount() > 0}>
              <button type="button" class="inspector-fold-btn" onClick={() => setMcpExpanded(true)}>
                {t('desktop.execution.showRemainingItems', { count: hiddenServerCount() })}
              </button>
            </Show>
          </div>
        </section>
      </Show>

      <Show when={filteredWorkspaceSkills().length > 0 || (!needle() && model.workspaceSkillCount() > 0)}>
        <section class="inspector-subpage-group">
          <div class="inspector-subpage-group-head">
            <h4>{t('desktop.execution.workspaceSkills')}</h4>
            <span>
              {model.summary().activeWorkspaceSkillCount}/{model.workspaceSkills().length}
            </span>
          </div>
          <div class="inspector-calm-list">
            <Show when={model.canShowWorkspaceTrustToggle()}>
              <div
                class={['inspector-subpage-row', { 'is-off': !model.workspaceTrusted() }]}
                data-testid="workspace-skills-trust-row"
              >
                <span class="inspector-subpage-row-info">
                  <Icon name="shield" />
                  <span class="inspector-subpage-row-copy">
                    <strong>{t('desktop.execution.trustWorkspaceSkillsTitle')}</strong>
                    <small>
                      {model.workspaceTrusted()
                        ? t('desktop.execution.trustWorkspaceSkillsTrusted')
                        : t('desktop.execution.trustWorkspaceSkillsUntrusted')}
                    </small>
                  </span>
                </span>
                <SwitchControl
                  label={t('desktop.execution.trustWorkspaceSkillsTitle')}
                  checked={model.workspaceTrusted()}
                  disabled={
                    props.archived ||
                    busyKey() === 'workspace-trust' ||
                    (model.remote.isRemote() &&
                      (!model.remote.canManageWorkspaceSkillTrust() ||
                        (!model.workspaceTrusted() && !model.remote.canEnableWorkspaceSkillTrust())))
                  }
                  onChange={(checked) => handleToggleWorkspaceTrust(checked)}
                />
              </div>
            </Show>
            <For each={filteredWorkspaceSkills()}>
              {(skill) => {
                const active = () => model.isSkillActive(skill);
                return (
                  <div class={['inspector-subpage-row', { 'is-off': !active() }]}>
                    <span class="inspector-subpage-row-info">
                      <Icon name="folder" />
                      <span class="inspector-subpage-row-copy">
                        <strong class="live-wrap">{skill.name}</strong>
                        <small>
                          {active()
                            ? [skill.sourceLabel, skill.description].filter(Boolean).join(' · ')
                            : t('desktop.execution.turnedOffHere')}
                        </small>
                      </span>
                    </span>
                    <SwitchControl
                      label={skill.name}
                      checked={active()}
                      disabled={props.archived || busyKey() === `skill:${skill.id}`}
                      onChange={(checked) => void toggleSkill(skill, checked)}
                    />
                  </div>
                );
              }}
            </For>
          </div>
        </section>
      </Show>

      <Show when={filteredSkills().length > 0}>
        <section class="inspector-subpage-group">
          <div class="inspector-subpage-group-head">
            <h4>{t('desktop.execution.localSkills')}</h4>
            <span>
              {model.summary().activeGlobalSkillCount}/{model.enabledSkills().length}
            </span>
          </div>
          <div class="inspector-calm-list">
            <For each={visibleSkills()}>
              {(skill) => {
                const active = () => model.isSkillActive(skill);
                return (
                  <div class={['inspector-subpage-row', { 'is-off': !active() }]}>
                    <span class="inspector-subpage-row-info">
                      <Icon name="sparkles" />
                      <span class="inspector-subpage-row-copy">
                        <strong class="live-wrap">{skill.name}</strong>
                        <Show when={skill.description || !active()}>
                          <small>{active() ? skill.description : t('desktop.execution.turnedOffHere')}</small>
                        </Show>
                      </span>
                    </span>
                    <SwitchControl
                      label={skill.name}
                      checked={active()}
                      disabled={props.archived || busyKey() === `skill:${skill.id}`}
                      onChange={(checked) => void toggleSkill(skill, checked)}
                    />
                  </div>
                );
              }}
            </For>
            <Show when={hiddenSkillCount() > 0}>
              <button type="button" class="inspector-fold-btn" onClick={() => setSkillsExpanded(true)}>
                {t('desktop.execution.showRemainingItems', { count: hiddenSkillCount() })}
              </button>
            </Show>
          </div>
        </section>
      </Show>

      <Show when={filteredSystemSkills().length > 0}>
        <section class="inspector-subpage-group" data-testid="inspector-system-skills">
          <div class="inspector-subpage-group-head">
            <h4>{t('desktop.execution.systemSkills')}</h4>
            <span>
              {model.summary().activeSystemSkillCount}/{model.systemSkills().length}
            </span>
          </div>
          <div class="inspector-calm-list">
            <For each={visibleSystemSkills()}>
              {(skill) => {
                const active = () => model.isSkillActive(skill);
                return (
                  <div class={['inspector-subpage-row', { 'is-off': !active() }]}>
                    <span class="inspector-subpage-row-info">
                      <Icon name="sparkles" />
                      <span class="inspector-subpage-row-copy">
                        <strong class="live-wrap">{skill.name}</strong>
                        <Show when={skill.description || !active()}>
                          <small>{active() ? skill.description : t('desktop.execution.turnedOffHere')}</small>
                        </Show>
                      </span>
                    </span>
                    <SwitchControl
                      label={skill.name}
                      checked={active()}
                      disabled={props.archived || busyKey() === `skill:${skill.id}`}
                      onChange={(checked) => void toggleSkill(skill, checked)}
                    />
                  </div>
                );
              }}
            </For>
            <Show when={hiddenSystemSkillCount() > 0}>
              <button type="button" class="inspector-fold-btn" onClick={() => setSystemSkillsExpanded(true)}>
                {t('desktop.execution.showRemainingItems', { count: hiddenSystemSkillCount() })}
              </button>
            </Show>
          </div>
        </section>
      </Show>

      <Show when={model.boundChannels().length > 0 && !needle()}>
        <section class="inspector-subpage-group">
          <div class="inspector-subpage-group-head">
            <h4>{t('desktop.execution.boundChannels')}</h4>
          </div>
          <div class="inspector-calm-list">
            <For each={model.boundChannels()}>
              {(channel) => (
                <a class="inspector-group-row" href={href('settings/channels')}>
                  <span class="inspector-group-label">
                    <Icon name="chat" />
                    <span class="live-wrap">{channel.name}</span>
                  </span>
                  <span class="muted">
                    {channel.status === 'connected' ? t('domain.status.connected') : t('desktop.bots.channel')}
                  </span>
                </a>
              )}
            </For>
          </div>
        </section>
      </Show>

      <Show
        when={
          !model.readyServers().length &&
          !model.enabledSkills().length &&
          !model.workspaceSkills().length &&
          !model.boundChannels().length
        }
      >
        <section class="inspector-subpage-group">
          <a class="inspector-group-row" href={href('settings/mcp')}>
            <span class="inspector-group-label">
              <Icon name="plug" />
              <span>{t('desktop.execution.connectAnApp')}</span>
            </span>
            <Icon name="next" />
          </a>
        </section>
      </Show>

      <Show when={confirmTrustWorkspace()}>
        <Modal
          title={t('desktop.execution.trustWorkspaceSkillsConfirmTitle')}
          onClose={() => setConfirmTrustWorkspace(false)}
        >
          <div class="live-stack">
            <p>{t('desktop.execution.trustWorkspaceSkillsConfirmBody')}</p>
            <div class="dialog-footer-actions">
              <Action onClick={() => setConfirmTrustWorkspace(false)}>{t('desktop.base.cancel')}</Action>
              <Action
                primary
                onClick={() => {
                  setConfirmTrustWorkspace(false);
                  void toggleWorkspaceTrust(true);
                }}
              >
                {t('desktop.execution.enable')}
              </Action>
            </div>
          </div>
        </Modal>
      </Show>

      <Show when={confirmEnableShell()}>
        <Modal title={t('desktop.execution.enableShellConfirmTitle')} onClose={() => setConfirmEnableShell(false)}>
          <div class="live-stack">
            <p>{t('desktop.execution.enableShellConfirmBody')}</p>
            <div class="dialog-footer-actions">
              <Action onClick={() => setConfirmEnableShell(false)}>{t('desktop.base.cancel')}</Action>
              <Action
                primary
                onClick={() => {
                  setConfirmEnableShell(false);
                  props.onToggleShell?.(true);
                }}
              >
                {t('desktop.execution.enable')}
              </Action>
            </div>
          </div>
        </Modal>
      </Show>
    </div>
  );
}

/**
 * Backward-compatible wrapper alias for callers that still import `InspectorCapabilities`.
 */
export function InspectorCapabilities(props: InspectorCapabilitiesProps & { onOpenDetail?: () => void }) {
  return (
    <Show when={props.onOpenDetail} fallback={<InspectorCapabilitiesSubpage {...props} />}>
      {(open) => <InspectorCapabilitiesSummary {...props} onOpenDetail={open()} />}
    </Show>
  );
}
