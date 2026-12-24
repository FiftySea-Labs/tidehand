import { normalizeLocale } from '@tidehand/i18n';
import { createMemo, createSignal, For, Show } from 'solid-js';
import { defaultBotFallbackRole, localizeBotTemplates, type LocalizedBotTemplate } from '../../../shared/bot-templates';
import { createHostAction, createHostQuery, invoke, refreshHostViews } from '../../app/host';
import { href } from '../../app/navigation';
import { useRemoteContext } from '../../app/remote-context';
import { canEditBotAvatarForHost } from '../../app/remote-privilege-gates';
import { usePreferences } from '../../i18n/preferences';
import { createAvatarDraft } from '../../shared/avatar/avatar-draft';
import { AvatarPicker } from '../../shared/avatar/AvatarPicker';
import { Action, ChoiceGroup, Empty, Field, Modal, PageHead } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { CheckField, ErrorNotice, LiveForm, Loading } from '../../ui/live';
import { LocalPathField } from '../../ui/LocalPathField';
import { GroupAvatar } from '../groups/GroupAvatar';
import type { GroupChat } from '../groups/live-types';
import { Avatar } from './Avatar';
import type { Bot, BotPermissionPolicy } from './live-types';
import '../onboarding/onboarding.css';
import './bots.css';

