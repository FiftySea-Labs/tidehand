import type { DesktopTranslate } from '@tidehand/i18n/desktop';
import { createSignal } from 'solid-js';
import type { ImageAnnotationItem } from '../../../../shared/image-annotation';
import { createHostAction, HostFailure, invoke, refreshHostScopes, requestId } from '../../../app/host';
import { go } from '../../../app/navigation';
import type { A2uiUserAction, MessageCardActionMeta } from '../../../shared/execution/a2ui';
import type { ChatScrollController } from '../../../shared/execution/chat-scroll';
import type { ToastTone } from '../../../ui/toast';
import { formatCompactTokens } from '../ContextGauge';
import type {
  AttachmentMeta,
  Bot,
  Conversation,
  ConversationMessage,
  ConversationPage,
  SteerDeliveryResult,
} from '../live-types';
import { stopSpeechTts, useSpeechTtsState } from '../useSpeechTts';
import {
  BOT_REFRESH_SCOPES,
  dispatchBotA2uiAction,
  exportBotSessionMarkdown,
  formatBotCompactNotice,
  resolveAttachmentsWithBurnIn as resolveBurnedAttachments,
} from './bot-page-actions';
import { BOT_SEND_REFRESH_SCOPES } from './createBotOptimisticSend';
import { isUncertainSteerError } from './older-pages-reclaim';

export interface UseBotConversationCommandsParams {
  bot: () => Bot;
  routeSessionId: () => string | undefined;
  selectedSessionId: () => string | undefined;
  session: () => Conversation | undefined;
  inProgress: () => boolean;
  canSplit: () => boolean;
  messagesNextBeforeSeq: () => number | undefined;
  action: ReturnType<typeof createHostAction>;
  stagedAnnotations: () => Record<string, ImageAnnotationItem[]>;
  setDraft: (value: string) => void;
  setStagedAttachments: (items: AttachmentMeta[]) => void;
  setStagedAnnotations: (value: Record<string, ImageAnnotationItem[]>) => void;
  setReplyTo: (msg: ConversationMessage | undefined) => void;
  selectSession: (sessionId: string) => void;
  openSplitSession: (sessionId: string) => void;
  send: (text: string, attachmentIds: string[]) => unknown;
  getScrollEl: () => HTMLDivElement | undefined;
  scrollController: ChatScrollController;
  onClearUnreadAnchor?: () => void;
  showNotice: (text: string, action?: { label: string; onClick: () => void }, tone?: ToastTone) => void;
  t: DesktopTranslate;
}

/**
 * Encapsulates conversation command actions for `BotPage`:
 * attachment annotation burn-in, plan-mode toggle, mid-turn steer, starter prompts,
 * retry, edit-and-resend, fork, compact, markdown export, A2UI dispatch, and older-page loading.
 */
