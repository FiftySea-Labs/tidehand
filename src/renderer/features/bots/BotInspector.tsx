import type { AvatarLiveState, EntityAvatarConfig } from '@tidehand/avatar-kit';
import { createSignal, Show } from 'solid-js';
import { createKeyedEffect } from '../../ui/reactivity';
import { consumeOpenInspectorFiles } from '../library/library-helpers';
import type { ExecutorPermissionPolicy, ModelSelection } from '../../../shared/host';
import { createHostAction, createHostQuery, invoke, refreshHostViews } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { canEditBotConfigForHost, canEditBotDefaultModelForHost } from '../../app/remote-privilege-gates';
import { formatShortcutDisplay, resolveShortcutChord, useShortcutOverrides } from '../../app/shortcuts';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { ErrorNotice, SwitchControl } from '../../ui/live';
import { EntityAutomationSection } from '../operations/EntityAutomationSection';
import { ProactiveCheckinSubpage } from '../operations/ProactiveCheckinSubpage';
import {
  InspectorCapabilitiesSubpage,
  InspectorCapabilitiesSummary,
} from '../../shared/inspector/InspectorCapabilities';
import { InspectorTabs } from '../../shared/inspector/InspectorTabs';
import { ModelSelectionRow } from '../../shared/inspector/ModelSelectionRow';
import { PermissionPolicySection } from '../../shared/inspector/PermissionPolicySection';
import { WorkspaceDetailSubpage, WorkspaceSummaryRow } from '../../shared/inspector/WorkspaceFolderSection';
import { FollowUpPanel } from './FollowUpPanel';
import { MemoryPanel } from './MemoryPanel';
import { WorkspaceFilesPanel } from './WorkspaceFilesPanel';
import type { WorkspaceMentionPayload } from './files/file-format';
import type { Bot, Conversation, Memory } from './live-types';

export type BotInspectorSubpage = 'none' | 'capabilities' | 'workspace' | 'proactive';
export type BotInspectorTab = 'overview' | 'files' | 'memory' | 'activity';

/**
 * Quiet BOT Inspector:
 * - Overview presents 3 calm groups (Runtime, Capabilities summary, Automation) with generous whitespace
 *   and zero inline skill/MCP list walls.
 * - Clicking "Apps & skills" or "Workspace" drills into an in-inspector subpage using the shared back header.
 */
