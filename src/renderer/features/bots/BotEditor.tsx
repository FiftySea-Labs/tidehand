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
  { id: 'coral', labelKey: 'desktop.bots.tone.coral' as const },
  { id: 'slate', labelKey: 'desktop.bots.tone.slate' as const },
  { id: 'sage', labelKey: 'desktop.bots.tone.sage' as const },
  { id: 'amber', labelKey: 'desktop.bots.tone.amber' as const },
  { id: 'ink', labelKey: 'desktop.bots.tone.ink' as const },
] as const;

export function BotEditor(props: { bot?: Bot; onSave: (bot: Bot) => void }) {
  const { t, i18nT } = usePreferences();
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
        <span>{i18nT('desktop.bots.appearance')}</span>
        <div class="avatar-tone-picker" role="radiogroup" aria-label={i18nT('desktop.bots.avatarColor')}>
          <For each={AVATAR_TONES}>
            {(tone) => (
              <button
                type="button"
                class={`tone-swatch tone-swatch-${tone.id}`}
                aria-checked={avatarColor() === tone.id ? 'true' : 'false'}
                role="radio"
                title={i18nT(tone.labelKey)}
                onClick={() => setAvatarColor(tone.id)}
              />
            )}
          </For>
        </div>
      </div>
      <Field label={t('name')} required value={name()} onInput={setName} />
      <Field
        label={i18nT('desktop.bots.summary')}
        value={summary()}
        onInput={setSummary}
        placeholder={i18nT('desktop.bots.optionalShortDescriptionShownIn')}
      />
      <Field label={i18nT('desktop.bots.instructions')} required multiline rows={4} value={role()} onInput={setRole} />
      <LocalPathField
        label={i18nT('desktop.bots.workspaceFolder')}
        choices={['directory']}
        value={workspacePath()}
        onChange={setWorkspacePath}
        placeholder={
          props.bot
            ? i18nT('desktop.bots.optionalFolderLoadsAgentsMd')
            : i18nT('desktop.bots.optionalAutoCreatesADedicated')
        }
      />
      <div class="field">
        <span>{i18nT('desktop.bots.permissionPolicy')}</span>
        <ChoiceGroup<BotPermissionPolicy>
          label={i18nT('desktop.bots.permissionPolicy')}
          value={permissionPolicy()}
          items={[
            { value: 'ask', label: i18nT('desktop.bots.ask') },
            { value: 'workspace_auto', label: i18nT('desktop.bots.workspaceAuto') },
            { value: 'trusted', label: i18nT('desktop.bots.trusted') },
          ]}
          onChange={setPermissionPolicy}
        />
      </div>
      <div class="field">
        <div class="starter-editor-head">
          <span>{i18nT('desktop.bots.starterPromptsUpTo4')}</span>
          <Show when={starterPrompts().length < 4}>
            <button type="button" class="text-link" onClick={addStarter}>
              {i18nT('desktop.bots.addPrompt')}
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
                    placeholder={i18nT('desktop.bots.eGSummarizeTodaysPriorities')}
                    onInput={(e) => updateStarter(index(), e.currentTarget.value)}
                  />
                  <button
                    type="button"
                    class="mini-icon-btn"
                    aria-label={i18nT('desktop.bots.removeStarterPrompt')}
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
  const { t, tr, i18nT } = usePreferences();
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
    <Modal title={i18nT('desktop.bots.deleteBotPermanently')} onClose={props.onClose}>
      <div class="live-stack">
        <p>
          {i18nT('desktop.bots.permanentlyDeleteThisActionCannot', { name: props.bot.name })}
        </p>
        <Loading active={preview.loading()} />
        <Show when={preview.data()}>
          {(info) => (
            <div class="live-stack">
              <p class="muted">
                {i18nT('desktop.bots.willRemoveConversationSMessage', { sessionCount: info().sessionCount, messageCount: info().messageCount, scheduleCount: info().scheduleCount })}
                {info().groupChatCount > 0
                  ? i18nT('desktop.bots.itWillAlsoBeRemoved', { groupChatCount: info().groupChatCount })
                  : ''}
              </p>
              <Show when={info().activeRunCount > 0}>
                <p class="danger-link">
                  {i18nT('desktop.bots.activeRunSAreStill', { activeRunCount: info().activeRunCount })}
                </p>
              </Show>
              <Show when={info().hasDefaultWorkspace}>
                <CheckField
                  label={i18nT('desktop.bots.alsoDeleteTidehandDefaultIsolated')}
                  checked={deleteWorkspace()}
                  onChange={setDeleteWorkspace}
                />
              </Show>
              <Show when={info().isExternalWorkspace}>
                <p class="muted">
                  {i18nT('desktop.bots.yourManuallyBoundLocalFolder')}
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
            {delAction.pending() ? i18nT('desktop.bots.deleting') : i18nT('desktop.bots.deletePermanently')}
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
  const { t, tr, i18nT } = usePreferences();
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
                      {i18nT('common.action.restore')}
                    </Action>
                    <Action disabled={rowAction.pending()} onClick={() => setDeletingBot(bot)}>
                      {i18nT('desktop.bots.delete')}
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
                        {i18nT('desktop.bots.groupChat')} ·{' '}
                        {members()
                          .map((b) => b.name)
                          .join('、') || i18nT('desktop.bots.noActiveMembers')}
                      </span>
                    </span>
                  </a>
                  <Show when={view() === 'archived' && props.canManage !== false} fallback={<Icon name="next" />}>
                    <div class="live-actions">
                      <Action disabled={rowAction.pending()} onClick={() => restoreGroupItem(gc)}>
                        {i18nT('common.action.restore')}
                      </Action>
                      <Action disabled={rowAction.pending()} onClick={() => setDeletingGroup(gc)}>
                        {i18nT('desktop.bots.delete')}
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
            title={i18nT('desktop.bots.deleteGroupChatPermanently')}
            onClose={() => setDeletingGroup(undefined)}
          >
            <div class="live-stack">
              <p>
                {i18nT('desktop.bots.permanentlyDeleteGroupChatAnd', { name: gc.name })}
              </p>
              <ErrorNotice error={rowAction.error()} />
              <div class="dialog-footer-actions">
                <Action onClick={() => setDeletingGroup(undefined)}>{t('cancel')}</Action>
                <Action primary disabled={rowAction.pending()} onClick={() => confirmDeleteGroup(gc)}>
                  {rowAction.pending() ? i18nT('desktop.bots.deleting') : i18nT('desktop.bots.deletePermanently')}
                </Action>
              </div>
            </div>
          </Modal>
        )}
      </Show>
    </section>
  );
}