export function BotEditor(props: { bot?: Bot; onSave: (bot: Bot) => void }) {
  const { t, language } = usePreferences();
  const remote = useRemoteContext();
  const [selectedTemplateId, setSelectedTemplateId] = createSignal<string | null>(null);
  const templates = createMemo(() => localizeBotTemplates(normalizeLocale(language())));
  const [name, setName] = createSignal(props.bot?.name ?? '');
  const [summary, setSummary] = createSignal(props.bot?.summary ?? '');
  const [role, setRole] = createSignal(props.bot?.role ?? '');
  const avatar = createAvatarDraft('bot', () => props.bot);
  const [workspacePath, setWorkspacePath] = createSignal(props.bot?.workspacePath ?? '');
  const [permissionPolicy, setPermissionPolicy] = createSignal<BotPermissionPolicy>(
    props.bot?.permissionPolicy ?? 'workspace_auto',
  );
  const [pendingPolicy, setPendingPolicy] = createSignal<BotPermissionPolicy | undefined>(undefined);
  const [starterPrompts, setStarterPrompts] = createSignal<string[]>(props.bot?.starterPrompts ?? []);

  const policyRank = (p?: BotPermissionPolicy) => (p === 'trusted' ? 2 : p === 'workspace_auto' ? 1 : 0);

  function handleSelectPermissionPolicy(next: BotPermissionPolicy) {
    if (next === permissionPolicy()) return;
    const basePolicy = props.bot?.permissionPolicy ?? 'workspace_auto';
    const isElevating = next === 'trusted' || (Boolean(props.bot) && policyRank(next) > policyRank(basePolicy));
    if (remote.isRemote() && isElevating && !remote.canElevatePrivilege()) {
      remote.notifyPrivilegeElevationUnavailable();
      return;
    }
    if (next === 'trusted' || (remote.isRemote() && isElevating)) {
      setPendingPolicy(next);
      return;
    }
    setPermissionPolicy(next);
  }

  function updateStarter(index: number, value: string) {
    setStarterPrompts((items) => items.map((item, i) => (i === index ? value : item)));
  }

  function addStarter() {
    setStarterPrompts((items) => (items.length >= 4 ? items : [...items, '']));
  }

  function removeStarter(index: number) {
    setStarterPrompts((items) => items.filter((_, i) => i !== index));
  }

  function applyTemplate(tpl: LocalizedBotTemplate) {
    setSelectedTemplateId(tpl.id);
    setName(tpl.name);
    setSummary(tpl.summary);
    setRole(tpl.role);
    setStarterPrompts([...tpl.starterPrompts]);
  }

  return (
    <LiveForm
      disabled={!name().trim()}
      onSubmit={() => {
        const lang = normalizeLocale(language());
        const effectiveRole = role().trim() || defaultBotFallbackRole(lang);
        const basePolicy = props.bot?.permissionPolicy ?? 'workspace_auto';
        const isElevating =
          permissionPolicy() === 'trusted' ||
          (Boolean(props.bot) && policyRank(permissionPolicy()) > policyRank(basePolicy));
        return invoke<Bot>('bots.save', {
          id: props.bot?.id,
          expectedVersion: props.bot?.version,
          name: name().trim(),
          summary: summary().trim(),
          role: effectiveRole,
          ...(avatar.choice() ? { avatar: avatar.choice() } : {}),
          workspacePath: workspacePath().trim(),
          permissionPolicy: permissionPolicy(),
          ...(isElevating ? { confirmedHighRisk: true } : {}),
          starterPrompts: starterPrompts()
            .map((s) => s.trim())
            .filter(Boolean)
            .slice(0, 4),
        });
      }}
      onSuccess={(result) => props.onSave(result as Bot)}
    >
      <Show when={!props.bot}>
        <div class="bot-template-row">
          <span class="bot-template-label">{t('desktop.onboarding.templatePickerLabel')}</span>
          <div class="bot-template-pills">
            <For each={templates()}>
              {(tpl) => (
                <button
                  type="button"
                  class={['bot-template-pill', { 'is-selected': selectedTemplateId() === tpl.id }]}
                  onClick={() => applyTemplate(tpl)}
                >
                  {tpl.name}
                </button>
              )}
            </For>
          </div>
        </div>
      </Show>
      <div class="field">
        <span>{t('desktop.bots.appearance')}</span>
        <AvatarPicker
          entity="bot"
          entityId={props.bot?.id ?? (name().trim() || 'new-bot')}
          name={name().trim() || 'B'}
          value={avatar.value()}
          disabled={!canEditBotAvatarForHost(remote.activeHost(), props.bot)}
          onChange={avatar.select}
        />
      </div>
      <Field label={t('desktop.base.name')} required value={name()} onInput={setName} />
      <Field
        label={t('desktop.bots.summary')}
        value={summary()}
        onInput={setSummary}
        placeholder={t('desktop.bots.optionalShortDescriptionShownIn')}
      />
      <Field
        label={t('desktop.bots.instructions')}
        multiline
        rows={4}
        value={role()}
        placeholder={t('desktop.onboarding.instructionsOptionalHint')}
        onInput={setRole}
      />
      <LocalPathField
        label={t('desktop.bots.workspaceFolder')}
        choices={['directory']}
        value={workspacePath()}
        onChange={setWorkspacePath}
        placeholder={
          props.bot ? t('desktop.bots.optionalFolderLoadsAgentsMd') : t('desktop.bots.optionalAutoCreatesADedicated')
        }
      />
      <div class="field">
        <span>{t('desktop.bots.permissionPolicy')}</span>
        <ChoiceGroup<BotPermissionPolicy>
          label={t('desktop.bots.permissionPolicy')}
          value={permissionPolicy()}
          items={[
            { value: 'ask', label: t('desktop.bots.ask') },
            { value: 'workspace_auto', label: t('desktop.bots.workspaceAuto') },
            { value: 'trusted', label: t('desktop.bots.trusted') },
          ]}
          onChange={handleSelectPermissionPolicy}
        />
      </div>
      <div class="field">
        <div class="starter-editor-head">
          <span>{t('desktop.bots.starterPromptsUpTo4')}</span>
          <Show when={starterPrompts().length < 4}>
            <button type="button" class="text-link" onClick={addStarter}>
              {t('desktop.bots.addPrompt')}
            </button>
          </Show>
        </div>
        <Show when={starterPrompts().length > 0}>
          <div class="starter-editor-list">
            <For each={starterPrompts()}>
              {(prompt, index) => (
                <div class="starter-editor-row">
                  <input
                    type="text"
                    maxlength={120}
                    value={prompt}
                    placeholder={t('desktop.bots.eGSummarizeTodaysPriorities')}
                    onInput={(e) => updateStarter(index(), e.currentTarget.value)}
                  />
                  <button
                    type="button"
                    class="mini-icon-btn"
                    aria-label={t('desktop.bots.removeStarterPrompt')}
                    onClick={() => removeStarter(index())}
                  >
                    <Icon name="close" />
                  </button>
                </div>
              )}
            </For>
          </div>
        </Show>
      </div>
      <Show when={pendingPolicy()}>
        {(targetPolicy) => (
          <Modal
            title={
              targetPolicy() === 'trusted'
                ? t('desktop.bots.enableTrustedPolicy')
                : t('desktop.bots.confirmPolicyElevationTitle')
            }
            onClose={() => setPendingPolicy(undefined)}
          >
            <div class="live-stack">
              <p>
                {targetPolicy() === 'trusted'
                  ? t('desktop.bots.trustedModeAllowsThisBot')
                  : t('desktop.execution.workspaceAutoElevationAllowsThisBot')}
              </p>
              <div class="dialog-footer-actions">
                <Action autoFocus onClick={() => setPendingPolicy(undefined)}>
                  {t('desktop.base.cancel')}
                </Action>
                <Action
                  primary={targetPolicy() !== 'trusted'}
                  danger={targetPolicy() === 'trusted'}
                  onClick={() => {
                    const next = targetPolicy();
                    setPendingPolicy(undefined);
                    setPermissionPolicy(next);
                  }}
                >
                  {targetPolicy() === 'trusted'
                    ? t('desktop.bots.enableTrusted')
                    : t('desktop.bots.confirmPolicyElevationAction')}
                </Action>
              </div>
            </div>
          </Modal>
        )}
      </Show>
    </LiveForm>
  );
}

