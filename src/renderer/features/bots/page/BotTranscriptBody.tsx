import type { AvatarLiveState } from '@tidehand/avatar-kit';
import { createEffect, createMemo, For, Show } from 'solid-js';
import type { ControlActionRecord, Run } from '../../../../shared/host';
import { go, href } from '../../../app/navigation';
import { createHostAction, HostFailure, invoke, refreshHostViews } from '../../../app/host';
import { useI18n, usePreferences } from '../../../i18n/preferences';
import type { A2uiUserAction } from '../../../shared/execution/a2ui';
import { ChatTurnErrorCard } from '../../../shared/execution/ChatTurnErrorCard';
import type { DesktopConversationShareController } from '../../../shared/execution/ConversationShareOverlay';
import { resolveDesktopFailedTurnEditableUserMessage } from '../../../shared/execution/failedTurnRecovery';
import { persistFailedTurnDismiss } from './dismissFailedBotTurn';
import { Action, Empty } from '../../../ui/components';
import { Icon } from '../../../ui/icons';
import { ErrorNotice, Loading } from '../../../ui/live';
import { Avatar } from '../Avatar';
import { MessageItem } from '../MessageItem';
import type { AttachmentMeta, Bot, Conversation, ConversationMessage, TurnChangeSetSummary } from '../live-types';
import { createDesktopBotRunStreamHold, projectBotTranscriptWithStream } from './transcript-stream-projection';

export interface BotTranscriptBodyProps {
  bot: Bot;
  botsById: Map<string, Bot>;
  session?: Conversation;
  sessionId?: string;
  splitActive: boolean;
  queryError: unknown;
  loading: boolean;
  hasOlder: boolean;
  loadOlderPending: boolean;
  loadOlderError: unknown;
  onRetryQueries: () => void;
  onLoadOlder: () => void;
  transcript: ConversationMessage[];
  runsById: Map<string, Run>;
  changeSetsByRunId: Map<string, TurnChangeSetSummary>;
  controlActionsByRunId: Map<string, ControlActionRecord[]>;
  lastUserMessageId?: string;
  lastAssistantMessageId?: string;
  inProgress: boolean;
  interim: string;
  activeRun?: Run;
  latestRun?: Run;
  dismissedFailedRunId: string | null;
  botLiveState: AvatarLiveState;
  isStepCommittedConnection: boolean;
  starterSending: boolean;
  actionPending: boolean;
  findMatchSet: Set<string>;
  activeMatchId?: string;
  onSendStarterPrompt: (prompt: string) => void;
  onReply: (message: ConversationMessage) => void;
  onFork: (message: ConversationMessage) => void;
  onRewind: (message: ConversationMessage) => void;
  onRetryRun: (runId: string) => void;
  onEditResend: (message: ConversationMessage, nextText: string) => void;
  onEditFailedUserDraft: (text: string) => void;
  onDelete: (message: ConversationMessage) => void;
  onPreviewAttachment: (att: AttachmentMeta) => void;
  onInspectDiff: (cs: TurnChangeSetSummary, initialFile?: string) => void;
  onSideQuestion: (quote?: string) => void;
  onA2uiAction: (messageId: string, act: A2uiUserAction, summary: string, blockId: string) => Promise<void>;
  onSendMessage: (text: string) => void;
  onOpenMemoryPanel?: () => void;
  onInsertDraft: (text: string) => void;
  onDismissFailedRun: (runId: string) => void;
  onNotice: (text: string) => void;
  needsModelSetup?: boolean;
  share?: DesktopConversationShareController;
  onStepsCollapse?: () => void;
}

