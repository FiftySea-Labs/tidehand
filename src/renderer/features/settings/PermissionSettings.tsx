import { createSignal, For, Show } from 'solid-js';
import type { ApprovalRuleRecord, ObjectRef, RunRequest } from '../../../shared/host';
import { createHostQuery, invoke } from '../../app/host';
import { RemoteLockBox, useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { LocalPathField } from '../../ui/LocalPathField';
import { Action, Empty, Field, Modal } from '../../ui/components';
import { CommandButton, ErrorNotice, LiveForm, Loading, SelectField, timestamp } from '../../ui/live';
import type { ScheduleListResult } from '../operations/live-types';
import { CapabilityTarget, createExecutorDirectory, parseRef, refValue } from './CapabilityTarget';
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

interface InboundWebhookEntry {
  id: string;
  version: number;
  name: string;
  target: ObjectRef;
  enabled: boolean;
  secretHint: string;
  triggerCount: number;
  lastTriggeredAt?: number;
  createdAt: number;
}

export function PermissionSettings() {
  const { t, tr, language } = usePreferences();
  const remote = useRemoteContext();
  const localOnly = () => (remote.isRemote() ? undefined : {});
  const grants = createHostQuery<Grant[]>('grants.list', localOnly);
  const approvalRules = createHostQuery<ApprovalRuleRecord[]>('approvalRules.list', localOnly, true);
  const vault = createHostQuery<VaultPublicEntry[]>('vault.list', localOnly, true);
  const webhooks = createHostQuery<InboundWebhookEntry[]>('webhooks.list', localOnly, true);
  const targets = createExecutorDirectory();
  const [editor, setEditor] = createSignal<Grant | 'new'>();
  const [vaultModalOpen, setVaultModalOpen] = createSignal(false);
  const [webhookModalOpen, setWebhookModalOpen] = createSignal(false);
  const [revealedSecret, setRevealedSecret] = createSignal<{ name: string; secret: string }>();
  const [copiedSecret, setCopiedSecret] = createSignal(false);

  async function copyRevealed(value: string) {
    try {
      await navigator.clipboard?.writeText(value);
      setCopiedSecret(true);
      setTimeout(() => setCopiedSecret(false), 1500);
    } catch {
      // Ignore clipboard failures.
    }
  }

  return (
    <>
      <header class="settings-section-head">
        <h2>{t('permissions')}</h2>
        <RemoteLockBox inline>
          <Action icon="plus" onClick={() => setEditor('new')}>
            {tr('Add permission', '添加权限')}
          </Action>
        </RemoteLockBox>
      </header>
      <RemoteLockBox>
        <Loading active={grants.loading()} />
        <ErrorNotice error={grants.error()} onRetry={grants.refresh} />
        <Show
          when={grants.data()?.length}
          fallback={
            <Show when={!grants.loading()}>
              <Empty icon="shield" compact label={tr('No permissions granted', '尚未授权')} />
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
                    {grant.access === 'read' ? tr('Read', '读取') : tr('Write', '写入')} ·{' '}
                    {timestamp(grant.expiresAt, language())}
                  </p>
                  <div class="live-actions row-secondary">
                    <Action onClick={() => setEditor(grant)}>{t('edit')}</Action>
                    <CommandButton
                      action="grants.revoke"
                      label={tr('Revoke', '撤销')}
                      confirm={tr('Revoke this permission from the selected object?', '撤销所选对象的这项权限？')}
                      input={() => ({ id: grant.id, expectedVersion: grant.version })}
                    />
                  </div>
                </li>
              )}
            </For>
          </ul>
        </Show>

        {/* Saved Approval Rules section (DEC-04 Option A) */}
        <header class="settings-section-head settings-subsection-head">
          <h3>{tr('Saved approval rules', '已记住的授权规则')}</h3>
        </header>
        <ErrorNotice error={approvalRules.error()} onRetry={approvalRules.refresh} />
        <Show
          when={approvalRules.data()?.length}
          fallback={
            <Show when={!approvalRules.loading()}>
              <Empty icon="shield" compact label={tr('No saved approval rules', '暂无已记住的授权规则')} />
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
                      label={tr('Revoke', '撤销')}
                      confirm={tr(
                        `Revoke saved rule "${rule.scopeLabel}"?`,
                        `撤销已记住的规则「${rule.scopeLabel}」？`,
                      )}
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
        <header class="settings-section-head settings-subsection-head">
          <h3>{tr('Encrypted vault', '加密凭证库（Vault）')}</h3>
          <Action icon="plus" onClick={() => setVaultModalOpen(true)}>
            {tr('Add secret', '添加凭证')}
          </Action>
        </header>
        <ErrorNotice error={vault.error()} onRetry={vault.refresh} />
        <Show
          when={vault.data()?.length}
          fallback={
            <Show when={!vault.loading()}>
              <Empty icon="key" compact label={tr('No vault secrets saved', '暂未保存加密凭证')} />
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
                      label={tr('Delete', '删除')}
                      confirm={tr(`Delete vault secret "${entry.name}"?`, `删除加密凭证「${entry.name}」？`)}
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

        {/* Inbound Webhooks section */}
        <header class="settings-section-head settings-subsection-head">
          <h3>{tr('Inbound webhooks', '入站 Webhook 触发器')}</h3>
          <Action icon="plus" onClick={() => setWebhookModalOpen(true)}>
            {tr('New webhook', '新建 Webhook')}
          </Action>
        </header>
        <ErrorNotice error={webhooks.error()} onRetry={webhooks.refresh} />
        <Show
          when={webhooks.data()?.length}
          fallback={
            <Show when={!webhooks.loading()}>
              <Empty icon="link" compact label={tr('No inbound webhooks configured', '暂未配置入站 Webhook')} />
            </Show>
          }
        >
          <ul class="live-rows">
            <For each={webhooks.data()}>
              {(hook) => (
                <li class="live-row">
                  <div class="live-step-head">
                    <div class="apps-catalog-title">
                      <strong>{hook.name}</strong>
                      <span class="status-chip">{targets.label(hook.target)}</span>
                      <span class="status-chip">{hook.secretHint}</span>
                      <span class={`status-chip ${hook.enabled ? 'passed' : ''}`}>
                        {hook.enabled ? tr('Enabled', '已启用') : tr('Paused', '已停用')}
                      </span>
                    </div>
                    <span class="muted">{tr(`${hook.triggerCount} runs`, `已触发 ${hook.triggerCount} 次`)}</span>
                  </div>
                  <div class="live-actions row-secondary">
                    <CommandButton
                      action="webhooks.setEnabled"
                      label={hook.enabled ? tr('Pause', '停用') : tr('Enable', '启用')}
                      input={() => ({ id: hook.id, enabled: !hook.enabled })}
                      onSuccess={() => webhooks.refresh()}
                    />
                    <CommandButton
                      action="webhooks.rotateSecret"
                      label={tr('Rotate secret', '轮换密钥')}
                      input={() => ({ id: hook.id })}
                      onSuccess={(res) => {
                        const data = res as { signingSecret?: string };
                        if (data?.signingSecret) setRevealedSecret({ name: hook.name, secret: data.signingSecret });
                        webhooks.refresh();
                      }}
                    />
                    <CommandButton
                      action="webhooks.delete"
                      label={tr('Delete', '删除')}
                      confirm={tr(`Delete webhook "${hook.name}"?`, `删除 Webhook「${hook.name}」？`)}
                      input={() => ({ id: hook.id })}
                      onSuccess={() => webhooks.refresh()}
                    />
                  </div>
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
      <Show when={webhookModalOpen()}>
        <WebhookCreateModal
          targets={targets}
          onCreated={(name, signingSecret) => {
            setWebhookModalOpen(false);
            setRevealedSecret({ name, secret: signingSecret });
            webhooks.refresh();
          }}
          onClose={() => setWebhookModalOpen(false)}
        />
      </Show>
      <Show when={revealedSecret()} keyed>
        {(item) => (
          <Modal
            title={tr(`Signing secret · ${item.name}`, `签名密钥 · ${item.name}`)}
            onClose={() => setRevealedSecret(undefined)}
          >
            <div class="live-stack">
              <p class="muted">
                {tr(
                  'Copy this HMAC-SHA256 signing secret now. It will not be shown again.',
                  '请立即复制此 HMAC-SHA256 签名密钥，关闭后将不再明文展示。',
                )}
              </p>
              <pre class="live-code">
                <code>{item.secret}</code>
              </pre>
              <div class="live-actions">
                <Action primary icon={copiedSecret() ? 'check' : 'copy'} onClick={() => void copyRevealed(item.secret)}>
                  {copiedSecret() ? tr('Copied', '已复制') : tr('Copy secret', '复制密钥')}
                </Action>
                <Action onClick={() => setRevealedSecret(undefined)}>{t('close')}</Action>
              </div>
            </div>
          </Modal>
        )}
      </Show>
    </>
  );
}

function VaultEntryModal(props: { onSaved: () => void; onClose: () => void }) {
  const { tr } = usePreferences();
  const [name, setName] = createSignal('');
  const [scope, setScope] = createSignal<VaultPublicEntry['scope']>('global');
  const [value, setValue] = createSignal('');
  const [description, setDescription] = createSignal('');
  return (
    <Modal title={tr('Add vault secret', '添加加密凭证')} onClose={props.onClose}>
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
          label={tr('Secret name', '凭证名称')}
          required
          value={name()}
          onInput={setName}
          placeholder="GITHUB_TOKEN"
        />
        <SelectField
          label={tr('Scope', '作用域')}
          value={scope()}
          onChange={(v) => setScope(v as VaultPublicEntry['scope'])}
          items={[
            { value: 'global', label: tr('Global', '全局') },
            { value: 'mcp', label: 'MCP' },
            { value: 'webhook', label: 'Webhook' },
            { value: 'ssh', label: 'SSH' },
            { value: 'custom', label: tr('Custom', '自定义') },
          ]}
        />
        <Field label={tr('Secret value', '密钥内容')} type="password" required value={value()} onInput={setValue} />
        <Field label={tr('Description (optional)', '备注（可选）')} value={description()} onInput={setDescription} />
      </LiveForm>
    </Modal>
  );
}

function WebhookCreateModal(props: {
  targets: ReturnType<typeof createExecutorDirectory>;
  onCreated: (name: string, signingSecret: string) => void;
  onClose: () => void;
}) {
  const { tr } = usePreferences();
  const [name, setName] = createSignal('');
  const [target, setTarget] = createSignal('');
  return (
    <Modal title={tr('New inbound webhook', '新建入站 Webhook')} onClose={props.onClose}>
      <LiveForm
        disabled={!name().trim() || !parseRef(target())}
        onSubmit={() =>
          invoke<{ signingSecret: string }>('webhooks.create', {
            name: name().trim(),
            target: parseRef(target()),
          })
        }
        onSuccess={(res) => {
          const data = res as { signingSecret?: string };
          props.onCreated(name().trim(), data?.signingSecret ?? '');
        }}
      >
        <Field
          label={tr('Webhook name', '触发器名称')}
          required
          value={name()}
          onInput={setName}
          placeholder="GitHub Push"
        />
        <CapabilityTarget chosen={target()} onChange={setTarget} directory={props.targets} />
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
  const { t, tr } = usePreferences();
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
      { value: 'read_file', label: tr('Read a local folder', '读取本地目录') },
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
    { value: '', label: t('all') },
    { value: 'bot_message', label: t('chat') },
    { value: 'flow_manual', label: t('manual') },
    { value: 'schedule', label: t('scheduled') },
    { value: 'schedule_trial', label: tr('Schedule trial', '定时试跑') },
    { value: 'object_call', label: tr('Object call', '对象调用') },
    { value: 'follow_up', label: t('followUps') },
    { value: 'memory_review', label: tr('Experience review', '经验回顾') },
  ];
  return (
    <Modal title={props.grant ? t('edit') : tr('Add permission', '添加权限')} onClose={props.onClose}>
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
        <SelectField label={tr('Tool', '工具')} value={tool()} items={toolOptions()} onChange={setTool} />
        <ErrorNotice error={servers.error()} onRetry={servers.refresh} />
        <Show
          when={tool() === 'read_file'}
          fallback={
            <SelectField
              label={tr('Access', '访问方式')}
              value={access()}
              items={[
                { value: 'read', label: tr('Read', '读取') },
                { value: 'write', label: tr('Write with approval', '经批准写入') },
              ]}
              onChange={(value) => setAccess(value as Grant['access'])}
            />
          }
        >
          <LocalPathField label={t('path')} required value={path()} onChange={setPath} choices={['directory']} />
        </Show>
        <SelectField
          label={t('schedules')}
          value={rule()}
          items={[
            { value: '', label: tr('Runs outside a schedule', '非定时运行') },
            ...(schedules.data()?.rules ?? [])
              .filter((schedule) => refValue({ kind: schedule.mode, id: schedule.targetId }) === target())
              .map((schedule) => ({ value: schedule.id, label: schedule.name })),
          ]}
          onChange={setRule}
        />
        <ErrorNotice error={schedules.error()} onRetry={schedules.refresh} />
        <SelectField label={tr('Purpose', '用途')} value={purpose()} items={purposes} onChange={setPurpose} />
        <Field label={tr('Expires', '到期时间')} type="datetime-local" value={expires()} onInput={setExpires} />
      </LiveForm>
    </Modal>
  );
}
