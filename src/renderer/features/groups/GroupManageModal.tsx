import { createSignal, For, Show } from 'solid-js';
import { createHostAction, invoke, refreshHostViews } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Action } from '../../ui/components';
import { ErrorNotice } from '../../ui/live';
import { Avatar } from '../bots/Avatar';
import type { Bot } from '../bots/live-types';
import { GroupAvatar } from './GroupAvatar';
import type { BotGroup, GroupChat, SidebarItemRef } from './live-types';

/**
 * Minimalist form for creating or renaming a flat BOT sidebar group (P0-A).
 */
export function GroupManageForm(props: {
  existing?: BotGroup;
  bots?: readonly Bot[];
  groupChats?: readonly GroupChat[];
  onDone: (group: BotGroup) => void;
  onCancel?: () => void;
}) {
  const { t, tr } = usePreferences();
  const [name, setName] = createSignal(props.existing?.name ?? '');
  const [selectedRefs, setSelectedRefs] = createSignal<SidebarItemRef[]>([]);
  const action = createHostAction();

  const activeBots = () => (props.bots ?? []).filter((b) => !b.archived);
  const activeGroupChats = () => (props.groupChats ?? []).filter((g) => !g.archived);
  const botsById = () => new Map(activeBots().map((b) => [b.id, b]));

  function isSelected(kind: 'bot' | 'group', id: string) {
    return selectedRefs().some((r) => r.kind === kind && r.id === id);
  }

  function toggleRef(kind: 'bot' | 'group', id: string) {
    setSelectedRefs((prev) => {
      const exists = prev.some((r) => r.kind === kind && r.id === id);
      if (exists) return prev.filter((r) => !(r.kind === kind && r.id === id));
      return [...prev, { kind, id }];
    });
  }

  function submit(event: Event) {
    event.preventDefault();
    const trimmed = name().trim();
    if (!trimmed) return;
    if (props.existing) {
      void action.execute(
        () =>
          invoke<BotGroup>('botGroups.rename', {
            id: props.existing!.id,
            expectedVersion: props.existing!.version,
            name: trimmed,
          }),
        (saved) => {
          refreshHostViews();
          props.onDone(saved);
        },
      );
      return;
    }
    void action.execute(
      () =>
        invoke<BotGroup>('botGroups.create', {
          name: trimmed,
          initialMembers: selectedRefs(),
        }),
      (created) => {
        refreshHostViews();
        props.onDone(created);
      },
    );
  }

  return (
    <form class="form group-manage-form" onSubmit={submit}>
      <ErrorNotice error={action.error()} />
      <label class="field">
        <span>{tr('Group name', '分组名称')}</span>
        <input
          type="text"
          maxlength={40}
          value={name()}
          placeholder={tr('e.g. Engineering, Writing, Family', '例如：研发、写作、家庭')}
          onInput={(e) => setName(e.currentTarget.value)}
          autofocus
        />
      </label>

      <Show when={!props.existing && (activeBots().length > 0 || activeGroupChats().length > 0)}>
        <div class="group-picker-block">
          <div class="group-picker-label">
            {tr('Include BOTs or group chats (optional)', '加入 BOT 或群聊（可选）')}
          </div>
          <div class="group-picker-list">
            <For each={activeBots()}>
              {(bot) => (
                <label class={['group-picker-row', { 'is-selected': isSelected('bot', bot.id) }]}>
                  <input
                    type="checkbox"
                    checked={isSelected('bot', bot.id)}
                    onChange={() => toggleRef('bot', bot.id)}
                  />
                  <Avatar bot={bot} size="small" />
                  <span class="group-picker-copy">
                    <strong>{bot.name}</strong>
                    <span>{bot.summary || bot.role}</span>
                  </span>
                </label>
              )}
            </For>
            <For each={activeGroupChats()}>
              {(gc) => {
                const members = gc.memberBotIds.map((id) => botsById().get(id)).filter((b): b is Bot => Boolean(b));
                return (
                  <label class={['group-picker-row', { 'is-selected': isSelected('group', gc.id) }]}>
                    <input
                      type="checkbox"
                      checked={isSelected('group', gc.id)}
                      onChange={() => toggleRef('group', gc.id)}
                    />
                    <GroupAvatar members={members} size="small" />
                    <span class="group-picker-copy">
                      <strong>{gc.name}</strong>
                      <span>{tr(`${gc.memberBotIds.length} BOTs`, `${gc.memberBotIds.length} 位 BOT`)}</span>
                    </span>
                  </label>
                );
              }}
            </For>
          </div>
        </div>
      </Show>

      <div class="form-actions">
        <Show when={props.onCancel}>
          <Action onClick={() => props.onCancel?.()}>{t('cancel')}</Action>
        </Show>
        <Action primary disabled={!name().trim() || action.pending()} onClick={submit}>
          {props.existing ? t('save') : tr('Create group', '创建分组')}
        </Action>
      </div>
    </form>
  );
}
