import {
  buildAssistantFoldSummary,
  isAssistantMessageCollapsible,
  shouldAutoCollapseUserMessage,
  shouldShowStreamingWait,
} from '@tidehand/composer-kit';
import { createCardActionDisplayOptions } from '@tidehand/i18n';
import { createMemo, createSignal, For, Match, Show, Switch, untrack } from 'solid-js';
import type { AttachmentMeta, Run, UiBlock } from '../../../shared/host';
import { usePreferences } from '../../i18n/preferences';
import { A2uiCard } from '../../shared/execution/A2uiCard';
import {
  resolveUserMessageCardActionView,
  resolveUserMessagePlainDisplayText,
  type A2uiSurfaceLookupBlock,
  type A2uiUserAction,
  type MessageCardActionMeta,
} from '../../shared/execution/a2ui';
import { CardActionUserBubble } from '../../shared/execution/CardActionUserBubble';
import { ChatTurnErrorCard } from '../../shared/execution/ChatTurnErrorCard';
import {
  MessageSharePopoverButton,
  type DesktopConversationShareController,
} from '../../shared/execution/ConversationShareOverlay';
import { HtmlArtifactFrame } from '../../shared/execution/HtmlArtifactFrame';
import { ImageGenerationBlock } from '../../shared/execution/ImageGenerationBlock';
import { MarkdownContent } from '../../shared/execution/MarkdownContent';
import { MessageAttachmentGallery } from '../../shared/execution/MessageAttachmentGallery';
import { MessageSteps } from '../../shared/execution/MessageSteps';
import { Collapse } from '../../ui/Collapse';
import { Icon } from '../../ui/icons';
import { timestamp } from '../../ui/live';
import { StreamingIndicator } from '../../ui/StreamingIndicator';
import { Avatar } from '../bots/Avatar';
import type { Bot } from '../bots/live-types';
import { MentionInlineText } from '../bots/MentionInlineText';
import { isOptimisticMessageId } from '../bots/page/optimistic-send';
import { formatGroupRoutingAttribution } from './group-chat-actions';
import { renderMentionDisplayText, type GroupMessage } from './live-types';

export interface GroupTranscriptDisplayEntry {
  id: string;
  message: GroupMessage;
  run?: Run;
  streaming: boolean;
  failedRun?: boolean;
}

export interface GroupTranscriptRowProps {
  entry: GroupTranscriptDisplayEntry;
  groupChatId: string;
  sessionId?: string;
  botsById: ReadonlyMap<string, Bot>;
  lastBotItemId?: string;
  readOnly: boolean;
  sessionA2uiBlocks: readonly A2uiSurfaceLookupBlock[];
  copiedId?: string;
  shareMenuMsgId?: string;
  expandedUserIds: Record<string, boolean>;
  foldedBotIds: Record<string, boolean>;
  share: DesktopConversationShareController;
  isSettledOptimisticMessage: (messageId: string) => boolean;
  onToggleExpandUser: (id: string) => void;
  onToggleFoldBot: (id: string, folded: boolean) => void;
  onCopyMessage: (msg: GroupMessage) => void;
  onReply: (msg: GroupMessage) => void;
  onRetryMemberRun: (runId: string) => void;
  canRetryFailedRun?: (runId: string) => boolean;
  onDismissFailedRun?: (run: Run) => void;
  retryingRunId?: string;
  onPreviewAttachment: (att: AttachmentMeta) => void;
  onShareMenuOpenChange: (msgId: string, open: boolean) => void;
  onOpenLocalPath?: (path: string, senderBotId?: string) => Promise<boolean> | boolean;
  onOpenPdfCitation?: (cite: { fileName?: string; page: number; endPage?: number }) => void;
  onA2uiAction: (
    messageId: string,
    runId: string | undefined,
    act: A2uiUserAction,
    summary: string,
    blockId: string,
    cardAction?: MessageCardActionMeta,
    displayText?: string,
  ) => Promise<void>;
}

/**
 * Shared Group Chat transcript row renderer used by both full-page `GroupChatPage`
 * and embedded `EmbeddedGroupChatPane` (Projects) with full parity for streaming steps,
 * A2UI interactive cards, card action bubbles, attachments, folding, and dual-mode share.
 */
