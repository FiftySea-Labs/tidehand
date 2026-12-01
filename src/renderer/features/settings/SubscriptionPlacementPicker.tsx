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
  const { tr } = usePreferences();

  const question = () =>
    tr(
      `How should this account work with your existing ${props.vendor} account?`,
      `新账号如何与已有 ${props.vendor} 账号配合？`,
    );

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
              {tr(`Join ${props.vendor} account pool`, `加入 ${props.vendor} 账号池（自动轮换额度）`)}
              <span class="status-chip picked">{tr('Recommended', '推荐')}</span>
            </strong>
            <span class="muted">
              {tr(
                'Auto-rotate across your subscriptions. Switches to another available account when one hits its quota or concurrency limit.',
                '与已有订阅账号合并使用。某个账号额度用尽或并发满时，自动切换到另一个可用账号，适合多账号扩容。',
              )}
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
            <strong>{tr('Keep as standalone connection (manual pick)', '保留为独立连接（手动单独选用）')}</strong>
            <span class="muted">
              {tr(
                'Appears as its own connection in the model picker so you can pin it to specific BOTs or flows without auto-rotation.',
                '作为单独的一条连接显示在模型选择器中，方便为指定 BOT 或流程固定使用该账号，不参与自动轮换。',
              )}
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
        {tr('You can merge or split accounts anytime in provider details.', '后续随时可在供应商详情页中合并或拆出。')}
      </p>

      <div class="dialog-footer-actions">
        <Action disabled={props.pending} onClick={props.onBack}>
          {props.backLabel ?? tr('Back', '上一步')}
        </Action>
        <Action primary disabled={props.pending} onClick={props.onConfirm}>
          {props.confirmLabel}
        </Action>
      </div>
    </div>
  );
}