export interface BotDeletePreview {
  botId: string;
  name: string;
  archived: boolean;
  sessionCount: number;
  messageCount: number;
  activeRunCount: number;
  scheduleCount: number;
  groupChatCount: number;
  hasDefaultWorkspace: boolean;
  isExternalWorkspace: boolean;
}

export function DeleteBotModal(props: { bot: Bot; onClose: () => void; onDeleted: () => void }) {
  const { t } = usePreferences();
  const preview = createHostQuery<BotDeletePreview>('bots.deletePreview', () => ({ id: props.bot.id }));
  const delAction = createHostAction();
  const [deleteWorkspace, setDeleteWorkspace] = createSignal(false);

  function confirmDelete() {
    void delAction.execute(
      () =>
        invoke('bots.delete', {
          id: props.bot.id,
          expectedVersion: props.bot.version,
          deleteDefaultWorkspace: deleteWorkspace(),
        }),
      () => {
        refreshHostViews();
        props.onDeleted();
      },
    );
  }

  return (
    <Modal title={t('desktop.bots.deleteBotPermanently')} onClose={props.onClose}>
      <div class="live-stack">
        <p>{t('desktop.bots.permanentlyDeleteThisActionCannot', { name: props.bot.name })}</p>
        <Loading active={preview.loading()} />
        <Show when={preview.data()}>
          {(info) => (
            <div class="live-stack">
              <p class="muted">
                {t('desktop.bots.willRemoveConversationSMessage', {
                  sessionCount: info().sessionCount,
                  messageCount: info().messageCount,
                  scheduleCount: info().scheduleCount,
                })}
                {info().groupChatCount > 0
                  ? t('desktop.bots.itWillAlsoBeRemoved', { groupChatCount: info().groupChatCount })
                  : ''}
              </p>
              <Show when={info().activeRunCount > 0}>
                <p class="danger-link">
                  {t('desktop.bots.activeRunSAreStill', { activeRunCount: info().activeRunCount })}
                </p>
              </Show>
              <Show when={info().hasDefaultWorkspace}>
                <CheckField
                  label={t('desktop.bots.alsoDeleteTidehandDefaultIsolated')}
                  checked={deleteWorkspace()}
                  onChange={setDeleteWorkspace}
                />
              </Show>
              <Show when={info().isExternalWorkspace}>
                <p class="muted">{t('desktop.bots.yourManuallyBoundLocalFolder')}</p>
              </Show>
            </div>
          )}
        </Show>
        <ErrorNotice error={preview.error() ?? delAction.error()} />
        <div class="dialog-footer-actions">
          <Action onClick={props.onClose}>{t('desktop.base.cancel')}</Action>
          <Action
            primary
            disabled={delAction.pending() || (preview.data()?.activeRunCount ?? 0) > 0}
            onClick={confirmDelete}
          >
            {delAction.pending() ? t('desktop.bots.deleting') : t('desktop.bots.deletePermanently')}
          </Action>
        </div>
      </div>
    </Modal>
  );
}

