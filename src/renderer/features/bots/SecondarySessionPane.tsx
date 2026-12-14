import { deriveTurnNavEntries, type StructuredContextRef } from '@tidehand/composer-kit';
import { deriveMessageTriggerMeta } from '@tidehand/remote-protocol';
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js';
import type { ControlActionRecord, Run } from '../../../shared/host';
import { summarizeAnnotationRegions, type ImageAnnotationItem } from '../../../shared/image-annotation';
import {
  activeRunStatuses,
  createHostAction,
  createHostQuery,
  HostFailure,
  invoke,
  refreshHostViews,
} from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Empty, IconButton } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { SelectMenu } from '../../ui/SelectMenu';
import { ErrorNotice, Loading, Status } from '../../ui/live';
import { StreamingIndicator } from '../../ui/StreamingIndicator';
import { formatA2uiActionMessage, type A2uiUserAction } from '../../shared/execution/a2ui';
import { A2uiCard } from '../../shared/execution/A2uiCard';
import { ChatTurnErrorCard } from '../../shared/execution/ChatTurnErrorCard';
import { resolveDesktopFailedTurnEditableUserMessage } from '../../shared/execution/failedTurnRecovery';
import { persistFailedTurnDismiss } from './page/dismissFailedBotTurn';
import { MobileActionsCard } from '../../shared/execution/MobileActionsCard';
import { ProactiveFeedbackCard } from '../../shared/execution/ProactiveFeedbackCard';
import { annotatedFileName, burnAnnotationsToPng } from '../../shared/execution/annotation-burn-in';
import { createChatScrollController } from '../../shared/execution/chat-scroll';
import { createConversationNavGuide } from '../../shared/execution/createConversationNavGuide';
import { ConversationNavOverlay } from '../../shared/execution/TurnNavRail';
import { HtmlArtifactFrame } from '../../shared/execution/HtmlArtifactFrame';
import { ImageGenerationBlock } from '../../shared/execution/ImageGenerationBlock';
import { InlineAttentionCard } from '../../shared/execution/InlineAttentionCard';
import type { AttentionItem } from '../operations/live-types';
import { hasScopedPendingAskUser, resolveSessionDisplayActiveRun } from './page/session-attention-state';
import { MarkdownContent } from '../../shared/execution/MarkdownContent';
import { McpAppFrame } from '../../shared/execution/McpAppFrame';
import { MessageSteps } from '../../shared/execution/MessageSteps';
import type { ModelDirectory } from '../settings/model-types';
import { Avatar } from './Avatar';
import { BotComposer } from './BotComposer';
import { formatCompactTokens } from './ContextGauge';
import { MessageTriggerAttribution } from './MessageTriggerAttribution';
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
  const { t } = usePreferences();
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

  const transcript = createMemo(() => [...(messages.data()?.items ?? [])].sort((a, b) => a.seq - b.seq));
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
      return `${items.length}:${inProgress() ? '1' : '0'}:${tail?.id ?? ''}:${tail?.text.length ?? 0}`;
    },
  });
  const sessionRuns = createMemo(() =>
    props.runs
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
  const activeRunTrigger = createMemo(() => deriveMessageTriggerMeta(activeRun()?.request));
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
  const lastUserMessageId = () => [...transcript()].reverse().find((m) => m.role === 'user')?.id;
  const userHistory = createMemo(() =>
    [...transcript()]
      .reverse()
      .filter((m) => m.role === 'user' && m.text.trim())
      .map((m) => m.text),
  );

  createEffect(
    () => props.sessionId,
    (_, prev) => {
      if (prev !== undefined && prev !== props.sessionId) {
        setDraft('');
        setStagedAttachments([]);
        setStagedAnnotations({});
        setReplyTo(undefined);
        setDismissedFailedRunId(null);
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
      const streamingMarker = run ? `${run.id}:${run.reasoning?.length ?? 0}:${run.steps?.length ?? 0}` : '';
      return {
        sessionKey: `${props.bot.id}:${props.sessionId}`,
        count: items.length + (interimLen > 0 || run ? 1 : 0),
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

  function send(messageText: string, attachmentIds: string[], contextRefs?: StructuredContextRef[]) {
    if (
      (!messageText.trim() && !attachmentIds.length && !(contextRefs?.length ?? 0)) ||
      props.bot.archived ||
      session()?.archived ||
      burningAnnotations()
    )
      return;
    const replyId = replyTo()?.id;
    void action.execute(
      async () => {
        const finalIds = await resolveBurnIn(attachmentIds);
        return invoke('conversations.send', {
          botId: props.bot.id,
          sessionId: props.sessionId,
          requestId: requestId(),
          text: messageText,
          ...(finalIds.length ? { attachmentIds: finalIds } : {}),
          ...(contextRefs?.length ? { contextRefs } : {}),
          ...(replyId ? { replyToMessageId: replyId } : {}),
        });
      },
      () => {
        setDraft('');
        setStagedAttachments([]);
        setStagedAnnotations({});
        setReplyTo(undefined);
        scrollController.pinToBottom();
        refreshHostViews();
      },
    );
  }

  function steer(messageText: string, attachmentIds: string[]) {
    if (!messageText.trim() || props.bot.archived || session()?.archived || burningAnnotations()) return;
    void action.execute(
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
        setDraft('');
        setStagedAttachments([]);
        setStagedAnnotations({});
        setReplyTo(undefined);
        scrollController.pinToBottom();
        refreshHostViews();
        if (res.delivery === 'steered') {
          props.onNotice(t('desktop.bots.steeredActiveTurn2'));
        } else if (res.delivery === 'queued') {
          props.onNotice(t('desktop.bots.queuedFirstForNextTurn'));
        }
      },
    );
  }

  async function handleA2uiAction(messageId: string, act: A2uiUserAction, summary: string, blockId: string) {
    if (props.bot.archived) throw new HostFailure('BOT_ARCHIVED');
    if (session()?.archived) throw new HostFailure('CONVERSATION_ARCHIVED');
    const payload = formatA2uiActionMessage(summary, act);
    await invoke('conversations.send', {
      botId: props.bot.id,
      sessionId: props.sessionId,
      requestId: requestId(),
      text: payload,
    });
    scrollController.pinToBottom();
    if (!blockId.startsWith('md-a2ui-')) {
      await invoke('mcpApps.recordA2uiAction', {
        botId: props.bot.id,
        sessionId: props.sessionId,
        messageId,
        blockId,
        actionName: act.name,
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
              when={transcript().length || interim() || inProgress()}
              fallback={
                <Show when={!messages.loading()}>
                  <Empty icon="chat" compact label={t('desktop.base.noConversation')} />
                </Show>
              }
            >
              <For each={transcript()}>
                {(message) => (
                  <MessageItem
                    bot={props.bot}
                    botsById={props.botsById}
                    sessionId={props.sessionId}
                    onSelectSession={props.onSelectSession}
                    message={message}
                    run={message.runId ? runsById().get(message.runId) : undefined}
                    turnChangeSet={
                      message.role === 'assistant' && message.runId ? changeSetsByRunId().get(message.runId) : undefined
                    }
                    controlActions={
                      message.role === 'assistant' && message.runId
                        ? controlActionsByRunId().get(message.runId)
                        : undefined
                    }
                    isLastUser={message.id === lastUserMessageId()}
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

              <Show when={interim() || inProgress()}>
                <article class={['message-bot is-streaming', { 'has-trigger-boundary': Boolean(activeRunTrigger()) }]}>
                  <div class="message-copy">
                    <div class="message-author">
                      <Avatar bot={props.bot} size="small" />
                      <strong>{props.bot.name}</strong>
                      <MessageTriggerAttribution trigger={activeRunTrigger()} runId={activeRun()?.id} />
                      <Show when={displayActiveRun()}>{(v) => <Status value={v().status} />}</Show>
                    </div>
                    <MessageSteps run={activeRun()} active hasFinalText={Boolean(interim().trim())} />
                    <Show
                      when={interim()}
                      fallback={
                        <Show
                          when={
                            !activeRun()?.uiBlocks?.some((block) => block.kind === 'image_generation') &&
                            !activeRun()?.reasoning?.trim() &&
                            !(activeRun()?.steps?.length ?? 0)
                          }
                        >
                          <div class="message-streaming-wait">
                            <StreamingIndicator />
                          </div>
                        </Show>
                      }
                    >
                      <div class="message-bubble">
                        <MarkdownContent text={interim()} streaming />
                      </div>
                    </Show>
                    <Show when={(activeRun()?.uiBlocks?.length ?? 0) > 0}>
                      <div class="message-ui-blocks">
                        <For each={activeRun()?.uiBlocks}>
                          {(block) =>
                            block.kind === 'mcp_app' ? (
                              <McpAppFrame
                                botId={props.bot.id}
                                sessionId={props.sessionId}
                                block={block}
                                onUserMessage={(text) => send(text, [])}
                              />
                            ) : block.kind === 'html_artifact' ? (
                              <HtmlArtifactFrame
                                title={block.title}
                                html={block.html}
                                initialHeight={block.height}
                                defaultView="preview"
                                onSendMessage={(text) => send(text, [])}
                              />
                            ) : block.kind === 'image_generation' ? (
                              <ImageGenerationBlock
                                block={block}
                                botId={props.bot.id}
                                onPreviewAttachment={(att) => props.onPreviewAttachment(att, false)}
                              />
                            ) : block.kind === 'mobile_actions' ? (
                              <MobileActionsCard block={block} onNotice={props.onNotice} />
                            ) : block.kind === 'proactive_feedback' ? (
                              <ProactiveFeedbackCard block={block} disabled onNotice={props.onNotice} />
                            ) : (
                              <A2uiCard block={block} disabled />
                            )
                          }
                        </For>
                      </div>
                    </Show>
                  </div>
                </article>
              </Show>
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
                        props.bot.archived || session()?.archived
                          ? undefined
                          : () => {
                              void invoke('conversations.setModelOverride', {
                                botId: props.bot.id,
                                sessionId: props.sessionId,
                                selection: null,
                              })
                                .then(() => {
                                  refreshHostViews();
                                  retryRun(failed().id);
                                })
                                .catch(() => {
                                  // Best-effort reset; user can retry or clear override from the composer.
                                });
                            }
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
        error={action.error() ?? compactAction.error()}
      />
    </section>
  );
}