export function GroupTranscriptRow(props: GroupTranscriptRowProps) {
  const { language, t } = usePreferences();
  const [showHandoffSummary, setShowHandoffSummary] = createSignal(false);
  const kind = untrack(() => props.entry.message.sender.kind);
  const cardDisplayOpts = createMemo(() => ({
    ...createCardActionDisplayOptions(language()),
    surfaceBlocks: props.sessionA2uiBlocks,
  }));

  if (props.entry.failedRun && props.entry.run) {
    const failedRun = props.entry.run;
    const failedBotId =
      failedRun.request.executor.kind === 'bot' ? failedRun.request.executor.id : props.entry.message.sender.botId;
    const failedBot = failedBotId ? props.botsById.get(failedBotId) : undefined;
    const failedName = failedBot?.name ?? props.entry.message.sender.displayName;
    const allowRetry = !props.readOnly && (props.canRetryFailedRun ? props.canRetryFailedRun(failedRun.id) : true);
    return (
      <div class="group-failed-run-row" data-run-id={failedRun.id}>
        <ChatTurnErrorCard
          run={failedRun}
          retrying={props.retryingRunId === failedRun.id}
          actorName={failedName}
          actorAvatar={<Avatar bot={failedBot ?? { id: failedBotId ?? failedRun.id, name: failedName }} size="small" />}
          onRetry={allowRetry ? () => props.onRetryMemberRun(failedRun.id) : undefined}
          onDismiss={props.onDismissFailedRun ? () => props.onDismissFailedRun!(failedRun) : undefined}
        />
      </div>
    );
  }

  if (kind === 'system') {
    const isHandoff = untrack(() => props.entry.message.systemEvent === 'handoff');
    if (isHandoff) {
      return (
        <div class="compaction-marker" data-message-id={props.entry.id}>
          <button
            type="button"
            class="compaction-marker-btn"
            aria-expanded={showHandoffSummary() ? 'true' : 'false'}
            onClick={() => setShowHandoffSummary((v) => !v)}
          >
            <Icon name="next" />
            <span>{t('desktop.projects.rolloverNotice')}</span>
            <Icon name={showHandoffSummary() ? 'up' : 'down'} />
          </button>
          <Collapse open={showHandoffSummary()}>
            <div class="compaction-summary-box">
              <p class="live-wrap">{props.entry.message.text}</p>
            </div>
          </Collapse>
        </div>
      );
    }
    const systemPillText = () => {
      if (props.entry.message.systemEvent === 'round_capped') {
        const raw = props.entry.message.text ?? '';
        if (/quota/i.test(raw)) {
          return t('desktop.bots.groupRoundCappedQuota');
        }
        const match = raw.match(/(\d+)-step/);
        if (match?.[1]) {
          return t('desktop.bots.groupRoundCappedSteps', { maxHops: match[1] });
        }
      }
      return props.entry.message.text;
    };
    return (
      <div class="group-system-event" data-message-id={props.entry.id}>
        <div class="group-system-pill">{systemPillText()}</div>
      </div>
    );
  }

  if (kind === 'user') {
    const msg = () => props.entry.message;
    const cardMeta = createMemo(() => resolveUserMessageCardActionView(msg(), cardDisplayOpts()));
    const foldInfo = createMemo(() =>
      cardMeta()
        ? { shouldCollapse: false, estimatedLines: 1, clampLines: 6, threshold: 8 }
        : shouldAutoCollapseUserMessage(renderMentionDisplayText(msg().text), {
            platform: 'desktop',
          }),
    );
    const isExpanded = () => Boolean(props.expandedUserIds[msg().id]);
    const isCollapsed = () => foldInfo().shouldCollapse && !isExpanded();
    const isOptimisticUser = () => isOptimisticMessageId(msg().id);
    const canShareUser = () => !isOptimisticUser() && Boolean(msg().text.trim() || msg().attachments?.length);
    const isShareSelecting = () => props.share.selectMode() && canShareUser();
    const isShareSelected = () => props.share.selectedSet().has(msg().id);
    const mountedFresh = untrack(
      () => !props.isSettledOptimisticMessage(msg().id) && Date.now() - msg().createdAt < 6_000,
    );
    return (
      <div
        class={[
          'message-user-row',
          {
            'is-fresh': mountedFresh,
            'is-menu-open': props.shareMenuMsgId === msg().id,
            'is-share-selecting': isShareSelecting(),
            'is-share-selected': isShareSelecting() && isShareSelected(),
            'is-share-unselectable': props.share.selectMode() && !canShareUser(),
          },
        ]}
        data-message-id={msg().id}
        onClick={(e) => {
          if (!isShareSelecting()) return;
          e.preventDefault();
          e.stopPropagation();
          props.share.toggleMessage(msg().id);
        }}
      >
        <Show when={isShareSelecting()}>
          <span
            class={['share-select-check', { 'is-checked': isShareSelected() }]}
            role="checkbox"
            aria-checked={isShareSelected() ? 'true' : 'false'}
          >
            <Show when={isShareSelected()}>
              <Icon name="check" size="xs" />
            </Show>
          </span>
        </Show>
        <div class="share-row-content" inert={props.share.selectMode() ? true : undefined}>
          <div class="message-user">
            <Show when={msg().replyPreview}>
              {(quote) => (
                <div class="message-quote-ref">
                  <Icon name="chat" />
                  <span>{quote()}</span>
                </div>
              )}
            </Show>
            <Show
              when={cardMeta()}
              fallback={
                <>
                  <div class={['user-msg-fold', { 'is-collapsed': isCollapsed() }]}>
                    <p class="live-wrap">
                      <MentionInlineText
                        text={msg().text}
                        highlightAllBroadcast
                        botsById={props.botsById}
                        onOpenLocalPath={props.onOpenLocalPath ? (p) => props.onOpenLocalPath!(p) : undefined}
                      />
                    </p>
                    <Show when={isCollapsed()}>
                      <div class="user-msg-fold-mask" aria-hidden="true" />
                    </Show>
                  </div>
                  <Show when={foldInfo().shouldCollapse}>
                    <div class="user-msg-fold-bar">
                      <button
                        type="button"
                        class="user-msg-fold-btn"
                        onClick={() => props.onToggleExpandUser(msg().id)}
                      >
                        <span>
                          {isExpanded()
                            ? t('common.longMsg.collapse')
                            : t('common.longMsg.expandAll', { lines: foldInfo().estimatedLines })}
                        </span>
                        <Icon name={isExpanded() ? 'up' : 'down'} />
                      </button>
                    </div>
                  </Show>
                </>
              }
            >
              {(meta) => <CardActionUserBubble meta={meta()} />}
            </Show>
            <Show when={msg().attachments?.length}>
              <MessageAttachmentGallery
                attachments={msg().attachments ?? []}
                compact
                onPreviewAttachment={props.onPreviewAttachment}
              />
            </Show>
          </div>
          <Show when={!props.share.selectMode()}>
            <div class="message-actions message-actions-user">
              <button
                type="button"
                class="msg-action-btn"
                title={t('common.action.copy')}
                onClick={() => props.onCopyMessage(msg())}
              >
                <Icon name={props.copiedId === msg().id ? 'check' : 'copy'} />
              </button>
              <Show when={!props.readOnly && !isOptimisticUser()}>
                <button
                  type="button"
                  class="msg-action-btn"
                  title={t('desktop.bots.reply')}
                  onClick={() => props.onReply(msg())}
                >
                  <Icon name="chat" />
                </button>
              </Show>
              <Show when={canShareUser()}>
                <MessageSharePopoverButton
                  alignEnd
                  onOpenChange={(open) => props.onShareMenuOpenChange(msg().id, open)}
                  onShareText={() =>
                    props.share.shareText(resolveUserMessagePlainDisplayText(msg(), cardDisplayOpts()))
                  }
                  onShareLongImage={() => props.share.startLongImage(msg().id)}
                />
              </Show>
            </div>
          </Show>
        </div>
      </div>
    );
  }

  const msg = () => props.entry.message;
  const isStreaming = () => props.entry.streaming;
  const run = () => props.entry.run;
  const senderBot = createMemo(() => {
    const m = msg();
    return (
      (m.sender.botId ? props.botsById.get(m.sender.botId) : undefined) ?? {
        id: m.sender.botId ?? 'bot',
        name: m.sender.displayName,
      }
    );
  });
  const badge = () => formatGroupRoutingAttribution(msg().routingMeta, props.botsById, t);
  const canFoldBot = createMemo(() => !isStreaming() && isAssistantMessageCollapsible(msg().text));
  const isFoldedBot = () => canFoldBot() && Boolean(props.foldedBotIds[msg().id]);
  const botSummary = createMemo(() => (canFoldBot() ? buildAssistantFoldSummary(msg().text) : undefined));
  const canShareBot = () => !isStreaming() && Boolean(msg().text.trim() || msg().attachments?.length);
  const isShareSelecting = () => props.share.selectMode() && canShareBot();
  const isShareSelected = () => props.share.selectedSet().has(msg().id);
  const renderableUiBlocks = createMemo(() =>
    (msg().uiBlocks ?? run()?.uiBlocks ?? []).filter(
      (block) => block.kind === 'image_generation' || block.kind === 'a2ui' || block.kind === 'html_artifact',
    ),
  );
  const keyedUiBlocks = createMemo<Array<{ key: string; block: UiBlock }>>((prev) => {
    const blocks = renderableUiBlocks();
    if (blocks.length === 0) return [];
    const prevByKey = prev?.length ? new Map(prev.map((entry) => [entry.key, entry])) : undefined;
    return blocks.map((block, idx) => {
      const key = block.id || `${block.kind}:${idx}`;
      const existing = prevByKey?.get(key);
      return existing && existing.block === block ? existing : { key, block };
    });
  });
  const showStreamingWait = () =>
    shouldShowStreamingWait({
      streaming: isStreaming(),
      runStatus: run()?.status,
      hasVisibleBodyText: Boolean(msg().text.trim()),
      hasBlockingUiBlock: renderableUiBlocks().some((block) => block.kind === 'image_generation'),
      reasoning: run()?.reasoning,
      steps: run()?.steps,
      stepNotes: run()?.stepNotes,
      toolPreparing: isStreaming() ? run()?.toolPreparing : undefined,
    });

  return (
    <article
      class={[
        'message-bot',
        {
          'is-streaming': isStreaming(),
          'is-latest-assistant': isStreaming() || props.entry.id === props.lastBotItemId,
          'is-folded': isFoldedBot(),
          'is-menu-open': props.shareMenuMsgId === msg().id,
          'is-share-selecting': isShareSelecting(),
          'is-share-selected': isShareSelecting() && isShareSelected(),
          'is-share-unselectable': props.share.selectMode() && !canShareBot(),
        },
      ]}
      data-message-id={msg().id}
      data-run-id={isStreaming() ? run()?.id : undefined}
      onClick={(e) => {
        if (!isShareSelecting()) return;
        e.preventDefault();
        e.stopPropagation();
        props.share.toggleMessage(msg().id);
      }}
    >
      <Show when={isShareSelecting()}>
        <span
          class={['share-select-check', { 'is-checked': isShareSelected() }]}
          role="checkbox"
          aria-checked={isShareSelected() ? 'true' : 'false'}
        >
          <Show when={isShareSelected()}>
            <Icon name="check" size="xs" />
          </Show>
        </span>
      </Show>
      <div class="message-copy" inert={props.share.selectMode() ? true : undefined}>
        <Show
          when={isFoldedBot() && botSummary()}
          fallback={
            <>
              <div class="message-author">
                <Avatar bot={senderBot()} size="small" />
                <strong>{senderBot().name}</strong>
                <Show
                  when={isStreaming()}
                  fallback={
                    <>
                      <Show when={badge()}>{(label) => <span class="group-routing-badge">{label()}</span>}</Show>
                      <time>{timestamp(msg().createdAt, language())}</time>
                    </>
                  }
                >
                  <span class="group-routing-badge">{t('desktop.nav.responding')}</span>
                </Show>
                <Show when={canFoldBot()}>
                  <button
                    type="button"
                    class="assistant-fold-pill"
                    onClick={() => props.onToggleFoldBot(msg().id, true)}
                  >
                    <Icon name="up" size="xs" />
                    <span>{t('common.longMsg.collapseReply')}</span>
                  </button>
                </Show>
              </div>
              <MessageSteps
                run={run()}
                active={isStreaming()}
                hasFinalText={isStreaming() ? Boolean(msg().text.trim()) : undefined}
              />
              <Show
                when={Boolean(msg().text.trim())}
                fallback={
                  <Show when={showStreamingWait()}>
                    <div class="message-streaming-wait">
                      <StreamingIndicator />
                    </div>
                  </Show>
                }
              >
                <div class="message-bubble">
                  <MarkdownContent
                    text={msg().text}
                    streaming={isStreaming()}
                    scopeKey={msg().id}
                    workspaceOwner={{ kind: 'bot', id: senderBot().id }}
                    disabled={props.readOnly || isStreaming()}
                    onOpenLocalPath={
                      props.onOpenLocalPath ? (p) => props.onOpenLocalPath!(p, senderBot().id) : undefined
                    }
                    onOpenPdfCitation={props.onOpenPdfCitation}
                    onA2uiAction={(act, summary, blockId, cardAction, displayText) =>
                      props.onA2uiAction(msg().id, msg().runId, act, summary, blockId, cardAction, displayText)
                    }
                  />
                </div>
              </Show>
            </>
          }
        >
          {(summary) => (
            <div
              class="assistant-folded-card"
              role="button"
              tabindex={0}
              onClick={() => props.onToggleFoldBot(msg().id, false)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  props.onToggleFoldBot(msg().id, false);
                }
              }}
            >
              <Avatar bot={senderBot()} size="small" />
              <div class="assistant-folded-copy">
                <strong>{summary().headline}</strong>
                <span>
                  {summary().codeBlockCount > 0
                    ? t('common.longMsg.foldedMetaWithCode', {
                        chars: summary().charCount.toLocaleString(),
                        blocks: summary().codeBlockCount,
                      })
                    : t('common.longMsg.foldedMeta', { chars: summary().charCount.toLocaleString() })}
                </span>
              </div>
              <button
                type="button"
                class="assistant-expand-pill"
                onClick={(e) => {
                  e.stopPropagation();
                  props.onToggleFoldBot(msg().id, false);
                }}
              >
                <span>{t('common.longMsg.expandReply')}</span>
                <Icon name="down" size="xs" />
              </button>
            </div>
          )}
        </Show>
        <Show when={msg().attachments?.length}>
          <MessageAttachmentGallery
            attachments={msg().attachments ?? []}
            botId={senderBot().id}
            onPreviewAttachment={props.onPreviewAttachment}
          />
        </Show>
        <Show when={keyedUiBlocks().length > 0}>
          <div class="message-ui-blocks">
            <For each={keyedUiBlocks()} keyed={(entry) => entry.key}>
              {(entryAccessor) => {
                const blockAccessor = () => entryAccessor().block;
                return (
                  <Switch>
                    <Match when={blockAccessor().kind === 'image_generation'}>
                      <ImageGenerationBlock
                        block={blockAccessor() as Extract<UiBlock, { kind: 'image_generation' }>}
                        botId={senderBot().id}
                        onPreviewAttachment={props.onPreviewAttachment}
                      />
                    </Match>
                    <Match when={blockAccessor().kind === 'html_artifact'}>
                      <HtmlArtifactFrame
                        title={(blockAccessor() as Extract<UiBlock, { kind: 'html_artifact' }>).title}
                        html={(blockAccessor() as Extract<UiBlock, { kind: 'html_artifact' }>).html}
                        initialHeight={(blockAccessor() as Extract<UiBlock, { kind: 'html_artifact' }>).height}
                        defaultView="preview"
                      />
                    </Match>
                    <Match when={blockAccessor().kind === 'a2ui'}>
                      <A2uiCard
                        block={blockAccessor() as Extract<UiBlock, { kind: 'a2ui' }>}
                        scopeKey={msg().id}
                        persistenceTarget={{
                          runId: msg().runId,
                          messageId: msg().id,
                          groupChatId: props.groupChatId,
                          groupSessionId: props.sessionId,
                        }}
                        disabled={props.readOnly || isStreaming()}
                        onAction={(act, summary, blockId, cardAction, displayText) =>
                          props.onA2uiAction(msg().id, msg().runId, act, summary, blockId, cardAction, displayText)
                        }
                      />
                    </Match>
                  </Switch>
                );
              }}
            </For>
          </div>
        </Show>
        <Show when={!props.share.selectMode() && !isStreaming()}>
          <div class="message-actions">
            <button
              type="button"
              class="msg-action-btn"
              title={t('common.action.copy')}
              onClick={() => props.onCopyMessage(msg())}
            >
              <Icon name={props.copiedId === msg().id ? 'check' : 'copy'} />
            </button>
            <Show when={!props.readOnly}>
              <button
                type="button"
                class="msg-action-btn"
                title={t('desktop.nav.replyToThisBot')}
                onClick={() => props.onReply(msg())}
              >
                <Icon name="chat" />
              </button>
            </Show>
            <Show when={!props.readOnly && run() && (run()!.status === 'failed' || run()!.status === 'cancelled')}>
              <button
                type="button"
                class="msg-action-btn"
                title={t('common.action.retry')}
                onClick={() => props.onRetryMemberRun(run()!.id)}
              >
                <Icon name="refresh" />
              </button>
            </Show>
            <Show when={canShareBot()}>
              <MessageSharePopoverButton
                onOpenChange={(open) => props.onShareMenuOpenChange(msg().id, open)}
                onShareText={() => props.share.shareText(msg().text)}
                onShareLongImage={() => props.share.startLongImage(msg().id)}
              />
            </Show>
          </div>
        </Show>
      </div>
    </article>
  );
}