export function useBotConversationCommands(params: UseBotConversationCommandsParams) {
  const compactAction = createHostAction();
  const loadOlder = createHostAction();
  const [compactingSessionId, setCompactingSessionId] = createSignal<string>();
  const [burningAnnotations, setBurningAnnotations] = createSignal(false);
  const [starterSending, setStarterSending] = createSignal(false);
  const [dismissedFailedRunId, setDismissedFailedRunId] = createSignal<string | null>(null);
  const [older, setOlder] = createSignal<ConversationMessage[]>([]);
  const [olderCursor, setOlderCursor] = createSignal<number | null>();

  const cursor = () => (olderCursor() === undefined ? params.messagesNextBeforeSeq() : (olderCursor() ?? undefined));

  async function resolveAttachmentsWithBurnIn(attachmentIds: string[]): Promise<string[]> {
    setBurningAnnotations(true);
    try {
      return await resolveBurnedAttachments({
        botId: params.bot().id,
        attachmentIds,
        annotationsByAttachmentId: params.stagedAnnotations(),
        invoke,
      });
    } finally {
      setBurningAnnotations(false);
    }
  }

  function togglePlanMode() {
    const sid = params.selectedSessionId();
    if (!sid || params.bot().archived || params.session()?.archived) return;
    const nextEnabled = !params.session()?.planMode;
    void params.action.execute(
      () => invoke('conversations.setPlanMode', { botId: params.bot().id, sessionId: sid, enabled: nextEnabled }),
      () =>
        params.showNotice(nextEnabled ? params.t('common.session.planModeOn') : params.t('common.session.planModeOff')),
      { refreshScopes: BOT_REFRESH_SCOPES.planMode },
    );
  }

  const steerOutbox = new Map<string, string>();
  async function steer(
    messageText: string,
    attachmentIds: string[],
    options?: { voiceDictation?: true },
  ): Promise<boolean> {
    const sid = params.selectedSessionId();
    const bot = params.bot();
    if (!sid || !messageText.trim() || bot.archived || params.session()?.archived || burningAnnotations()) return false;
    const steerKey = `${bot.id}:${sid}:${messageText}:${attachmentIds.join(',')}`;
    let succeeded = false;
    await params.action.execute(
      async () => {
        let finalIds = attachmentIds;
        try {
          finalIds = await resolveAttachmentsWithBurnIn(attachmentIds);
        } catch {
          params.showNotice(params.t('desktop.bots.failedToRenderImageAnnotations2'), undefined, 'error');
          throw new Error('ANNOTATION_BURN_FAILED');
        }
        const reqId = steerOutbox.get(steerKey) ?? requestId();
        if (!steerOutbox.has(steerKey)) {
          if (steerOutbox.size >= 32) steerOutbox.delete(steerOutbox.keys().next().value!);
          steerOutbox.set(steerKey, reqId);
        }
        return invoke<SteerDeliveryResult>('runs.steerActive', {
          botId: bot.id,
          sessionId: sid,
          requestId: reqId,
          text: messageText,
          ...(finalIds.length ? { attachmentIds: finalIds } : {}),
          ...(options?.voiceDictation === true ? { voiceDictation: true } : {}),
        }).catch((err) => {
          if (!isUncertainSteerError(err)) steerOutbox.delete(steerKey);
          throw err;
        });
      },
      (result) => {
        steerOutbox.delete(steerKey);
        succeeded = true;
        params.setDraft('');
        params.setStagedAttachments([]);
        params.setStagedAnnotations({});
        params.setReplyTo(undefined);
        params.onClearUnreadAnchor?.();
        params.scrollController.pinToBottom();
        refreshHostScopes(BOT_SEND_REFRESH_SCOPES);
        if (result.delivery === 'steered')
          params.showNotice(params.t('desktop.bots.steeredActiveTurn2'), undefined, 'success');
        else if (result.delivery === 'queued' && result.reason === 'STEER_UNSUPPORTED')
          params.showNotice(params.t('desktop.bots.engineDoesNotSupportMid'), undefined, 'warning');
        else if (result.delivery === 'queued') params.showNotice(params.t('desktop.bots.queuedFirstForNextTurn'));
      },
      { refreshScopes: false },
    );
    return succeeded;
  }

  function sendStarterPrompt(promptText: string) {
    if (
      starterSending() ||
      params.action.pending() ||
      params.inProgress() ||
      params.bot().archived ||
      params.session()?.archived
    ) {
      return;
    }
    setStarterSending(true);
    void params.send(promptText, []);
  }

  function retryRun(runId: string) {
    if (params.inProgress() || params.bot().archived || params.session()?.archived) return;
    void params.action.execute(
      () => invoke('conversations.retry', { botId: params.bot().id, runId, requestId: requestId() }),
      undefined,
      { refreshScopes: BOT_REFRESH_SCOPES.send },
    );
  }

  function editAndResend(message: ConversationMessage, nextText: string) {
    const sid = params.selectedSessionId();
    if (!sid || params.inProgress() || params.bot().archived || params.session()?.archived) return;
    void params.action.execute(
      () =>
        invoke('conversations.editAndResend', {
          botId: params.bot().id,
          sessionId: sid,
          messageId: message.id,
          text: nextText,
          requestId: requestId(),
        }),
      () => {
        if (useSpeechTtsState()().sessionId === sid) stopSpeechTts();
      },
      { refreshScopes: BOT_REFRESH_SCOPES.editMessage },
    );
  }

  function forkMessage(message: ConversationMessage) {
    const sid = params.selectedSessionId();
    if (!sid || params.bot().archived) return;
    void params.action.execute(
      () =>
        invoke<Conversation>('conversations.fork', {
          botId: params.bot().id,
          sessionId: sid,
          fromMessageId: message.id,
        }),
      (forked) => {
        params.selectSession(forked.id);
        params.showNotice(
          params.t('desktop.bots.forkedInto', { title: forked.title }),
          params.canSplit()
            ? { label: params.t('desktop.bots.compareSideBySide'), onClick: () => params.openSplitSession(sid) }
            : undefined,
          'success',
        );
      },
      { refreshScopes: BOT_REFRESH_SCOPES.fork },
    );
  }

  function compactSession(focus?: string, targetSessionId?: string) {
    const sid = targetSessionId ?? params.selectedSessionId();
    if (!sid || compactAction.pending() || params.bot().archived) return;
    if (sid === params.selectedSessionId() && (params.inProgress() || params.session()?.archived)) return;
    setCompactingSessionId(sid);
    void compactAction
      .execute(
        () =>
          invoke<{ beforeTokens?: number; afterTokens?: number }>('conversations.compact', {
            botId: params.bot().id,
            sessionId: sid,
            ...(focus ? { instructions: focus } : {}),
          }),
        (result) =>
          params.showNotice(
            formatBotCompactNotice(
              result,
              formatCompactTokens,
              (before, after) => params.t('desktop.bots.contextCompactedDelta', { before, after }),
              params.t('desktop.bots.contextCompacted'),
            ),
            undefined,
            'success',
          ),
        { refreshScopes: BOT_REFRESH_SCOPES.compact },
      )
      .finally(() => {
        if (compactingSessionId() === sid) setCompactingSessionId(undefined);
      });
  }

  function exportSession(targetSessionId?: string, copyOnly = false) {
    const sid = targetSessionId ?? params.selectedSessionId();
    if (!sid) return;
    void params.action.execute(
      async () => {
        const outcome = await exportBotSessionMarkdown({
          botId: params.bot().id,
          sessionId: sid,
          invoke,
          copyOnly,
          writeClipboard: (text) => navigator.clipboard.writeText(text),
        });
        if (outcome.destination === 'file') {
          params.showNotice(params.t('desktop.bots.exported', { fileName: outcome.fileName }), undefined, 'success');
        } else if (outcome.destination === 'clipboard') {
          params.showNotice(params.t('desktop.bots.copiedMarkdownTranscriptToClipboard'), undefined, 'success');
        }
      },
      undefined,
      { refreshScopes: false },
    );
  }

  async function handleA2uiAction(
    messageId: string,
    act: A2uiUserAction,
    summary: string,
    blockId: string,
    cardAction?: MessageCardActionMeta,
    displayText?: string,
  ) {
    if (params.bot().archived) throw new HostFailure('BOT_ARCHIVED');
    if (params.session()?.archived) throw new HostFailure('CONVERSATION_ARCHIVED');
    const result = await dispatchBotA2uiAction({
      botId: params.bot().id,
      sessionId: params.selectedSessionId(),
      messageId,
      act,
      summary,
      blockId,
      cardAction,
      displayText,
      requestId: requestId(),
      invoke,
    });
    params.onClearUnreadAnchor?.();
    params.scrollController.pinToBottom();
    if (result.sessionId !== params.selectedSessionId() || !params.routeSessionId()) {
      go(`bots/${params.bot().id}/${result.sessionId}`);
    }
    refreshHostScopes(BOT_SEND_REFRESH_SCOPES);
  }

  function showOlder() {
    const sessionId = params.selectedSessionId();
    const scroll = params.getScrollEl();
    if (!sessionId || cursor() === undefined || !scroll) return;
    const previousHeight = scroll.scrollHeight;
    void loadOlder.execute(
      () =>
        invoke<ConversationPage>('conversations.page', {
          botId: params.bot().id,
          sessionId,
          beforeSeq: cursor(),
          limit: 50,
        }),
      (result) => {
        if (sessionId !== params.selectedSessionId()) return;
        setOlder((current) => [...result.items, ...current]);
        setOlderCursor(result.nextBeforeSeq ?? null);
        requestAnimationFrame(() => {
          params.scrollController.adjustScrollTopProgrammatically(
            (target) => target.scrollTop + (target.scrollHeight - previousHeight),
          );
        });
      },
      { refreshScopes: false },
    );
  }

  return {
    compactAction,
    compactingSessionId,
    loadOlder,
    older,
    setOlder,
    olderCursor,
    setOlderCursor,
    cursor,
    burningAnnotations,
    starterSending,
    setStarterSending,
    dismissedFailedRunId,
    setDismissedFailedRunId,
    resolveAttachmentsWithBurnIn,
    togglePlanMode,
    steer,
    sendStarterPrompt,
    retryRun,
    editAndResend,
    forkMessage,
    compactSession,
    exportSession,
    handleA2uiAction,
    showOlder,
  };
}
