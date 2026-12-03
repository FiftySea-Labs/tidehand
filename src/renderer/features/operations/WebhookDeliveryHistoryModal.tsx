import type { WebhookDeliveryLogOutcome, WebhookDeliveryLogPublic } from '@tidehand/remote-protocol';
import { For, Show } from 'solid-js';
import { createHostQuery } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Action, Empty, Modal } from '../../ui/components';
import { ErrorNotice, Loading, timestamp } from '../../ui/live';
import type { InboundWebhookView } from './WebhookCreateModal';

function outcomeLabel(outcome: WebhookDeliveryLogOutcome, t: ReturnType<typeof usePreferences>['t']): string {
  switch (outcome) {
    case 'accepted':
      return t('desktop.operations.webhookOutcomeAccepted');
    case 'ping':
      return t('desktop.operations.webhookOutcomePing');
    case 'challenge':
      return t('desktop.operations.webhookOutcomeChallenge');
    case 'deduplicated':
      return t('desktop.operations.webhookOutcomeDeduplicated');
    case 'filtered':
      return t('desktop.operations.webhookOutcomeFiltered');
    case 'throttled':
      return t('desktop.operations.webhookOutcomeThrottled');
    case 'signature_invalid':
      return t('desktop.operations.webhookOutcomeSignatureInvalid');
    default:
      return t('desktop.operations.webhookOutcomeError');
  }
}

function outcomeTone(outcome: WebhookDeliveryLogOutcome): string {
  if (outcome === 'accepted' || outcome === 'ping' || outcome === 'challenge') return 'passed';
  if (outcome === 'signature_invalid' || outcome === 'error') return 'failed';
  return '';
}

function sourceLabel(source: WebhookDeliveryLogPublic['source'], t: ReturnType<typeof usePreferences>['t']): string {
  switch (source) {
    case 'relay_live':
      return t('desktop.operations.webhookSourceLive');
    case 'relay_buffered':
      return t('desktop.operations.webhookSourceBuffered');
    case 'test':
      return t('desktop.operations.webhookSourceTest');
    default:
      return t('desktop.operations.webhookSourceLocal');
  }
}

export function WebhookDeliveryHistoryModal(props: { webhook: InboundWebhookView; onClose: () => void }) {
  const { t, language } = usePreferences();
  const deliveries = createHostQuery<WebhookDeliveryLogPublic[]>(
    'webhooks.listDeliveries',
    () => ({ id: props.webhook.id, limit: 20 }),
    true,
  );

  return (
    <Modal
      title={`${t('desktop.operations.webhookDeliveryHistory')} · ${props.webhook.name}`}
      class="modal-wide"
      onClose={props.onClose}
    >
      <div class="live-form">
        <Loading active={deliveries.loading()} />
        <ErrorNotice error={deliveries.error()} onRetry={deliveries.refresh} />
        <Show
          when={(deliveries.data()?.length ?? 0) > 0}
          fallback={
            <Show when={!deliveries.loading()}>
              <Empty icon="history" compact label={t('desktop.operations.webhookNoDeliveries')} />
            </Show>
          }
        >
          <ul class="webhook-delivery-list">
            <For each={deliveries.data()}>
              {(item) => (
                <li class="webhook-delivery-row">
                  <div class="webhook-delivery-head">
                    <div class="apps-catalog-title">
                      <span class={`status-chip ${outcomeTone(item.outcome)}`}>{outcomeLabel(item.outcome, t)}</span>
                      <span class="status-chip">{item.httpStatus}</span>
                      <span class="status-chip">{sourceLabel(item.source, t)}</span>
                      <Show when={item.eventType}>{(evt) => <code class="webhook-delivery-event">{evt()}</code>}</Show>
                    </div>
                    <span class="muted">{timestamp(item.receivedAt, language())}</span>
                  </div>
                  <Show when={item.summary}>
                    {(summary) => <p class="muted webhook-delivery-summary">{summary()}</p>}
                  </Show>
                </li>
              )}
            </For>
          </ul>
        </Show>
        <footer>
          <Action icon="refresh" onClick={deliveries.refresh}>
            {t('common.action.refresh')}
          </Action>
          <Action primary onClick={props.onClose}>
            {t('desktop.base.close')}
          </Action>
        </footer>
      </div>
    </Modal>
  );
}
