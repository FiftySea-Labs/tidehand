import { createSignal, For, Show } from 'solid-js';
import { createHostAction, invoke, refreshHostViews } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Action } from '../../ui/components';
import { ErrorNotice } from '../../ui/live';
import { Avatar } from '../bots/Avatar';
import type { Bot } from '../bots/live-types';
import { FlowAvatar } from '../flows/FlowAvatar';
import type { Flow, FlowGroup } from '../flows/live-types';
import { GroupAvatar } from './GroupAvatar';
import type { BotGroup, GroupChat, SidebarItemRef } from './live-types';

/**
 * Minimalist form for creating or renaming a flat sidebar group for BOTs/Group Chats or Flows.
 */
export function GroupManageForm(props: {
  entityKind?: 'bot' | 'flow';
  existing?: BotGroup | FlowGroup;
  bots?: readonly Bot[];
  groupChats?: readonly GroupChat[];
  flows?: readonly Flow[];
  onDone: (group: BotGroup | FlowGroup) => void;
  onCancel?: () => void;
}) {
  const { t } = usePreferences();
  const isFlow = () => props.entityKind === 'flow';
  const [name, setName] = createSignal(props.existing?.name ?? '');
  const [selectedRefs, setSelectedRefs] = createSignal<SidebarItemRef[]>([]);
  const [selectedFlowIds, setSelectedFlowIds] = createSignal<string[]>([]);
  const action = createHostAction();

  const activeBots = () => (props.bots ?? []).filter((b) => !b.archived);
  const activeGroupChats = () => (props.groupChats ?? []).filter((g) => !g.archived);
  const activeFlows = () => (props.flows ?? []).filter((f) => !f.archived);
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

  function toggleFlowId(id: string) {
    setSelectedFlowIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }

  function submit(event: Event) {
    event.preventDefault();
    const trimmed = name().trim();
    if (!trimmed) return;
    if (isFlow()) {
      if (props.existing) {
        void action.execute(
          () =>
            invoke<FlowGroup>('flowGroups.rename', {
              groupId: props.existing!.id,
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
          invoke<FlowGroup>('flowGroups.create', {
            name: trimmed,
            initialFlowIds: selectedFlowIds(),
          }),
        (created) => {
          refreshHostViews();
          props.onDone(created);
        },
      );
      return;
    }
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
    <form class="live-form group-manage-form" onSubmit={submit}>
      <ErrorNotice error={action.error()} />
      <label class="field">
        <span>{t('desktop.nav.groupName2')}</span>
        <input
          type="text"
          maxlength={40}
          value={name()}
          placeholder={t('desktop.nav.eGEngineeringWritingFamily')}
          onInput={(e) => setName(e.currentTarget.value)}
          autofocus
        />
      </label>

      <Show when={!isFlow() && !props.existing && (activeBots().length > 0 || activeGroupChats().length > 0)}>
        <div class="group-picker-block">
          <div class="group-picker-label">{t('desktop.nav.includeBotsOrGroupChats')}</div>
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
                      <span>{t('desktop.nav.bots', { count: gc.memberBotIds.length })}</span>
                    </span>
                  </label>
                );
              }}
            </For>
          </div>
        </div>
      </Show>

      <Show when={isFlow() && !props.existing && activeFlows().length > 0}>
        <div class="group-picker-block">
          <div class="group-picker-label">{t('desktop.base.flows')}</div>
          <div class="group-picker-list">
            <For each={activeFlows()}>
              {(flow) => (
                <label class={['group-picker-row', { 'is-selected': selectedFlowIds().includes(flow.id) }]}>
                  <input
                    type="checkbox"
                    checked={selectedFlowIds().includes(flow.id)}
                    onChange={() => toggleFlowId(flow.id)}
                  />
                  <FlowAvatar flow={flow} size="small" />
                  <span class="group-picker-copy">
                    <strong>{flow.name}</strong>
                    <span>{flow.goal}</span>
                  </span>
                </label>
              )}
            </For>
          </div>
        </div>
      </Show>

      <footer>
        <Show when={props.onCancel}>
          <Action onClick={() => props.onCancel?.()}>{t('desktop.base.cancel')}</Action>
        </Show>
        <Action primary disabled={!name().trim() || action.pending()} onClick={submit}>
          {props.existing ? t('desktop.base.save') : t('desktop.nav.createGroup')}
        </Action>
      </footer>
    </form>
  );
}
