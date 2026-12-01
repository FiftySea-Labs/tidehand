import { createSignal, For, Show } from 'solid-js';
import type { ControlActionRecord, Run } from '../../../shared/host';
import { href } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { Action } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { Status, timestamp } from '../../ui/live';
import { formatBytes } from '../../shared/execution/AttachmentPreviewModal';
import { A2uiCard } from '../../shared/execution/A2uiCard';
import { AppliedActionList } from '../../shared/execution/AppliedActionLine';
import { HtmlArtifactFrame } from '../../shared/execution/HtmlArtifactFrame';
import { ImageGenerationBlock } from '../../shared/execution/ImageGenerationBlock';
import { Avatar } from './Avatar';
import { formatCompactTokens } from './ContextGauge';
import { MarkdownContent } from '../../shared/execution/MarkdownContent';
import { McpAppFrame } from '../../shared/execution/McpAppFrame';
import { MessageSteps } from '../../shared/execution/MessageSteps';
import { TurnChangesCard } from '../../shared/execution/TurnChangesCard';
import { isSpeechTtsSupported, toggleSpeakMessage, useSpeakingMessageId } from './useSpeechTts';
import type { A2uiUserAction } from '../../shared/execution/a2ui';
import type { AttachmentMeta, Bot, ConversationMessage, TurnChangeSetSummary } from './live-types';

/**
 * Renders a single transcript item (user message, assistant message, or compaction boundary)
 * with rich Markdown, interactive MCP Apps / A2UI cards, attachment chips, collapsible reasoning/tool steps,
 * and hover-revealed actions including conversation fork.
 */
