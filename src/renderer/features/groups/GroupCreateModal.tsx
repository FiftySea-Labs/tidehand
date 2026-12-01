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
  const { t, i18nT } = usePreferences();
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
        <span>{i18nT('desktop.nav.groupName')}</span>
        <input
          type="text"
          maxlength={80}
          value={name()}
          placeholder={suggestedName() || i18nT('desktop.nav.eGArchitectureReview')}
          onInput={(e) => setName(e.currentTarget.value)}
        />
      </label>

      <div class="group-picker-block">
        <div class="group-picker-label">
          {i18nT('desktop.nav.members8', { count: selectedIds().length })}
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
          <span>{i18nT('desktop.nav.leadBot')}</span>
          <select value={effectiveLeadId()} onChange={(e) => setLeadBotId(e.currentTarget.value)}>
            <For each={selectedBots()}>{(bot) => <option value={bot.id}>{bot.name}</option>}</For>
          </select>
        </label>
      </Show>

      <div class="field">
        <span>{i18nT('desktop.nav.whenNobodyIsMentioned')}</span>
        <ChoiceGroup
          label={i18nT('desktop.nav.defaultResponder')}
          items={[
            { value: 'lead' as const, label: i18nT('desktop.nav.leadResponds') },
            { value: 'mentions_only' as const, label: i18nT('desktop.nav.mentionsOnly') },
          ]}
          value={defaultResponder() === 'mentions_only' ? 'mentions_only' : 'lead'}
          onChange={(next) => setDefaultResponder(next)}
        />
      </div>

      <Show when={(props.botGroups ?? []).length > 0}>
        <label class="field">
          <span>{i18nT('desktop.nav.sidebarGroup')}</span>
          <select value={groupId()} onChange={(e) => setGroupId(e.currentTarget.value)}>
            <option value="">{i18nT('desktop.nav.ungrouped')}</option>
            <For each={props.botGroups ?? []}>{(group) => <option value={group.id}>{group.name}</option>}</For>
          </select>
        </label>
      </Show>

      <label class="field">
        <span>{i18nT('desktop.nav.sharedGroupNotesReadOnly')}</span>
        <textarea
          rows={3}
          maxlength={4000}
          value={instructions()}
          placeholder={i18nT('desktop.nav.optionalSharedContextGoalsOr')}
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
            {i18nT('desktop.nav.includeSummaryOfRecent10')}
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
          {i18nT('desktop.nav.startGroupChat')}
        </Action>
      </div>
    </form>
  );
}