export function DesktopBotCatalog(props: {
  bots: Bot[];
  groupChats?: GroupChat[];
  canManage?: boolean;
  onNew: () => void;
  initial?: 'active' | 'archived';
}) {
  const { t } = usePreferences();
  const [view, setView] = createSignal<'active' | 'archived'>(props.initial ?? 'active');
  const [deletingBot, setDeletingBot] = createSignal<Bot>();
  const [deletingGroup, setDeletingGroup] = createSignal<GroupChat>();
  const rowAction = createHostAction();
  const visibleBots = () => props.bots.filter((bot) => bot.archived === (view() === 'archived'));
  const visibleGroups = () => (props.groupChats ?? []).filter((gc) => gc.archived === (view() === 'archived'));
  const botsById = () => new Map(props.bots.map((b) => [b.id, b]));
  const hasAny = () => visibleBots().length > 0 || visibleGroups().length > 0;

  function restoreBotItem(bot: Bot) {
    void rowAction.execute(
      () => invoke('bots.restore', { id: bot.id, expectedVersion: bot.version }),
      () => refreshHostViews(),
    );
  }

  function restoreGroupItem(gc: GroupChat) {
    void rowAction.execute(
      () => invoke('groupChats.restore', { groupChatId: gc.id, expectedVersion: gc.version }),
      () => refreshHostViews(),
    );
  }

  function confirmDeleteGroup(gc: GroupChat) {
    void rowAction.execute(
      () => invoke('groupChats.delete', { groupChatId: gc.id, expectedVersion: gc.version }),
      () => {
        setDeletingGroup(undefined);
        refreshHostViews();
      },
    );
  }

  return (
    <section class="page">
      <PageHead
        title={t('desktop.base.bots')}
        actions={
          <Action primary icon="plus" onClick={props.onNew}>
            {t('desktop.base.newBot')}
          </Action>
        }
      />
      <ChoiceGroup
        label={t('desktop.base.bots')}
        items={[
          { value: 'active', label: t('desktop.base.active') },
          { value: 'archived', label: t('desktop.base.archived') },
        ]}
        value={view()}
        onChange={setView}
      />
      <ErrorNotice error={rowAction.error()} />
      <Show
        when={hasAny()}
        fallback={
          <Empty icon="chat" label={t(view() === 'archived' ? 'desktop.base.noArchivedBots' : 'desktop.base.noBots')} />
        }
      >
        <div class="entry-list">
          <For each={visibleBots()}>
            {(bot) => (
              <div class="entry" style={{ 'justify-content': 'space-between' }}>
                <a
                  style={{ display: 'flex', 'align-items': 'center', gap: '12px', flex: 1, 'min-width': 0 }}
                  href={href(`bots/${bot.id}`)}
                >
                  <Avatar bot={bot} />
                  <span class="entry-copy">
                    <strong>{bot.name}</strong>
                    <span>{bot.summary || bot.role}</span>
                  </span>
                </a>
                <Show when={view() === 'archived' && props.canManage !== false} fallback={<Icon name="next" />}>
                  <div class="live-actions">
                    <Action disabled={rowAction.pending()} onClick={() => restoreBotItem(bot)}>
                      {t('common.action.restore')}
                    </Action>
                    <Action disabled={rowAction.pending()} onClick={() => setDeletingBot(bot)}>
                      {t('desktop.bots.delete')}
                    </Action>
                  </div>
                </Show>
              </div>
            )}
          </For>
          <For each={visibleGroups()}>
            {(gc) => {
              const members = () => gc.memberBotIds.map((id) => botsById().get(id)).filter((b): b is Bot => Boolean(b));
              return (
                <div class="entry" style={{ 'justify-content': 'space-between' }}>
                  <a
                    style={{ display: 'flex', 'align-items': 'center', gap: '12px', flex: 1, 'min-width': 0 }}
                    href={href(`groups/${gc.id}`)}
                  >
                    <GroupAvatar members={members()} size="medium" />
                    <span class="entry-copy">
                      <span class="sidebar-entry-title-row">
                        <strong>{gc.name}</strong>
                        <span class="sidebar-group-badge">{gc.memberBotIds.length}</span>
                      </span>
                      <span>
                        {t('desktop.bots.groupChat')} ·{' '}
                        {members()
                          .map((b) => b.name)
                          .join('、') || t('desktop.bots.noActiveMembers')}
                      </span>
                    </span>
                  </a>
                  <Show when={view() === 'archived' && props.canManage !== false} fallback={<Icon name="next" />}>
                    <div class="live-actions">
                      <Action disabled={rowAction.pending()} onClick={() => restoreGroupItem(gc)}>
                        {t('common.action.restore')}
                      </Action>
                      <Action disabled={rowAction.pending()} onClick={() => setDeletingGroup(gc)}>
                        {t('desktop.bots.delete')}
                      </Action>
                    </div>
                  </Show>
                </div>
              );
            }}
          </For>
        </div>
      </Show>

      <Show when={deletingBot()} keyed>
        {(bot) => (
          <DeleteBotModal
            bot={bot}
            onClose={() => setDeletingBot(undefined)}
            onDeleted={() => setDeletingBot(undefined)}
          />
        )}
      </Show>

      <Show when={deletingGroup()} keyed>
        {(gc) => (
          <Modal title={t('desktop.bots.deleteGroupChatPermanently')} onClose={() => setDeletingGroup(undefined)}>
            <div class="live-stack">
              <p>{t('desktop.bots.permanentlyDeleteGroupChatAnd', { name: gc.name })}</p>
              <ErrorNotice error={rowAction.error()} />
              <div class="dialog-footer-actions">
                <Action onClick={() => setDeletingGroup(undefined)}>{t('desktop.base.cancel')}</Action>
                <Action primary disabled={rowAction.pending()} onClick={() => confirmDeleteGroup(gc)}>
                  {rowAction.pending() ? t('desktop.bots.deleting') : t('desktop.bots.deletePermanently')}
                </Action>
              </div>
            </div>
          </Modal>
        )}
      </Show>
    </section>
  );
}