export function MessageItem(props: {
  bot: Bot;
  sessionId?: string;
  message: ConversationMessage;
  run?: Run;
  turnChangeSet?: TurnChangeSetSummary;
  controlActions?: ControlActionRecord[];
  isLastUser?: boolean;
  busy?: boolean;
  archived?: boolean;
  searchHit?: boolean;
  searchActive?: boolean;
  onReply: (message: ConversationMessage) => void;
  onFork: (message: ConversationMessage) => void;
  onRewind?: (message: ConversationMessage) => void;
  onRetry: (runId: string) => void;
  onEditResend: (message: ConversationMessage, nextText: string) => void;
  onDelete: (message: ConversationMessage) => void;
  onPreviewAttachment: (attachment: AttachmentMeta) => void;
  onInspectDiff?: (changeSet: TurnChangeSetSummary, initialFile?: string) => void;
  onSideQuestion?: (quote: string) => void;
  onA2uiAction?: (messageId: string, action: A2uiUserAction, summary: string, blockId: string) => void;
  onMcpAppMessage?: (text: string) => void;
  onInsertDraft?: (text: string) => void;
  onNotice?: (text: string) => void;
}) {
  const { t, language, i18nT } = usePreferences();
  const [copied, setCopied] = createSignal(false);
  const [editing, setEditing] = createSignal(false);
  const [editText, setEditText] = createSignal('');
  const [showCompactionSummary, setShowCompactionSummary] = createSignal(false);
  const [delegationExpanded, setDelegationExpanded] = createSignal(false);

  async function copyMessage() {
    try {
      await navigator.clipboard.writeText(props.message.text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard may be unavailable without focus.
    }
  }

  function startEdit() {
    setEditText(props.message.text);
    setEditing(true);
  }

  function submitEdit(event: Event) {
    event.preventDefault();
    const next = editText().trim();
    if (!next) return;
    setEditing(false);
    props.onEditResend(props.message, next);
  }

  if (props.message.kind === 'delegation_result' && props.message.delegation) {
    const d = props.message.delegation;
    const summaryText = d.resultExcerpt?.trim() || d.error?.trim() || d.requestSummary;
    const isLong = summaryText.length > 220;
    const durationLabel =
      typeof d.durationMs === 'number'
        ? d.durationMs < 1000
          ? `${d.durationMs}ms`
          : `${Math.round(d.durationMs / 1000)}s`
        : undefined;
    return (
      <div class="delegation-result-card" data-message-id={props.message.id}>
        <div class="delegation-result-head">
          <div class="delegation-result-title">
            <Icon name="sparkles" />
            <strong>{d.targetBotName}</strong>
            <Status value={d.status} />
            <Show when={durationLabel}>{(dur) => <span class="muted">{dur()}</span>}</Show>
          </div>
          <a class="delegation-result-link" href={href(`runs/${d.childRunId}`)}>
            {i18nT('desktop.bots.details')}
          </a>
        </div>
        <Show when={summaryText}>
          <p class={['delegation-result-body live-wrap', { 'is-error': Boolean(d.error && !d.resultExcerpt) }]}>
            {isLong && !delegationExpanded() ? `${summaryText.slice(0, 220)}…` : summaryText}
          </p>
        </Show>
        <Show when={isLong}>
          <button type="button" class="delegation-result-toggle" onClick={() => setDelegationExpanded((v) => !v)}>
            {delegationExpanded() ? i18nT('desktop.bots.showLess') : i18nT('desktop.bots.showMore')}
          </button>
        </Show>
      </div>
    );
  }

  if (props.message.kind === 'compaction' || props.message.role === 'system') {
    const comp = props.message.compaction;
    return (
      <div class="compaction-marker">
        <button
          type="button"
          class="compaction-marker-btn"
          aria-expanded={showCompactionSummary() ? 'true' : 'false'}
          onClick={() => setShowCompactionSummary((v) => !v)}
        >
          <Icon name="layers" />
          <span>
            {comp?.auto ? i18nT('desktop.bots.autoCompactedContext') : i18nT('desktop.bots.contextCompacted2')}
            <Show when={comp}>
              {(c) => ` · ${formatCompactTokens(c().beforeTokens)} → ${formatCompactTokens(c().afterTokens)}`}
            </Show>
          </span>
          <Icon name={showCompactionSummary() ? 'up' : 'down'} />
        </button>
        <Show when={showCompactionSummary()}>
          <div class="compaction-summary-box">
            <p class="live-wrap">{props.message.text}</p>
          </div>
        </Show>
      </div>
    );
  }

  if (props.message.role === 'user') {
    return (
      <div
        data-message-id={props.message.id}
        class={['message-user-row', { 'is-search-hit': props.searchHit, 'is-search-active': props.searchActive }]}
      >
        <Show
          when={editing()}
          fallback={
            <>
              <div class="message-user">
                <span class="sr-only">{t('user')}</span>
                <Show when={props.message.steered}>
                  <span class="message-steered-tag">{i18nT('desktop.bots.steered')}</span>
                </Show>
                <Show when={props.message.replyPreview}>
                  {(quote) => (
                    <div class="message-quote-ref">
                      <Icon name="chat" />
                      <span>{quote()}</span>
                    </div>
                  )}
                </Show>
                <p class="live-wrap">{props.message.text}</p>
                <Show when={props.message.attachments?.length}>
                  <div class="message-attachments">
                    <For each={props.message.attachments}>
                      {(att) => (
                        <button type="button" class="attachment-chip" onClick={() => props.onPreviewAttachment(att)}>
                          <Icon name={att.kind === 'image' ? 'eye' : 'file'} />
                          <span class="attachment-chip-name">{att.name}</span>
                          <small class="muted">{formatBytes(att.bytes)}</small>
                        </button>
                      )}
                    </For>
                  </div>
                </Show>
              </div>
              <div class="message-actions message-actions-user">
                <button
                  type="button"
                  class="msg-action-btn"
                  title={i18nT('common.action.copy')}
                  onClick={() => void copyMessage()}
                >
                  <Icon name={copied() ? 'check' : 'copy'} />
                </button>
                <button
                  type="button"
                  class="msg-action-btn"
                  title={i18nT('desktop.bots.reply')}
                  onClick={() => props.onReply(props.message)}
                >
                  <Icon name="chat" />
                </button>
                <Show when={props.onSideQuestion}>
                  <button
                    type="button"
                    class="msg-action-btn"
                    title={i18nT('desktop.bots.sideQuestionAboutThis')}
                    onClick={() => props.onSideQuestion?.(props.message.text.slice(0, 1200))}
                  >
                    <Icon name="help" />
                  </button>
                </Show>
                <Show when={!props.archived}>
                  <button
                    type="button"
                    class="msg-action-btn"
                    title={i18nT('desktop.bots.forkFromHere')}
                    onClick={() => props.onFork(props.message)}
                  >
                    <Icon name="layers" />
                  </button>
                </Show>
                <Show when={!props.busy && !props.archived && props.onRewind}>
                  <button
                    type="button"
                    class="msg-action-btn"
                    title={i18nT('desktop.bots.rewindToHere')}
                    onClick={() => props.onRewind?.(props.message)}
                  >
                    <Icon name="history" />
                  </button>
                </Show>
                <Show when={!props.busy && !props.archived}>
                  <button
                    type="button"
                    class="msg-action-btn"
                    title={
                      props.isLastUser
                        ? i18nT('desktop.bots.editAndResend')
                        : i18nT('desktop.bots.editEarlierMessageResend')
                    }
                    onClick={startEdit}
                  >
                    <Icon name="edit" />
                  </button>
                </Show>
                <Show when={!props.busy && !props.archived}>
                  <button
                    type="button"
                    class="msg-action-btn danger"
                    title={i18nT('desktop.bots.deleteMessage')}
                    onClick={() => props.onDelete(props.message)}
                  >
                    <Icon name="trash" />
                  </button>
                </Show>
              </div>
            </>
          }
        >
          <form class="message-edit-form" onSubmit={submitEdit}>
            <textarea
              rows={3}
              value={editText()}
              onInput={(e) => setEditText(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault();
                  setEditing(false);
                }
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) submitEdit(e);
              }}
            />
            <div class="message-edit-actions">
              <Action onClick={() => setEditing(false)}>{t('cancel')}</Action>
              <Action primary disabled={!editText().trim()} onClick={submitEdit}>
                {props.isLastUser ? i18nT('desktop.bots.saveResend') : i18nT('desktop.bots.truncateResend')}
              </Action>
            </div>
          </form>
        </Show>
      </div>
    );
  }

  const uiBlocks = () => props.message.uiBlocks ?? props.run?.uiBlocks ?? [];

  return (
    <article
      data-message-id={props.message.id}
      class={['message-bot', { 'is-search-hit': props.searchHit, 'is-search-active': props.searchActive }]}
    >
      <Avatar bot={props.bot} size="small" />
      <div class="message-copy">
        <div class="message-author">
          <strong>{props.bot.name}</strong>
          <time>{timestamp(props.message.createdAt, language())}</time>
        </div>
        <MessageSteps run={props.run} />
        <Show when={props.message.text.trim()}>
          <div class="message-bubble">
            <MarkdownContent
              text={props.message.text}
              disabled={props.archived || props.busy}
              onA2uiAction={(act, summary, blockId) => props.onA2uiAction?.(props.message.id, act, summary, blockId)}
              onArtifactMessage={props.onMcpAppMessage}
              onArtifactDraft={props.onInsertDraft}
              onNotice={props.onNotice}
            />
          </div>
        </Show>
        <Show when={props.message.attachments?.length}>
          <div class="message-attachments">
            <For each={props.message.attachments}>
              {(att) => (
                <button type="button" class="attachment-chip" onClick={() => props.onPreviewAttachment(att)}>
                  <Icon name={att.kind === 'image' ? 'eye' : 'file'} />
                  <span class="attachment-chip-name">{att.name}</span>
                  <small class="muted">{formatBytes(att.bytes)}</small>
                </button>
              )}
            </For>
          </div>
        </Show>
        <Show when={uiBlocks().length > 0}>
          <div class="message-ui-blocks">
            <For each={uiBlocks()}>
              {(block) =>
                block.kind === 'mcp_app' ? (
                  <McpAppFrame
                    botId={props.bot.id}
                    sessionId={props.sessionId}
                    block={block}
                    onUserMessage={props.onMcpAppMessage}
                  />
                ) : block.kind === 'html_artifact' ? (
                  <HtmlArtifactFrame
                    title={block.title}
                    html={block.html}
                    initialHeight={block.height}
                    defaultView="preview"
                    onSendMessage={props.onMcpAppMessage}
                    onInsertDraft={props.onInsertDraft}
                    onNotice={props.onNotice}
                  />
                ) : block.kind === 'image_generation' ? (
                  <ImageGenerationBlock
                    block={block}
                    botId={props.bot.id}
                    onPreviewAttachment={props.onPreviewAttachment}
                  />
                ) : (
                  <A2uiCard
                    block={block}
                    disabled={props.archived || props.busy}
                    onAction={(act, summary, blockId) => props.onA2uiAction?.(props.message.id, act, summary, blockId)}
                  />
                )
              }
            </For>
          </div>
        </Show>
        <Show when={props.turnChangeSet && props.sessionId && props.onInspectDiff}>
          <TurnChangesCard
            botId={props.bot.id}
            sessionId={props.sessionId!}
            changeSet={props.turnChangeSet!}
            disabled={props.busy || props.archived}
            onInspectDiff={(cs, initialFile) => props.onInspectDiff?.(cs, initialFile)}
          />
        </Show>
        <Show when={(props.controlActions?.length ?? 0) > 0}>
          <AppliedActionList actions={props.controlActions ?? []} disabled={props.busy || props.archived} />
        </Show>
        <div class="message-actions message-actions-bot">
          <button type="button" class="msg-action-btn" title={i18nT('common.action.copy')} onClick={() => void copyMessage()}>
            <Icon name={copied() ? 'check' : 'copy'} />
          </button>
          <Show when={isSpeechTtsSupported() && props.message.text.trim()}>
            <button
              type="button"
              class="msg-action-btn"
              title={
                useSpeakingMessageId()() === props.message.id
                  ? i18nT('desktop.bots.stopReadingAloud')
                  : i18nT('desktop.bots.readAloud')
              }
              aria-pressed={useSpeakingMessageId()() === props.message.id ? 'true' : 'false'}
              onClick={() => toggleSpeakMessage(props.message.id, props.message.text)}
            >
              <Icon name={useSpeakingMessageId()() === props.message.id ? 'close' : 'play'} />
            </button>
          </Show>
          <button
            type="button"
            class="msg-action-btn"
            title={i18nT('desktop.bots.reply')}
            onClick={() => props.onReply(props.message)}
          >
            <Icon name="chat" />
          </button>
          <Show when={props.onSideQuestion}>
            <button
              type="button"
              class="msg-action-btn"
              title={i18nT('desktop.bots.sideQuestionAboutThis')}
              onClick={() => props.onSideQuestion?.(props.message.text.slice(0, 1200))}
            >
              <Icon name="help" />
            </button>
          </Show>
          <Show when={!props.archived}>
            <button
              type="button"
              class="msg-action-btn"
              title={i18nT('desktop.bots.forkFromHere')}
              onClick={() => props.onFork(props.message)}
            >
              <Icon name="layers" />
            </button>
          </Show>
          <Show when={props.message.runId && !props.busy && !props.archived}>
            <button
              type="button"
              class="msg-action-btn"
              title={i18nT('desktop.bots.retry')}
              onClick={() => props.onRetry(props.message.runId!)}
            >
              <Icon name="refresh" />
            </button>
          </Show>
          <Show when={props.message.runId}>
            <a class="message-meta-link" href={href(`runs/${props.message.runId}`)}>
              {t('runDetails')}
            </a>
          </Show>
          <Show when={!props.busy && !props.archived}>
            <button
              type="button"
              class="msg-action-btn danger"
              title={i18nT('desktop.bots.deleteMessage')}
              onClick={() => props.onDelete(props.message)}
            >
              <Icon name="trash" />
            </button>
          </Show>
        </div>
      </div>
    </article>
  );
}