export function BotTranscriptBody(props: BotTranscriptBodyProps) {
  const { t } = usePreferences();
  const { formatError } = useI18n();
  const resetRetryAction = createHostAction();

  const streamHold = createDesktopBotRunStreamHold({
    sessionKey: () => (props.sessionId ? `${props.bot.id}:${props.sessionId}` : props.bot.id),
    activeRun: () => (props.inProgress ? props.activeRun : undefined),
    runsById: () => props.runsById,
    transcript: () => props.transcript,
  });

  const unifiedItems = createMemo<ReturnType<typeof projectBotTranscriptWithStream>>((prev) =>
    projectBotTranscriptWithStream({
      transcript: props.transcript,
      runsById: props.runsById,
      activeRun: props.inProgress ? props.activeRun : undefined,
      interim: props.interim,
      heldRun: streamHold.heldRun(),
      streamedRunIds: streamHold.streamedRunIds,
      previous: prev,
    }),
  );

  const effectiveLastAssistantId = createMemo(() => {
    const items = unifiedItems();
    for (let i = items.length - 1; i >= 0; i -= 1) {
      if (items[i]!.message.role === 'assistant') return items[i]!.id;
    }
    return props.lastAssistantMessageId;
  });

  createEffect(
    () => resetRetryAction.error(),
    (err) => {
      if (!err) return;
      const details = err instanceof HostFailure ? err.details : undefined;
      props.onNotice(formatError(err, details as Parameters<typeof formatError>[1]).message);
    },
  );

  return (
    <>
      <Show when={props.needsModelSetup}>
        <div class="cold-start-banner" role="status">
          <span class="cold-start-copy">
            <Icon name="cpu" />
            <span>{t('desktop.bots.connectAnAiModelProvider')}</span>
          </span>
          <a class="cold-start-link" href={href('settings/models')}>
            <span>{t('desktop.bots.configureModel')}</span>
            <Icon name="next" />
          </a>
        </div>
      </Show>
      <div class={['transcript', { 'split-transcript': props.splitActive }]}>
        <ErrorNotice error={props.queryError} onRetry={props.onRetryQueries} />
        <Loading active={props.loading} />
        <Show when={props.hasOlder}>
          <Action disabled={props.loadOlderPending} onClick={props.onLoadOlder}>
            {t('desktop.bots.loadOlderMessages')}
          </Action>
        </Show>
        <ErrorNotice error={props.loadOlderError} />

        <Show
          when={unifiedItems().length > 0 || props.interim || props.inProgress}
          fallback={
            <Show when={!props.loading}>
              <Show
                when={(props.bot.starterPrompts?.length ?? 0) > 0 && !props.bot.archived}
                fallback={<Empty icon="chat" label={t('desktop.base.noConversation')} />}
              >
                <div class="starter-empty">
                  <Avatar bot={props.bot} size="large" state={props.botLiveState} alive hoverWake pokeable />
                  <h2>{props.bot.name}</h2>
                  <div class="starter-prompts" role="group" aria-label={t('desktop.bots.starterPrompts')}>
                    <For each={props.bot.starterPrompts}>
                      {(prompt) => (
                        <button
                          type="button"
                          class="starter-pill"
                          disabled={props.starterSending || props.actionPending}
                          onClick={() => props.onSendStarterPrompt(prompt)}
                        >
                          {prompt}
                        </button>
                      )}
                    </For>
                  </div>
                </div>
              </Show>
            </Show>
          }
        >
          <For each={unifiedItems()} keyed={(item) => item.id}>
            {(item) => (
              <MessageItem
                bot={props.bot}
                botsById={props.botsById}
                sessionId={props.sessionId}
                message={item().message}
                run={item().run}
                streaming={item().streaming}
                settledFromStream={item().settledFromStream}
                botLiveState={props.botLiveState}
                isStepCommittedConnection={props.isStepCommittedConnection}
                turnChangeSet={
                  !item().streaming && item().message.role === 'assistant' && item().message.runId
                    ? props.changeSetsByRunId.get(item().message.runId!)
                    : undefined
                }
                controlActions={
                  !item().streaming && item().message.role === 'assistant' && item().message.runId
                    ? props.controlActionsByRunId.get(item().message.runId!)
                    : undefined
                }
                isLastUser={item().id === props.lastUserMessageId}
                isLatestAssistant={item().id === effectiveLastAssistantId()}
                busy={props.inProgress}
                archived={props.bot.archived || props.session?.archived}
                searchHit={!item().streaming && props.findMatchSet.has(item().id)}
                searchActive={!item().streaming && props.activeMatchId === item().id}
                onReply={props.onReply}
                onFork={props.onFork}
                onRewind={props.onRewind}
                onRetry={props.onRetryRun}
                onEditResend={props.onEditResend}
                onDelete={props.onDelete}
                onPreviewAttachment={props.onPreviewAttachment}
                onInspectDiff={props.onInspectDiff}
                onSideQuestion={props.onSideQuestion}
                onA2uiAction={props.onA2uiAction}
                onMcpAppMessage={props.onSendMessage}
                onReadyContinue={props.onSendMessage}
                onOpenMemoryPanel={props.onOpenMemoryPanel}
                onInsertDraft={props.onInsertDraft}
                onSelectSession={(targetSessionId) => go(`bots/${props.bot.id}/${targetSessionId}`)}
                onNotice={props.onNotice}
                shareSelectMode={props.share?.selectMode()}
                shareSelected={props.share?.selectedSet().has(item().id)}
                onToggleShareSelect={props.share?.toggleMessage}
                onShareText={props.share?.shareText}
                onStartShareImage={props.share?.startLongImage}
                onStepsCollapse={props.onStepsCollapse}
              />
            )}
          </For>
        </Show>

        <Show
          when={
            props.latestRun?.error &&
            !props.latestRun?.errorDismissed &&
            !props.inProgress &&
            props.dismissedFailedRunId !== props.latestRun?.id
          }
        >
          <Show when={props.latestRun}>
            {(failed) => {
              const editableUser = () => resolveDesktopFailedTurnEditableUserMessage(failed(), props.transcript);
              return (
                <ChatTurnErrorCard
                  run={failed()}
                  retrying={props.actionPending || resetRetryAction.pending()}
                  hasSessionModelOverride={Boolean(props.session?.modelOverride)}
                  onResetModelAndRetry={
                    props.bot.archived || props.session?.archived || !props.session?.id
                      ? undefined
                      : () => {
                          const sid = props.session!.id;
                          void resetRetryAction.execute(
                            () =>
                              invoke('conversations.setModelOverride', {
                                botId: props.bot.id,
                                sessionId: sid,
                                selection: null,
                              }),
                            () => {
                              refreshHostViews();
                              props.onRetryRun(failed().id);
                            },
                          );
                        }
                  }
                  onRetry={
                    props.bot.archived || props.session?.archived ? undefined : () => props.onRetryRun(failed().id)
                  }
                  onEditAndResend={
                    props.bot.archived || props.session?.archived || !editableUser()
                      ? undefined
                      : () => {
                          const target = editableUser();
                          if (target) props.onEditFailedUserDraft(target.text);
                        }
                  }
                  onDismiss={() => {
                    props.onDismissFailedRun(failed().id);
                    persistFailedTurnDismiss(props.session?.id, failed().id);
                  }}
                  onSwitched={refreshHostViews}
                />
              );
            }}
          </Show>
        </Show>
      </div>
    </>
  );
}
