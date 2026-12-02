import { resolveBotAvatar, type AvatarLiveState, type EntityAvatarConfig } from '@tidehand/avatar-kit';
import { createSignal, Show } from 'solid-js';
import type { ExecutorPermissionPolicy, ModelSelection } from '../../../shared/host';
import { createHostAction, createHostQuery, invoke, refreshHostViews } from '../../app/host';
import { go } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { AvatarPickerPopover } from '../../shared/avatar/AvatarPicker';
import { Action, ChoiceGroup, Modal } from '../../ui/components';
import { ErrorNotice } from '../../ui/live';
import { EntitySchedules } from '../operations/EntitySchedules';
import { EntityWebhooks } from '../operations/EntityWebhooks';
import { GroupCreateForm } from '../groups/GroupCreateModal';
import type { BotGroup } from '../groups/live-types';
import { InspectorCapabilities } from '../../shared/inspector/InspectorCapabilities';
import { ModelSelectionRow } from '../../shared/inspector/ModelSelectionRow';
import { PermissionPolicySection } from '../../shared/inspector/PermissionPolicySection';
import { WorkspaceFolderSection } from '../../shared/inspector/WorkspaceFolderSection';
import { Avatar } from './Avatar';
import { FollowUpPanel } from './FollowUpPanel';
import { MemoryPanel } from './MemoryPanel';
import { WorkspaceFilesPanel } from './WorkspaceFilesPanel';
import type { Bot, Conversation } from './live-types';

/**
 * Structured BOT inspector with a calm right-rail layout:
 * centered identity, neutral segmented tabs, shared Model/Workspace/Permission/Capabilities, and Schedules.
 */
export function BotInspector(props: { bot: Bot; session?: Conversation; liveState?: AvatarLiveState }) {
  const { t } = usePreferences();
  const [tab, setTab] = createSignal<'overview' | 'files' | 'memory' | 'activity'>('overview');
  const [inviteOpen, setInviteOpen] = createSignal(false);
  const allBots = createHostQuery<Bot[]>('bots.list', () => ({ includeArchived: false }));
  const botGroups = createHostQuery<BotGroup[]>('botGroups.list', () => ({}));
  const action = createHostAction();
  const executor = () => ({ kind: 'bot' as const, id: props.bot.id });
  const policy = (): ExecutorPermissionPolicy => props.bot.permissionPolicy ?? 'workspace_auto';
  const botHasWorkspace = () => Boolean(props.bot.workspacePath || props.bot.hasWorkspace);

  function saveBotPatch(
    patch: Partial<{
      selection: ModelSelection | null;
      workspacePath: string;
      permissionPolicy: ExecutorPermissionPolicy;
      allowShell: boolean;
      avatar: EntityAvatarConfig;
      avatarColor: string;
    }>,
  ) {
    void action.execute(
      () =>
        invoke('bots.save', {
          id: props.bot.id,
          expectedVersion: props.bot.version,
          name: props.bot.name,
          role: props.bot.role,
          ...patch,
        }),
      () => {
        refreshHostViews();
      },
    );
  }

  function ensureDefaultWorkspace() {
    void action.execute(
      () =>
        invoke('bots.ensureDefaultWorkspace', {
          botId: props.bot.id,
          expectedVersion: props.bot.version,
        }),
      () => {
        refreshHostViews();
      },
    );
  }

  return (
    <>
      <div class="inspector-identity">
        <AvatarPickerPopover
          entity="bot"
          entityId={props.bot.id}
          name={props.bot.name}
          value={resolveBotAvatar(props.bot)}
          disabled={props.bot.archived}
          onChange={(next) => saveBotPatch({ avatar: next, avatarColor: next.tone })}
        >
          <Avatar bot={props.bot} size="large" state={props.liveState} alive />
        </AvatarPickerPopover>
        <h2>{props.bot.name}</h2>
        <span class="live-wrap">{props.bot.summary || props.bot.role}</span>
      </div>

      <ChoiceGroup
        label={t('desktop.base.details')}
        items={[
          { value: 'overview', label: t('desktop.base.overview') },
          ...(botHasWorkspace() ? [{ value: 'files' as const, label: t('desktop.bots.files') }] : []),
          { value: 'memory', label: t('desktop.base.memory') },
          { value: 'activity', label: t('desktop.base.activity') },
        ]}
        value={tab()}
        onChange={setTab}
      />

      <ErrorNotice error={action.error()} />

      <Show when={tab() === 'overview'}>
        <ModelSelectionRow
          executor={executor()}
          selection={props.bot.selection}
          archived={props.bot.archived}
          onSave={(selection) => saveBotPatch({ selection })}
        />
        <WorkspaceFolderSection
          executor={executor()}
          workspacePath={props.bot.workspacePath}
          hasWorkspace={props.bot.hasWorkspace}
          workspaceLabel={props.bot.workspaceLabel}
          archived={props.bot.archived}
          onSaveWorkspace={(workspacePath) => saveBotPatch({ workspacePath })}
          onUseDefaultWorkspace={ensureDefaultWorkspace}
        />
        <PermissionPolicySection
          executorKind="bot"
          policy={policy()}
          archived={props.bot.archived}
          onChange={(permissionPolicy) => saveBotPatch({ permissionPolicy })}
        />
        <InspectorCapabilities
          executor={executor()}
          archived={props.bot.archived}
          allowShell={props.bot.allowShell === true}
          browserProfile={props.bot.browserProfile}
          hasWorkspace={botHasWorkspace()}
          onToggleShell={(allowShell) => saveBotPatch({ allowShell })}
        />
        <EntitySchedules
          owner={executor()}
          defaultSessionId={
            props.session && (!props.session.purpose || props.session.purpose === 'chat') ? props.session.id : undefined
          }
          archived={props.bot.archived}
        />
        <EntityWebhooks target={executor()} archived={props.bot.archived} />
        <Show when={!props.bot.archived && (allBots.data() ?? []).length >= 2}>
          <div class="group-inspector-section">
            <Action icon="plus" onClick={() => setInviteOpen(true)}>
              {t('desktop.bots.startGroupChatWithThis')}
            </Action>
          </div>
        </Show>
      </Show>

      <Show when={inviteOpen()}>
        <Modal title={t('desktop.bots.startGroupChat')} onClose={() => setInviteOpen(false)}>
          <GroupCreateForm
            bots={allBots.data() ?? []}
            botGroups={botGroups.data() ?? []}
            sourceBotId={props.bot.id}
            sourceSessionId={props.session?.id}
            onCancel={() => setInviteOpen(false)}
            onCreated={(gc) => {
              setInviteOpen(false);
              go(`groups/${gc.id}`);
            }}
          />
        </Modal>
      </Show>

      <Show when={tab() === 'files' && botHasWorkspace()}>
        <WorkspaceFilesPanel
          botId={props.bot.id}
          workspacePath={props.bot.workspacePath}
          sessionId={props.session?.id}
          archived={props.bot.archived}
        />
      </Show>
      <Show when={tab() === 'memory'}>
        <MemoryPanel bot={props.bot} />
      </Show>
      <Show when={tab() === 'activity'}>
        <FollowUpPanel bot={props.bot} session={props.session} />
      </Show>
    </>
  );
}
