import { resolveFlowAvatar } from '@tidehand/avatar-kit';
import { createMemo, createSignal, For, Show } from 'solid-js';
import { invoke, refreshHostViews } from '../../../../app/host';
import { usePreferences } from '../../../../i18n/preferences';
import { EntityAvatar } from '../../../../shared/avatar/EntityAvatar';
import { Icon } from '../../../../ui/icons';
import { SwitchControl } from '../../../../ui/live';
import { toast } from '../../../../ui/toast';
import { Avatar } from '../../../bots/Avatar';
import type { Bot } from '../../../bots/live-types';
import type { Flow } from '../../../flows/live-types';
import { GroupAvatar } from '../../../groups/GroupAvatar';
import type { GroupChat } from '../../../groups/live-types';
import type { ProjectRecord } from '../../live-types';
import type { ProjectSettingsAccess } from '../project-settings-access';

export function ProjectMembersSection(props: {
  project: ProjectRecord;
  bots: readonly Bot[];
  groupChats: readonly GroupChat[];
  flows: readonly Flow[];
  access: ProjectSettingsAccess;
  onOpenAutomations?: () => void;
}) {
  const { t } = usePreferences();
  const [busyKey, setBusyKey] = createSignal<string | null>(null);

  const memberBotSet = createMemo(() => new Set([props.project.leadBotId, ...(props.project.memberBotIds ?? [])]));
  const memberGroupSet = createMemo(() => new Set(props.project.groupChatIds ?? []));
  const memberFlowSet = createMemo(() => new Set(props.project.flowIds ?? []));

  const visibleBots = createMemo(() => {
    const active = props.bots.filter((b) => !b.archived);
    const list = props.access.canEditMembers ? active : active.filter((b) => memberBotSet().has(b.id));
    return [...list].sort((a, b) => {
      if (a.id === props.project.leadBotId) return -1;
      if (b.id === props.project.leadBotId) return 1;
      const aLinked = memberBotSet().has(a.id) ? 0 : 1;
      const bLinked = memberBotSet().has(b.id) ? 0 : 1;
      return aLinked - bLinked;
    });
  });

  const visibleGroups = createMemo(() => {
    const active = props.groupChats.filter((g) => !g.archived);
    return props.access.canEditMembers ? active : active.filter((g) => memberGroupSet().has(g.id));
  });

  const visibleFlows = createMemo(() => {
    const active = props.flows.filter((f) => !f.archived);
    return props.access.canEditMembers ? active : active.filter((f) => memberFlowSet().has(f.id));
  });

  const resolveGroupMembers = (gc: GroupChat) =>
    gc.memberBotIds.map((id) => props.bots.find((b) => b.id === id)).filter((b): b is Bot => Boolean(b));

  async function toggleLink(kind: 'bot' | 'group' | 'flow', entityId: string, linked: boolean) {
    if (!props.access.canEditMembers) return;
    const key = `${kind}:${entityId}`;
    if (busyKey()) return;
    setBusyKey(key);
    try {
      await invoke(linked ? 'projects.unlinkEntity' : 'projects.linkEntity', {
        projectId: props.project.id,
        entityKind: kind,
        entityId,
      });
      refreshHostViews();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  }

  return (
    <>
      <section class="ps-group">
        <div class="ps-group-head">
          <h3 class="ps-group-title">{t('desktop.projects.settingsMembersBots')}</h3>
        </div>
        <For
          each={visibleBots()}
          fallback={<div class="ps-muted-empty">{t('desktop.projects.settingsMembersNone')}</div>}
        >
          {(bot) => {
            const isLead = () => bot.id === props.project.leadBotId;
            const linked = () => memberBotSet().has(bot.id);
            const busy = () => busyKey() === `bot:${bot.id}`;
            return (
              <div class="ps-member-row">
                <div class="ps-member-identity">
                  <Avatar bot={bot} size="small" />
                  <span class="ps-member-name">{bot.name}</span>
                  <Show when={isLead()}>
                    <span class="ps-member-tag">{t('desktop.projects.leadRoleBadge')}</span>
                  </Show>
                </div>
                <Show when={props.access.canEditMembers}>
                  <SwitchControl
                    checked={linked()}
                    disabled={isLead() || busy()}
                    label={bot.name}
                    onChange={() => void toggleLink('bot', bot.id, linked())}
                  />
                </Show>
              </div>
            );
          }}
        </For>
      </section>

      <section class="ps-group">
        <div class="ps-group-head">
          <h3 class="ps-group-title">{t('desktop.projects.settingsMembersGroups')}</h3>
        </div>
        <For
          each={visibleGroups()}
          fallback={<div class="ps-muted-empty">{t('desktop.projects.settingsMembersNone')}</div>}
        >
          {(gc) => {
            const linked = () => memberGroupSet().has(gc.id);
            const busy = () => busyKey() === `group:${gc.id}`;
            return (
              <div class="ps-member-row">
                <div class="ps-member-identity">
                  <GroupAvatar members={resolveGroupMembers(gc)} size="small" />
                  <span class="ps-member-name">{gc.name}</span>
                </div>
                <Show when={props.access.canEditMembers}>
                  <SwitchControl
                    checked={linked()}
                    disabled={busy()}
                    label={gc.name}
                    onChange={() => void toggleLink('group', gc.id, linked())}
                  />
                </Show>
              </div>
            );
          }}
        </For>
      </section>

      <section class="ps-group">
        <div class="ps-group-head">
          <h3 class="ps-group-title">{t('desktop.projects.settingsMembersFlows')}</h3>
        </div>
        <For
          each={visibleFlows()}
          fallback={<div class="ps-muted-empty">{t('desktop.projects.settingsMembersNone')}</div>}
        >
          {(flow) => {
            const linked = () => memberFlowSet().has(flow.id);
            const busy = () => busyKey() === `flow:${flow.id}`;
            return (
              <div class="ps-member-row">
                <div class="ps-member-identity">
                  <EntityAvatar
                    entity="flow"
                    config={resolveFlowAvatar(flow)}
                    name={flow.name}
                    size="small"
                    seed={flow.id}
                  />
                  <span class="ps-member-name">{flow.name}</span>
                </div>
                <Show when={props.access.canEditMembers}>
                  <SwitchControl
                    checked={linked()}
                    disabled={busy()}
                    label={flow.name}
                    onChange={() => void toggleLink('flow', flow.id, linked())}
                  />
                </Show>
              </div>
            );
          }}
        </For>
      </section>

      <Show when={props.onOpenAutomations}>
        <div class="ps-l1-note">
          <button type="button" class="ps-inline-link" onClick={() => props.onOpenAutomations?.()}>
            <span>{t('desktop.projects.settingsOpenAutomationsLink')}</span>
            <Icon name="next" size="xs" />
          </button>
        </div>
      </Show>
    </>
  );
}
