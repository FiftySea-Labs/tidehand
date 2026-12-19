import { createContext, createSignal, Show, useContext, type Accessor, type ParentProps } from 'solid-js';
import type { Data } from '../../shared/host';
import { BotEditor, DeleteBotModal } from '../features/bots/BotEditor';
import type { Bot } from '../features/bots/live-types';
import { FlowEditor } from '../features/flows/FlowEditor';
import { FLOW_AGENT_PROMPT } from '../features/flows/flow-agent-prompt';
import type { Flow, FlowGroup } from '../features/flows/live-types';
import { buildExportFlowFileName } from '../features/flows/page/flow-page-helpers';
import { GroupCreateForm } from '../features/groups/GroupCreateModal';
import type { BotGroup, GroupChat } from '../features/groups/live-types';
import { usePreferences } from '../i18n/preferences';
import { Action, Field, Modal } from '../ui/components';
import { CommandButton, ErrorNotice } from '../ui/live';
import { toast } from '../ui/toast';
import { createHostAction, invoke, refreshHostViews } from './host';
import { go } from './navigation';
import { beginManualMarkUnreadSuppression } from './unread-suppression';

export type EntityActionTarget =
  | { kind: 'bot'; id: string; groupId?: string; archived?: boolean }
  | { kind: 'flow'; id: string; groupId?: string; archived?: boolean; paused?: boolean }
  | { kind: 'group'; id: string; groupId?: string; archived?: boolean };

export interface EntityActionsContextValue {
  desktop: boolean;
  canManage: Accessor<boolean>;
  canManageFlowGroups?: Accessor<boolean>;
  pinnedKeys: Accessor<ReadonlySet<string>>;
  botGroups: Accessor<readonly BotGroup[]>;
  flowGroups: Accessor<readonly FlowGroup[]>;
  bots: Accessor<readonly Bot[]>;
  flows: Accessor<readonly Flow[]>;
  groupChats: Accessor<readonly GroupChat[]>;
  isPinned: (kind: 'bot' | 'group' | 'flow', id: string) => boolean;
  hasPendingDecision: (kind: 'bot' | 'group' | 'flow', id: string) => boolean;
  togglePin: (kind: 'bot' | 'group' | 'flow', id: string) => void;
  assignGroup: (kind: 'bot' | 'group' | 'flow', id: string, groupId: string | null) => void;
  openCreateGroup: (kind: 'bot' | 'flow') => void;
  openEditBot: (botId: string) => void;
  openStartGroupChat: (botId: string, sourceSessionId?: string) => void;
  openArchiveBot: (botId: string) => void;
  openDeleteBot: (botId: string) => void;
  openEditFlow: (flowId: string) => void;
  togglePauseFlow: (flowId: string) => void;
  exportFlowJson: (flowId: string) => void;
  openImportFlow: () => void;
  openArchiveFlow: (flowId: string) => void;
  openDeleteFlow: (flowId: string) => void;
  openArchiveGroupChat: (groupChatId: string) => void;
  openDeleteGroupChat: (groupChatId: string) => void;
  markUnread: (kind: 'bot' | 'group', id: string, sessionId?: string) => void;
}

const EntityActionsContext = createContext<EntityActionsContextValue | null>(null);

export function useEntityActions(): EntityActionsContextValue | undefined {
  return useContext(EntityActionsContext) ?? undefined;
}

