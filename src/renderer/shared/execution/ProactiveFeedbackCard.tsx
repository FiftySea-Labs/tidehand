import { formatProactiveSourceHeading } from '@tidehand/i18n';
import type { ProactiveFeedbackUiBlock } from '@tidehand/remote-protocol';
import { For, Show } from 'solid-js';
import { createHostAction, invoke, refreshHostViews } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';

/**
 * Calm borderless editorial renderer for `kind: 'proactive_feedback'` UI blocks.
 * Displays transparent provenance (trigger source + consulted data sources),
 * one-click proposal actions that start a fresh interactive P0 turn, and quiet
 * frequency/pause controls.
 */
export function ProactiveFeedbackCard(props: {
  block: ProactiveFeedbackUiBlock;
  botId?: string;
  sessionId?: string;
  messageId?: string;
  disabled?: boolean;
  onNotice?: (message: string) => void;
}) {
  const { t, language } = usePreferences();
  const action = createHostAction();

  const canInteract = () =>
    !props.disabled &&
    Boolean(props.botId && props.sessionId && props.messageId) &&
    props.block.feedbackState !== 'acted' &&
    props.block.feedbackState !== 'paused' &&
    props.block.feedbackState !== 'dismissed';

  function sendFeedbackAction(kind: 'act' | 'dismiss' | 'throttle' | 'pause', actionId?: string, noticeText?: string) {
    if (!props.botId || !props.sessionId || !props.messageId || action.pending()) return;
    void action.execute(
      () =>
        invoke('proactive.feedbackAction', {
          botId: props.botId,
          sessionId: props.sessionId,
          messageId: props.messageId,
          blockId: props.block.id,
          action: kind,
          ...(actionId ? { actionId } : {}),
        }),
      () => {
        if (noticeText) props.onNotice?.(noticeText);
        refreshHostViews();
      },
    );
  }

  const stateBadge = () => {
    switch (props.block.feedbackState) {
      case 'acted':
        return t('desktop.operations.proactiveActed');
      case 'throttled':
        return t('desktop.operations.proactiveThrottled');
      case 'paused':
        return t('desktop.operations.proactivePaused');
      case 'dismissed':
        return t('desktop.operations.proactiveDismissed');
      default:
        return undefined;
    }
  };

  return (
    <div class="proactive-feedback-bar" data-state={props.block.feedbackState ?? 'active'}>
      <div class="proactive-feedback-eyebrow">
        <span class="proactive-feedback-dot" aria-hidden="true" />
        <span class="proactive-feedback-source">
          {formatProactiveSourceHeading(
            t('desktop.operations.proactiveFeedbackEyebrow'),
            props.block.sourceKind,
            props.block.sourceLabel,
            language(),
          )}
        </span>
        <Show when={stateBadge()}>{(label) => <span class="proactive-feedback-state">{label()}</span>}</Show>
      </div>

      <Show when={props.block.actions.length > 0 || canInteract()}>
        <div class="proactive-feedback-controls">
          <Show when={props.block.actions.length > 0}>
            <div class="proactive-feedback-proposals">
              <For each={props.block.actions}>
                {(item) => {
                  const isActed = () => props.block.feedbackState === 'acted' && props.block.actedActionId === item.id;
                  return (
                    <button
                      type="button"
                      class={item.style === 'primary' ? 'proactive-proposal-btn is-primary' : 'proactive-proposal-btn'}
                      disabled={!canInteract() || action.pending()}
                      onClick={() => sendFeedbackAction('act', item.id, t('desktop.operations.proactiveActed'))}
                    >
                      {isActed() ? `✓ ${item.label}` : item.label}
                    </button>
                  );
                }}
              </For>
            </div>
          </Show>

          <Show when={canInteract()}>
            <div class="proactive-feedback-micro">
              <Show
                when={
                  props.block.sourceKind === 'heartbeat' ||
                  props.block.sourceKind === 'watcher' ||
                  props.block.sourceKind === 'webhook'
                }
              >
                <button
                  type="button"
                  class="proactive-micro-btn"
                  disabled={action.pending()}
                  onClick={() => sendFeedbackAction('throttle', undefined, t('desktop.operations.proactiveThrottled'))}
                >
                  {t('desktop.operations.proactiveThrottle')}
                </button>
              </Show>
              <Show
                when={
                  props.block.sourceKind === 'heartbeat' ||
                  props.block.sourceKind === 'watcher' ||
                  props.block.sourceKind === 'webhook' ||
                  props.block.sourceKind === 'schedule'
                }
              >
                <button
                  type="button"
                  class="proactive-micro-btn"
                  disabled={action.pending()}
                  onClick={() => sendFeedbackAction('pause', undefined, t('desktop.operations.proactivePaused'))}
                >
                  {t('desktop.operations.proactivePause')}
                </button>
              </Show>
              <button
                type="button"
                class="proactive-micro-btn"
                disabled={action.pending()}
                onClick={() => sendFeedbackAction('dismiss', undefined, t('desktop.operations.proactiveDismissed'))}
              >
                {t('desktop.operations.proactiveDismiss')}
              </button>
            </div>
          </Show>
        </div>
      </Show>
    </div>
  );
}
