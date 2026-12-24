import {
  extractAttentionPresentation,
  resolveLocalizedText,
  type LocalizedText,
  type ReadonlyApprovalOutcome,
} from '@tidehand/remote-protocol';
import { Show } from 'solid-js';
import type { AttentionItem } from '../../features/operations/live-types';
import { usePreferences } from '../../i18n/preferences';

export interface ReadonlyApprovalWaitingBarProps {
  item: AttentionItem;
  /** Non-null once the host settles this approval (`approved` | `denied` | `cancelled` | `expired`). */
  outcome?: ReadonlyApprovalOutcome | null;
  cancelling?: boolean;
  onCancelRequest?: (item: AttentionItem) => void;
}

/**
 * Calm L1 frameless left-rail status bar shown to non-approving shared members
 * in place of an actionable L3 approval card. Displays only a redacted category
 * summary, transitions smoothly on admin settlement, and exposes stop-loss
 * cancellation strictly when the host marks `canCancelRequest === true`.
 */
export function ReadonlyApprovalWaitingBar(props: ReadonlyApprovalWaitingBarProps) {
  const { t } = usePreferences();
  const translateAny = (key: string, params?: Record<string, string | number>) =>
    (t as (k: string, p?: Record<string, string | number>) => string)(key, params);
  const trLoc = (text: LocalizedText | undefined) => resolveLocalizedText(text, translateAny);

  const categoryLabel = () => {
    const pres = extractAttentionPresentation(props.item.details);
    const resolved = pres?.intentTitle ? trLoc(pres.intentTitle).trim() : '';
    return resolved || translateAny('attention.redacted.category.restricted');
  };

  const primaryMessage = () => {
    switch (props.outcome) {
      case 'approved':
        return translateAny('attention.ui.waitingAdminApproved');
      case 'denied':
        return translateAny('attention.ui.waitingAdminDenied');
      case 'cancelled':
        return translateAny('attention.ui.waitingAdminCancelled');
      case 'expired':
        return translateAny('attention.ui.waitingAdminExpired');
      default:
        return translateAny('attention.ui.waitingAdminPrompt');
    }
  };

  const stateClass = () => {
    if (!props.outcome) return 'is-waiting';
    if (props.outcome === 'approved') return 'is-approved';
    if (props.outcome === 'denied' || props.outcome === 'expired') return 'is-denied';
    return 'is-cancelled';
  };

  const showCancelButton = () =>
    !props.outcome && props.item.canCancelRequest === true && typeof props.onCancelRequest === 'function';

  return (
    <div
      class={['readonly-approval-bar', stateClass()]}
      role="status"
      aria-live="polite"
      data-readonly-approval-state={props.outcome ?? 'waiting'}
    >
      <span class="readonly-approval-dot" aria-hidden="true" />
      <div class="readonly-approval-copy">
        <span class="readonly-approval-primary">{primaryMessage()}</span>
        <Show when={!props.outcome}>
          <span class="readonly-approval-meta">
            {translateAny('attention.ui.waitingAdminCategory', { category: categoryLabel() })}
          </span>
        </Show>
      </div>
      <Show when={showCancelButton()}>
        <button
          type="button"
          class="readonly-approval-cancel"
          disabled={props.cancelling}
          onClick={() => props.onCancelRequest?.(props.item)}
        >
          {props.cancelling
            ? translateAny('attention.ui.cancellingOwnRequest')
            : translateAny('attention.ui.cancelOwnRequest')}
        </button>
      </Show>
    </div>
  );
}
