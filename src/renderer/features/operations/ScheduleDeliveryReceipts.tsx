import { For, Show } from 'solid-js';
import type { ScheduleChannelDeliveryReceipt } from '@tidehand/remote-protocol';
import { usePreferences } from '../../i18n/preferences';

export function resolveChannelDeliveryErrorKey(errorCode?: string) {
  switch (errorCode) {
    case 'WEIXIN_REPLY_WINDOW_EXPIRED':
      return 'common.channelDelivery.errWeixinWindow' as const;
    case 'WEIXIN_SESSION_EXPIRED':
      return 'common.channelDelivery.errWeixinSession' as const;
    case 'CHANNEL_NOT_CONNECTED':
    case 'CHANNEL_DISABLED':
      return 'common.channelDelivery.errNotConnected' as const;
    case 'CHANNEL_REBOUND':
      return 'common.channelDelivery.errRebound' as const;
    default:
      return 'common.channelDelivery.errGeneric' as const;
  }
}

export function ScheduleDeliveryReceipts(props: { deliveries?: ScheduleChannelDeliveryReceipt[] }) {
  const { t } = usePreferences();
  return (
    <Show when={props.deliveries?.length}>
      <div class="schedule-delivery-receipts">
        <For each={props.deliveries}>
          {(delivery) => {
            const chName = delivery.channelName || delivery.platform || delivery.channelId;
            const tone =
              delivery.status === 'failed' ? 'is-failed' : delivery.status === 'sending' ? 'is-sending' : 'is-sent';
            const label =
              delivery.status === 'failed'
                ? t('common.channelDelivery.failed', {
                    channel: chName,
                    reason: t(resolveChannelDeliveryErrorKey(delivery.errorCode)),
                  })
                : delivery.status === 'sending'
                  ? t('common.channelDelivery.sending', { channel: chName })
                  : t('common.channelDelivery.sent', { channel: chName });
            return (
              <span class="schedule-delivery-receipt-item">
                <span class={`schedule-delivery-dot ${tone}`} aria-hidden="true" />
                <span class="muted">{label}</span>
              </span>
            );
          }}
        </For>
      </div>
    </Show>
  );
}
