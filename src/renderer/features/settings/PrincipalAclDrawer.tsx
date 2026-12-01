import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
import type {
  ApprovalAuthority,
  BotGrantMode,
  GroupGrantMode,
  PrincipalRolePreset,
  FlowGrantMode,
} from '@tidehand/remote-protocol';
import { usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { SwitchField } from '../../ui/live';

export interface PrincipalAclPolicyView {
  id: string;
  version: number;
  displayName: string;
  preset: PrincipalRolePreset;
  bots: {
    defaultMode: BotGrantMode;
    grants: Record<string, BotGrantMode>;
    canCreateDedicatedBot: boolean;
    maxDedicatedBots?: number;
  };
  groups?: {
    defaultMode: GroupGrantMode;
    grants: Record<string, GroupGrantMode>;
  };
  flows: {
    defaultMode: FlowGrantMode;
    grants: Record<string, FlowGrantMode>;
    canToggleSchedules: boolean;
  };
  capabilities: {
    approvalAuthority: ApprovalAuthority;
    workspaceBrowseAndDiff: boolean;
    workspaceApplyUndo: boolean;
    artifactDownload: boolean;
    attachmentUpload: boolean;
    canSelectBotModel: boolean;
    memoryAccess: 'full' | 'dedicated_only' | 'none';
    allowHostMcpAndCua: boolean;
  };
  notifications: {
    receiveOwnRunResults: boolean;
    receiveAuthorizedFlowResults: boolean;
    receiveApprovals: boolean;
  };
  quota?: {
    dailyTokenLimit?: number;
    monthlyUsdSoftCap?: number;
    monthlyUsdHardCap?: number;
  };
  createdAt: number;
  updatedAt: number;
}

export interface AclBotOption {
  id: string;
  name: string;
  workspacePath?: string;
  permissionPolicy?: 'ask' | 'workspace_auto' | 'trusted';
}

export interface AclGroupChatOption {
  id: string;
  name: string;
  memberBotIds: string[];
}

export interface AclFlowOption {
  id: string;
  name: string;
}

export interface PrincipalSavePayload {
  id?: string;
  expectedVersion?: number;
  displayName: string;
  preset: PrincipalRolePreset;
  bots: {
    grants: Record<string, BotGrantMode>;
  };
  groups?: {
    grants: Record<string, GroupGrantMode>;
  };
  flows: {
    grants: Record<string, FlowGrantMode>;
    canToggleSchedules: boolean;
  };
  capabilities: PrincipalAclPolicyView['capabilities'];
  notifications: PrincipalAclPolicyView['notifications'];
  quota: PrincipalAclPolicyView['quota'] | null;
}

const NEW_MEMBER_SENTINEL = '__new__';

function isSensitiveSharedBot(bot: AclBotOption): boolean {
  return Boolean(bot.workspacePath) || bot.permissionPolicy === 'trusted' || bot.permissionPolicy === 'workspace_auto';
}

function defaultCapabilitiesForPreset(preset: PrincipalRolePreset): PrincipalAclPolicyView['capabilities'] {
  if (preset === 'viewer') {
    return {
      approvalAuthority: 'none',
      workspaceBrowseAndDiff: false,
      workspaceApplyUndo: false,
      artifactDownload: true,
      attachmentUpload: false,
      canSelectBotModel: false,
      memoryAccess: 'none',
      allowHostMcpAndCua: false,
    };
  }
  return {
    approvalAuthority: 'delegate_to_owner',
    workspaceBrowseAndDiff: false,
    workspaceApplyUndo: false,
    artifactDownload: true,
    attachmentUpload: true,
    canSelectBotModel: false,
    memoryAccess: 'dedicated_only',
    allowHostMcpAndCua: false,
  };
}

/**
 * Minimalist Host ACL configuration dialog for a paired remote device (M18 §5.1).
 * Follows AGENTS.md: no nested boxes/cards, 1px hairline rules, semantic tokens only.
 */
export function PrincipalAclDrawer(props: {
  deviceId: string;
  deviceName: string;
  currentPrincipalId: string;
  principals: PrincipalAclPolicyView[];
  bots: AclBotOption[];
  groupChats?: AclGroupChatOption[];
  flows: AclFlowOption[];
  pending?: boolean;
  onClose: () => void;
  onSave: (params: { assignPrincipalId?: string; savePrincipal?: PrincipalSavePayload }) => Promise<void>;
}) {
  const { t, tr } = usePreferences();

  const [selectedPrincipalId, setSelectedPrincipalId] = createSignal(props.currentPrincipalId || 'owner');
  const [displayName, setDisplayName] = createSignal('');
  const [preset, setPreset] = createSignal<PrincipalRolePreset>('family');
  const [botGrants, setBotGrants] = createSignal<Record<string, BotGrantMode>>({});
  const [groupGrants, setGroupGrants] = createSignal<Record<string, GroupGrantMode>>({});
  const [flowGrants, setFlowGrants] = createSignal<Record<string, FlowGrantMode>>({});
  const [canToggleSchedules, setCanToggleSchedules] = createSignal(false);
  const [capabilities, setCapabilities] = createSignal<PrincipalAclPolicyView['capabilities']>(
    defaultCapabilitiesForPreset('family'),
  );
  const [receiveAuthorizedFlowResults, setReceiveAuthorizedFlowResults] = createSignal(false);
  const [dailyTokenDraft, setDailyTokenDraft] = createSignal('');
  const [monthlyUsdDraft, setMonthlyUsdDraft] = createSignal('');

  const selectedPolicy = createMemo(() => props.principals.find((p) => p.id === selectedPrincipalId()));

  const isOwnerSelected = () => selectedPrincipalId() === 'owner';
  const isNewMember = () => selectedPrincipalId() === NEW_MEMBER_SENTINEL;

  createEffect(
    () => selectedPrincipalId(),
    (pid) => {
      if (pid === 'owner') return;
      if (pid === NEW_MEMBER_SENTINEL) {
        setDisplayName('');
        setPreset('family');
        setBotGrants({});
        setGroupGrants({});
        setFlowGrants({});
        setCanToggleSchedules(false);
        setCapabilities(defaultCapabilitiesForPreset('family'));
        setReceiveAuthorizedFlowResults(false);
        setDailyTokenDraft('');
        setMonthlyUsdDraft('');
        return;
      }
      const existing = props.principals.find((p) => p.id === pid);
      if (!existing) return;
      setDisplayName(existing.displayName);
      setPreset(existing.preset);
      setBotGrants({ ...existing.bots.grants });
      setGroupGrants({ ...(existing.groups?.grants ?? {}) });
      setFlowGrants({ ...existing.flows.grants });
      setCanToggleSchedules(existing.flows.canToggleSchedules);
      setCapabilities({ ...existing.capabilities });
      setReceiveAuthorizedFlowResults(existing.notifications.receiveAuthorizedFlowResults);
      setDailyTokenDraft(existing.quota?.dailyTokenLimit ? String(existing.quota.dailyTokenLimit) : '');
      setMonthlyUsdDraft(existing.quota?.monthlyUsdHardCap ? String(existing.quota.monthlyUsdHardCap) : '');
    },
  );

  function applyPreset(nextPreset: PrincipalRolePreset) {
    setPreset(nextPreset);
    if (nextPreset === 'viewer' || nextPreset === 'family') {
      setCapabilities(defaultCapabilitiesForPreset(nextPreset));
      if (nextPreset === 'viewer') {
        setCanToggleSchedules(false);
        setBotGrants((prev) => {
          const next: Record<string, BotGrantMode> = {};
          for (const [id, mode] of Object.entries(prev)) {
            if (mode !== 'none') next[id] = 'read_only';
          }
          return next;
        });
        setFlowGrants((prev) => {
          const next: Record<string, FlowGrantMode> = {};
          for (const [id, mode] of Object.entries(prev)) {
            if (mode !== 'none') next[id] = 'view_results';
          }
          return next;
        });
      }
    }
  }

  function setBotMode(botId: string, mode: BotGrantMode) {
    setBotGrants((prev) => {
      const next = { ...prev };
      if (mode === 'none') delete next[botId];
      else next[botId] = mode;
      return next;
    });
  }

  function setGroupMode(groupChatId: string, mode: GroupGrantMode) {
    setGroupGrants((prev) => {
      const next = { ...prev };
      if (mode === 'none') delete next[groupChatId];
      else next[groupChatId] = mode;
      return next;
    });
    // Automatically ensure member BOTs receive at least matching read/chat grant so the shared group works seamlessly.
    if (mode !== 'none') {
      const gc = (props.groupChats ?? []).find((g) => g.id === groupChatId);
      if (gc) {
        const minBotMode: BotGrantMode = mode === 'read_only' ? 'read_only' : 'chat_isolated';
        setBotGrants((prev) => {
          const next = { ...prev };
          for (const botId of gc.memberBotIds) {
            if (!next[botId] || next[botId] === 'none') {
              next[botId] = minBotMode;
            }
          }
          return next;
        });
      }
    }
  }

  function setFlowMode(flowId: string, mode: FlowGrantMode) {
    setFlowGrants((prev) => {
      const next = { ...prev };
      if (mode === 'none') delete next[flowId];
      else next[flowId] = mode;
      return next;
    });
  }

  const canSubmit = () => {
    if (props.pending) return false;
    if (isOwnerSelected()) return true;
    return displayName().trim().length > 0;
  };

  async function handleSave() {
    if (!canSubmit()) return;
    if (isOwnerSelected()) {
      await props.onSave({ assignPrincipalId: 'owner' });
      props.onClose();
      return;
    }

    const dailyTokens = Number.parseInt(dailyTokenDraft().trim(), 10);
    const monthlyUsd = Number.parseFloat(monthlyUsdDraft().trim());
    const quota: PrincipalAclPolicyView['quota'] = {};
    if (Number.isFinite(dailyTokens) && dailyTokens > 0) quota.dailyTokenLimit = dailyTokens;
    if (Number.isFinite(monthlyUsd) && monthlyUsd > 0) quota.monthlyUsdHardCap = monthlyUsd;

    const existing = selectedPolicy();
    await props.onSave({
      ...(existing && existing.id !== props.currentPrincipalId ? { assignPrincipalId: existing.id } : {}),
      savePrincipal: {
        ...(existing ? { id: existing.id, expectedVersion: existing.version } : {}),
        displayName: displayName().trim(),
        preset: preset(),
        bots: { grants: botGrants() },
        groups: { grants: groupGrants() },
        flows: {
          grants: flowGrants(),
          canToggleSchedules: canToggleSchedules(),
        },
        capabilities: capabilities(),
        notifications: {
          receiveOwnRunResults: true,
          receiveAuthorizedFlowResults: receiveAuthorizedFlowResults(),
          receiveApprovals: capabilities().approvalAuthority === 'low_risk_self_only',
        },
        quota: Object.keys(quota).length > 0 ? quota : null,
      },
    });
    props.onClose();
  }

  return (
    <Modal
      title={tr(`Permissions · ${props.deviceName}`, `访问权限 · ${props.deviceName}`)}
      class="remote-acl-modal"
      onClose={props.onClose}
    >
      <div class="remote-acl-layout" data-testid="principal-acl-drawer">
        <div class="remote-acl-body">
          {/* Assignment target */}
          <div class="remote-acl-section">
            <div class="setting-row">
              <div class="setting-label">
                <span>{tr('Assigned member', '所属成员')}</span>
                <small class="muted">
                  {tr(
                    'Devices under the same member share their isolated sessions and permissions.',
                    '归入同一成员的手机和电脑共用该成员的独立会话与权限策略。',
                  )}
                </small>
              </div>
              <select
                class="setting-select"
                aria-label={tr('Assigned member', '所属成员')}
                value={selectedPrincipalId()}
                onChange={(e) => setSelectedPrincipalId(e.currentTarget.value)}
              >
                <For each={props.principals}>
                  {(p) => (
                    <option value={p.id}>
                      {p.id === 'owner'
                        ? tr(`${p.displayName} (Full host access)`, `${p.displayName}（本机完全控制）`)
                        : `${p.displayName} (${p.preset})`}
                    </option>
                  )}
                </For>
                <option value={NEW_MEMBER_SENTINEL}>{tr('+ New member…', '+ 新建本地成员…')}</option>
              </select>
            </div>

            <Show when={isOwnerSelected()}>
              <p class="muted remote-acl-note">
                {tr(
                  'Owner devices have full access to all BOTs, Flows, memories, and tool approvals on this host.',
                  '本人设备拥有本机全部 BOT、流程、记忆与工具审批的完整访问权。',
                )}
              </p>
            </Show>
          </div>

          <Show when={!isOwnerSelected()}>
            {/* Member identity & role preset */}
            <div class="remote-acl-section">
              <div class="setting-row">
                <div class="setting-label">
                  <span>{tr('Member name', '成员名称')}</span>
                </div>
                <input
                  type="text"
                  class="setting-input"
                  maxlength={64}
                  placeholder={tr('e.g. Mom, Partner', '例如：妈妈、伴侣')}
                  value={displayName()}
                  aria-label={tr('Member name', '成员名称')}
                  onInput={(e) => setDisplayName(e.currentTarget.value)}
                />
              </div>

              <div class="setting-row">
                <div class="setting-label">
                  <span>{tr('Role preset', '角色模板')}</span>
                </div>
                <ChoiceGroup
                  label={tr('Role preset', '角色模板')}
                  value={preset()}
                  items={[
                    { value: 'family' as PrincipalRolePreset, label: tr('Family', '家人共享') },
                    { value: 'viewer' as PrincipalRolePreset, label: tr('Read-only', '只读') },
                    { value: 'custom' as PrincipalRolePreset, label: tr('Custom', '自定义') },
                  ]}
                  onChange={(next) => applyPreset(next)}
                />
              </div>
            </div>

            {/* Authorized BOTs */}
            <div class="remote-acl-section">
              <div class="remote-acl-section-head">
                <h4>{tr('Allowed BOTs', '可访问的 BOT')}</h4>
                <small class="muted">
                  {tr('Default-deny: newly created BOTs remain invisible.', '默认拒绝：后续新建的 BOT 不会自动可见。')}
                </small>
              </div>
              <Show
                when={props.bots.length > 0}
                fallback={
                  <p class="muted remote-acl-note">{tr('No active BOTs on this host.', '本机暂无可用 BOT。')}</p>
                }
              >
                <ul class="remote-acl-list">
                  <For each={props.bots}>
                    {(bot) => {
                      const mode = () => botGrants()[bot.id] ?? 'none';
                      const sensitive = () => mode() !== 'none' && isSensitiveSharedBot(bot);
                      return (
                        <li class="remote-acl-item">
                          <div class="remote-acl-item-top">
                            <span class="remote-acl-item-name">{bot.name}</span>
                            <select
                              class="setting-select remote-acl-mode-select"
                              aria-label={bot.name}
                              value={mode()}
                              onChange={(e) => setBotMode(bot.id, e.currentTarget.value as BotGrantMode)}
                            >
                              <option value="none">{tr('No access', '不可见')}</option>
                              <option value="read_only">{tr('Read only', '仅查看')}</option>
                              <option value="chat_isolated">
                                {tr('Chat · Private sessions', '对话 · 私有会话隔离')}
                              </option>
                              <option value="chat_shared">{tr('Chat · Shared sessions', '对话 · 协作共享会话')}</option>
                              <option value="dedicated">{tr('Dedicated BOT', '专属 BOT')}</option>
                            </select>
                          </div>
                          <Show when={sensitive()}>
                            <p class="remote-acl-warn">
                              <Icon name="shield" />
                              <span>
                                {tr(
                                  'This BOT has a local directory or trusted policy; family runs still require your approval for tools and block global MCP.',
                                  '该 BOT 绑定了本地目录或自动授权策略，家人使用时仍强制由你确认工具操作并屏蔽全局 MCP。',
                                )}
                              </span>
                            </p>
                          </Show>
                        </li>
                      );
                    }}
                  </For>
                </ul>
              </Show>
            </div>

            {/* Authorized Group Chats */}
            <Show when={(props.groupChats ?? []).length > 0}>
              <div class="remote-acl-section">
                <div class="remote-acl-section-head">
                  <h4>{tr('Allowed Group Chats', '可访问的多 BOT 群聊')}</h4>
                  <small class="muted">
                    {tr(
                      'Only member BOTs also authorized above can respond inside a shared group.',
                      '仅上方同时授权的成员 BOT 可在共享群聊中可见并响应，防止越权调用。',
                    )}
                  </small>
                </div>
                <ul class="remote-acl-list">
                  <For each={props.groupChats ?? []}>
                    {(gc) => {
                      const mode = () => groupGrants()[gc.id] ?? 'none';
                      return (
                        <li class="remote-acl-item">
                          <div class="remote-acl-item-top">
                            <span class="remote-acl-item-name">
                              {gc.name} ({gc.memberBotIds.length})
                            </span>
                            <select
                              class="setting-select remote-acl-mode-select"
                              aria-label={gc.name}
                              value={mode()}
                              onChange={(e) => setGroupMode(gc.id, e.currentTarget.value as GroupGrantMode)}
                            >
                              <option value="none">{tr('No access', '不可见')}</option>
                              <option value="read_only">{tr('Read only', '仅查看')}</option>
                              <option value="chat_isolated">
                                {tr('Chat · Private sessions', '对话 · 私有会话隔离')}
                              </option>
                              <option value="chat_shared">{tr('Chat · Shared sessions', '对话 · 协作共享会话')}</option>
                            </select>
                          </div>
                        </li>
                      );
                    }}
                  </For>
                </ul>
              </div>
            </Show>

            {/* Authorized Flows */}
            <div class="remote-acl-section">
              <div class="remote-acl-section-head">
                <h4>{tr('Allowed Flows', '可访问的流程')}</h4>
              </div>
              <Show
                when={props.flows.length > 0}
                fallback={
                  <p class="muted remote-acl-note">{tr('No active Flows on this host.', '本机暂无可用流程。')}</p>
                }
              >
                <ul class="remote-acl-list">
                  <For each={props.flows}>
                    {(flow) => {
                      const mode = () => flowGrants()[flow.id] ?? 'none';
                      return (
                        <li class="remote-acl-item">
                          <div class="remote-acl-item-top">
                            <span class="remote-acl-item-name">{flow.name}</span>
                            <select
                              class="setting-select remote-acl-mode-select"
                              aria-label={flow.name}
                              value={mode()}
                              onChange={(e) => setFlowMode(flow.id, e.currentTarget.value as FlowGrantMode)}
                            >
                              <option value="none">{tr('No access', '不可见')}</option>
                              <option value="view_results">{tr('View results', '仅看结果')}</option>
                              <option value="run">{tr('Run & view', '可运行并查看')}</option>
                            </select>
                          </div>
                        </li>
                      );
                    }}
                  </For>
                </ul>
              </Show>
            </div>

            {/* Capabilities & Approval Routing */}
            <div class="remote-acl-section">
              <div class="remote-acl-section-head">
                <h4>{tr('Approval & capabilities', '审批与能力边界')}</h4>
              </div>

              <div class="setting-row">
                <div class="setting-label">
                  <span>{tr('Tool approval authority', '工具审批权')}</span>
                  <small class="muted">
                    {tr(
                      'High-risk (L1) operations are permanently restricted to the host owner.',
                      '高危（L1）操作永久禁止家人自批，始终交由本机主人确认。',
                    )}
                  </small>
                </div>
                <ChoiceGroup
                  label={tr('Tool approval authority', '工具审批权')}
                  value={capabilities().approvalAuthority}
                  items={[
                    { value: 'delegate_to_owner' as ApprovalAuthority, label: tr('Owner approves', '转交主人审批') },
                    { value: 'low_risk_self_only' as ApprovalAuthority, label: tr('Low-risk self', '仅低危自批') },
                    { value: 'none' as ApprovalAuthority, label: tr('Disabled', '禁止审批') },
                  ]}
                  onChange={(val) => setCapabilities((prev) => ({ ...prev, approvalAuthority: val }))}
                />
              </div>

              <div class="setting-row">
                <SwitchField
                  label={tr('Allow attachment upload', '允许上传附件')}
                  checked={capabilities().attachmentUpload}
                  onChange={(checked) => setCapabilities((prev) => ({ ...prev, attachmentUpload: checked }))}
                />
              </div>

              <div class="setting-row">
                <SwitchField
                  label={tr('Allow artifact download', '允许下载产物')}
                  checked={capabilities().artifactDownload}
                  onChange={(checked) => setCapabilities((prev) => ({ ...prev, artifactDownload: checked }))}
                />
              </div>

              <div class="setting-row">
                <SwitchField
                  label={tr('Allow switching BOT model', '允许切换 BOT 模型')}
                  checked={capabilities().canSelectBotModel}
                  onChange={(checked) => setCapabilities((prev) => ({ ...prev, canSelectBotModel: checked }))}
                />
              </div>

              <div class="setting-row">
                <SwitchField
                  label={tr('Allow toggling schedules', '允许启停定时')}
                  checked={canToggleSchedules()}
                  onChange={(checked) => setCanToggleSchedules(checked)}
                />
              </div>

              <div class="setting-row">
                <SwitchField
                  label={tr('Allow workspace browse & diff', '允许查看工作区文件与 Diff')}
                  checked={capabilities().workspaceBrowseAndDiff}
                  onChange={(checked) => setCapabilities((prev) => ({ ...prev, workspaceBrowseAndDiff: checked }))}
                />
              </div>

              <div class="setting-row">
                <SwitchField
                  label={tr(
                    'Allow host global MCP, Browser & Computer Use',
                    '允许调用宿主机全局 MCP / 浏览器 / 桌面操作',
                  )}
                  description={tr(
                    'Keep off for family sharing so members cannot access your logged-in browser or desktop.',
                    '家庭共享建议保持关闭，防止通过工具访问主人浏览器登录态或本机桌面。',
                  )}
                  checked={capabilities().allowHostMcpAndCua}
                  onChange={(checked) => setCapabilities((prev) => ({ ...prev, allowHostMcpAndCua: checked }))}
                />
              </div>

              <div class="setting-row">
                <SwitchField
                  label={tr('Notify on authorized Flow results', '接收已授权流程的结果推送')}
                  checked={receiveAuthorizedFlowResults()}
                  onChange={(checked) => setReceiveAuthorizedFlowResults(checked)}
                />
              </div>
            </div>

            {/* Optional Usage Quota */}
            <div class="remote-acl-section">
              <div class="remote-acl-section-head">
                <h4>{tr('Usage quota (optional)', '用量限额（可选）')}</h4>
              </div>
              <div class="remote-acl-quota-grid">
                <label class="field">
                  <span>{tr('Daily token limit', '每日 Token 上限')}</span>
                  <input
                    type="number"
                    min={0}
                    step={1000}
                    placeholder={tr('Unlimited', '不限制')}
                    value={dailyTokenDraft()}
                    onInput={(e) => setDailyTokenDraft(e.currentTarget.value)}
                  />
                </label>
                <label class="field">
                  <span>{tr('Monthly USD hard cap', '每月硬顶（USD）')}</span>
                  <input
                    type="number"
                    min={0}
                    step={1}
                    placeholder={tr('Unlimited', '不限制')}
                    value={monthlyUsdDraft()}
                    onInput={(e) => setMonthlyUsdDraft(e.currentTarget.value)}
                  />
                </label>
              </div>
            </div>
          </Show>
        </div>

        <footer class="remote-acl-footer">
          <Action onClick={props.onClose}>{t('cancel')}</Action>
          <Action primary disabled={!canSubmit()} onClick={() => void handleSave()}>
            {isNewMember() ? tr('Create & apply', '创建并应用') : tr('Save & apply immediately', '保存并立即生效')}
          </Action>
        </footer>
      </div>
    </Modal>
  );
}