export function BotInspector(props: {
  bot: Bot;
  session?: Conversation;
  liveState?: AvatarLiveState;
  tab?: BotInspectorTab;
  onTabChange?: (next: BotInspectorTab) => void;
  subpage?: BotInspectorSubpage;
  onSubpageChange?: (next: BotInspectorSubpage) => void;
  onInsertFileMention?: (ref: WorkspaceMentionPayload) => void;
}) {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const shortcutOverrides = useShortcutOverrides();
  const [localTab, setLocalTab] = createSignal<BotInspectorTab>('overview');
  const tab = () => props.tab ?? localTab();
  const setTab = (next: BotInspectorTab) => {
    setLocalTab(next);
    props.onTabChange?.(next);
  };
  const [localSubpage, setLocalSubpage] = createSignal<BotInspectorSubpage>('none');
  const subpage = () => props.subpage ?? localSubpage();
  const setSubpage = (next: BotInspectorSubpage) => {
    setLocalSubpage(next);
    props.onSubpageChange?.(next);
  };

  const action = createHostAction();
  const executor = () => ({ kind: 'bot' as const, id: props.bot.id });
  const policy = (): ExecutorPermissionPolicy => props.bot.permissionPolicy ?? 'workspace_auto';
  const botHasWorkspace = () => Boolean(props.bot.workspacePath || props.bot.hasWorkspace);

  createKeyedEffect(
    () => props.bot.id,
    (botId, prevBotId) => {
      action.clearError();
      setLocalSubpage('none');
      if (consumeOpenInspectorFiles(botId)) {
        setTab('files');
      } else if (prevBotId !== undefined && tab() === 'files' && !botHasWorkspace()) {
        setTab('overview');
      }
    },
    { skipInitial: false },
  );
  const memories = createHostQuery<Memory[]>(
    'memory.list',
    () => ({ botId: props.bot.id, includeInactive: false }),
    true,
  );
  const toggleShortcutLabel = () =>
    formatShortcutDisplay(resolveShortcutChord('toggleInspector', shortcutOverrides()), t);

  const policyRank = (p?: ExecutorPermissionPolicy) => (p === 'trusted' ? 2 : p === 'workspace_auto' ? 1 : 0);

  function saveBotPatch(
    patch: Partial<{
      selection: ModelSelection | null;
      workspacePath: string;
      permissionPolicy: ExecutorPermissionPolicy;
      allowShell: boolean;
      allowExtendedContextWindow: boolean;
      avatar: EntityAvatarConfig;
      avatarColor: string;
    }>,
  ) {
    const isElevatingPolicy =
      patch.permissionPolicy !== undefined && policyRank(patch.permissionPolicy) > policyRank(policy());
    const isEnablingShell = patch.allowShell === true && props.bot.allowShell === false;
    void action.execute(
      () =>
        invoke('bots.save', {
          id: props.bot.id,
          ...(typeof props.bot.version === 'number' ? { expectedVersion: props.bot.version } : {}),
          // In remote mode, omit projected/redacted name & role so host preserves original instructions verbatim.
          ...(remote.isRemote() ? {} : { name: props.bot.name, role: props.bot.role }),
          ...patch,
          ...(isElevatingPolicy || isEnablingShell ? { confirmedHighRisk: true } : {}),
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
    <Show
      when={subpage() === 'none'}
      fallback={
        <>
          <ErrorNotice error={action.error()} />
          <Show when={subpage() === 'capabilities'}>
            <InspectorCapabilitiesSubpage
              executor={executor()}
              archived={props.bot.archived}
              allowShell={props.bot.allowShell !== false}
              browserProfile={props.bot.browserProfile}
              hasWorkspace={botHasWorkspace()}
              onToggleShell={(allowShell) => saveBotPatch({ allowShell })}
            />
          </Show>
          <Show when={subpage() === 'workspace'}>
            <div data-inspector-target="workspace">
              <WorkspaceDetailSubpage
                executor={executor()}
                workspacePath={props.bot.workspacePath}
                hasWorkspace={props.bot.hasWorkspace}
                workspaceLabel={props.bot.workspaceLabel}
                archived={props.bot.archived}
                onSaveWorkspace={(workspacePath) => saveBotPatch({ workspacePath })}
                onUseDefaultWorkspace={ensureDefaultWorkspace}
              />
            </div>
          </Show>
          <Show when={subpage() === 'proactive'}>
            <ProactiveCheckinSubpage
              botId={props.bot.id}
              archived={props.bot.archived}
              notificationLevel={props.bot.notificationLevel}
            />
          </Show>
        </>
      }
    >
      <InspectorTabs
        label={t('desktop.base.details')}
        items={[
          { value: 'overview', label: t('desktop.base.overview') },
          ...(botHasWorkspace() ? [{ value: 'files' as const, label: t('desktop.bots.files') }] : []),
          { value: 'memory', label: t('desktop.base.memory'), count: memories.data()?.length },
          { value: 'activity', label: t('desktop.base.activity') },
        ]}
        value={tab()}
        onChange={(next) => {
          setSubpage('none');
          setTab(next);
        }}
      />

      <ErrorNotice error={action.error()} />

      <Show when={tab() === 'overview'}>
        <section class="detail-section inspector-calm-section">
          <h3>{t('desktop.nav.runtime')}</h3>
          <div class="inspector-calm-list">
            <ModelSelectionRow
              embedded
              executor={executor()}
              selection={props.bot.selection}
              archived={props.bot.archived}
              readOnly={!canEditBotDefaultModelForHost(remote.activeHost(), props.bot)}
              onSave={(selection) => saveBotPatch({ selection })}
            />
            <div class="inspector-group-row" data-inspector-target="extended-context">
              <span class="inspector-group-label" title={t('desktop.bots.extendedContextHint')}>
                <Icon name="expand" />
                <span>{t('desktop.bots.extendedContext')}</span>
              </span>
              <SwitchControl
                checked={props.bot.allowExtendedContextWindow === true}
                disabled={props.bot.archived || action.pending() || (remote.isRemote() && !remote.canManage())}
                label={t('desktop.bots.extendedContext')}
                onChange={(allowExtendedContextWindow) => saveBotPatch({ allowExtendedContextWindow })}
              />
            </div>
            <PermissionPolicySection
              embedded
              executorKind="bot"
              policy={policy()}
              archived={props.bot.archived}
              readOnly={!canEditBotConfigForHost(remote.activeHost(), props.bot)}
              onChange={(permissionPolicy) => saveBotPatch({ permissionPolicy })}
            />
            <WorkspaceSummaryRow
              executor={executor()}
              workspacePath={props.bot.workspacePath}
              hasWorkspace={props.bot.hasWorkspace}
              workspaceLabel={props.bot.workspaceLabel}
              archived={props.bot.archived}
              onSaveWorkspace={(workspacePath) => saveBotPatch({ workspacePath })}
              onUseDefaultWorkspace={ensureDefaultWorkspace}
              onOpenDetail={() => setSubpage('workspace')}
            />
          </div>
        </section>

        <InspectorCapabilitiesSummary
          executor={executor()}
          archived={props.bot.archived}
          allowShell={props.bot.allowShell !== false}
          browserProfile={props.bot.browserProfile}
          hasWorkspace={botHasWorkspace()}
          onToggleShell={(allowShell) => saveBotPatch({ allowShell })}
          onOpenDetail={() => setSubpage('capabilities')}
        />

        <div data-inspector-target="automation">
          <EntityAutomationSection
            owner={executor()}
            defaultSessionId={
              props.session && (!props.session.purpose || props.session.purpose === 'chat')
                ? props.session.id
                : undefined
            }
            archived={props.bot.archived}
            onOpenProactive={() => setSubpage('proactive')}
          />
        </div>

        <div class="inspector-footer-hint">
          <div class="inspector-footer-hint-bar">
            <span>{t('desktop.nav.shortcut.toggleInspector')}</span>
            <kbd class="inspector-kbd">{toggleShortcutLabel()}</kbd>
          </div>
        </div>
      </Show>

      <Show when={tab() === 'files' && botHasWorkspace()}>
        <WorkspaceFilesPanel
          botId={props.bot.id}
          workspacePath={props.bot.workspacePath}
          sessionId={props.session?.id}
          archived={props.bot.archived}
          onInsertFileMention={props.onInsertFileMention}
        />
      </Show>
      <Show when={tab() === 'memory'}>
        <MemoryPanel bot={props.bot} />
      </Show>
      <Show when={tab() === 'activity'}>
        <FollowUpPanel bot={props.bot} session={props.session} />
      </Show>
    </Show>
  );
}
