import { createSignal, For, Show } from 'solid-js';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { formatCardActionSingleLineSummary, type MessageCardActionMeta } from './a2ui';

const DEFAULT_VISIBLE_FIELDS = 4;
const LONG_FIELD_VALUE_CHARS = 120;

/**
 * Calm editorial user-bubble body for A2UI interactive card submissions.
 * Renders an optional muted card-title eyebrow, the human-readable action headline,
 * and (when form values are present) a frameless 1.5px left-rail key-value list.
 */
export function CardActionUserBubble(props: { meta: MessageCardActionMeta; forceExpanded?: boolean }) {
  const { t, language } = usePreferences();
  const [expanded, setExpanded] = createSignal(false);

  const fields = () => props.meta.fields ?? [];
  const hasLongField = () =>
    fields().some((f) => f.valueText.length > LONG_FIELD_VALUE_CHARS || f.valueText.includes('\n'));
  const canFold = () => fields().length > DEFAULT_VISIBLE_FIELDS || hasLongField();
  const isExpanded = () => Boolean(props.forceExpanded || expanded());
  const visibleFields = () =>
    isExpanded() || fields().length <= DEFAULT_VISIBLE_FIELDS ? fields() : fields().slice(0, DEFAULT_VISIBLE_FIELDS);
  const showInlineCheck = () => !props.meta.cardTitle && fields().length === 0;
  const accessibleSummary = () =>
    formatCardActionSingleLineSummary(props.meta, { locale: language(), includeCardTitle: true });

  return (
    <div class="card-action-reply" data-testid="card-action-reply" aria-label={accessibleSummary()}>
      <Show when={props.meta.cardTitle}>
        {(title) => (
          <div class="card-action-reply-eyebrow">
            <Icon name="sparkles" size="xs" />
            <span>{title()}</span>
          </div>
        )}
      </Show>

      <div class={['card-action-reply-headline', { 'has-leading-check': showInlineCheck() }]}>
        <Show when={showInlineCheck()}>
          <Icon name="check" size="sm" class="card-action-reply-check" />
        </Show>
        <span>{props.meta.actionLabel}</span>
      </div>

      <Show when={fields().length > 0}>
        <dl class="card-action-reply-fields">
          <For each={visibleFields()}>
            {(field) => (
              <div class={['card-action-reply-field', { 'is-stacked': field.label.length > 10 }]}>
                <dt class="card-action-reply-label">{field.label}</dt>
                <dd class={['card-action-reply-value', { 'is-clamped': !isExpanded() && canFold() }]}>
                  {field.valueText}
                </dd>
              </div>
            )}
          </For>
        </dl>
      </Show>

      <Show when={canFold() && !props.forceExpanded}>
        <div class="card-action-reply-fold-bar">
          <button
            type="button"
            class="card-action-reply-fold-btn"
            onClick={(e) => {
              e.stopPropagation();
              setExpanded((v) => !v);
            }}
          >
            <span>
              {isExpanded()
                ? t('common.longMsg.collapse')
                : fields().length > DEFAULT_VISIBLE_FIELDS
                  ? t('common.cardAction.expandItems', { count: fields().length })
                  : t('common.cardAction.expandMore')}
            </span>
            <Icon name={isExpanded() ? 'up' : 'down'} size="xs" />
          </button>
        </div>
      </Show>
    </div>
  );
}
