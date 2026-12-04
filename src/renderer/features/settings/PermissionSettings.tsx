import { createSignal, For, Show } from 'solid-js';
import type { ApprovalRuleRecord, RunRequest } from '../../../shared/host';
import { createHostAction, createHostQuery, invoke } from '../../app/host';
import { RemoteLockBox, useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { LocalPathField } from '../../ui/LocalPathField';
import { Action, Empty, Field, Modal } from '../../ui/components';
import { CommandButton, ErrorNotice, LiveForm, Loading, SelectField, SwitchField, timestamp } from '../../ui/live';
import type { ScheduleListResult } from '../operations/live-types';
import { CapabilityTarget, createExecutorDirectory, parseRef, refValue } from './CapabilityTarget';
import type { DesktopSettingsData } from './DesktopPreferences';
import type { Grant, McpServer } from './capability-types';

interface VaultPublicEntry {
  id: string;
  version: number;
  name: string;
  scope: 'global' | 'mcp' | 'webhook' | 'ssh' | 'custom';
  description?: string;
  maskedHint: string;
  createdAt: number;
  updatedAt: number;
}

export function PermissionSettings() {
  const { t, language, setRemoteChatContentEnabled } = usePreferences();
  const remote = useRemoteContext();
  const localOnly = () => (remote.isRemote() ? undefined : {});
  const desktopSettings = createHostQuery<DesktopSettingsData>('settings.get', () => ({}), true);
  const privacyAction = createHostAction();
  const grants = createHostQuery<Grant[]>('grants.list', localOnly);
  const approvalRules = createHostQuery<ApprovalRuleRecord[]>('approvalRules.list', localOnly, true);
  const vault = createHostQuery<VaultPublicEntry[]>('vault.list', localOnly, true);
  const targets = createExecutorDirectory();
  const [editor, setEditor] = createSignal<Grant | 'new'>();
  const [vaultModalOpen, setVaultModalOpen] = createSignal(false);

  function toggleRemoteChatContent(enabled: boolean) {
    const current = desktopSettings.data();
    if (!current) return;
    void privacyAction.execute(
      () =>
        invoke('settings.updateBehavior', {
          expectedVersion: current.version,
          behavior: {
            keepRunningInBackground: current.behavior?.keepRunningInBackground ?? true,
            preventSleepDuringRuns: current.behavior?.preventSleepDuringRuns ?? true,
            remoteChatContentEnabled: enabled,
          },
        }),
      () => {
        setRemoteChatContentEnabled(enabled);
        desktopSettings.refresh();
      },
    );
  }

  return (
    <>
      <header class="settings-section-head" data-setting-target="permissions.authorizedFolders">
        <h2>{t('desktop.base.permissions')}</h2>
        <RemoteLockBox inline>
          <Action icon="plus" onClick={() => setEditor('new')}>
            {t('desktop.settingsGeneral.addPermission')}
          </Action>
        </RemoteLockBox>
      </header>

      <Show when={desktopSettings.data()}>
        {(current) => (
          <div class="settings-rows">
            <h3>{t('desktop.settingsGeneral.privacyAndContent')}</h3>
            <ErrorNotice error={privacyAction.error()} />
            <div class="setting-row" data-setting-target="permissions.remoteChatContent">
              <SwitchField
                label={t('desktop.settingsGeneral.loadRemoteContentInChats')}
                description={t('desktop.settingsGeneral.offByDefaultToPrevent')}
                checked={current().behavior?.remoteChatContentEnabled ?? false}
                disabled={privacyAction.pending()}
                onChange={(checked) => toggleRemoteChatContent(checked)}
              />
            </div>
          </div>
        )}
      </Show>

      <RemoteLockBox>
        <Loading active={grants.loading()} />
        <ErrorNotice error={grants.error()} onRetry={grants.refresh} />
        <Show
          when={grants.data()?.length}
          fallback={
            <Show when={!grants.loading()}>
              <Empty icon="shield" compact label={t('desktop.settingsGeneral.noPermissionsGranted')} />
            </Show>
          }
        >
          <ul class="live-rows">
            <For each={grants.data()}>
              {(grant) => (
                <li class="live-row">
                  <div class="live-step-head">
                    <strong>{grant.resourcePath || grant.toolName}</strong>
                    <span class="muted">{targets.label(grant.executor)}</span>
                  </div>
                  <p class="muted">
                    {grant.access === 'read' ? t('desktop.settingsGeneral.read') : t('desktop.settingsGeneral.write')} ·{' '}
                    {timestamp(grant.expiresAt, language())}
                  </p>
                  <div class="live-actions row-secondary">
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
        <header class="settings-section-head settings-subsection-head" data-setting-target="permissions.encryptedVault">
          <h3>{t('desktop.settingsGeneral.encryptedVault')}</h3>
          <Action icon="plus" onClick={() => setVaultModalOpen(true)}>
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
                    </div>
                    <CommandButton
                      action="vault.delete"
                      label={t('common.action.delete')}
                      confirm={t('desktop.settingsGeneral.deleteVaultSecret', { name: entry.name })}
                      input={() => ({ id: entry.id })}
                      onSuccess={() => vault.refresh()}
                    />
                  </div>
                  <Show when={entry.description}>
                    <p class="muted">{entry.description}</p>
                  </Show>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </RemoteLockBox>

      <Show when={editor()} keyed>
        {(grant) => (
          <GrantEditor
            grant={grant === 'new' ? undefined : grant}
            targets={targets}
            onClose={() => setEditor(undefined)}
          />
        )}
      </Show>
      <Show when={vaultModalOpen()}>
        <VaultEntryModal
          onSaved={() => {
            setVaultModalOpen(false);
            vault.refresh();
          }}
          onClose={() => setVaultModalOpen(false)}
        />
      </Show>
    </>
  );
}

function VaultEntryModal(props: { onSaved: () => void; onClose: () => void }) {
  const { t } = usePreferences();
  const [name, setName] = createSignal('');
  const [scope, setScope] = createSignal<VaultPublicEntry['scope']>('global');
  const [value, setValue] = createSignal('');
  const [description, setDescription] = createSignal('');
  return (
    <Modal title={t('desktop.settingsGeneral.addVaultSecret')} onClose={props.onClose}>
      <LiveForm
        disabled={!name().trim() || !value()}
        onSubmit={() =>
          invoke('vault.set', {
            name: name().trim(),
            scope: scope(),
            value: value(),
            description: description().trim() || undefined,
          })
        }
        onSuccess={props.onSaved}
      >
        <Field
          label={t('desktop.settingsGeneral.secretName')}
          required
          value={name()}
          onInput={setName}
          placeholder="GITHUB_TOKEN"
        />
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
          label={t('desktop.settingsGeneral.secretValue')}
          type="password"
          required
          value={value()}
          onInput={setValue}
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
