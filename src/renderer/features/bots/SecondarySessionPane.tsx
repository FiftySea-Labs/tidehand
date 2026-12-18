import { deriveTurnNavEntries } from '@tidehand/composer-kit';
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js';
import type { ControlActionRecord, Run } from '../../../shared/host';
import { summarizeAnnotationRegions, type ImageAnnotationItem } from '../../../shared/image-annotation';
import {
  activeRunStatuses,
  createHostAction,
  createHostQuery,
  HostFailure,
  invoke,
  refreshHostScopes,
  refreshHostViews,
} from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { canSwitchBotModelForHost } from '../../app/remote-privilege-gates';
import { usePreferences } from '../../i18n/preferences';
import { Empty, IconButton } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { SelectMenu } from '../../ui/SelectMenu';
import { ErrorNotice, Loading } from '../../ui/live';
import {
  collectA2uiBlocksFromMessages,
  ensureCardActionMeta,
  formatCardActionDisplayText,
  type A2uiUserAction,
  type MessageCardActionMeta,
} from '../../shared/execution/a2ui';
import { ChatTurnErrorCard } from '../../shared/execution/ChatTurnErrorCard';
import { resolveDesktopFailedTurnEditableUserMessage } from '../../shared/execution/failedTurnRecovery';
import { persistFailedTurnDismiss } from './page/dismissFailedBotTurn';
import { annotatedFileName, burnAnnotationsToPng } from '../../shared/execution/annotation-burn-in';
import { createChatScrollController } from '../../shared/execution/chat-scroll';
import { createConversationNavGuide } from '../../shared/execution/createConversationNavGuide';
import { ConversationNavOverlay } from '../../shared/execution/TurnNavRail';
import { InlineAttentionCard } from '../../shared/execution/InlineAttentionCard';
import type { AttentionItem } from '../operations/live-types';
import { hasScopedPendingAskUser, resolveSessionDisplayActiveRun } from './page/session-attention-state';
import { BOT_SEND_REFRESH_SCOPES, createBotOptimisticSend } from './page/createBotOptimisticSend';
import { createDesktopBotRunStreamHold, projectBotTranscriptWithStream } from './page/transcript-stream-projection';
import type { ModelDirectory } from '../settings/model-types';
import { BotComposer } from './BotComposer';
import { formatCompactTokens } from './ContextGauge';
import { MessageItem } from './MessageItem';
import { isInternalProactiveReflectionRun, isUserQueuedMessageRun, selectActiveSessionRun } from './queued-run-utils';
import { stopSpeechTts, useSpeechTtsState } from './useSpeechTts';
import type {
  AttachmentMeta,
  Bot,
  Conversation,
  ConversationMessage,
  ConversationPage,
  SteerDeliveryResult,
  TurnChangeSetSummary,
} from './live-types';

function requestId(): string {
  return crypto.randomUUID();
}

/**
 * Self-contained secondary conversation pane for wide-viewport (main area >= 1040px)
 * side-by-side comparison within the same BOT. Holds completely independent scroll,
 * draft, staged attachments, and focus state.
 */
