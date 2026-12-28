import type { AvatarLiveState } from '@tidehand/avatar-kit';
import {
  createCardActionDisplayOptions,
  formatLocalizedSystemNotice,
  HOST_ERROR_CODE_PATTERN,
  type HostErrorDetails,
} from '@tidehand/i18n';
import {
  buildAssistantFoldSummary,
  isAssistantMessageCollapsible,
  renderMentionDisplayText,
  shouldAutoCollapseUserMessage,
  shouldShowStreamingWait,
} from '@tidehand/composer-kit';
import {
  buildOpenMapsActionForLocation,
  buildSafeMapsUrl,
  deriveMessageTriggerMeta,
  normalizeMessageTriggerMeta,
  type MobileLocationSnapshot,
} from '@tidehand/remote-protocol';
import { createEffect, createMemo, createSignal, For, Match, onCleanup, Show, Switch, untrack } from 'solid-js';
import type { ControlActionRecord, Run, UiBlock } from '../../../shared/host';
import { href } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { AnchoredMenuPortal } from '../../ui/AnchoredMenuPortal';
import { Collapse } from '../../ui/Collapse';
import { Action } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { AnimatedCopyIcon } from '../../ui/motion/AnimatedCopyIcon';
import { shortTime, Status, timestamp } from '../../ui/live';
import { StreamingIndicator } from '../../ui/StreamingIndicator';
import { A2uiCard } from '../../shared/execution/A2uiCard';
import { CardActionUserBubble } from '../../shared/execution/CardActionUserBubble';
import { MessageAttachmentGallery } from '../../shared/execution/MessageAttachmentGallery';
import { MobileActionsCard } from '../../shared/execution/MobileActionsCard';
import { ProactiveFeedbackCard } from '../../shared/execution/ProactiveFeedbackCard';
import { AppliedActionList } from '../../shared/execution/AppliedActionLine';
import { MemoryReadsFooter } from '../../shared/execution/MemoryReadsFooter';
import { HtmlArtifactFrame } from '../../shared/execution/HtmlArtifactFrame';
import { ImageGenerationBlock } from '../../shared/execution/ImageGenerationBlock';
import { Avatar } from './Avatar';
import { formatCompactTokens } from './ContextGauge';
import { MentionInlineText } from './MentionInlineText';
import { MarkdownContent } from '../../shared/execution/MarkdownContent';
import { McpAppFrame } from '../../shared/execution/McpAppFrame';
import { MessageSteps } from '../../shared/execution/MessageSteps';
import { TurnChangesCard } from '../../shared/execution/TurnChangesCard';
import { MessageSharePopoverButton } from '../../shared/execution/ConversationShareOverlay';
import { isDesktopBotMessageRetryable } from '../../shared/execution/failedTurnRecovery';
import { MessageTriggerAttribution } from './MessageTriggerAttribution';
import {
  isSpeechTtsSupported,
  stopSpeechTts,
  stripMarkdownForSpeech,
  toggleSpeakMessage,
  useSpeechTtsState,
} from './useSpeechTts';
import {
  resolveUserMessageCardActionView,
  resolveUserMessagePlainDisplayText,
  type A2uiSurfaceLookupBlock,
  type A2uiUserAction,
  type MessageCardActionMeta,
} from '../../shared/execution/a2ui';
import type { AttachmentMeta, Bot, ConversationMessage, TurnChangeSetSummary } from './live-types';
import { isOptimisticMessageId } from './page/optimistic-send';

/**
 * Renders a single transcript item (user message, assistant message, or compaction boundary)
 * with rich Markdown, interactive MCP Apps / A2UI cards, attachment chips, collapsible reasoning/tool steps,
 * and hover-revealed actions including conversation fork.
 */
