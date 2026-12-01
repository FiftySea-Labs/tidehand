import { createSignal, For, Show } from 'solid-js';
import { createHostAction, createHostQuery, invoke, refreshHostViews } from '../../app/host';
import { href } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup, Empty, Field, Modal, PageHead } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { CheckField, ErrorNotice, LiveForm, Loading } from '../../ui/live';
import { LocalPathField } from '../../ui/LocalPathField';
import { GroupAvatar } from '../groups/GroupAvatar';
import type { GroupChat } from '../groups/live-types';
import { Avatar } from './Avatar';
import type { Bot, BotPermissionPolicy } from './live-types';

const AVATAR_TONES = [
  { id: 'coral', en: 'Coral', zh: '珊瑚' },
  { id: 'slate', en: 'Slate', zh: '石板' },
  { id: 'sage', en: 'Sage', zh: '苔绿' },
  { id: 'amber', en: 'Amber', zh: '琥珀' },
  { id: 'ink', en: 'Ink', zh: '墨黑' },
] as const;

export function BotEditor(props: { bot?: Bot; onSave: (bot: Bot) => void }) {
  const { t, tr } = usePreferences();
  const [name, setName] = createSignal(props.bot?.name ?? '');
  const [summary, setSummary] = createSignal(props.bot?.summary ?? '');
  const [role, setRole] = createSignal(props.bot?.role ?? '');
  const [avatarColor, setAvatarColor] = createSignal(props.bot?.avatarColor ?? 'coral');
  const [workspacePath, setWorkspacePath] = createSignal(props.bot?.workspacePath ?? '');
  const [permissionPolicy, setPermissionPolicy] = createSignal<BotPermissionPolicy>(
    props.bot?.permissionPolicy ?? 'workspace_auto',
  );
  const [starterPrompts, setStarterPrompts] = createSignal<string[]>(props.bot?.starterPrompts ?? []);

  function updateStarter(index: number, value: string) {
    setStarterPrompts((items) => items.map((item, i) => (i === index ? value : item)));
  }

  function addStarter() {
    setStarterPrompts((items) => (items.length >= 4 ? items : [...items, '']));
  }

  function removeStarter(index: number) {
    setStarterPrompts((items) => items.filter((_, i) => i !== index));
  }

  return (
    <LiveForm
      disabled={!name().trim() || !role().trim()}
      onSubmit={() =>
        invoke<Bot>('bots.save', {
          id: props.bot?.id,
          expectedVersion: props.bot?.version,
          name: name().trim(),
          summary: summary().trim(),
          role: role().trim(),
          avatarColor: avatarColor(),
          workspacePath: workspacePath().trim(),
          permissionPolicy: permissionPolicy(),
          starterPrompts: starterPrompts()
            .map((s) => s.trim())
            .filter(Boolean)
            .slice(0, 4),
        })
      }
      onSuccess={(result) => props.onSave(result as Bot)}
    >
      <div class="field">
        <span>{tr('Appearance', '外观标识')}</span>
        <div class="avatar-tone-picker" role="radiogroup" aria-label={tr('Avatar color', '头像色系')}>
          <For each={AVATAR_TONES}>
            {(tone) => (
              <button
                type="button"
                class={`tone-swatch tone-swatch-${tone.id}`}
                aria-checked={avatarColor() === tone.id ? 'true' : 'false'}
                role="radio"
                title={tr(tone.en, tone.zh)}
                onClick={() => setAvatarColor(tone.id)}
              />
            )}
          </For>
        </div>
      </div>
      <Field label={t('name')} required value={name()} onInput={setName} />
      <Field
        label={tr('Summary', '一句话简介')}
        value={summary()}
        onInput={setSummary}
        placeholder={tr(
          'Optional short description shown in sidebar and visible to peer BOTs',
          '可选，显示在侧栏与详情，并供其他 BOT 了解职责',
        )}
      />
      <Field label={tr('Instructions', '人设与指令')} required multiline rows={4} value={role()} onInput={setRole} />
      <LocalPathField
        label={tr('Workspace folder', '默认工作区目录')}
        choices={['directory']}
        value={workspacePath()}
        onChange={setWorkspacePath}
        placeholder={
          props.bot
            ? tr('Optional folder (loads AGENTS.md automatically)', '可选，绑定后自动加载目录内 AGENTS.md')
            : tr(
                'Optional — auto-creates a dedicated workspace folder if blank',
                '留空将自动在默认目录创建该 Agent 专属工作区',
              )
        }
      />
      <div class="field">
        <span>{tr('Permission policy', '权限策略')}</span>
        <ChoiceGroup<BotPermissionPolicy>
          label={tr('Permission policy', '权限策略')}
          value={permissionPolicy()}
          items={[
            { value: 'ask', label: tr('Ask', '谨慎询问') },
            { value: 'workspace_auto', label: tr('Workspace auto', '工作区自动') },
            { value: 'trusted', label: tr('Trusted', '高信任') },
          ]}
          onChange={setPermissionPolicy}
        />
      </div>
      <div class="field">
        <div class="starter-editor-head">
          <span>{tr('Starter prompts (up to 4)', '快捷开场白（最多 4 条）')}</span>
          <Show when={starterPrompts().length < 4}>
            <button type="button" class="text-link" onClick={addStarter}>
              {tr('+ Add prompt', '+ 添加开场白')}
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
                    placeholder={tr('e.g. Summarize today’s priorities', '例如：帮我梳理今天的工作优先级')}
                    onInput={(e) => updateStarter(index(), e.currentTarget.value)}
                  />
                  <button
                    type="button"
                    class="mini-icon-btn"
                    aria-label={tr('Remove starter prompt', '移除开场白')}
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
  const { t, tr } = usePreferences();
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
    <Modal title={tr('Delete BOT permanently', '永久删除 BOT')} onClose={props.onClose}>
      <div class="live-stack">
        <p>
          {tr(
            `Permanently delete "${props.bot.name}"? This action cannot be undone.`,
            `确定永久删除「${props.bot.name}」？此操作不可恢复。`,
          )}
        </p>
        <Loading active={preview.loading()} />
        <Show when={preview.data()}>
          {(info) => (
            <div class="live-stack">
              <p class="muted">
                {tr(
                  `Will remove ${info().sessionCount} conversation(s), ${info().messageCount} message(s), and ${info().scheduleCount} schedule(s).`,
                  `将一并清理 ${info().sessionCount} 个会话、${info().messageCount} 条消息与 ${info().scheduleCount} 条定时规则。`,
                )}
                {info().groupChatCount > 0
                  ? tr(
                      ` It will also be removed from ${info().groupChatCount} group chat(s).`,
                      ` 同时会从 ${info().groupChatCount} 个关联群聊中移除该成员。`,
                    )
                  : ''}
              </p>
              <Show when={info().activeRunCount > 0}>
                <p class="danger-link">
                  {tr(
                    `${info().activeRunCount} active run(s) are still in progress. Stop them before deleting.`,
                    `当前仍有 ${info().activeRunCount} 项进行中的运行，请先停止后再删除。`,
                  )}
                </p>
              </Show>
              <Show when={info().hasDefaultWorkspace}>
                <CheckField
                  label={tr(
                    'Also delete TideHand default isolated workspace folder',
                    '同时删除搭把手默认隔离工作区文件夹',
                  )}
                  checked={deleteWorkspace()}
                  onChange={setDeleteWorkspace}
                />
              </Show>
              <Show when={info().isExternalWorkspace}>
                <p class="muted">
                  {tr(
                    'Your manually bound local folder on disk will NOT be deleted.',
                    '该 BOT 绑定的本机外部项目文件夹不会被删除。',
                  )}
                </p>
              </Show>
            </div>
          )}
        </Show>
        <ErrorNotice error={preview.error() ?? delAction.error()} />
        <div class="dialog-footer-actions">
          <Action onClick={props.onClose}>{t('cancel')}</Action>
          <Action
            primary
            disabled={delAction.pending() || (preview.data()?.activeRunCount ?? 0) > 0}
            onClick={confirmDelete}
          >
            {delAction.pending() ? tr('Deleting…', '删除中…') : tr('Delete permanently', '永久删除')}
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
  const { t, tr } = usePreferences();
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
        title={t('bots')}
        actions={
          <Action primary icon="plus" onClick={props.onNew}>
            {t('newBot')}
          </Action>
        }
      />
      <ChoiceGroup
        label={t('bots')}
        items={[
          { value: 'active', label: t('active') },
          { value: 'archived', label: t('archived') },
        ]}
        value={view()}
        onChange={setView}
      />
      <ErrorNotice error={rowAction.error()} />
      <Show
        when={hasAny()}
        fallback={<Empty icon="chat" label={t(view() === 'archived' ? 'noArchivedBots' : 'noBots')} />}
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
                      {tr('Restore', '恢复')}
                    </Action>
                    <Action disabled={rowAction.pending()} onClick={() => setDeletingBot(bot)}>
                      {tr('Delete', '永久删除')}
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
                        {tr('Group chat', '多 BOT 群聊')} ·{' '}
                        {members()
                          .map((b) => b.name)
                          .join('、') || tr('No active members', '无活跃成员')}
                      </span>
                    </span>
                  </a>
                  <Show when={view() === 'archived' && props.canManage !== false} fallback={<Icon name="next" />}>
                    <div class="live-actions">
                      <Action disabled={rowAction.pending()} onClick={() => restoreGroupItem(gc)}>
                        {tr('Restore', '恢复')}
                      </Action>
                      <Action disabled={rowAction.pending()} onClick={() => setDeletingGroup(gc)}>
                        {tr('Delete', '永久删除')}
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
          <Modal
            title={tr('Delete group chat permanently', '永久删除群聊')}
            onClose={() => setDeletingGroup(undefined)}
          >
            <div class="live-stack">
              <p>
                {tr(
                  `Permanently delete group chat "${gc.name}" and all of its group conversations? Member BOTs themselves will not be deleted.`,
                  `确定永久删除群聊「${gc.name}」及其全部群聊历史？群内各个 BOT 本身不会被删除。`,
                )}
              </p>
              <ErrorNotice error={rowAction.error()} />
              <div class="dialog-footer-actions">
                <Action onClick={() => setDeletingGroup(undefined)}>{t('cancel')}</Action>
                <Action primary disabled={rowAction.pending()} onClick={() => confirmDeleteGroup(gc)}>
                  {rowAction.pending() ? tr('Deleting…', '删除中…') : tr('Delete permanently', '永久删除')}
                </Action>
              </div>
            </div>
          </Modal>
        )}
      </Show>
    </section>
  );
}