export function SecondarySessionPane(props: {
  bot: Bot;
  botsById?: ReadonlyMap<string, Bot>;
  sessionId: string;
  primarySessionId?: string;
  sessions: Conversation[];
  runs: Run[];
  models?: ModelDirectory;
  focused: boolean;
  onFocus: () => void;
  onSelectSession: (sessionId: string) => void;
  onSwapWithPrimary: () => void;
  onClose: () => void;
  onPreviewAttachment: (attachment: AttachmentMeta, annotate?: boolean) => void;
  onInspectDiff: (changeSet: TurnChangeSetSummary, initialFile?: string) => void;
  onSideQuestion: (quote?: string) => void;
  onNotice: (text: string) => void;
}) {
  const { t, language } = usePreferences();
  const remote = useRemoteContext();
  const [draft, setDraft] = createSignal('');
  const [stagedAttachments, setStagedAttachments] = createSignal<AttachmentMeta[]>([]);
  const [stagedAnnotations, setStagedAnnotations] = createSignal<Record<string, ImageAnnotationItem[]>>({});
  const [burningAnnotations, setBurningAnnotations] = createSignal(false);
  const [replyTo, setReplyTo] = createSignal<ConversationMessage>();
  const action = createHostAction();
  const stopAction = createHostAction();
  const compactAction = createHostAction();
  const [compactingSessionId, setCompactingSessionId] = createSignal<string>();
  const scrollController = createChatScrollController();
  onCleanup(() => scrollController.dispose());
  let inputEl: HTMLElement | undefined;

  const session = () => props.sessions.find((s) => s.id === props.sessionId);
  const messages = createHostQuery<ConversationPage>(
    'conversations.page',
    () => ({ botId: props.bot.id, sessionId: props.sessionId, limit: 50 }),
    true,
  );
  const turnChanges = createHostQuery<TurnChangeSetSummary[]>(
    'turnChanges.list',
    () => ({ botId: props.bot.id, sessionId: props.sessionId }),
    true,
  );
  const controlActions = createHostQuery<ControlActionRecord[]>(
    'controlActions.list',
    () => ({ botId: props.bot.id, sessionId: props.sessionId }),
    true,
  );

  const persistedTranscript = createMemo(() => [...(messages.data()?.items ?? [])].sort((a, b) => a.seq - b.seq));
  const optimisticSend = createBotOptimisticSend({
    botId: () => props.bot.id,
    sessionId: () => props.sessionId,
    isArchived: () => Boolean(props.bot.archived || session()?.archived),
    isBurningAnnotations: burningAnnotations,
    isRemote: () => remote.isRemote(),
    language,
    persistedTranscript,
    authoritativeRuns: () => props.runs,
    activeRun: () => activeRun(),
    hasPendingAskUser: () => hasPendingAskUser(),
    draft,
    setDraft,
    stagedAttachments,
    setStagedAttachments,
    stagedAnnotations,
    setStagedAnnotations,
    replyTo,
    setReplyTo,
    resolveAttachmentsWithBurnIn: resolveBurnIn,
    onAnnotationBurnFailed: () => props.onNotice(t('desktop.bots.failedToRenderImageAnnotations')),
    pinToBottom: () => scrollController.pinToBottom(),
  });
  const transcript = optimisticSend.transcript;
  const navTurns = createMemo(() =>
    deriveTurnNavEntries(
      transcript().map((message) => ({
        id: message.id,
        role: message.role,
        text: message.text,
        kind: message.kind,
        createdAt: message.createdAt,
        steered: message.steered,
        attachmentNames: message.attachments?.map((att) => att.name),
        attachmentCount: message.attachments?.length ?? 0,
      })),
    ),
  );
  const navGuide = createConversationNavGuide({
    sessionKey: () => `${props.bot.id}:${props.sessionId}`,
    turns: navTurns,
    scrollController,
    refreshKey: () => {
      const items = transcript();
      const tail = items.at(-1);
      return `${items.length}:${inProgress() ? '1' : '0'}:${tail?.id ?? ''}`;
    },
  });
  const sessionRuns = createMemo(() =>
    optimisticSend
      .mergeRuns(props.runs)
      .filter(
        (r) =>
          !isInternalProactiveReflectionRun(r) &&
          r.request.executor.kind === 'bot' &&
          r.request.executor.id === props.bot.id &&
          r.request.target.sessionId === props.sessionId,
      )
      .sort((a, b) => b.createdAt - a.createdAt),
  );
  const runsById = createMemo(() => new Map(sessionRuns().map((r) => [r.id, r])));
  const changeSetsByRunId = createMemo(() => new Map((turnChanges.data() ?? []).map((cs) => [cs.runId, cs])));
  const controlActionsByRunId = createMemo(() => {
    const grouped = new Map<string, ControlActionRecord[]>();
    for (const item of controlActions.data() ?? []) {
      const list = grouped.get(item.runId) ?? [];
      list.push(item);
      grouped.set(item.runId, list);
    }
    return grouped;
  });
  const liveAttentions = createHostQuery<AttentionItem[]>('attention.list', () => ({}), true);
  const activeRun = () => selectActiveSessionRun(sessionRuns(), activeRunStatuses);
  const displayActiveRun = createMemo(() =>
    resolveSessionDisplayActiveRun(activeRun(), sessionRuns(), liveAttentions.data(), {
      botId: props.bot.id,
      sessionId: props.sessionId,
    }),
  );
  const hasPendingAskUser = createMemo(() =>
    hasScopedPendingAskUser(liveAttentions.data(), sessionRuns(), {
      botId: props.bot.id,
      sessionId: props.sessionId,
    }),
  );
  const queuedRuns = () => {
    const current = activeRun();
    return sessionRuns()
      .filter((r) => isUserQueuedMessageRun(r) && r.id !== current?.id)
      .sort((a, b) => (a.queueOrder ?? a.createdAt) - (b.queueOrder ?? b.createdAt) || a.createdAt - b.createdAt);
  };
  const [dismissedFailedRunId, setDismissedFailedRunId] = createSignal<string | null>(null);
  const latestRun = () => sessionRuns()[0];
  const inProgress = () => !!activeRun();
  const interim = () => {
    const current = activeRun();
    return current && !transcript().some((m) => m.runId === current.id && m.role === 'assistant') ? current.text : '';
  };
  const streamHold = createDesktopBotRunStreamHold({
    sessionKey: () => `${props.bot.id}:${props.sessionId}`,
    activeRun: () => (inProgress() ? (displayActiveRun() ?? activeRun()) : undefined),
    runsById: () => runsById(),
    transcript: () => transcript(),
  });
  const unifiedItems = createMemo<ReturnType<typeof projectBotTranscriptWithStream>>((prev) =>
    projectBotTranscriptWithStream({
      transcript: transcript(),
      runsById: runsById(),
      activeRun: inProgress() ? (displayActiveRun() ?? activeRun()) : undefined,
      interim: interim(),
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
    return undefined;
  });
  const lastUserMessageId = () => [...transcript()].reverse().find((m) => m.role === 'user')?.id;
  const userHistory = createMemo(() =>
    [...transcript()]
      .reverse()
      .filter((m) => m.role === 'user' && m.text.trim())
      .map((m) => m.text),
  );

  createEffect(
    () => `${props.bot.id}:${props.sessionId}`,
    (_, prev) => {
      if (prev !== undefined && prev !== `${props.bot.id}:${props.sessionId}`) {
        setDraft('');
        setStagedAttachments([]);
        setStagedAnnotations({});
        setReplyTo(undefined);
        setDismissedFailedRunId(null);
        optimisticSend.clearSendError();
        compactAction.clearError();
      }
    },
  );

  createEffect(
    () => {
      const items = transcript();
      const last = items.at(-1);
      const interimLen = interim().length;
      const run = activeRun();
      const streamingMarker = run
        ? `${run.id}:${run.reasoning?.length ?? 0}:${run.steps?.length ?? 0}:${run.stepNotes?.length ?? 0}`
        : '';
      return {
        sessionKey: `${props.bot.id}:${props.sessionId}`,
        count: items.length + (interimLen > 0 || run ? 1 : 0),
        streaming: Boolean(run || interimLen > 0),
        tailKey: last
          ? `${last.id}:${last.seq}:${interimLen}:${streamingMarker}`
          : `interim:${interimLen}:${streamingMarker}`,
      };
    },
    (snapshot) => {
      scrollController.update(snapshot);
    },
  );

  async function resolveBurnIn(attachmentIds: string[]): Promise<string[]> {
    const annMap = stagedAnnotations();
    if (!attachmentIds.some((id) => (annMap[id]?.length ?? 0) > 0)) return attachmentIds;
    setBurningAnnotations(true);
    try {
      const resolved: string[] = [];
      for (const attId of attachmentIds) {
        const marks = annMap[attId];
        if (!marks?.length) {
          resolved.push(attId);
          continue;
        }
        const payload = await invoke<{ meta: AttachmentMeta; dataUrl?: string }>('attachments.read', {
          botId: props.bot.id,
          attachmentId: attId,
        });
        if (!payload.dataUrl) throw new Error('BURN_IN_SOURCE_UNAVAILABLE');
        const burned = await burnAnnotationsToPng(payload.dataUrl, marks);
        const staged = await invoke<AttachmentMeta>('attachments.stageFromData', {
          botId: props.bot.id,
          name: annotatedFileName(payload.meta.name),
          mimeType: 'image/png',
          base64: burned.base64,
          annotationSummary: summarizeAnnotationRegions(marks),
          originalAttachmentId: attId,
        });
        resolved.push(staged.id);
      }
      return resolved;
    } finally {
      setBurningAnnotations(false);
    }
  }

  function compactSession(focus?: string) {
    if (inProgress() || compactAction.pending() || props.bot.archived || session()?.archived) return;
    const sid = props.sessionId;
    setCompactingSessionId(sid);
    void compactAction
      .execute(
        () =>
          invoke<{ beforeTokens?: number; afterTokens?: number }>('conversations.compact', {
            botId: props.bot.id,
            sessionId: sid,
            ...(focus ? { instructions: focus } : {}),
          }),
        (result) => {
          refreshHostViews();
          if (typeof result?.beforeTokens === 'number' && typeof result?.afterTokens === 'number') {
            props.onNotice(
              t('desktop.bots.contextCompactedDelta', {
                before: formatCompactTokens(result.beforeTokens),
                after: formatCompactTokens(result.afterTokens),
              }),
            );
          } else {
            props.onNotice(t('desktop.bots.contextCompacted'));
          }
        },
      )
      .finally(() => {
        if (compactingSessionId() === sid) setCompactingSessionId(undefined);
      });
  }

  function togglePlanMode() {
    if (props.bot.archived || session()?.archived) return;
    const nextEnabled = !session()?.planMode;
    void action.execute(
      () =>
        invoke('conversations.setPlanMode', {
          botId: props.bot.id,
          sessionId: props.sessionId,
          enabled: nextEnabled,
        }),
      () => {
        refreshHostViews();
        props.onNotice(nextEnabled ? t('common.session.planModeOn') : t('common.session.planModeOff'));
      },
    );
  }

  function retryRun(runId: string) {
    if (inProgress() || props.bot.archived || session()?.archived) return;
    setDismissedFailedRunId(null);
    void action.execute(
      () =>
        invoke('conversations.retry', {
          botId: props.bot.id,
          runId,
          requestId: requestId(),
        }),
      refreshHostViews,
    );
  }

  function resetModelAndRetryRun(runId: string) {
    if (inProgress() || props.bot.archived || session()?.archived) return;
    setDismissedFailedRunId(null);
    void action.execute(async () => {
      await invoke('conversations.setModelOverride', {
        botId: props.bot.id,
        sessionId: props.sessionId,
        selection: null,
      });
      return invoke('conversations.retry', {
        botId: props.bot.id,
        runId,
        requestId: requestId(),
      });
    }, refreshHostViews);
  }

  const send = optimisticSend.send;

  async function steer(messageText: string, attachmentIds: string[]): Promise<boolean> {
    if (!messageText.trim() || props.bot.archived || session()?.archived || burningAnnotations()) return false;
    let succeeded = false;
    await action.execute(
      async () => {
        const finalIds = await resolveBurnIn(attachmentIds);
        return invoke<SteerDeliveryResult>('runs.steerActive', {
          botId: props.bot.id,
          sessionId: props.sessionId,
          text: messageText,
          ...(finalIds.length ? { attachmentIds: finalIds } : {}),
        });
      },
      (res) => {
        succeeded = true;
        setDraft('');
        setStagedAttachments([]);
        setStagedAnnotations({});
        setReplyTo(undefined);
        scrollController.pinToBottom();
        refreshHostScopes(BOT_SEND_REFRESH_SCOPES);
        if (res.delivery === 'steered') {
          props.onNotice(t('desktop.bots.steeredActiveTurn2'));
        } else if (res.delivery === 'queued') {
          props.onNotice(t('desktop.bots.queuedFirstForNextTurn'));
        }
      },
      { refreshScopes: false },
    );
    return succeeded;
  }

  const sessionA2uiBlocks = createMemo(() =>
    collectA2uiBlocksFromMessages(
      unifiedItems().map((entry) => ({
        text: entry.message.text,
        uiBlocks: entry.message.uiBlocks ?? entry.run?.uiBlocks,
      })),
    ),
  );

  async function handleA2uiAction(
    messageId: string,
    act: A2uiUserAction,
    summary: string,
    blockId: string,
    cardAction?: MessageCardActionMeta,
    displayText?: string,
  ) {
    if (props.bot.archived) throw new HostFailure('BOT_ARCHIVED');
    if (session()?.archived) throw new HostFailure('CONVERSATION_ARCHIVED');
    const effectiveCardAction = ensureCardActionMeta(act, summary, cardAction);
    const payloadText = displayText?.trim() || formatCardActionDisplayText(effectiveCardAction);
    await invoke('conversations.send', {
      botId: props.bot.id,
      sessionId: props.sessionId,
      requestId: requestId(),
      text: payloadText,
      cardAction: effectiveCardAction,
    });
    scrollController.pinToBottom();
    if (!blockId.startsWith('md-a2ui-')) {
      await invoke('mcpApps.recordA2uiAction', {
        botId: props.bot.id,
        sessionId: props.sessionId,
        messageId,
        blockId,
        actionName: act.name,
        actionLabel: effectiveCardAction.actionLabel,
        summary,
        values: act.context,
      }).catch(() => {});
    }
    refreshHostViews();
  }

  const switchableSessions = () => props.sessions.filter((s) => !s.archived && s.id !== props.primarySessionId);

  return (
    <section
      class={['bot-split-pane bot-split-secondary', { 'is-focused': props.focused }]}
      aria-label={t('desktop.bots.comparisonConversationPane')}
      onPointerDown={props.onFocus}
      onFocusIn={props.onFocus}
    >
      <div class="split-pane-head">
        <div class="split-pane-title-wrap">
          <Icon name="split" />
          <SelectMenu
            variant="ghost"
            class="split-pane-select"
            ariaLabel={t('desktop.bots.selectComparisonConversation')}
            value={props.sessionId}
            options={switchableSessions().map((item) => ({ value: item.id, label: item.title }))}
            onChange={(nextId) => props.onSelectSession(nextId)}
          />
        </div>
        <div class="split-pane-actions">
          <IconButton icon="swap" label={t('desktop.bots.swapPanes')} onClick={props.onSwapWithPrimary} />
          <IconButton icon="close" label={t('desktop.bots.closeSplitView')} onClick={props.onClose} />
        </div>
      </div>

      <div class="entity-scroll-stage" ref={(el) => navGuide.bindStage(el)}>
        <div
          ref={(el) => {
            scrollController.attach(el);
            navGuide.bindScroller(el);
          }}
          class="entity-scroll split-pane-scroll"
        >
          <div class="transcript split-transcript">
            <Loading active={messages.loading()} />
            <ErrorNotice error={messages.error()} onRetry={messages.refresh} />
            <Show
              when={unifiedItems().length > 0 || interim() || inProgress()}
              fallback={
                <Show when={!messages.loading()}>
                  <Empty icon="chat" compact label={t('desktop.base.noConversation')} />
                </Show>
              }
            >
              <For each={unifiedItems()} keyed={(item) => item.id}>
                {(item) => (
                  <MessageItem
                    bot={props.bot}
                    botsById={props.botsById}
                    sessionId={props.sessionId}
                    onSelectSession={props.onSelectSession}
                    message={item().message}
                    sessionA2uiBlocks={sessionA2uiBlocks()}
                    run={item().run}
                    streaming={item().streaming}
                    settledFromStream={item().settledFromStream}
                    settledFromOptimistic={
                      item().message.role === 'user' ? optimisticSend.isSettledOptimisticMessage(item().id) : false
                    }
                    isLatestAssistant={item().id === effectiveLastAssistantId()}
                    turnChangeSet={
                      !item().streaming && item().message.role === 'assistant' && item().message.runId
                        ? changeSetsByRunId().get(item().message.runId!)
                        : undefined
                    }
                    controlActions={
                      !item().streaming && item().message.role === 'assistant' && item().message.runId
                        ? controlActionsByRunId().get(item().message.runId!)
                        : undefined
                    }
                    isLastUser={item().id === lastUserMessageId()}
                    busy={inProgress()}
                    archived={props.bot.archived || session()?.archived}
                    onReply={(msg) => {
                      setReplyTo(msg);
                      queueMicrotask(() => inputEl?.focus());
                    }}
                    onFork={(msg) => {
                      void action.execute(
                        () =>
                          invoke<Conversation>('conversations.fork', {
                            botId: props.bot.id,
                            sessionId: props.sessionId,
                            fromMessageId: msg.id,
                          }),
                        (forked) => {
                          refreshHostViews();
                          props.onSelectSession(forked.id);
                          props.onNotice(t('desktop.bots.forkedInto2', { title: forked.title }));
                        },
                      );
                    }}
                    onRetry={(runId) => {
                      void action.execute(
                        () =>
                          invoke('conversations.retry', {
                            botId: props.bot.id,
                            runId,
                            requestId: requestId(),
                          }),
                        refreshHostViews,
                      );
                    }}
                    onEditResend={(msg, nextText) => {
                      void action.execute(
                        () =>
                          invoke('conversations.editAndResend', {
                            botId: props.bot.id,
                            sessionId: props.sessionId,
                            messageId: msg.id,
                            text: nextText,
                            requestId: requestId(),
                          }),
                        () => {
                          if (useSpeechTtsState()().sessionId === props.sessionId) stopSpeechTts();
                          refreshHostViews();
                        },
                      );
                    }}
                    onDelete={(msg) => {
                      void action.execute(
                        () =>
                          invoke('conversations.deleteMessage', {
                            botId: props.bot.id,
                            sessionId: props.sessionId,
                            messageId: msg.id,
                            confirmedHighRisk: true,
                          }),
                        () => {
                          if (useSpeechTtsState()().messageId === msg.id) stopSpeechTts();
                          refreshHostViews();
                        },
                      );
                    }}
                    onPreviewAttachment={(att) => props.onPreviewAttachment(att, false)}
                    onInspectDiff={props.onInspectDiff}
                    onSideQuestion={props.onSideQuestion}
                    onA2uiAction={handleA2uiAction}
                    onMcpAppMessage={(text) => send(text, [])}
                    onInsertDraft={(text) => {
                      setDraft((prev) => (prev ? `${prev}\n${text}` : text));
                      queueMicrotask(() => inputEl?.focus());
                    }}
                    onNotice={props.onNotice}
                  />
                )}
              </For>
            </Show>

            <Show
              when={
                latestRun()?.error &&
                !latestRun()?.errorDismissed &&
                !inProgress() &&
                dismissedFailedRunId() !== latestRun()?.id
              }
            >
              <Show when={latestRun()}>
                {(failed) => {
                  const editableUser = () => resolveDesktopFailedTurnEditableUserMessage(failed(), transcript());
                  return (
                    <ChatTurnErrorCard
                      run={failed()}
                      retrying={action.pending()}
                      hasSessionModelOverride={Boolean(session()?.modelOverride)}
                      onResetModelAndRetry={
                        props.bot.archived ||
                        session()?.archived ||
                        !canSwitchBotModelForHost(remote.activeHost(), props.bot, remote.canManage())
                          ? undefined
                          : () => resetModelAndRetryRun(failed().id)
                      }
                      onRetry={props.bot.archived || session()?.archived ? undefined : () => retryRun(failed().id)}
                      onEditAndResend={
                        props.bot.archived || session()?.archived || !editableUser()
                          ? undefined
                          : () => {
                              const target = editableUser();
                              if (target) {
                                setDraft(target.text);
                                inputEl?.focus();
                              }
                            }
                      }
                      onDismiss={() => {
                        setDismissedFailedRunId(failed().id);
                        persistFailedTurnDismiss(props.sessionId, failed().id);
                      }}
                      onSwitched={refreshHostViews}
                    />
                  );
                }}
              </Show>
            </Show>
          </div>
        </div>
        <ConversationNavOverlay guide={navGuide} />
      </div>

      <InlineAttentionCard
        sessionRuns={sessionRuns()}
        bot={props.bot}
        lineageScope={{ botId: props.bot.id, sessionId: props.sessionId }}
      />
      <BotComposer
        bot={props.bot}
        session={session()}
        showSpeechCollar={false}
        models={props.models}
        activeRun={activeRun()}
        pendingAskUser={hasPendingAskUser()}
        queuedRuns={queuedRuns()}
        userHistory={userHistory()}
        draft={draft()}
        setDraft={setDraft}
        stagedAttachments={stagedAttachments()}
        setStagedAttachments={setStagedAttachments}
        stagedAnnotations={stagedAnnotations()}
        onAnnotateAttachment={(att) => props.onPreviewAttachment(att, true)}
        onRemoveAttachment={(id) => {
          setStagedAttachments((list) => list.filter((item) => item.id !== id));
          setStagedAnnotations((prev) => {
            const next = { ...prev };
            delete next[id];
            return next;
          });
        }}
        replyTo={replyTo()}
        surfaceBlocks={sessionA2uiBlocks()}
        onClearReply={() => setReplyTo(undefined)}
        onSend={send}
        onSteer={steer}
        onNotice={props.onNotice}
        onSideQuestion={(q) => props.onSideQuestion(q)}
        onStop={() => {
          const current = activeRun();
          if (current && current.status !== 'cancelling') {
            void stopAction.execute(() => invoke('runs.cancel', { runId: current.id }), refreshHostViews);
          }
        }}
        onNewConversation={() => {
          void action.execute(
            () => invoke<Conversation>('conversations.create', { botId: props.bot.id }),
            (created) => {
              refreshHostViews();
              props.onSelectSession(created.id);
            },
          );
        }}
        onCompact={compactSession}
        onTogglePlanMode={togglePlanMode}
        compacting={compactAction.pending() && compactingSessionId() === props.sessionId}
        planMode={Boolean(session()?.planMode)}
        onPreviewAttachment={(att) => props.onPreviewAttachment(att, false)}
        inputRef={(el) => {
          inputEl = el;
        }}
        pending={action.pending() || burningAnnotations()}
        error={optimisticSend.sendError() ?? action.error() ?? compactAction.error()}
      />
    </section>
  );
}