export function MessageItem(props: {
  bot: Bot;
  botsById?: ReadonlyMap<string, Bot>;
  sessionId?: string;
  message: ConversationMessage;
  run?: Run;
  turnChangeSet?: TurnChangeSetSummary;
  controlActions?: ControlActionRecord[];
  isLastUser?: boolean;
  isLatestAssistant?: boolean;
  streaming?: boolean;
  settledFromStream?: boolean;
  settledFromOptimistic?: boolean;
  botLiveState?: AvatarLiveState;
  isStepCommittedConnection?: boolean;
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
  onA2uiAction?: (
    messageId: string,
    action: A2uiUserAction,
    summary: string,
    blockId: string,
    cardAction?: MessageCardActionMeta,
    displayText?: string,
  ) => void | Promise<void>;
  sessionA2uiBlocks?: readonly A2uiSurfaceLookupBlock[];
  onMcpAppMessage?: (text: string) => void;
  onReadyContinue?: (text: string) => void;
  onOpenMemoryPanel?: () => void;
  onInsertDraft?: (text: string) => void;
  onSelectSession?: (sessionId: string) => void;
  onNotice?: (text: string) => void;
  shareSelectMode?: boolean;
  shareSelected?: boolean;
  onToggleShareSelect?: (messageId: string) => void;
  onShareText?: (rawText: string) => void;
  onStartShareImage?: (messageId: string) => void;
  onStepsCollapse?: () => void;
  onOpenLocalPath?: (path: string) => Promise<boolean> | boolean;
  onOpenPdfCitation?: (cite: { fileName?: string; page: number; endPage?: number }) => void;
}) {
  const { t, language, formatError } = usePreferences();
  const [copied, setCopied] = createSignal(false);
  const [editing, setEditing] = createSignal(false);
  const [editText, setEditText] = createSignal('');
  const [showCompactionSummary, setShowCompactionSummary] = createSignal(false);
  const [moreOpen, setMoreOpen] = createSignal(false);
  const [moreAnchorEl, setMoreAnchorEl] = createSignal<HTMLButtonElement | undefined>(undefined);
  const [shareMenuOpen, setShareMenuOpen] = createSignal(false);
  const [delegationExpanded, setDelegationExpanded] = createSignal(false);
  const [userExpanded, setUserExpanded] = createSignal(false);
  const [assistantFolded, setAssistantFolded] = createSignal(false);
  const [hoverGrace, setHoverGrace] = createSignal(false);
  let hoverLeaveTimer: ReturnType<typeof setTimeout> | undefined;

  function clearHoverGraceTimer() {
    if (hoverLeaveTimer !== undefined) {
      clearTimeout(hoverLeaveTimer);
      hoverLeaveTimer = undefined;
    }
  }

  function handleMessagePointerEnter() {
    clearHoverGraceTimer();
    setHoverGrace(true);
  }

  function handleMessagePointerLeave() {
    clearHoverGraceTimer();
    hoverLeaveTimer = setTimeout(() => {
      hoverLeaveTimer = undefined;
      setHoverGrace(false);
    }, 220);
  }

  onCleanup(clearHoverGraceTimer);

  // Auto-expand collapsed user/assistant messages when find-in-conversation matches them.
  createEffect(
    () => props.searchHit,
    (hit) => {
      if (hit) {
        setUserExpanded(true);
        setAssistantFolded(false);
      }
    },
  );

  // Close and reset the overflow menu whenever message action chrome hides or switches mode.
  createEffect(
    () => Boolean(props.shareSelectMode || editing()),
    (hideActions) => {
      if (hideActions) {
        setMoreOpen(false);
        setMoreAnchorEl(undefined);
      }
    },
  );

  const resolvedCardAction = createMemo(() =>
    props.message.role === 'user'
      ? resolveUserMessageCardActionView(props.message, {
          ...createCardActionDisplayOptions(language()),
          surfaceBlocks: props.sessionA2uiBlocks,
        })
      : null,
  );

  const resolvedUserPlainText = () =>
    props.message.role === 'user'
      ? resolveUserMessagePlainDisplayText(props.message, {
          ...createCardActionDisplayOptions(language()),
          surfaceBlocks: props.sessionA2uiBlocks,
        })
      : props.message.text;

  async function copyMessage() {
    const rendered = renderMentionDisplayText(resolvedUserPlainText());
    const copyText = rendered.trim() ? rendered : (props.message.location?.label ?? '');
    if (!copyText) return;
    try {
      await navigator.clipboard.writeText(copyText);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard may be unavailable without focus.
    }
  }

  function startEdit() {
    setEditText(resolvedUserPlainText());
    setEditing(true);
  }

  function submitEdit(event: Event) {
    event.preventDefault();
    const next = editText().trim();
    if (!next) return;
    setEditing(false);
    props.onEditResend(props.message, next);
  }

  const initialKind = untrack(() => props.message.kind);
  const initialRole = untrack(() => props.message.role);
  const initialDelegation = untrack(() => props.message.delegation);
  if (initialKind === 'delegation_result' && initialDelegation) {
    const d = initialDelegation;
    const rawError = d.error?.trim() ?? '';
    const summaryText = () => {
      const excerpt = d.resultExcerpt?.trim();
      if (excerpt) return excerpt;
      if (rawError) {
        return HOST_ERROR_CODE_PATTERN.test(rawError)
          ? formatError(rawError, d.errorDetail as HostErrorDetails | undefined).message
          : rawError;
      }
      return d.requestSummary;
    };
    const isLong = () => summaryText().length > 220;
    const durationLabel =
      typeof d.durationMs === 'number'
        ? d.durationMs < 1000
          ? `${d.durationMs}ms`
          : `${Math.round(d.durationMs / 1000)}s`
        : undefined;
    const isDelegationError =
      d.status === 'failed' || d.status === 'interrupted' || Boolean(d.error && !d.resultExcerpt);
    return (
      <div class={['delegation-result-card', { 'is-error': isDelegationError }]} data-message-id={props.message.id}>
        <div class="delegation-result-head">
          <div class="delegation-result-title">
            <Icon name="sparkles" />
            <strong>{d.targetBotName}</strong>
            <Status value={d.status} />
            <Show when={durationLabel}>{(dur) => <span class="muted">{dur()}</span>}</Show>
          </div>
          <a class="delegation-result-link" href={href(`runs/${d.childRunId}`)}>
            {t('desktop.bots.details')}
          </a>
        </div>
        <Show when={summaryText()}>
          <p class={['delegation-result-body live-wrap', { 'is-error': Boolean(d.error && !d.resultExcerpt) }]}>
            {isLong() && !delegationExpanded() ? `${summaryText().slice(0, 220)}…` : summaryText()}
          </p>
        </Show>
        <Show when={isLong()}>
          <button type="button" class="delegation-result-toggle" onClick={() => setDelegationExpanded((v) => !v)}>
            {delegationExpanded() ? t('desktop.bots.showLess') : t('desktop.bots.showMore')}
          </button>
        </Show>
      </div>
    );
  }

  if (initialKind === 'compaction' || initialKind === 'handoff' || initialRole === 'system') {
    const comp = untrack(() => props.message.compaction);
    const isHandoff = initialKind === 'handoff';
    return (
      <div class="compaction-marker">
        <button
          type="button"
          class="compaction-marker-btn"
          aria-expanded={showCompactionSummary() ? 'true' : 'false'}
          onClick={() => setShowCompactionSummary((v) => !v)}
        >
          <Icon name={isHandoff ? 'next' : 'layers'} />
          <span>
            {isHandoff
              ? t('desktop.projects.rolloverNotice')
              : comp?.auto
                ? t('desktop.bots.autoCompactedContext')
                : t('desktop.bots.contextCompacted2')}
            <Show when={!isHandoff && comp}>
              {(c) => ` · ${formatCompactTokens(c().beforeTokens)} → ${formatCompactTokens(c().afterTokens)}`}
            </Show>
          </span>
          <Icon name={showCompactionSummary() ? 'up' : 'down'} />
        </button>
        <Collapse open={showCompactionSummary()}>
          <div class="compaction-summary-box">
            <p class="live-wrap">{props.message.text}</p>
          </div>
        </Collapse>
      </div>
    );
  }

  if (initialRole === 'user') {
    const userLocation = () => props.message.location;
    const hasBubbleBody = () =>
      Boolean(
        props.message.text.trim() ||
          props.message.attachments?.length ||
          props.message.replyPreview ||
          props.message.steered,
      );
    const formatLocationLabel = (loc: MobileLocationSnapshot) =>
      t(loc.precision === 'precise' ? 'desktop.bots.locationAttachedPrecise' : 'desktop.bots.locationAttachedCity', {
        label: loc.label,
      });
    const openLocationInMaps = (loc: MobileLocationSnapshot) => {
      const action = buildOpenMapsActionForLocation(loc, `msg-loc-${props.message.id}`);
      if (!action) return;
      const url = buildSafeMapsUrl(action, 'web');
      window.open(url, '_blank', 'noopener,noreferrer');
    };
    const isOptimisticUser = () => isOptimisticMessageId(props.message.id);
    const canShareUser = () =>
      !isOptimisticUser() && Boolean(props.message.text.trim() || props.message.attachments?.length);
    const hasUserOverflow = () =>
      !isOptimisticUser() &&
      Boolean(
        props.onSideQuestion ||
          !props.archived ||
          (!props.busy && !props.archived && props.onRewind) ||
          (props.onShareText && props.onStartShareImage && canShareUser()),
      );
    const userFoldInfo = createMemo(() =>
      resolvedCardAction()
        ? { shouldCollapse: false, estimatedLines: 1, clampLines: 6, threshold: 8 }
        : shouldAutoCollapseUserMessage(renderMentionDisplayText(props.message.text), { platform: 'desktop' }),
    );
    const mountedFresh = untrack(
      () => !props.settledFromOptimistic && Date.now() - (props.message.createdAt ?? 0) < 6_000,
    );
    const isUserCollapsed = () => userFoldInfo().shouldCollapse && !userExpanded();
    const isUserShareSelecting = () => Boolean(props.shareSelectMode && canShareUser());
    return (
      <div
        data-message-id={props.message.id}
        class={[
          'message-user-row',
          {
            'is-fresh': mountedFresh,
            'is-hover-grace': hoverGrace(),
            'is-search-hit': props.searchHit,
            'is-search-active': props.searchActive,
            'is-menu-open': moreOpen() || shareMenuOpen(),
            'is-share-selecting': isUserShareSelecting(),
            'is-share-selected': isUserShareSelecting() && Boolean(props.shareSelected),
            'is-share-unselectable': Boolean(props.shareSelectMode && !canShareUser()),
          },
        ]}
        onPointerEnter={handleMessagePointerEnter}
        onPointerLeave={handleMessagePointerLeave}
        onClick={(e) => {
          if (!isUserShareSelecting()) return;
          e.preventDefault();
          e.stopPropagation();
          props.onToggleShareSelect?.(props.message.id);
        }}
      >
        <Show when={isUserShareSelecting()}>
          <span
            class={['share-select-check', { 'is-checked': Boolean(props.shareSelected) }]}
            role="checkbox"
            aria-checked={props.shareSelected ? 'true' : 'false'}
          >
            <Show when={props.shareSelected}>
              <Icon name="check" size="xs" />
            </Show>
          </span>
        </Show>
        <div class="share-row-content" inert={props.shareSelectMode ? true : undefined}>
          <Show
            when={editing() && !props.shareSelectMode}
            fallback={
              <>
                <Show
                  when={hasBubbleBody()}
                  fallback={
                    <Show when={userLocation()}>
                      {(loc) => (
                        <button
                          type="button"
                          class="message-user message-user-location-only"
                          data-testid="message-location-only"
                          title={t('desktop.bots.locationOpenInMaps')}
                          onClick={() => openLocationInMaps(loc())}
                        >
                          <Icon name="mapPin" size="sm" />
                          <span>{formatLocationLabel(loc())}</span>
                          <Icon name="next" size="xs" class="message-location-chevron" />
                        </button>
                      )}
                    </Show>
                  }
                >
                  <div class="message-user">
                    <span class="sr-only">{t('desktop.base.user')}</span>
                    <Show when={props.message.steered}>
                      <span class="message-steered-tag">{t('desktop.bots.steered')}</span>
                    </Show>
                    <Show when={props.message.replyPreview}>
                      {(quote) => (
                        <div class="message-quote-ref">
                          <Icon name="chat" />
                          <span>{renderMentionDisplayText(quote())}</span>
                        </div>
                      )}
                    </Show>
                    <Show
                      when={resolvedCardAction()}
                      fallback={
                        <Show when={props.message.text.trim().length > 0}>
                          <div class={['user-msg-fold', { 'is-collapsed': isUserCollapsed() }]}>
                            <p class="live-wrap">
                              <MentionInlineText
                                text={props.message.text}
                                botsById={props.botsById}
                                attachments={props.message.attachments}
                                onPreviewAttachment={props.onPreviewAttachment}
                                onOpenLocalPath={props.onOpenLocalPath}
                                onSelectSession={props.onSelectSession}
                                onCopyPath={(path) => {
                                  void navigator.clipboard
                                    ?.writeText(path)
                                    .then(() => props.onNotice?.(t('common.action.copied')))
                                    .catch(() => {});
                                }}
                              />
                            </p>
                            <Show when={isUserCollapsed()}>
                              <div class="user-msg-fold-mask" aria-hidden="true" />
                            </Show>
                          </div>
                          <Show when={userFoldInfo().shouldCollapse}>
                            <div class="user-msg-fold-bar">
                              <button
                                type="button"
                                class="user-msg-fold-btn"
                                onClick={() => setUserExpanded((v) => !v)}
                              >
                                <span>
                                  {userExpanded()
                                    ? t('common.longMsg.collapse')
                                    : t('common.longMsg.expandAll', { lines: userFoldInfo().estimatedLines })}
                                </span>
                                <Icon name={userExpanded() ? 'up' : 'down'} size="xs" />
                              </button>
                            </div>
                          </Show>
                        </Show>
                      }
                    >
                      {(cardMeta) => <CardActionUserBubble meta={cardMeta()} forceExpanded={props.searchHit} />}
                    </Show>
                    <Show when={props.message.attachments?.length}>
                      <MessageAttachmentGallery
                        attachments={props.message.attachments ?? []}
                        botId={props.bot.id}
                        compact
                        onPreviewAttachment={props.onPreviewAttachment}
                      />
                    </Show>
                  </div>
                  <Show when={userLocation() && !props.shareSelectMode}>
                    <button
                      type="button"
                      class="message-location-row"
                      data-testid="message-location-row"
                      title={t('desktop.bots.locationOpenInMaps')}
                      onClick={() => openLocationInMaps(userLocation()!)}
                    >
                      <Icon name="mapPin" size="xs" />
                      <span>{formatLocationLabel(userLocation()!)}</span>
                      <Icon name="next" size="xs" class="message-location-chevron" />
                    </button>
                  </Show>
                </Show>
                <Show when={!props.shareSelectMode}>
                  <div class="message-actions message-actions-user">
                    <button
                      type="button"
                      class="msg-action-btn"
                      title={t('common.action.copy')}
                      onClick={() => void copyMessage()}
                    >
                      <AnimatedCopyIcon copied={copied()} size="md" />
                    </button>
                    <Show when={!isOptimisticUser()}>
                      <button
                        type="button"
                        class="msg-action-btn"
                        title={t('desktop.bots.reply')}
                        onClick={() => props.onReply(props.message)}
                      >
                        <Icon name="reply" size="md" />
                      </button>
                    </Show>
                    <Show when={!isOptimisticUser() && !props.busy && !props.archived}>
                      <button
                        type="button"
                        class="msg-action-btn"
                        title={
                          props.isLastUser
                            ? t('desktop.bots.editAndResend')
                            : t('desktop.bots.editEarlierMessageResend')
                        }
                        onClick={startEdit}
                      >
                        <Icon name="edit" size="md" />
                      </button>
                    </Show>
                    <Show when={hasUserOverflow()}>
                      <div class="msg-more-wrap">
                        <button
                          type="button"
                          class="msg-action-btn msg-action-more-btn"
                          aria-expanded={moreOpen() ? 'true' : 'false'}
                          aria-haspopup="menu"
                          title={t('common.action.moreActions')}
                          onClick={(event) => {
                            setMoreAnchorEl(event.currentTarget);
                            setMoreOpen((v) => !v);
                          }}
                        >
                          <Icon name="more" size="md" />
                        </button>
                        <AnchoredMenuPortal
                          open={moreOpen()}
                          anchorEl={moreAnchorEl()}
                          align="end"
                          preferPlacement="up"
                          minWidth={184}
                          class="msg-more-menu"
                          onClose={() => setMoreOpen(false)}
                        >
                          <Show when={props.onSideQuestion}>
                            <button
                              type="button"
                              role="menuitem"
                              class="nav-link"
                              title={t('desktop.bots.sideQuestionAboutThis')}
                              onClick={() => {
                                setMoreOpen(false);
                                const plain = resolvedUserPlainText().trim();
                                const sideSource = plain ? plain : (props.message.location?.label ?? '');
                                props.onSideQuestion?.(sideSource.slice(0, 1200));
                              }}
                            >
                              <Icon name="help" size="sm" />
                              <span>{t('desktop.bots.sideQuestionAboutThis')}</span>
                            </button>
                          </Show>
                          <Show when={!props.archived}>
                            <button
                              type="button"
                              role="menuitem"
                              class="nav-link"
                              title={t('desktop.bots.forkFromHere')}
                              onClick={() => {
                                setMoreOpen(false);
                                props.onFork(props.message);
                              }}
                            >
                              <Icon name="fork" size="sm" />
                              <span>{t('desktop.bots.forkFromHere')}</span>
                            </button>
                          </Show>
                          <Show when={!props.busy && !props.archived && props.onRewind}>
                            <button
                              type="button"
                              role="menuitem"
                              class="nav-link"
                              title={t('desktop.bots.rewindToHere')}
                              onClick={() => {
                                setMoreOpen(false);
                                props.onRewind?.(props.message);
                              }}
                            >
                              <Icon name="history" size="sm" />
                              <span>{t('desktop.bots.rewindToHere')}</span>
                            </button>
                          </Show>
                          <Show when={props.onShareText && props.onStartShareImage && canShareUser()}>
                            <button
                              type="button"
                              role="menuitem"
                              class="nav-link"
                              onClick={() => {
                                setMoreOpen(false);
                                props.onStartShareImage?.(props.message.id);
                              }}
                            >
                              <Icon name="image" size="sm" />
                              <span>{t('common.share.longImage')}</span>
                            </button>
                          </Show>
                          <Show when={!props.busy && !props.archived}>
                            <div class="msg-more-divider" />
                            <button
                              type="button"
                              role="menuitem"
                              class="nav-link danger-link"
                              title={t('desktop.bots.deleteMessage')}
                              onClick={() => {
                                setMoreOpen(false);
                                props.onDelete(props.message);
                              }}
                            >
                              <Icon name="trash" size="sm" />
                              <span>{t('desktop.bots.deleteMessage')}</span>
                            </button>
                          </Show>
                        </AnchoredMenuPortal>
                      </div>
                    </Show>
                  </div>
                </Show>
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
                <Action onClick={() => setEditing(false)}>{t('desktop.base.cancel')}</Action>
                <Action primary disabled={!editText().trim()} onClick={submitEdit}>
                  {props.isLastUser ? t('desktop.bots.saveResend') : t('desktop.bots.truncateResend')}
                </Action>
              </div>
            </form>
          </Show>
        </div>
      </div>
    );
  }

  const uiBlocks = () => props.message.uiBlocks ?? props.run?.uiBlocks ?? [];
  const keyedUiBlocks = createMemo<Array<{ key: string; block: UiBlock }>>((prev) => {
    const blocks = uiBlocks();
    if (blocks.length === 0) return [];
    const prevByKey = prev?.length ? new Map(prev.map((entry) => [entry.key, entry])) : undefined;
    return blocks.map((block, idx) => {
      const key = block.id || `${block.kind}:${idx}`;
      const existing = prevByKey?.get(key);
      return existing && existing.block === block ? existing : { key, block };
    });
  });
  const assistantCollapsible = createMemo(() => !props.streaming && isAssistantMessageCollapsible(props.message.text));
  const assistantSummary = createMemo(() =>
    assistantCollapsible() ? buildAssistantFoldSummary(props.message.text) : undefined,
  );
  const hasRawReadableText = () => isSpeechTtsSupported() && Boolean(props.message.text.trim());
  const hasOtherBotOverflowActions = () => Boolean(props.onSideQuestion || !props.archived || props.message.runId);
  // Defer regex-heavy Markdown stripping until the overflow menu opens (or only when Read Aloud
  // would be the sole item in an archived message's overflow menu so we never open an empty menu).
  const canReadAloud = createMemo(
    () => moreOpen() && hasRawReadableText() && Boolean(stripMarkdownForSpeech(props.message.text)),
  );
  const hasBotOverflow = () =>
    hasOtherBotOverflowActions() || (hasRawReadableText() && Boolean(stripMarkdownForSpeech(props.message.text)));

  const speechState = useSpeechTtsState();
  const isSpeakingThis = () => speechState().messageId === props.message.id && speechState().status !== 'idle';
  const isPausedThis = () => isSpeakingThis() && speechState().status === 'paused';
  // Suppress entrance replay when a message starts streaming or settles in place from a stream.
  const mountedFresh = untrack(
    () => !props.streaming && !props.settledFromStream && Date.now() - (props.message.createdAt ?? 0) < 6_000,
  );
  const triggerMeta = createMemo(
    () => normalizeMessageTriggerMeta(props.message.trigger) ?? deriveMessageTriggerMeta(props.run?.request),
  );

  const assistantDisplayText = () =>
    props.streaming
      ? props.message.text
      : formatLocalizedSystemNotice(props.message.text, props.message.systemNotice, language());
  const hasVisibleBodyText = () => Boolean(props.message.text.trim());
  const showStreamingWait = () =>
    shouldShowStreamingWait({
      streaming: Boolean(props.streaming),
      runStatus: props.run?.status,
      hasVisibleBodyText: hasVisibleBodyText(),
      hasBlockingUiBlock: uiBlocks().some((block) => block.kind === 'image_generation'),
      reasoning: props.run?.reasoning,
      steps: props.run?.steps,
      stepNotes: props.run?.stepNotes,
      toolPreparing: props.streaming ? props.run?.toolPreparing : undefined,
    });
  const canShareAssistant = () => Boolean(assistantDisplayText().trim() || props.message.attachments?.length);
  const isAssistantShareSelecting = () => Boolean(props.shareSelectMode && !props.streaming && canShareAssistant());

  return (
    <article
      data-message-id={props.message.id}
      class={[
        'message-bot',
        {
          'is-fresh': mountedFresh,
          'is-hover-grace': hoverGrace(),
          'is-streaming': Boolean(props.streaming),
          'is-latest-assistant': Boolean(props.isLatestAssistant || props.streaming),
          'is-search-hit': props.searchHit,
          'is-search-active': props.searchActive,
          'is-menu-open': moreOpen() || shareMenuOpen(),
          'is-folded': assistantFolded(),
          'is-speaking': isSpeakingThis(),
          'has-trigger-boundary': Boolean(triggerMeta()),
          'is-share-selecting': isAssistantShareSelecting(),
          'is-share-selected': isAssistantShareSelecting() && Boolean(props.shareSelected),
          'is-share-unselectable': Boolean(props.shareSelectMode && !canShareAssistant()),
        },
      ]}
      onPointerEnter={handleMessagePointerEnter}
      onPointerLeave={handleMessagePointerLeave}
      onClick={(e) => {
        if (!isAssistantShareSelecting()) return;
        e.preventDefault();
        e.stopPropagation();
        props.onToggleShareSelect?.(props.message.id);
      }}
    >
      <Show when={isAssistantShareSelecting()}>
        <span
          class={['share-select-check', { 'is-checked': Boolean(props.shareSelected) }]}
          role="checkbox"
          aria-checked={props.shareSelected ? 'true' : 'false'}
        >
          <Show when={props.shareSelected}>
            <Icon name="check" size="xs" />
          </Show>
        </span>
      </Show>
      <div class="message-copy" inert={props.shareSelectMode ? true : undefined}>
        <Show
          when={assistantCollapsible() && assistantFolded() && assistantSummary()}
          fallback={
            <>
              <div class={['message-author', { 'is-compact-direct': !triggerMeta() }]}>
                <Avatar bot={props.bot} size="small" state={props.streaming ? props.botLiveState : undefined} />
                <strong class={{ 'sr-only': !triggerMeta() }}>{props.bot.name}</strong>
                <MessageTriggerAttribution trigger={triggerMeta()} runId={props.message.runId} />
                <Show
                  when={props.streaming}
                  fallback={
                    <time title={timestamp(props.message.createdAt, language())}>
                      {!triggerMeta()
                        ? shortTime(props.message.createdAt, language())
                        : timestamp(props.message.createdAt, language())}
                    </time>
                  }
                >
                  <Show when={props.run}>{(value) => <Status value={value().status} />}</Show>
                </Show>
                <Show when={!props.streaming && isSpeakingThis()}>
                  <span class={['msg-speaking-badge', { 'is-paused': isPausedThis() }]} role="status">
                    <span class="msg-speaking-dot" aria-hidden="true" />
                    <span>
                      {isPausedThis() ? t('desktop.bots.readingAloudPaused') : t('desktop.bots.readingAloud')}
                    </span>
                  </span>
                </Show>
                <Show when={assistantCollapsible()}>
                  <button type="button" class="assistant-fold-pill" onClick={() => setAssistantFolded(true)}>
                    <Icon name="up" size="xs" />
                    <span>{t('common.longMsg.collapseReply')}</span>
                  </button>
                </Show>
              </div>
              <MessageSteps
                run={props.run}
                active={Boolean(props.streaming)}
                hasFinalText={props.streaming ? Boolean(props.message.text.trim()) : undefined}
                onCollapse={props.onStepsCollapse}
              />
              <Show
                when={hasVisibleBodyText()}
                fallback={
                  <Show when={showStreamingWait()}>
                    <div class="message-streaming-wait">
                      <StreamingIndicator
                        label={
                          props.isStepCommittedConnection ? t('desktop.settingsModels.stepCommittedWaiting') : undefined
                        }
                      />
                    </div>
                  </Show>
                }
              >
                <div class="message-bubble">
                  <MarkdownContent
                    text={assistantDisplayText()}
                    streaming={Boolean(props.streaming)}
                    scopeKey={props.message.id}
                    workspaceOwner={{ kind: 'bot', id: props.bot.id }}
                    disabled={props.archived || props.busy || props.streaming}
                    onA2uiAction={(act, summary, blockId, cardAction, displayText) =>
                      props.onA2uiAction?.(props.message.id, act, summary, blockId, cardAction, displayText)
                    }
                    onArtifactMessage={props.onMcpAppMessage}
                    onArtifactDraft={props.onInsertDraft}
                    onNotice={props.onNotice}
                    onOpenLocalPath={props.onOpenLocalPath}
                    onOpenPdfCitation={props.onOpenPdfCitation}
                  />
                </div>
              </Show>
              <Show when={props.streaming && (props.run?.steeredInputs?.length ?? 0) > 0}>
                <div class="message-live-steer-rail" role="status" aria-live="polite" data-testid="live-steer-rail">
                  <For each={props.run?.steeredInputs ?? []} keyed={(item) => item.id}>
                    {(entry) => (
                      <div class="message-live-steer-row">
                        <span class="message-live-steer-label">{t('desktop.bots.liveSteerInjected')}</span>
                        <span class="message-live-steer-text">{renderMentionDisplayText(entry().text)}</span>
                      </div>
                    )}
                  </For>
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
              onClick={() => setAssistantFolded(false)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  setAssistantFolded(false);
                }
              }}
            >
              <Avatar bot={props.bot} size="small" />
              <div class="assistant-folded-copy">
                <strong>{summary().headline}</strong>
                <span>
                  {summary().codeBlockCount > 0
                    ? t('common.longMsg.foldedMetaWithCode', {
                        chars: summary().charCount.toLocaleString(),
                        blocks: summary().codeBlockCount,
                      })
                    : t('common.longMsg.foldedMeta', { chars: summary().charCount.toLocaleString() })}
                  <Show when={triggerMeta()}>
                    {' '}
                    <MessageTriggerAttribution trigger={triggerMeta()} runId={props.message.runId} stopPropagation />
                  </Show>
                  <Show when={isSpeakingThis()}>
                    {' · '}
                    <span class={['msg-speaking-badge', { 'is-paused': isPausedThis() }]} role="status">
                      <span class="msg-speaking-dot" aria-hidden="true" />
                      <span>
                        {isPausedThis() ? t('desktop.bots.readingAloudPaused') : t('desktop.bots.readingAloud')}
                      </span>
                    </span>
                  </Show>
                </span>
              </div>
              <button
                type="button"
                class="assistant-expand-pill"
                onClick={(e) => {
                  e.stopPropagation();
                  setAssistantFolded(false);
                }}
              >
                <span>{t('common.longMsg.expandReply')}</span>
                <Icon name="down" size="xs" />
              </button>
            </div>
          )}
        </Show>
        <Show when={props.message.attachments?.length}>
          <MessageAttachmentGallery
            attachments={props.message.attachments ?? []}
            botId={props.bot.id}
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
                    <Match when={blockAccessor().kind === 'mcp_app'}>
                      <McpAppFrame
                        botId={props.bot.id}
                        sessionId={props.sessionId}
                        block={blockAccessor() as Extract<UiBlock, { kind: 'mcp_app' }>}
                        onUserMessage={props.onMcpAppMessage}
                      />
                    </Match>
                    <Match when={blockAccessor().kind === 'html_artifact'}>
                      <HtmlArtifactFrame
                        title={(blockAccessor() as Extract<UiBlock, { kind: 'html_artifact' }>).title}
                        html={(blockAccessor() as Extract<UiBlock, { kind: 'html_artifact' }>).html}
                        initialHeight={(blockAccessor() as Extract<UiBlock, { kind: 'html_artifact' }>).height}
                        defaultView="preview"
                        onSendMessage={props.onMcpAppMessage}
                        onInsertDraft={props.onInsertDraft}
                        onNotice={props.onNotice}
                      />
                    </Match>
                    <Match when={blockAccessor().kind === 'image_generation'}>
                      <ImageGenerationBlock
                        block={blockAccessor() as Extract<UiBlock, { kind: 'image_generation' }>}
                        botId={props.bot.id}
                        onPreviewAttachment={props.onPreviewAttachment}
                      />
                    </Match>
                    <Match when={blockAccessor().kind === 'mobile_actions'}>
                      <MobileActionsCard
                        block={blockAccessor() as Extract<UiBlock, { kind: 'mobile_actions' }>}
                        onNotice={props.onNotice}
                      />
                    </Match>
                    <Match when={blockAccessor().kind === 'proactive_feedback'}>
                      <ProactiveFeedbackCard
                        block={blockAccessor() as Extract<UiBlock, { kind: 'proactive_feedback' }>}
                        botId={props.bot.id}
                        sessionId={props.sessionId}
                        messageId={props.message.id}
                        disabled={props.archived || props.busy || props.streaming}
                        onNotice={props.onNotice}
                      />
                    </Match>
                    <Match when={blockAccessor().kind === 'a2ui'}>
                      <A2uiCard
                        block={blockAccessor() as Extract<UiBlock, { kind: 'a2ui' }>}
                        scopeKey={props.message.id}
                        persistenceTarget={{
                          runId: props.message.runId,
                          messageId: props.message.id,
                          botId: props.bot.id,
                          sessionId: props.sessionId,
                        }}
                        disabled={props.archived || props.busy || props.streaming}
                        onAction={(act, summary, blockId, cardAction, displayText) =>
                          props.onA2uiAction?.(props.message.id, act, summary, blockId, cardAction, displayText)
                        }
                      />
                    </Match>
                  </Switch>
                );
              }}
            </For>
          </div>
        </Show>
        <Show when={!props.streaming && props.turnChangeSet && props.sessionId && props.onInspectDiff}>
          <TurnChangesCard
            botId={props.bot.id}
            sessionId={props.sessionId!}
            changeSet={props.turnChangeSet!}
            disabled={props.busy || props.archived}
            onInspectDiff={(cs, initialFile) => props.onInspectDiff?.(cs, initialFile)}
          />
        </Show>
        <Show when={!props.streaming && (props.controlActions?.length ?? 0) > 0}>
          <AppliedActionList
            actions={props.controlActions ?? []}
            disabled={props.busy || props.archived}
            bot={props.bot}
            isLatestAssistant={props.isLatestAssistant}
            onReadyContinue={props.onReadyContinue}
            onOpenMemoryPanel={props.onOpenMemoryPanel}
          />
        </Show>
        <Show when={!props.streaming && (props.message.memoryReads?.length ?? 0) > 0}>
          <MemoryReadsFooter
            botId={props.bot.id}
            reads={props.message.memoryReads ?? []}
            disabled={props.busy || props.archived}
            onOpenMemoryPanel={props.onOpenMemoryPanel}
          />
        </Show>
        <Show when={!props.shareSelectMode && !props.streaming}>
          <div class="message-actions message-actions-bot">
            <button
              type="button"
              class="msg-action-btn"
              title={t('common.action.copy')}
              onClick={() => void copyMessage()}
            >
              <AnimatedCopyIcon copied={copied()} size="md" />
            </button>
            <button
              type="button"
              class="msg-action-btn"
              title={t('desktop.bots.reply')}
              onClick={() => props.onReply(props.message)}
            >
              <Icon name="reply" size="md" />
            </button>
            <Show when={isDesktopBotMessageRetryable(props.message, props.run) && !props.busy && !props.archived}>
              <button
                type="button"
                class="msg-action-btn"
                title={t('desktop.bots.retry')}
                onClick={() => props.onRetry(props.message.runId!)}
              >
                <Icon name="refresh" size="md" />
              </button>
            </Show>
            <Show when={props.onShareText && props.onStartShareImage && canShareAssistant()}>
              <MessageSharePopoverButton
                onOpenChange={setShareMenuOpen}
                onShareText={() => props.onShareText?.(assistantDisplayText())}
                onShareLongImage={() => props.onStartShareImage?.(props.message.id)}
              />
            </Show>
            <Show when={isSpeakingThis()}>
              <button
                type="button"
                class="msg-speaking-stop-btn"
                title={t('desktop.bots.stopReadingAloud')}
                aria-label={t('desktop.bots.stopReadingAloud')}
                onClick={() => stopSpeechTts()}
              >
                <Icon name="stop" size="xs" />
                <span>{t('desktop.bots.stopReadingAloud')}</span>
              </button>
            </Show>
            <Show when={hasBotOverflow()}>
              <div class="msg-more-wrap">
                <button
                  type="button"
                  class="msg-action-btn msg-action-more-btn"
                  aria-expanded={moreOpen() ? 'true' : 'false'}
                  aria-haspopup="menu"
                  title={t('common.action.moreActions')}
                  onClick={(event) => {
                    setMoreAnchorEl(event.currentTarget);
                    setMoreOpen((v) => !v);
                  }}
                >
                  <Icon name="more" size="md" />
                </button>
                <AnchoredMenuPortal
                  open={moreOpen()}
                  anchorEl={moreAnchorEl()}
                  align="start"
                  preferPlacement="up"
                  minWidth={184}
                  class="msg-more-menu"
                  onClose={() => setMoreOpen(false)}
                >
                  <Show when={canReadAloud()}>
                    <button
                      type="button"
                      role="menuitem"
                      class="nav-link"
                      aria-pressed={isSpeakingThis() ? 'true' : 'false'}
                      onClick={() => {
                        setMoreOpen(false);
                        toggleSpeakMessage(props.message.id, props.message.text, {
                          botId: props.bot.id,
                          botName: props.bot.name,
                          sessionId: props.sessionId,
                        });
                      }}
                    >
                      <Icon name={isSpeakingThis() ? 'stop' : 'volume'} size="sm" />
                      <span>{isSpeakingThis() ? t('desktop.bots.stopReadingAloud') : t('desktop.bots.readAloud')}</span>
                    </button>
                  </Show>
                  <Show when={props.onSideQuestion}>
                    <button
                      type="button"
                      role="menuitem"
                      class="nav-link"
                      title={t('desktop.bots.sideQuestionAboutThis')}
                      onClick={() => {
                        setMoreOpen(false);
                        props.onSideQuestion?.(props.message.text.slice(0, 1200));
                      }}
                    >
                      <Icon name="help" size="sm" />
                      <span>{t('desktop.bots.sideQuestionAboutThis')}</span>
                    </button>
                  </Show>
                  <Show when={!props.archived}>
                    <button
                      type="button"
                      role="menuitem"
                      class="nav-link"
                      title={t('desktop.bots.forkFromHere')}
                      onClick={() => {
                        setMoreOpen(false);
                        props.onFork(props.message);
                      }}
                    >
                      <Icon name="fork" size="sm" />
                      <span>{t('desktop.bots.forkFromHere')}</span>
                    </button>
                  </Show>
                  <Show when={props.message.runId}>
                    <a
                      role="menuitem"
                      class="nav-link"
                      href={href(`runs/${props.message.runId}`)}
                      onClick={() => setMoreOpen(false)}
                    >
                      <Icon name="terminal" size="sm" />
                      <span>{t('desktop.base.runDetails')}</span>
                    </a>
                  </Show>
                  <Show when={!props.busy && !props.archived}>
                    <div class="msg-more-divider" />
                    <button
                      type="button"
                      role="menuitem"
                      class="nav-link danger-link"
                      title={t('desktop.bots.deleteMessage')}
                      onClick={() => {
                        setMoreOpen(false);
                        props.onDelete(props.message);
                      }}
                    >
                      <Icon name="trash" size="sm" />
                      <span>{t('desktop.bots.deleteMessage')}</span>
                    </button>
                  </Show>
                </AnchoredMenuPortal>
              </div>
            </Show>
          </div>
        </Show>
      </div>
    </article>
  );
}
