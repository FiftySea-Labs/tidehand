import { createMemo, createSignal, For, Show } from 'solid-js';
import { createHostAction, invoke, refreshHostViews } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup } from '../../ui/components';
import { ErrorNotice } from '../../ui/live';
import { Avatar } from '../bots/Avatar';
import type { Bot } from '../bots/live-types';
import type { BotGroup, GroupChat, GroupDefaultResponder } from './live-types';

/**
 * Create a new multi-BOT Group Chat, or invite additional BOTs starting from a 1:1 BOT.
 */
export function GroupCreateForm(props: {
  bots: readonly Bot[];
  botGroups?: readonly BotGroup[];
  sourceBotId?: string;
  sourceSessionId?: string;
  onCreated: (groupChat: GroupChat) => void;
  onCancel?: () => void;
}) {
  const { t, tr } = usePreferences();
  const activeBots = createMemo(() => props.bots.filter((b) => !b.archived));
  const initialSelected = props.sourceBotId ? [props.sourceBotId] : [];
  const [selectedIds, setSelectedIds] = createSignal<string[]>(initialSelected);
  const [name, setName] = createSignal('');
  const [leadBotId, setLeadBotId] = createSignal<string>(props.sourceBotId ?? '');
  const [defaultResponder, setDefaultResponder] = createSignal<GroupDefaultResponder>('lead');
  const [groupId, setGroupId] = createSignal<string>(
    props.sourceBotId ? (activeBots().find((b) => b.id === props.sourceBotId)?.groupId ?? '') : '',
  );
  const [instructions, setInstructions] = createSignal('');
  const [includeRecentSummary, setIncludeRecentSummary] = createSignal(Boolean(props.sourceSessionId));
  const action = createHostAction();

  const selectedBots = createMemo(() =>
    selectedIds()
      .map((id) => activeBots().find((b) => b.id === id))
      .filter((b): b is Bot => Boolean(b)),
  );

  const effectiveLeadId = () => {
    const cur = leadBotId();
    if (cur && selectedIds().includes(cur)) return cur;
    return selectedIds()[0] ?? '';
  };

  const suggestedName = () => {
    const list = selectedBots();
    if (list.length === 0) return '';
    return list
      .slice(0, 3)
      .map((b) => b.name)
      .join(' · ');
  };

  function toggleMember(botId: string) {
    if (props.sourceBotId && botId === props.sourceBotId) return;
    setSelectedIds((prev) => {
      if (prev.includes(botId)) return prev.filter((id) => id !== botId);
      if (prev.length >= 8) return prev;
      return [...prev, botId];
    });
  }

  function submit(event: Event) {
    event.preventDefault();
    const members = selectedIds();
    if (members.length < 1) return;
    const finalName = name().trim() || suggestedName();
    if (!finalName) return;

    if (props.sourceBotId) {
      void action.execute(
        () =>
          invoke<{ groupChat: GroupChat }>('groupChats.createFromBot', {
            sourceBotId: props.sourceBotId,
            sourceSessionId: props.sourceSessionId,
            memberBotIds: members.filter((id) => id !== props.sourceBotId),
            name: finalName,
            defaultResponder: defaultResponder(),
            groupId: groupId() || undefined,
            instructions: instructions().trim() || undefined,
            includeRecentSummary: includeRecentSummary(),
          }),
        (res) => {
          refreshHostViews();
          props.onCreated(res.groupChat);
        },
      );
      return;
    }

    void action.execute(
      () =>
        invoke<GroupChat>('groupChats.save', {
          name: finalName,
          memberBotIds: members,
          leadBotId: effectiveLeadId() || undefined,
          defaultResponder: defaultResponder(),
          groupId: groupId() || undefined,
          instructions: instructions().trim() || undefined,
        }),
      (created) => {
        refreshHostViews();
        props.onCreated(created);
      },
    );
  }

  return (
    <form class="form group-create-form" onSubmit={submit}>
      <ErrorNotice error={action.error()} />

      <label class="field">
        <span>{tr('Group name', '群聊名称')}</span>
        <input
          type="text"
          maxlength={80}
          value={name()}
          placeholder={suggestedName() || tr('e.g. Architecture Review', '例如：架构评审群')}
          onInput={(e) => setName(e.currentTarget.value)}
        />
      </label>

      <div class="group-picker-block">
        <div class="group-picker-label">
          {tr(`Members (${selectedIds().length}/8)`, `群成员（${selectedIds().length}/8）`)}
        </div>
        <div class="group-picker-list">
          <For each={activeBots()}>
            {(bot) => {
              const checked = () => selectedIds().includes(bot.id);
              const locked = () => Boolean(props.sourceBotId && bot.id === props.sourceBotId);
              return (
                <label class={['group-picker-row', { 'is-selected': checked(), 'is-locked': locked() }]}>
                  <input
                    type="checkbox"
                    checked={checked()}
                    disabled={locked() || (!checked() && selectedIds().length >= 8)}
                    onChange={() => toggleMember(bot.id)}
                  />
                  <Avatar bot={bot} size="small" />
                  <span class="group-picker-copy">
                    <strong>{bot.name}</strong>
                    <span>{bot.summary || bot.role}</span>
                  </span>
                </label>
              );
            }}
          </For>
        </div>
      </div>

      <Show when={selectedBots().length > 1}>
        <label class="field">
          <span>{tr('Lead BOT', '主持 BOT')}</span>
          <select value={effectiveLeadId()} onChange={(e) => setLeadBotId(e.currentTarget.value)}>
            <For each={selectedBots()}>{(bot) => <option value={bot.id}>{bot.name}</option>}</For>
          </select>
        </label>
      </Show>

      <div class="field">
        <span>{tr('When nobody is @mentioned', '未 @ 成员时的响应规则')}</span>
        <ChoiceGroup
          label={tr('Default responder', '默认响应')}
          items={[
            { value: 'lead' as const, label: tr('Lead responds', '主持优先') },
            { value: 'mentions_only' as const, label: tr('Mentions only', '仅 @ 触发') },
          ]}
          value={defaultResponder() === 'mentions_only' ? 'mentions_only' : 'lead'}
          onChange={(next) => setDefaultResponder(next)}
        />
      </div>

      <Show when={(props.botGroups ?? []).length > 0}>
        <label class="field">
          <span>{tr('Sidebar group', '所属分组')}</span>
          <select value={groupId()} onChange={(e) => setGroupId(e.currentTarget.value)}>
            <option value="">{tr('Ungrouped', '未分组')}</option>
            <For each={props.botGroups ?? []}>{(group) => <option value={group.id}>{group.name}</option>}</For>
          </select>
        </label>
      </Show>

      <label class="field">
        <span>{tr('Shared group notes (read-only for BOTs)', '群共享说明（对 BOT 只读）')}</span>
        <textarea
          rows={3}
          maxlength={4000}
          value={instructions()}
          placeholder={tr('Optional shared context, goals, or output format…', '可选：群目标、背景约定或输出规范…')}
          onInput={(e) => setInstructions(e.currentTarget.value)}
        />
      </label>

      <Show when={props.sourceSessionId}>
        <label class="group-seed-checkbox">
          <input
            type="checkbox"
            checked={includeRecentSummary()}
            onChange={(e) => setIncludeRecentSummary(e.currentTarget.checked)}
          />
          <span>
            {tr(
              'Include summary of recent 10 messages (original 1:1 chat stays untouched)',
              '带入最近 10 条对话摘要作为背景（不修改原单聊）',
            )}
          </span>
        </label>
      </Show>

      <div class="form-actions">
        <Show when={props.onCancel}>
          <Action onClick={() => props.onCancel?.()}>{t('cancel')}</Action>
        </Show>
        <Action
          primary
          disabled={selectedIds().length < (props.sourceBotId ? 2 : 1) || action.pending()}
          onClick={submit}
        >
          {tr('Start group chat', '开始群聊')}
        </Action>
      </div>
    </form>
  );
}
