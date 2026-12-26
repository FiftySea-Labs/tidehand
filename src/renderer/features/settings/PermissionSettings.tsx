import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
import type { ApprovalRuleRecord, RunRequest } from '../../../shared/host';
import { createHostAction, createHostQuery, invoke } from '../../app/host';
import { href } from '../../app/navigation';
import { RemoteLockBox, useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { LocalPathField } from '../../ui/LocalPathField';
import { Action, Empty, Field, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { CommandButton, ErrorNotice, LiveForm, Loading, SelectField, SwitchField, timestamp } from '../../ui/live';
import type { ScheduleListResult } from '../operations/live-types';
import { CapabilityTarget, createExecutorDirectory, parseRef, refValue } from './CapabilityTarget';
import { HostQuietHoursSection, type DesktopSettingsData } from './DesktopPreferences';
import { SystemPermissionsPanel } from './SystemPermissionsPanel';
import { TrustedLanEndpointsSection } from './TrustedLanEndpointsSection';
import type { Grant, McpServer } from './capability-types';
import type { ModelDirectory } from './model-types';
import { useActiveSettingsTarget } from './search/anchor';

interface VaultPublicEntry {
  id: string;
  version: number;
  name: string;
  scope: 'global' | 'mcp' | 'webhook' | 'ssh' | 'custom';
  description?: string;
  allowedHosts?: string[];
  allowedBotIds?: string[];
  maskedHint: string;
  createdAt: number;
  updatedAt: number;
}

interface SshHostsSnapshot {
  enabled: boolean;
  managedCount: number;
  sshConfigCount: number;
  hosts: Array<{ alias: string; host: string; port: number; username: string; source: 'tidehand' | 'ssh_config' }>;
}

export interface ResolvedGrantDisplay {
  title: string;
  category: string;
  subtitle?: string;
  rawId?: string;
}

const MCP_HASH_TOOL_RE = /^mcp_([0-9a-f]{16,})$/i;

export function buildMcpToolLookup(
  servers: readonly McpServer[],
): Map<string, { serverName: string; toolName: string }> {
  const map = new Map<string, { serverName: string; toolName: string }>();
  for (const server of servers) {
    for (const tool of server.tools ?? []) {
      if (tool.qualifiedName) {
        map.set(tool.qualifiedName, { serverName: server.name, toolName: tool.name });
      }
    }
  }
  return map;
}

export function resolveGrantDisplay(
  grant: Pick<Grant, 'toolName' | 'resourcePath'>,
  mcpLookup: ReadonlyMap<string, { serverName: string; toolName: string }>,
  labels: { localFolder: string; readFolder: string; removedMcpTool: string },
): ResolvedGrantDisplay {
  if (grant.resourcePath) {
    const trimmed = grant.resourcePath.replace(/\/+$/, '');
    const segments = trimmed.split('/').filter(Boolean);
    const leaf = segments.at(-1) || grant.resourcePath;
    return {
      title: leaf,
      category: labels.localFolder,
      subtitle: grant.resourcePath,
    };
  }
  const mcpInfo = mcpLookup.get(grant.toolName);
  if (mcpInfo) {
    return {
      title: `${mcpInfo.serverName} · ${mcpInfo.toolName}`,
      category: mcpInfo.serverName,
    };
  }
  if (grant.toolName === 'read_file') {
    return {
      title: labels.readFolder,
      category: labels.localFolder,
    };
  }
  const hashMatch = grant.toolName.match(MCP_HASH_TOOL_RE);
  if (hashMatch) {
    const suffix = hashMatch[1]!.slice(-6);
    return {
      title: `${labels.removedMcpTool} (…${suffix})`,
      category: labels.removedMcpTool,
      rawId: grant.toolName,
    };
  }
  return {
    title: grant.toolName,
    category: grant.toolName,
  };
}

export function PermissionSettings(props: { initialTab?: 'system' | 'grants' }) {
  const { t, language } = usePreferences();
  const remote = useRemoteContext();
  const activeSettingsTarget = useActiveSettingsTarget();
  const [activeTab, setActiveTab] = createSignal<'system' | 'grants'>(
    remote.isRemote() ? 'grants' : (props.initialTab ?? 'system'),
  );
  const [sysRefreshTick, setSysRefreshTick] = createSignal(0);
  const [sysLoading, setSysLoading] = createSignal(false);
  createEffect(
    () => ({
      initialTab: props.initialTab,
      isRemote: remote.isRemote(),
      target: activeSettingsTarget(),
    }),
    ({ initialTab, isRemote, target }) => {
      if (isRemote) {
        setActiveTab('grants');
        return;
      }
      if (target?.target.placeId === 'permissions') {
        if (target.target.subTab === 'grants' || target.target.subTab === 'system') {
          setActiveTab(target.target.subTab);
          return;
        }
        if (target.target.anchorId && target.target.anchorId !== 'permissions.systemPermissions') {
          setActiveTab('grants');
          return;
        }
      }
      if (initialTab) {
        setActiveTab(initialTab);
        return;
      }
      const hash = typeof window !== 'undefined' ? window.location.hash : '';
      if (
        hash.includes('target=permissions.authorizedFolders') ||
        hash.includes('target=permissions.savedApprovalRules') ||
        hash.includes('target=permissions.encryptedVault') ||
        hash.includes('target=permissions.remoteChatContent') ||
        hash.includes('target=permissions.sshTools') ||
        hash.includes('target=permissions.aiAutoReview') ||
        hash.includes('target=permissions.trustedLan')
      ) {
        setActiveTab('grants');
      }
    },
  );
  const localOnly = () => (remote.isRemote() ? undefined : {});
  const desktopSettings = createHostQuery<DesktopSettingsData>('settings.get', localOnly, true);
  const privacyAction = createHostAction();
  const grants = createHostQuery<Grant[]>('grants.list', () => ({}));
  const servers = createHostQuery<McpServer[]>('tools.list', () => ({}), true);
  const approvalRules = createHostQuery<ApprovalRuleRecord[]>('approvalRules.list', localOnly, true);
  const vault = createHostQuery<VaultPublicEntry[]>('vault.list', localOnly, true);
  const sshHosts = createHostQuery<SshHostsSnapshot>('ssh.listHosts', localOnly, true);
  const modelDirectory = createHostQuery<ModelDirectory>('models.list', localOnly, true);
  const targets = createExecutorDirectory();
  const [editor, setEditor] = createSignal<Grant | 'new'>();
  const [vaultEditor, setVaultEditor] = createSignal<VaultPublicEntry | 'new'>();
  const [grantSearch, setGrantSearch] = createSignal('');
  const [expandedGroups, setExpandedGroups] = createSignal<ReadonlySet<string>>(new Set());
  const [manualToggleUsed, setManualToggleUsed] = createSignal(false);

  const mcpLookup = createMemo(() => buildMcpToolLookup(servers.data() ?? []));

  const grantDisplayLabels = () => ({
    localFolder: t('desktop.settingsGeneral.localFolderCategory'),
    readFolder: t('desktop.settingsGeneral.readALocalFolder'),
    removedMcpTool: t('desktop.settingsGeneral.removedMcpTool'),
  });

  const groupedGrants = createMemo(() => {
    const all = grants.data() ?? [];
    const term = grantSearch().trim().toLowerCase();
    const lookup = mcpLookup();
    const labels = grantDisplayLabels();
    const groups = new Map<
      string,
      {
        key: string;
        executorLabel: string;
        items: Array<{ grant: Grant; display: ResolvedGrantDisplay }>;
        categoryCounts: Map<string, number>;
      }
    >();
    for (const grant of all) {
      const display = resolveGrantDisplay(grant, lookup, labels);
      const executorLabel = targets.label(grant.executor);
      if (term) {
        const hay =
          `${display.title} ${display.subtitle ?? ''} ${display.category} ${executorLabel} ${grant.toolName}`.toLowerCase();
        if (!hay.includes(term)) continue;
      }
      const key = `${grant.executor.kind}:${grant.executor.id}`;
      let group = groups.get(key);
      if (!group) {
        group = { key, executorLabel, items: [], categoryCounts: new Map() };
        groups.set(key, group);
      }
      group.items.push({ grant, display });
      group.categoryCounts.set(display.category, (group.categoryCounts.get(display.category) ?? 0) + 1);
    }
    return [...groups.values()].sort(
      (a, b) => b.items.length - a.items.length || a.executorLabel.localeCompare(b.executorLabel),
    );
  });

  const totalGrantCount = () => (grants.data() ?? []).length;
  const isSearchingGrants = () => grantSearch().trim().length > 0;

  function isGroupExpanded(key: string): boolean {
    if (isSearchingGrants()) return true;
    if (!manualToggleUsed() && totalGrantCount() <= 4) return true;
    return expandedGroups().has(key);
  }

  function toggleGroup(key: string) {
    if (isSearchingGrants()) return;
    const currentlyExpanded = isGroupExpanded(key);
    const seed =
      !manualToggleUsed() && totalGrantCount() <= 4
        ? new Set<string>(groupedGrants().map((g) => g.key))
        : new Set<string>(expandedGroups());
    if (currentlyExpanded) seed.delete(key);
    else seed.add(key);
    setManualToggleUsed(true);
    setExpandedGroups(seed);
  }

  function toggleAllGroups(expand: boolean) {
    if (isSearchingGrants()) return;
    setManualToggleUsed(true);
    setExpandedGroups(expand ? new Set<string>(groupedGrants().map((g) => g.key)) : new Set<string>());
  }

  function formatCategorySummary(counts: Map<string, number>): string {
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([cat, count]) => `${cat} ${count}`)
      .join(' · ');
  }

  function toggleSshTools(enabled: boolean) {
    const current = desktopSettings.data();
    if (!current) return;
    void privacyAction.execute(
      () =>
        invoke('settings.updateBehavior', {
          expectedVersion: current.version,
          behavior: {
            keepRunningInBackground: current.behavior?.keepRunningInBackground ?? true,
            preventSleepDuringRuns: current.behavior?.preventSleepDuringRuns ?? true,
            remoteChatContentEnabled: current.behavior?.remoteChatContentEnabled ?? false,
            sshEnabled: enabled,
          },
        }),
      () => {
        desktopSettings.refresh();
        sshHosts.refresh();
      },
    );
  }

  function toggleAiAutoReview(enabled: boolean) {
    const current = desktopSettings.data();
    if (!current) return;
    void privacyAction.execute(
      () =>
        invoke('settings.updateBehavior', {
          expectedVersion: current.version,
          behavior: {
            aiAutoReviewEnabled: enabled,
          },
        }),
      () => {
        desktopSettings.refresh();
      },
    );
  }

  const configuredAuxiliaryCount = () => (modelDirectory.data()?.roleDefaults?.auxiliary ?? []).filter(Boolean).length;

  const aiAutoReviewDescription = () => {
    const base = t('desktop.settingsGeneral.aiAutoReviewDesc');
    const count = configuredAuxiliaryCount();
    if (modelDirectory.loading()) return base;
    const detail =
      count > 0
        ? t('desktop.settingsGeneral.aiAutoReviewAuxReady', { count })
        : t('desktop.settingsGeneral.aiAutoReviewAuxMissing');
    return `${base} ${detail}`;
  };

  const sshToolsDescription = () => {
    const base = t('desktop.settingsGeneral.sshToolsDesc');
    const summary = sshHosts.data();
    if (!summary) return base;
    const detail =
      summary.hosts.length > 0
        ? t('desktop.settingsGeneral.sshHostsSummary', {
            configCount: summary.sshConfigCount,
            managedCount: summary.managedCount,
          })
        : t('desktop.settingsGeneral.sshHostsSummaryEmpty');
    return `${base} ${detail}`;
  };

  return (
    <>
      <header class="model-settings-header" data-setting-target="permissions.authorizedFolders">
        <div class="model-settings-top">
          <h2>{t('desktop.base.permissions')}</h2>
          <nav class="model-settings-tabs" aria-label={t('desktop.base.permissions')}>
            <Show when={!remote.isRemote()}>
              <a
                href={href('settings/permissions/system')}
                aria-current={activeTab() === 'system' ? 'page' : undefined}
                onClick={() => setActiveTab('system')}
              >
                {t('desktop.settingsGeneral.sysPerm.tabSystem')}
              </a>
            </Show>
            <a
              href={href('settings/permissions/grants')}
              aria-current={activeTab() === 'grants' ? 'page' : undefined}
              onClick={() => setActiveTab('grants')}
            >
              {t('desktop.settingsGeneral.sysPerm.tabGrants')}
            </a>
          </nav>
        </div>
        <Show
          when={activeTab() === 'grants' || remote.isRemote()}
          fallback={
            <div class="actions model-settings-actions">
              <Action icon="refresh" disabled={sysLoading()} onClick={() => setSysRefreshTick((cur) => cur + 1)}>
                {t('desktop.settingsGeneral.sysPerm.action.refresh')}
              </Action>
            </div>
          }
        >
          <div class="actions model-settings-actions">
            <RemoteLockBox inline>
              <Action icon="plus" onClick={() => setEditor('new')}>
                {t('desktop.settingsGeneral.addPermission')}
              </Action>
            </RemoteLockBox>
          </div>
        </Show>
      </header>

      <Show when={activeTab() === 'system' && !remote.isRemote()}>
        <SystemPermissionsPanel refreshTrigger={sysRefreshTick()} onLoadingChange={setSysLoading} />
      </Show>

      <Show when={activeTab() === 'grants' || remote.isRemote()}>
        <Show when={!remote.isRemote() ? desktopSettings.data() : undefined}>
          {(current) => (
            <div class="settings-rows">
              <h3>{t('desktop.settingsGeneral.privacyAndContent')}</h3>
              <ErrorNotice error={privacyAction.error()} />
              <div class="setting-row" data-setting-target="permissions.sshTools">
                <SwitchField
                  label={t('desktop.settingsGeneral.sshToolsLabel')}
                  description={sshToolsDescription()}
                  checked={current().behavior?.sshEnabled !== false}
                  disabled={privacyAction.pending()}
                  onChange={(checked) => toggleSshTools(checked)}
                />
              </div>
              <div class="setting-row" data-setting-target="permissions.aiAutoReview">
                <SwitchField
                  label={t('desktop.settingsGeneral.aiAutoReviewLabel')}
                  description={aiAutoReviewDescription()}
                  descriptionAction={
                    <Show when={!modelDirectory.loading() && configuredAuxiliaryCount() === 0}>
                      <a class="text-link" href={href('settings/models/routes?target=routes.subagentAuxiliary')}>
                        {t('desktop.settingsGeneral.aiAutoReviewConfigureAux')}
                      </a>
                    </Show>
                  }
                  checked={current().behavior?.aiAutoReviewEnabled === true}
                  disabled={privacyAction.pending()}
                  onChange={(checked) => toggleAiAutoReview(checked)}
                />
              </div>
            </div>
          )}
        </Show>

        <HostQuietHoursSection desktop />

        <RemoteLockBox>
          <header class="settings-section-head settings-subsection-head">
            <div class="perm-section-title">
              <h3>{t('desktop.settingsGeneral.grantedPermissions')}</h3>
              <Show when={totalGrantCount() > 0}>
                <span class="status-chip">
                  {t('desktop.settingsGeneral.permissionsCount', { count: totalGrantCount() })}
                </span>
              </Show>
            </div>
            <Show when={totalGrantCount() > 4}>
              <div class="perm-section-tools">
                <label class="search-field compact-search perm-search">
                  <Icon name="search" size="sm" />
                  <input
                    type="search"
                    aria-label={t('desktop.settingsGeneral.searchPermissions')}
                    placeholder={t('desktop.settingsGeneral.searchPermissions')}
                    value={grantSearch()}
                    onInput={(e) => setGrantSearch(e.currentTarget.value)}
                  />
                </label>
                <Show when={!isSearchingGrants()}>
                  <button
                    type="button"
                    class="text-link perm-toggle-all"
                    onClick={() => {
                      const allOpen = groupedGrants().every((g) => isGroupExpanded(g.key));
                      toggleAllGroups(!allOpen);
                    }}
                  >
                    {groupedGrants().every((g) => isGroupExpanded(g.key))
                      ? t('desktop.settingsGeneral.collapseAll')
                      : t('desktop.settingsGeneral.expandAll')}
                  </button>
                </Show>
              </div>
            </Show>
          </header>
          <Loading active={grants.loading()} />
          <ErrorNotice error={grants.error()} onRetry={grants.refresh} />
          <Show
            when={totalGrantCount() > 0}
            fallback={
              <Show when={!grants.loading()}>
                <Empty icon="shield" compact label={t('desktop.settingsGeneral.noPermissionsGranted')} />
              </Show>
            }
          >
            <Show
              when={groupedGrants().length > 0}
              fallback={<Empty icon="search" compact label={t('desktop.settingsGeneral.noPermissionsGranted')} />}
            >
              <div class="perm-groups">
                <For each={groupedGrants()}>
                  {(group) => {
                    const open = () => isGroupExpanded(group.key);
                    return (
                      <div class={['perm-group', { 'is-open': open() }]}>
                        <button
                          type="button"
                          class="perm-group-head"
                          aria-expanded={open() ? 'true' : 'false'}
                          onClick={() => toggleGroup(group.key)}
                        >
                          <Icon name={open() ? 'down' : 'next'} size="sm" />
                          <span class="perm-group-copy">
                            <strong>{group.executorLabel}</strong>
                            <span class="muted">{formatCategorySummary(group.categoryCounts)}</span>
                          </span>
                          <span class="status-chip">{group.items.length}</span>
                        </button>
                        <Show when={open()}>
                          <ul class="live-rows perm-group-list">
                            <For each={group.items}>
                              {({ grant, display }) => (
                                <li class="live-row perm-grant-row">
                                  <div class="perm-grant-main">
                                    <strong title={display.rawId ?? display.subtitle ?? display.title}>
                                      {display.title}
                                    </strong>
                                    <span class="muted perm-grant-meta">
                                      {grant.access === 'read'
                                        ? t('desktop.settingsGeneral.read')
                                        : t('desktop.settingsGeneral.write')}
                                      {' · '}
                                      {grant.expiresAt
                                        ? t('desktop.settingsGeneral.permissionExpiresAt', {
                                            time: timestamp(grant.expiresAt, language()),
                                          })
                                        : t('desktop.settingsGeneral.permissionPermanent')}
                                      <Show when={display.subtitle}>
                                        {' · '}
                                        {display.subtitle}
                                      </Show>
                                    </span>
                                  </div>
                                  <div class="perm-grant-actions">
                                    <Action onClick={() => setEditor(grant)}>{t('desktop.base.edit')}</Action>
                                    <CommandButton
                                      action="grants.revoke"
                                      label={t('desktop.settingsCapabilities.revoke')}
                                      confirm={t('desktop.settingsGeneral.revokeThisPermissionFromThe')}
                                      input={() => ({ id: grant.id, expectedVersion: grant.version })}
                                    />
                                  </div>
                                </li>
                              )}
                            </For>
                          </ul>
                        </Show>
                      </div>
                    );
                  }}
                </For>
              </div>
            </Show>
          </Show>

          {/* Saved Approval Rules section (DEC-04 Option A) */}
          <header
            class="settings-section-head settings-subsection-head"
            data-setting-target="permissions.savedApprovalRules"
          >
            <h3>{t('desktop.settingsGeneral.savedApprovalRules')}</h3>
          </header>
          <ErrorNotice error={approvalRules.error()} onRetry={approvalRules.refresh} />
          <Show
            when={approvalRules.data()?.length}
            fallback={
              <Show when={!approvalRules.loading()}>
                <Empty icon="shield" compact label={t('desktop.settingsGeneral.noSavedApprovalRules')} />
              </Show>
            }
          >
            <ul class="live-rows">
              <For each={approvalRules.data()}>
                {(rule) => (
                  <li class="live-row">
                    <div class="live-step-head">
                      <div class="apps-catalog-title">
                        <strong>{rule.scopeLabel}</strong>
                        <span class="status-chip">{rule.toolName}</span>
                        <span class="muted">{targets.label(rule.executor)}</span>
                      </div>
                      <CommandButton
                        action="approvalRules.delete"
                        label={t('desktop.settingsCapabilities.revoke')}
                        confirm={t('desktop.settingsGeneral.revokeSavedRule', { scopeLabel: rule.scopeLabel })}
                        input={() => ({ id: rule.id })}
                        onSuccess={() => approvalRules.refresh()}
                      />
                    </div>
                  </li>
                )}
              </For>
            </ul>
          </Show>

          {/* Encrypted Vault section */}
          <header
            class="settings-section-head settings-subsection-head"
            data-setting-target="permissions.encryptedVault"
          >
            <h3>{t('desktop.settingsGeneral.encryptedVault')}</h3>
            <Action icon="plus" onClick={() => setVaultEditor('new')}>
              {t('desktop.settingsGeneral.addSecret')}
            </Action>
          </header>
          <ErrorNotice error={vault.error()} onRetry={vault.refresh} />
          <Show
            when={vault.data()?.length}
            fallback={
              <Show when={!vault.loading()}>
                <Empty icon="key" compact label={t('desktop.settingsGeneral.noVaultSecretsSaved')} />
              </Show>
            }
          >
            <ul class="live-rows">
              <For each={vault.data()}>
                {(entry) => (
                  <li class="live-row">
                    <div class="live-step-head">
                      <div class="apps-catalog-title">
                        <strong>{entry.name}</strong>
                        <span class="status-chip">{entry.scope}</span>
                        <span class="status-chip">{entry.maskedHint}</span>
                        <Show when={entry.allowedHosts?.length}>
                          <span class="status-chip">{entry.allowedHosts!.join(', ')}</span>
                        </Show>
                        <Show when={entry.allowedBotIds?.length}>
                          <span class="status-chip">
                            {entry.allowedBotIds!.length === 1
                              ? targets.label({ kind: 'bot', id: entry.allowedBotIds![0]! })
                              : t('desktop.settingsGeneral.vaultRestrictedBots', {
                                  count: entry.allowedBotIds!.length,
                                })}
                          </span>
                        </Show>
                      </div>
                      <div class="perm-grant-actions">
                        <Action onClick={() => setVaultEditor(entry)}>{t('common.action.edit')}</Action>
                        <CommandButton
                          action="vault.delete"
                          label={t('common.action.delete')}
                          confirm={t('desktop.settingsGeneral.deleteVaultSecret', { name: entry.name })}
                          input={() => ({ id: entry.id })}
                          onSuccess={() => vault.refresh()}
                        />
                      </div>
                    </div>
                    <Show when={entry.description}>
                      <p class="muted">{entry.description}</p>
                    </Show>
                  </li>
                )}
              </For>
            </ul>
          </Show>

          <TrustedLanEndpointsSection />
        </RemoteLockBox>
      </Show>

      <Show when={editor()} keyed>
        {(grant) => (
          <GrantEditor
            grant={grant === 'new' ? undefined : grant}
            targets={targets}
            onClose={() => setEditor(undefined)}
          />
        )}
      </Show>
      <Show when={vaultEditor()} keyed>
        {(entry) => (
          <VaultEntryModal
            entry={entry === 'new' ? undefined : entry}
            targets={targets}
            onSaved={() => {
              setVaultEditor(undefined);
              vault.refresh();
            }}
            onClose={() => setVaultEditor(undefined)}
          />
        )}
      </Show>
    </>
  );
}

function parseHostsInput(raw: string): string[] {
  return raw
    .split(/[\s,]+/u)
    .map((item) => item.trim())
    .filter(Boolean);
}

function VaultEntryModal(props: {
  entry?: VaultPublicEntry;
  targets: ReturnType<typeof createExecutorDirectory>;
  onSaved: () => void;
  onClose: () => void;
}) {
  const { t } = usePreferences();
  const isEditing = () => Boolean(props.entry);
  const [name, setName] = createSignal(props.entry?.name ?? '');
  const [scope, setScope] = createSignal<VaultPublicEntry['scope']>(props.entry?.scope ?? 'global');
  const [value, setValue] = createSignal('');
  const [description, setDescription] = createSignal(props.entry?.description ?? '');
  const [allowedHostsRaw, setAllowedHostsRaw] = createSignal((props.entry?.allowedHosts ?? []).join(', '));
  const initialBotAccess = () => {
    const ids = props.entry?.allowedBotIds;
    if (!ids || ids.length === 0) return '';
    return ids.length === 1 ? ids[0]! : '__preserve_multi__';
  };
  const [botAccess, setBotAccess] = createSignal(initialBotAccess());
  const botAccessOptions = createMemo(() => {
    const bots = props.targets
      .items()
      .filter((item) => item.kind === 'bot' && (!item.archived || item.id === botAccess()));
    const options: Array<{ value: string; label: string }> = [
      { value: '', label: t('desktop.settingsGeneral.vaultAllBots') },
    ];
    if (props.entry?.allowedBotIds && props.entry.allowedBotIds.length > 1) {
      options.push({
        value: '__preserve_multi__',
        label: t('desktop.settingsGeneral.vaultRestrictedBots', { count: props.entry.allowedBotIds.length }),
      });
    }
    for (const bot of bots) {
      options.push({ value: bot.id, label: bot.name });
    }
    const singleBoundBotId =
      props.entry?.allowedBotIds && props.entry.allowedBotIds.length === 1 ? props.entry.allowedBotIds[0] : undefined;
    if (singleBoundBotId && !options.some((opt) => opt.value === singleBoundBotId)) {
      options.push({
        value: singleBoundBotId,
        label: t('desktop.settingsGeneral.vaultDeletedBot', { id: singleBoundBotId.slice(0, 8) }),
      });
    }
    return options;
  });

  const resolvedAllowedBotIds = (): string[] => {
    const picked = botAccess();
    if (!picked) return [];
    if (picked === '__preserve_multi__') return props.entry?.allowedBotIds ?? [];
    return [picked];
  };

  return (
    <Modal
      title={isEditing() ? t('desktop.settingsGeneral.editVaultSecret') : t('desktop.settingsGeneral.addVaultSecret')}
      onClose={props.onClose}
    >
      <LiveForm
        disabled={!name().trim() || (!isEditing() && !value())}
        onSubmit={() => {
          const allowedHosts = parseHostsInput(allowedHostsRaw());
          const allowedBotIds = resolvedAllowedBotIds();
          if (isEditing() && !value()) {
            return invoke('vault.updateMeta', {
              id: props.entry!.id,
              scope: scope(),
              description: description().trim(),
              allowedHosts,
              allowedBotIds,
            });
          }
          return invoke('vault.set', {
            name: name().trim(),
            scope: scope(),
            value: value(),
            description: description().trim(),
            allowedHosts,
            allowedBotIds,
          });
        }}
        onSuccess={props.onSaved}
      >
        <Show
          when={!isEditing()}
          fallback={
            <Field label={t('desktop.settingsGeneral.secretName')} value={name()} onInput={() => {}} disabled />
          }
        >
          <Field
            label={t('desktop.settingsGeneral.secretName')}
            required
            value={name()}
            onInput={setName}
            placeholder="GITHUB_TOKEN"
          />
        </Show>
        <SelectField
          label={t('desktop.settingsGeneral.scope')}
          value={scope()}
          onChange={(v) => setScope(v as VaultPublicEntry['scope'])}
          items={[
            { value: 'global', label: t('desktop.settingsGeneral.global') },
            { value: 'mcp', label: 'MCP' },
            { value: 'webhook', label: 'Webhook' },
            { value: 'ssh', label: 'SSH' },
            { value: 'custom', label: t('desktop.settingsGeneral.custom') },
          ]}
        />
        <Field
          label={
            isEditing()
              ? t('desktop.settingsGeneral.vaultRotateValueOptional')
              : t('desktop.settingsGeneral.secretValue')
          }
          type="password"
          required={!isEditing()}
          value={value()}
          onInput={setValue}
        />
        <Field
          label={t('desktop.settingsGeneral.vaultAllowedHosts')}
          value={allowedHostsRaw()}
          onInput={setAllowedHostsRaw}
          placeholder={t('desktop.settingsGeneral.vaultAllowedHostsPlaceholder')}
        />
        <SelectField
          label={t('desktop.settingsGeneral.vaultBotAccess')}
          value={botAccess()}
          onChange={setBotAccess}
          items={botAccessOptions()}
        />
        <Field
          label={t('desktop.settingsGeneral.descriptionOptional')}
          value={description()}
          onInput={setDescription}
        />
      </LiveForm>
    </Modal>
  );
}

function localDatetime(value?: number) {
  if (value === undefined) return '';
  const original = new Date(value);
  return new Date(original.getTime() - original.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function GrantEditor(props: {
  grant?: Grant;
  targets: ReturnType<typeof createExecutorDirectory>;
  onClose: () => void;
}) {
  const { t } = usePreferences();
  const servers = createHostQuery<McpServer[]>('tools.list');
  const schedules = createHostQuery<ScheduleListResult>('schedules.list');
  const [target, setTarget] = createSignal(refValue(props.grant?.executor));
  const [tool, setTool] = createSignal(props.grant?.toolName ?? 'read_file');
  const [path, setPath] = createSignal(props.grant?.resourcePath ?? '');
  const [access, setAccess] = createSignal<Grant['access']>(props.grant?.access ?? 'read');
  const [rule, setRule] = createSignal(props.grant?.ruleId ?? '');
  const [purpose, setPurpose] = createSignal(props.grant?.purpose ?? '');
  const [expires, setExpires] = createSignal(localDatetime(props.grant?.expiresAt));
  const toolOptions = () => {
    const options = [
      { value: 'read_file', label: t('desktop.settingsGeneral.readALocalFolder') },
      ...(servers.data() ?? [])
        .filter((server) => server.enabled && server.status === 'ready')
        .flatMap((server) =>
          server.tools
            .filter((item) => !!item.qualifiedName)
            .map((item) => ({ value: item.qualifiedName, label: `${server.name} · ${item.name}` })),
        ),
    ];
    if (!options.some((item) => item.value === tool())) options.push({ value: tool(), label: tool() });
    return options;
  };
  const purposes: { value: RunRequest['trigger'] | ''; label: string }[] = [
    { value: '', label: t('desktop.base.all') },
    { value: 'bot_message', label: t('desktop.base.chat') },
    { value: 'flow_manual', label: t('desktop.base.manual') },
    { value: 'schedule', label: t('desktop.base.scheduled') },
    { value: 'schedule_trial', label: t('desktop.operations.scheduleTrial') },
    { value: 'object_call', label: t('desktop.settingsGeneral.objectCall') },
    { value: 'follow_up', label: t('desktop.base.followUps') },
    { value: 'memory_review', label: t('desktop.bots.experienceReview') },
  ];
  return (
    <Modal
      title={props.grant ? t('desktop.base.edit') : t('desktop.settingsGeneral.addPermission')}
      onClose={props.onClose}
    >
      <LiveForm
        disabled={!parseRef(target()) || (tool() === 'read_file' && !path().trim())}
        onSubmit={() =>
          invoke('grants.save', {
            id: props.grant?.id,
            expectedVersion: props.grant?.version,
            executor: parseRef(target()),
            toolName: tool(),
            resourcePath: tool() === 'read_file' ? path().trim() : undefined,
            ruleId: rule() || undefined,
            purpose: purpose() || undefined,
            access: tool() === 'read_file' ? 'read' : access(),
            expiresAt: expires() ? new Date(expires()).getTime() : undefined,
          })
        }
        onSuccess={props.onClose}
      >
        <CapabilityTarget
          chosen={target()}
          onChange={(value) => {
            setTarget(value);
            setRule('');
          }}
          directory={props.targets}
        />
        <SelectField label={t('desktop.flows.tool')} value={tool()} items={toolOptions()} onChange={setTool} />
        <ErrorNotice error={servers.error()} onRetry={servers.refresh} />
        <Show
          when={tool() === 'read_file'}
          fallback={
            <SelectField
              label={t('desktop.settingsGeneral.access')}
              value={access()}
              items={[
                { value: 'read', label: t('desktop.settingsGeneral.read') },
                { value: 'write', label: t('desktop.settingsGeneral.writeWithApproval') },
              ]}
              onChange={(value) => setAccess(value as Grant['access'])}
            />
          }
        >
          <LocalPathField
            label={t('desktop.base.path')}
            required
            value={path()}
            onChange={setPath}
            choices={['directory']}
          />
        </Show>
        <SelectField
          label={t('desktop.base.schedules')}
          value={rule()}
          items={[
            { value: '', label: t('desktop.settingsGeneral.runsOutsideASchedule') },
            ...(schedules.data()?.rules ?? [])
              .filter((schedule) => refValue({ kind: schedule.mode, id: schedule.targetId }) === target())
              .map((schedule) => ({ value: schedule.id, label: schedule.name })),
          ]}
          onChange={setRule}
        />
        <ErrorNotice error={schedules.error()} onRetry={schedules.refresh} />
        <SelectField
          label={t('desktop.settingsGeneral.purpose')}
          value={purpose()}
          items={purposes}
          onChange={setPurpose}
        />
        <Field label={t('desktop.operations.expires')} type="datetime-local" value={expires()} onInput={setExpires} />
      </LiveForm>
    </Modal>
  );
}
