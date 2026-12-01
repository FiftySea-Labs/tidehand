import { Show } from 'solid-js';
import { usePreferences } from '../../i18n/preferences';
import { Action } from '../../ui/components';
import { Icon } from '../../ui/icons';

export type SubscriptionPoolMode = 'pooled' | 'standalone';

/**
 * Shared step for choosing how an additional subscription account works alongside
 * existing accounts from the same vendor: join the auto-rotating account pool,
 * or stay as a standalone connection for manual selection.
 */
export function SubscriptionPlacementPicker(props: {
  vendor: string;
  value: SubscriptionPoolMode;
  onChange: (value: SubscriptionPoolMode) => void;
  confirmLabel: string;
  backLabel?: string;
  pending?: boolean;
  onBack: () => void;
  onConfirm: () => void;
}) {
  const { i18nT } = usePreferences();

  const question = () =>
    i18nT('desktop.settingsModels.howShouldThisAccountWork', { vendor: props.vendor });

  return (
    <div class="placement-picker" data-testid="subscription-placement-picker">
      <div class="placement-picker-head">
        <strong>{question()}</strong>
      </div>

      <div class="connect-options" role="radiogroup" aria-label={question()}>
        <button
          type="button"
          role="radio"
          aria-checked={props.value === 'pooled' ? 'true' : 'false'}
          class={['connect-option placement-option', { 'is-selected': props.value === 'pooled' }]}
          disabled={props.pending}
          onClick={() => props.onChange('pooled')}
        >
          <span class="item-mark">
            <Icon name="layers" />
          </span>
          <span class="connect-option-copy">
            <strong>
              {i18nT('desktop.settingsModels.joinAccountPool2', { vendor: props.vendor })}
              <span class="status-chip picked">{i18nT('desktop.settingsGeneral.recommended')}</span>
            </strong>
            <span class="muted">
              {i18nT('desktop.settingsModels.autoRotateAcrossYourSubscriptions')}
            </span>
          </span>
          <span class={['placement-check', { 'is-active': props.value === 'pooled' }]} aria-hidden="true">
            <Show when={props.value === 'pooled'}>
              <Icon name="check" />
            </Show>
          </span>
        </button>

        <button
          type="button"
          role="radio"
          aria-checked={props.value === 'standalone' ? 'true' : 'false'}
          class={['connect-option placement-option', { 'is-selected': props.value === 'standalone' }]}
          disabled={props.pending}
          onClick={() => props.onChange('standalone')}
        >
          <span class="item-mark">
            <Icon name="user" />
          </span>
          <span class="connect-option-copy">
            <strong>{i18nT('desktop.settingsModels.keepAsStandaloneConnectionManual')}</strong>
            <span class="muted">
              {i18nT('desktop.settingsModels.appearsAsItsOwnConnection')}
            </span>
          </span>
          <span class={['placement-check', { 'is-active': props.value === 'standalone' }]} aria-hidden="true">
            <Show when={props.value === 'standalone'}>
              <Icon name="check" />
            </Show>
          </span>
        </button>
      </div>

      <p class="placement-hint muted">
        {i18nT('desktop.settingsModels.youCanMergeOrSplit')}
      </p>

      <div class="dialog-footer-actions">
        <Action disabled={props.pending} onClick={props.onBack}>
          {props.backLabel ?? i18nT('desktop.settingsModels.back')}
        </Action>
        <Action primary disabled={props.pending} onClick={props.onConfirm}>
          {props.confirmLabel}
        </Action>
      </div>
    </div>
  );
}
