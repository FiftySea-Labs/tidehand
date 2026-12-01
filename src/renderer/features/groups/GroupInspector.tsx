import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
import { createHostAction, createHostQuery, invoke, refreshHostViews } from '../../app/host';
import { go } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { ErrorNotice, Loading, timestamp } from '../../ui/live';
import { Avatar } from '../bots/Avatar';
import type { Bot } from '../bots/live-types';
import { GroupAvatar } from './GroupAvatar';
import type { BotGroup, GroupChat, GroupDefaultResponder, GroupSession } from './live-types';

/**
 * Calm right-rail Group Chat Inspector (~320px) modeled after BotInspector.
 * Provides Overview (instructions, default responder, sidebar group), Members (lead/add/remove), and Sessions.
 */
export function GroupInspector(props: {
  groupChat: GroupChat;
  allBots: readonly Bot[];
  botGroups: readonly BotGroup[];
  sessions: readonly GroupSession[];
  activeSessionId?: string;
  canManage: boolean;
  onSelectSession: (sessionId: string) => void;
  onCreateSession: () => void;
}) {
  const { t, language, i18nT } = usePreferences();
  const [tab, setTab] = createSignal<'overview' | 'members' | 'activity'>('overview');
  const [nameDraft, setNameDraft] = createSignal(props.groupChat.name);
  const [instructionsDraft, setInstructionsDraft] = createSignal(props.groupChat.instructions ?? '');
  const [addingMemberId, setAddingMemberId] = createSignal('');
  const [deleteOpen, setDeleteOpen] = createSignal(false);
  const action = createHostAction();
  const deletePreview = createHostQuery<{
    groupChatId: string;
    name: string;
    sessionCount: number;
    messageCount: number;
    activeRunCount: number;
  }>('groupChats.deletePreview', () => (deleteOpen() ? { groupChatId: props.groupChat.id } : undefined));

  createEffect(
    () => [props.groupChat.id, props.groupChat.version] as const,
    () => {
      setNameDraft(props.groupChat.name);
      setInstructionsDraft(props.groupChat.instructions ?? '');
    },
  );

  const botsById = createMemo(() => new Map(props.allBots.map((b) => [b.id, b])));
  const memberBots = createMemo(() =>
    props.groupChat.memberBotIds.map((id) => botsById().get(id)).filter((b): b is Bot => Boolean(b)),
  );
  const availableToAdd = createMemo(() =>
    props.allBots.filter((b) => !b.archived && !props.groupChat.memberBotIds.includes(b.id)),
  );

  function savePatch(
    patch: Partial<{
      name: string;
      instructions: string;
      defaultResponder: GroupDefaultResponder;
      groupId: string | null;
      leadBotId: string;
    }>,
  ) {
    if (!props.canManage) return;
    void action.execute(
      () =>
        invoke<GroupChat>('groupChats.save', {
          id: props.groupChat.id,
          expectedVersion: props.groupChat.version,
          name: patch.name ?? props.groupChat.name,
          ...patch,
        }),
      () => refreshHostViews(),
    );
  }

  function updateMembers(payload: { addBotIds?: string[]; removeBotIds?: string[]; leadBotId?: string }) {
    if (!props.canManage) return;
    void action.execute(
      () =>
        invoke<GroupChat>('groupChats.updateMembers', {
          groupChatId: props.groupChat.id,
          expectedVersion: props.groupChat.version,
          ...payload,
        }),
      () => {
        setAddingMemberId('');
        refreshHostViews();
      },
    );
  }

  function toggleArchive() {
    if (!props.canManage) return;
    const act = props.groupChat.archived ? 'groupChats.restore' : 'groupChats.archive';
    void action.execute(
      () => invoke(act, { groupChatId: props.groupChat.id, expectedVersion: props.groupChat.version }),
      () => refreshHostViews(),
    );
  }

  return (
    <>
      <div class="inspector-identity">
        <GroupAvatar members={memberBots()} size="large" />
        <h2>{props.groupChat.name}</h2>
        <span class="live-wrap">{i18nT('desktop.nav.botsInGroup', { count: memberBots().length })}</span>
      </div>

      <ChoiceGroup
        label={i18nT('desktop.nav.groupDetails')}
        items={[
          { value: 'overview' as const, label: t('overview') },
          { value: 'members' as const, label: i18nT('desktop.nav.members') },
          { value: 'activity' as const, label: i18nT('desktop.nav.sessions') },
        ]}
        value={tab()}
        onChange={setTab}
      />

      <ErrorNotice error={action.error()} />

      <Show when={tab() === 'overview'}>
        <div class="group-inspector-section">
          <label class="group-inspector-label">{i18nT('desktop.nav.groupName')}</label>
          <input
            type="text"
            maxlength={80}
            disabled={!props.canManage || props.groupChat.archived}
            value={nameDraft()}
            onInput={(e) => setNameDraft(e.currentTarget.value)}
            onBlur={() => {
              const trimmed = nameDraft().trim();
              if (trimmed && trimmed !== props.groupChat.name) savePatch({ name: trimmed });
            }}
          />
        </div>

        <div class="group-inspector-section">
          <label class="group-inspector-label">{i18nT('desktop.nav.whenNobodyIsMentioned2')}</label>
          <ChoiceGroup
            label={i18nT('desktop.nav.defaultResponder')}
            items={[
              { value: 'lead' as const, label: i18nT('desktop.nav.lead2') },
              { value: 'mentions_only' as const, label: i18nT('desktop.nav.mentionsOnly') },
            ]}
            value={props.groupChat.defaultResponder === 'mentions_only' ? 'mentions_only' : 'lead'}
            onChange={(next) => {
              if (props.canManage && !props.groupChat.archived) savePatch({ defaultResponder: next });
            }}
          />
        </div>

        <Show when={props.canManage && props.botGroups.length > 0}>
          <div class="group-inspector-section">
            <label class="group-inspector-label">{i18nT('desktop.nav.sidebarGroup2')}</label>
            <select
              value={props.groupChat.groupId ?? ''}
              disabled={props.groupChat.archived}
              onChange={(e) => savePatch({ groupId: e.currentTarget.value || null })}
            >
              <option value="">{i18nT('desktop.nav.ungrouped')}</option>
              <For each={props.botGroups}>{(grp) => <option value={grp.id}>{grp.name}</option>}</For>
            </select>
          </div>
        </Show>

        <div class="group-inspector-section">
          <label class="group-inspector-label">
            {i18nT('desktop.nav.sharedGroupNotesReadOnly')}
          </label>
          <textarea
            rows={4}
            maxlength={4000}
            disabled={!props.canManage || props.groupChat.archived}
            value={instructionsDraft()}
            placeholder={i18nT('desktop.nav.sharedProjectContextOrFormat')}
            onInput={(e) => setInstructionsDraft(e.currentTarget.value)}
          />
          <Show
            when={
              props.canManage &&
              !props.groupChat.archived &&
              instructionsDraft().trim() !== (props.groupChat.instructions ?? '')
            }
          >
            <Action primary onClick={() => savePatch({ instructions: instructionsDraft().trim() })}>
              {t('save')}
            </Action>
          </Show>
        </div>

        <Show when={props.canManage}>
          <div class="group-inspector-section">
            <div class="actions">
              <Action onClick={toggleArchive}>
                {props.groupChat.archived ? i18nT('desktop.nav.restoreGroupChat') : i18nT('desktop.nav.archiveGroupChat')}
              </Action>
              <Action onClick={() => setDeleteOpen(true)}>{i18nT('desktop.nav.deleteGroupChat')}</Action>
            </div>
          </div>
        </Show>
      </Show>

      <Show when={tab() === 'members'}>
        <div class="group-inspector-section">
          <For each={memberBots()}>
            {(bot) => {
              const isLead = () => bot.id === props.groupChat.leadBotId;
              return (
                <div class="group-member-row">
                  <Avatar bot={bot} size="small" />
                  <div class="group-member-copy">
                    <strong>{bot.name}</strong>
                    <span>{bot.summary || bot.role}</span>
                  </div>
                  <div class="group-member-actions">
                    <Show
                      when={isLead()}
                      fallback={
                        <Show when={props.canManage && !props.groupChat.archived}>
                          <button
                            type="button"
                            class="sidebar-folder-action-btn"
                            title={i18nT('desktop.nav.setAsLead')}
                            onClick={() => updateMembers({ leadBotId: bot.id })}
                          >
                            <Icon name="star" />
                          </button>
                        </Show>
                      }
                    >
                      <span class="group-lead-pill">{i18nT('desktop.nav.lead3')}</span>
                    </Show>
                    <Show when={props.canManage && !props.groupChat.archived && memberBots().length > 1}>
                      <button
                        type="button"
                        class="sidebar-folder-action-btn danger"
                        title={i18nT('desktop.nav.removeFromGroup')}
                        onClick={() => updateMembers({ removeBotIds: [bot.id] })}
                      >
                        <Icon name="close" />
                      </button>
                    </Show>
                  </div>
                </div>
              );
            }}
          </For>

          <Show
            when={
              props.canManage && !props.groupChat.archived && availableToAdd().length > 0 && memberBots().length < 8
            }
          >
            <div style={{ display: 'flex', gap: '6px', 'margin-top': '8px' }}>
              <select
                style={{ flex: 1 }}
                value={addingMemberId()}
                onChange={(e) => setAddingMemberId(e.currentTarget.value)}
              >
                <option value="">{i18nT('desktop.nav.addABot')}</option>
                <For each={availableToAdd()}>{(bot) => <option value={bot.id}>{bot.name}</option>}</For>
              </select>
              <Action
                disabled={!addingMemberId() || action.pending()}
                onClick={() => {
                  if (addingMemberId()) updateMembers({ addBotIds: [addingMemberId()] });
                }}
              >
                {i18nT('desktop.nav.add')}
              </Action>
            </div>
          </Show>
        </div>
      </Show>

      <Show when={tab() === 'activity'}>
        <div class="group-inspector-section">
          <Show when={!props.groupChat.archived && props.groupChat.remoteGrantMode !== 'read_only'}>
            <Action icon="plus" onClick={props.onCreateSession}>
              {i18nT('desktop.nav.newTopicSession')}
            </Action>
          </Show>
          <For each={props.sessions}>
            {(sess) => (
              <button
                type="button"
                class="nav-link"
                aria-current={props.activeSessionId === sess.id ? 'page' : undefined}
                onClick={() => props.onSelectSession(sess.id)}
              >
                <Icon name="chat" />
                <span class="entry-copy">
                  <strong>{sess.title}</strong>
                  <span>{timestamp(sess.updatedAt, language())}</span>
                </span>
              </button>
            )}
          </For>
        </div>
      </Show>
      <Show when={deleteOpen()}>
        <Modal title={i18nT('desktop.bots.deleteGroupChatPermanently')} onClose={() => setDeleteOpen(false)}>
          <div class="live-stack">
            <p>
              {i18nT('desktop.nav.permanentlyDeleteThisRemovesAll', { name: props.groupChat.name })}
            </p>
            <Loading active={deletePreview.loading()} />
            <Show when={deletePreview.data()}>
              {(info) => (
                <>
                  <p class="muted">
                    {i18nT('desktop.nav.willRemoveGroupTopicS', { sessionCount: info().sessionCount, messageCount: info().messageCount })}
                  </p>
                  <Show when={info().activeRunCount > 0}>
                    <p class="danger-link">
                      {i18nT('desktop.nav.activeRunSAreStill', { activeRunCount: info().activeRunCount })}
                    </p>
                  </Show>
                </>
              )}
            </Show>
            <ErrorNotice error={deletePreview.error() ?? action.error()} />
            <div class="dialog-footer-actions">
              <Action onClick={() => setDeleteOpen(false)}>{t('cancel')}</Action>
              <Action
                primary
                disabled={action.pending() || (deletePreview.data()?.activeRunCount ?? 0) > 0}
                onClick={() => {
                  void action.execute(
                    () =>
                      invoke('groupChats.delete', {
                        groupChatId: props.groupChat.id,
                        expectedVersion: props.groupChat.version,
                      }),
                    () => {
                      setDeleteOpen(false);
                      refreshHostViews();
                      go('');
                    },
                  );
                }}
              >
                {action.pending() ? i18nT('desktop.bots.deleting') : i18nT('desktop.bots.deletePermanently')}
              </Action>
            </div>
          </div>
        </Modal>
      </Show>
    </>
  );
}