export function EntityActionsProvider(
  props: ParentProps<{
    desktop: boolean;
    canManage: Accessor<boolean>;
    canManageFlowGroups?: Accessor<boolean>;
    pinnedKeys: Accessor<ReadonlySet<string>>;
    waitingKeys?: Accessor<ReadonlySet<string>>;
    botGroups: Accessor<readonly BotGroup[]>;
    flowGroups: Accessor<readonly FlowGroup[]>;
    bots: Accessor<readonly Bot[]>;
    flows: Accessor<readonly Flow[]>;
    groupChats: Accessor<readonly GroupChat[]>;
    onTogglePin: (kind: 'bot' | 'group' | 'flow', id: string) => void;
    onAssignBotGroup: (ref: { kind: 'bot' | 'group'; id: string }, groupId: string | null) => void;
    onAssignFlowGroup: (flowId: string, groupId: string | null) => void;
    onCreateGroup: (kind: 'bot' | 'flow') => void;
    onMarkUnread?: (kind: 'bot' | 'group', id: string, sessionId?: string) => void;
  }>,
) {
  const { t } = usePreferences();
  const quickAction = createHostAction();
  const importAction = createHostAction();
  const deleteGroupAction = createHostAction();

  const [editingBotId, setEditingBotId] = createSignal<string>();
  const [inviteBot, setInviteBot] = createSignal<{ botId: string; sessionId?: string }>();
  const [archivingBotId, setArchivingBotId] = createSignal<string>();
  const [archivingBotError, setArchivingBotError] = createSignal<unknown>();
  const [deletingBotId, setDeletingBotId] = createSignal<string>();

  const [editingFlowId, setEditingFlowId] = createSignal<string>();
  const [archivingFlowId, setArchivingFlowId] = createSignal<string>();
  const [archivingFlowError, setArchivingFlowError] = createSignal<unknown>();
  const [deletingFlowId, setDeletingFlowId] = createSignal<string>();
  const deleteFlowAction = createHostAction();
  const [importingFlow, setImportingFlow] = createSignal(false);
  const [importText, setImportText] = createSignal('');

  const [archivingGroupId, setArchivingGroupId] = createSignal<string>();
  const [archivingGroupError, setArchivingGroupError] = createSignal<unknown>();
  const [deletingGroupId, setDeletingGroupId] = createSignal<string>();
  const [groupDeletePreview, setGroupDeletePreview] = createSignal<{
    sessionCount: number;
    messageCount: number;
  }>();

  const findBot = (id: string | undefined) => (id ? props.bots().find((b) => b.id === id) : undefined);
  const findFlow = (id: string | undefined) => (id ? props.flows().find((f) => f.id === id) : undefined);
  const findGroupChat = (id: string | undefined) => (id ? props.groupChats().find((g) => g.id === id) : undefined);

  function togglePauseFlow(flowId: string) {
    const flow = findFlow(flowId);
    if (!flow || flow.archived) return;
    void quickAction.execute(
      () => invoke('flows.setPaused', { flowId: flow.id, expectedVersion: flow.version, paused: !flow.paused }),
      () => {
        refreshHostViews();
        toast.neutral(!flow.paused ? t('desktop.flows.flowPaused') : t('desktop.flows.flowResumed'));
      },
    );
  }

  function exportFlowJson(flowId: string) {
    const flow = findFlow(flowId);
    if (!flow) return;
    void quickAction.execute(
      () => invoke<Data>('flows.exportFile', { flowId: flow.id }),
      (bundle) => {
        const json = JSON.stringify(bundle, null, 2);
        void navigator.clipboard?.writeText(json).catch(() => {});
        try {
          const blob = new Blob([json], { type: 'application/json' });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = buildExportFlowFileName(flow.name);
          a.click();
          URL.revokeObjectURL(url);
        } catch {
          // Clipboard fallback already succeeded.
        }
        toast.success(t('desktop.flows.exportedFlowJsonSecretsChecked'));
      },
    );
  }

  function copyFlowAgentPrompt() {
    const clipboard = navigator.clipboard;
    if (!clipboard) {
      showToast(t('desktop.flows.agentPromptCopyFailed'));
      return;
    }
    clipboard.writeText(FLOW_AGENT_PROMPT).then(
      () => showToast(t('desktop.flows.agentPromptCopied')),
      () => showToast(t('desktop.flows.agentPromptCopyFailed')),
    );
  }

  function submitImportFlow() {
    let parsed: Data;
    try {
      parsed = JSON.parse(importText()) as Data;
    } catch {
      toast.error(t('desktop.flows.invalidJsonFormat'));
      return;
    }
    void importAction.execute(
      () => invoke<{ flow: Flow }>('flows.importFile', { payload: parsed }),
      (res) => {
        setImportingFlow(false);
        setImportText('');
        refreshHostViews();
        go(`flows/${res.flow.id}`);
        toast.success(t('desktop.flows.importedFlowPausedByDefault'));
      },
    );
  }

  function openDeleteFlow(flowId: string) {
    deleteFlowAction.clearError();
    setDeletingFlowId(flowId);
  }

  function confirmDeleteFlow() {
    const flow = findFlow(deletingFlowId());
    if (!flow) return;
    void deleteFlowAction.execute(
      () => invoke('flows.delete', { id: flow.id, expectedVersion: flow.version }),
      () => {
        setDeletingFlowId(undefined);
        refreshHostViews();
        go('');
      },
    );
  }

  function openDeleteGroupChat(groupChatId: string) {
    deleteGroupAction.clearError();
    setDeletingGroupId(groupChatId);
    setGroupDeletePreview(undefined);
    void invoke<{ sessionCount: number; messageCount: number }>('groupChats.deletePreview', { id: groupChatId })
      .then((res) => setGroupDeletePreview(res))
      .catch(() => {});
  }

  function confirmDeleteGroupChat() {
    const gc = findGroupChat(deletingGroupId());
    if (!gc) return;
    void deleteGroupAction.execute(
      () => invoke('groupChats.delete', { id: gc.id, expectedVersion: gc.version }),
      () => {
        setDeletingGroupId(undefined);
        refreshHostViews();
        go('');
      },
    );
  }

  const value: EntityActionsContextValue = {
    desktop: props.desktop,
    canManage: props.canManage,
    canManageFlowGroups: props.canManageFlowGroups,
    pinnedKeys: props.pinnedKeys,
    botGroups: props.botGroups,
    flowGroups: props.flowGroups,
    bots: props.bots,
    flows: props.flows,
    groupChats: props.groupChats,
    isPinned: (kind, id) => props.pinnedKeys().has(`${kind}:${id}`),
    hasPendingDecision: (kind, id) => Boolean(props.waitingKeys?.().has(`${kind}:${id}`)),
    togglePin: (kind, id) => props.onTogglePin(kind, id),
    assignGroup: (kind, id, groupId) => {
      if (kind === 'flow') props.onAssignFlowGroup(id, groupId);
      else props.onAssignBotGroup({ kind, id }, groupId);
    },
    openCreateGroup: (kind) => props.onCreateGroup(kind),
    openEditBot: (botId) => setEditingBotId(botId),
    openStartGroupChat: (botId, sourceSessionId) => setInviteBot({ botId, sessionId: sourceSessionId }),
    openArchiveBot: (botId) => setArchivingBotId(botId),
    openDeleteBot: (botId) => setDeletingBotId(botId),
    openEditFlow: (flowId) => setEditingFlowId(flowId),
    togglePauseFlow,
    exportFlowJson,
    openImportFlow: () => {
      importAction.clearError();
      setImportingFlow(true);
    },
    openArchiveFlow: (flowId) => setArchivingFlowId(flowId),
    openDeleteFlow,
    openArchiveGroupChat: (groupChatId) => setArchivingGroupId(groupChatId),
    openDeleteGroupChat,
    markUnread: (kind, id, sessionId) => {
      if (props.onMarkUnread) {
        props.onMarkUnread(kind, id, sessionId);
        return;
      }
      const rpc = kind === 'bot' ? 'conversations.markUnread' : 'groupChats.sessions.markUnread';
      const payload =
        kind === 'bot'
          ? { botId: id, ...(sessionId ? { sessionId } : {}) }
          : { groupChatId: id, ...(sessionId ? { groupSessionId: sessionId } : {}) };
      const latch = beginManualMarkUnreadSuppression(kind, id, sessionId);
      void quickAction.execute(
        async () => {
          try {
            const res = await invoke<{
              id?: string;
              lastAssistantMessageAt?: number;
              lastBotMessageAt?: number;
            } | null>(rpc, payload);
            const replyAt = kind === 'bot' ? res?.lastAssistantMessageAt : res?.lastBotMessageAt;
            latch.confirm(res?.id ?? sessionId, replyAt);
            return res;
          } catch (err) {
            latch.rollback();
            throw err;
          }
        },
        () => {
          refreshHostViews();
          toast.neutral(t('desktop.nav.markedAsUnread'));
        },
      );
    },
  };

  return (
    <EntityActionsContext value={value}>
      {props.children}

      {/* Edit BOT modal */}
      <Show when={findBot(editingBotId())}>
        {(bot) => (
          <Modal title={t('desktop.base.configure')} onClose={() => setEditingBotId(undefined)}>
            <BotEditor
              bot={bot()}
              onSave={() => {
                setEditingBotId(undefined);
                refreshHostViews();
              }}
            />
          </Modal>
        )}
      </Show>

      {/* Start Group Chat with BOT modal */}
      <Show when={inviteBot()}>
        {(inv) => (
          <Modal title={t('desktop.bots.startGroupChat')} onClose={() => setInviteBot(undefined)}>
            <GroupCreateForm
              bots={props.bots()}
              botGroups={props.botGroups()}
              sourceBotId={inv().botId}
              sourceSessionId={inv().sessionId}
              onCancel={() => setInviteBot(undefined)}
              onCreated={(gc) => {
                setInviteBot(undefined);
                go(`groups/${gc.id}`);
              }}
            />
          </Modal>
        )}
      </Show>

      {/* Archive / Restore BOT modal */}
      <Show when={findBot(archivingBotId())}>
        {(bot) => (
          <Modal
            title={bot().archived ? t('desktop.bots.restoreBot') : t('desktop.bots.archiveBot')}
            onClose={() => {
              setArchivingBotError(undefined);
              setArchivingBotId(undefined);
            }}
          >
            <div class="live-stack">
              <p>
                {bot().archived ? t('desktop.bots.restoreThisBotToActive') : t('desktop.bots.archiveThisBotAndStop')}
              </p>
              <ErrorNotice error={archivingBotError()} />
              <div class="dialog-footer-actions">
                <Action
                  onClick={() => {
                    setArchivingBotError(undefined);
                    setArchivingBotId(undefined);
                  }}
                >
                  {t('desktop.base.cancel')}
                </Action>
                <CommandButton
                  primary
                  suppressInlineError
                  onError={setArchivingBotError}
                  action={bot().archived ? 'bots.restore' : 'bots.archive'}
                  label={bot().archived ? t('desktop.bots.restoreBot') : t('desktop.bots.archiveBot')}
                  input={() => ({ id: bot().id, expectedVersion: bot().version })}
                  onSuccess={() => {
                    const wasArchived = bot().archived;
                    setArchivingBotError(undefined);
                    setArchivingBotId(undefined);
                    refreshHostViews();
                    if (wasArchived) go('bots/archived');
                  }}
                />
              </div>
            </div>
          </Modal>
        )}
      </Show>

      {/* Delete BOT permanently modal */}
      <Show when={findBot(deletingBotId())}>
        {(bot) => (
          <DeleteBotModal
            bot={bot()}
            onClose={() => setDeletingBotId(undefined)}
            onDeleted={() => {
              setDeletingBotId(undefined);
              refreshHostViews();
              go('');
            }}
          />
        )}
      </Show>

      {/* Edit Flow basics modal */}
      <Show when={findFlow(editingFlowId())}>
        {(flow) => (
          <Modal title={t('desktop.flows.editBasics')} onClose={() => setEditingFlowId(undefined)}>
            <FlowEditor
              flow={flow()}
              onSave={() => {
                setEditingFlowId(undefined);
                refreshHostViews();
              }}
            />
          </Modal>
        )}
      </Show>

      {/* Import Flow JSON modal */}
      <Show when={importingFlow()}>
        <Modal
          title={t('desktop.flows.importFlowFlowJson')}
          onClose={() => {
            importAction.clearError();
            setImportingFlow(false);
          }}
        >
          <div class="live-stack">
            <ErrorNotice error={importAction.error()} />
            <Field
              label={t('desktop.flows.pasteExportedFlowJson')}
              multiline
              value={importText()}
              onInput={setImportText}
            />
            <div class="dialog-footer-actions">
              <span class="dialog-footer-lead">
                <Action icon="copy" onClick={copyFlowAgentPrompt}>
                  {t('desktop.flows.copyAgentPrompt')}
                </Action>
              </span>
              <Action
                onClick={() => {
                  importAction.clearError();
                  setImportingFlow(false);
                }}
              >
                {t('desktop.base.cancel')}
              </Action>
              <Action primary disabled={!importText().trim() || importAction.pending()} onClick={submitImportFlow}>
                {t('desktop.flows.importPaused')}
              </Action>
            </div>
          </div>
        </Modal>
      </Show>

      {/* Archive / Restore Flow modal */}
      <Show when={findFlow(archivingFlowId())}>
        {(flow) => (
          <Modal
            title={flow().archived ? t('desktop.flows.restoreFlow') : t('desktop.flows.archiveFlow')}
            onClose={() => {
              setArchivingFlowError(undefined);
              setArchivingFlowId(undefined);
            }}
          >
            <div class="live-stack">
              <p>
                {flow().archived
                  ? t('desktop.flows.restoreThisFlowToActive')
                  : t('desktop.flows.archiveThisFlowAndStop')}
              </p>
              <ErrorNotice error={archivingFlowError()} />
              <div class="dialog-footer-actions">
                <Action
                  onClick={() => {
                    setArchivingFlowError(undefined);
                    setArchivingFlowId(undefined);
                  }}
                >
                  {t('desktop.base.cancel')}
                </Action>
                <CommandButton
                  primary
                  suppressInlineError
                  onError={setArchivingFlowError}
                  action={flow().archived ? 'flows.restore' : 'flows.archive'}
                  label={flow().archived ? t('desktop.flows.restoreFlow') : t('desktop.flows.archiveFlow')}
                  input={() => ({ id: flow().id, expectedVersion: flow().version })}
                  onSuccess={() => {
                    setArchivingFlowError(undefined);
                    setArchivingFlowId(undefined);
                    refreshHostViews();
                  }}
                />
              </div>
            </div>
          </Modal>
        )}
      </Show>

      {/* Delete Flow modal */}
      <Show when={findFlow(deletingFlowId())}>
        {(flow) => (
          <Modal
            title={t('desktop.flows.deleteFlow')}
            onClose={() => {
              deleteFlowAction.clearError();
              setDeletingFlowId(undefined);
            }}
          >
            <div class="live-stack">
              <ErrorNotice error={deleteFlowAction.error()} />
              <p>{t('desktop.flows.permanentlyDeleteFlowDesc', { name: flow().name })}</p>
              <div class="dialog-footer-actions">
                <Action
                  onClick={() => {
                    deleteFlowAction.clearError();
                    setDeletingFlowId(undefined);
                  }}
                >
                  {t('desktop.base.cancel')}
                </Action>
                <Action primary disabled={deleteFlowAction.pending()} onClick={confirmDeleteFlow}>
                  {t('desktop.flows.deleteFlow')}
                </Action>
              </div>
            </div>
          </Modal>
        )}
      </Show>

      {/* Archive / Restore Group Chat modal */}
      <Show when={findGroupChat(archivingGroupId())}>
        {(gc) => (
          <Modal
            title={gc().archived ? t('desktop.nav.restoreGroupChat') : t('desktop.nav.archiveGroupChat')}
            onClose={() => {
              setArchivingGroupError(undefined);
              setArchivingGroupId(undefined);
            }}
          >
            <div class="live-stack">
              <ErrorNotice error={archivingGroupError()} />
              <div class="dialog-footer-actions">
                <Action
                  onClick={() => {
                    setArchivingGroupError(undefined);
                    setArchivingGroupId(undefined);
                  }}
                >
                  {t('desktop.base.cancel')}
                </Action>
                <CommandButton
                  primary
                  suppressInlineError
                  onError={setArchivingGroupError}
                  action={gc().archived ? 'groupChats.restore' : 'groupChats.archive'}
                  label={gc().archived ? t('desktop.nav.restoreGroupChat') : t('desktop.nav.archiveGroupChat')}
                  input={() => ({ id: gc().id, expectedVersion: gc().version })}
                  onSuccess={() => {
                    setArchivingGroupError(undefined);
                    setArchivingGroupId(undefined);
                    refreshHostViews();
                  }}
                />
              </div>
            </div>
          </Modal>
        )}
      </Show>

      {/* Delete Group Chat modal */}
      <Show when={findGroupChat(deletingGroupId())}>
        {(gc) => (
          <Modal
            title={t('desktop.nav.deleteGroupChat')}
            onClose={() => {
              deleteGroupAction.clearError();
              setDeletingGroupId(undefined);
            }}
          >
            <div class="live-stack">
              <ErrorNotice error={deleteGroupAction.error()} />
              <p>{t('desktop.nav.permanentlyDeleteThisRemovesAll', { name: gc().name })}</p>
              <Show when={groupDeletePreview()}>
                {(prev) => (
                  <p class="muted">
                    {t('desktop.nav.willRemoveGroupTopicS', {
                      sessionCount: prev().sessionCount,
                      messageCount: prev().messageCount,
                    })}
                  </p>
                )}
              </Show>
              <div class="dialog-footer-actions">
                <Action
                  onClick={() => {
                    deleteGroupAction.clearError();
                    setDeletingGroupId(undefined);
                  }}
                >
                  {t('desktop.base.cancel')}
                </Action>
                <Action primary disabled={deleteGroupAction.pending()} onClick={confirmDeleteGroupChat}>
                  {t('desktop.nav.deleteGroupChat')}
                </Action>
              </div>
            </div>
          </Modal>
        )}
      </Show>
    </EntityActionsContext>
  );
}
