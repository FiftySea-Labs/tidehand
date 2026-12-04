import { createSignal, For, Show } from 'solid-js';
import { createHostQuery } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Action, Empty } from '../../ui/components';
import { CommandButton, ErrorNotice } from '../../ui/live';
import {
  WebhookCreateModal,
  WebhookCredentialsModal,
  webhookPresetLabel,
  type InboundWebhookView,
  type WebhookRelayStatusView,
} from '../operations/WebhookCreateModal';
import { WebhookDeliveryHistoryModal } from '../operations/WebhookDeliveryHistoryModal';
import { createExecutorDirectory } from './CapabilityTarget';

export function InboundWebhooksSection() {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const localOnly = () => (remote.isRemote() ? undefined : {});
  const webhooks = createHostQuery<InboundWebhookView[]>('webhooks.list', localOnly, true);
  const relayStatus = createHostQuery<WebhookRelayStatusView>('webhooks.getRelayStatus', localOnly, true);
  const targets = createExecutorDirectory();

  const [webhookModalOpen, setWebhookModalOpen] = createSignal(false);
  const [revealed, setRevealed] = createSignal<{
    title: string;
    webhook: InboundWebhookView;
    signingSecret?: string;
  }>();
  const [copiedId, setCopiedId] = createSignal<string>();
  const [historyWebhook, setHistoryWebhook] = createSignal<InboundWebhookView>();

  async function copyUrl(hook: InboundWebhookView) {
    const url = hook.publicUrl ?? hook.localUrl ?? `/webhooks/${hook.id}`;
    try {
      await navigator.clipboard?.writeText(url);
      setCopiedId(hook.id);
      setTimeout(() => {
        if (copiedId() === hook.id) setCopiedId(undefined);
      }, 1500);
    } catch {
      // Ignore clipboard failures.
    }
  }

  const showQuotaChip = () => {
    const st = relayStatus.data();
    return Boolean(st?.dailyLimit && st.dailyUsed !== undefined && st.dailyUsed / st.dailyLimit >= 0.7);
  };

  return (
    <>
      <header class="settings-section-head settings-subsection-head" data-setting-target="channels.webhooks">
        <div class="apps-catalog-title">
          <h3>{t('desktop.settingsGeneral.inboundWebhooks')}</h3>
          <Show when={showQuotaChip() && relayStatus.data()}>
            {(st) => (
              <span class="status-chip">
                {t('desktop.operations.webhookQuotaSummary', {
                  used: st().dailyUsed ?? 0,
                  limit: st().dailyLimit ?? 0,
                })}
              </span>
            )}
          </Show>
        </div>
        <Action icon="plus" onClick={() => setWebhookModalOpen(true)}>
          {t('desktop.operations.newWebhook')}
        </Action>
      </header>
      <ErrorNotice error={webhooks.error()} onRetry={webhooks.refresh} />
      <Show
        when={webhooks.data()?.length}
        fallback={
          <Show when={!webhooks.loading()}>
            <Empty icon="link" compact label={t('desktop.settingsGeneral.noInboundWebhooksConfigured')} />
          </Show>
        }
      >
        <ul class="live-rows">
          <For each={webhooks.data()}>
            {(hook) => (
              <li class="live-row">
                <div class="live-step-head">
                  <div class="apps-catalog-title">
                    <strong>{hook.name}</strong>
                    <span class="status-chip">{targets.label(hook.target)}</span>
                    <span class="status-chip">
                      {hook.accessMode === 'public_relay'
                        ? hook.publicUrl
                          ? t('desktop.operations.webhookBadgePublic')
                          : t('desktop.operations.webhookRelayOffline')
                        : t('desktop.operations.webhookBadgeLocal')}
                    </span>
                    <span class="status-chip">{webhookPresetLabel(hook.providerPreset, t)}</span>
                    <span class="status-chip">{hook.secretHint}</span>
                    <span class={`status-chip ${hook.enabled ? 'passed' : ''}`}>
                      {hook.enabled ? t('common.state.enabled') : t('desktop.settingsModels.paused')}
                    </span>
                  </div>
                  <span class="muted">{t('desktop.settingsGeneral.runs', { triggerCount: hook.triggerCount })}</span>
                </div>
                <div class="live-actions row-secondary">
                  <Action icon={copiedId() === hook.id ? 'check' : 'copy'} onClick={() => void copyUrl(hook)}>
                    {copiedId() === hook.id ? t('common.action.copied') : t('desktop.operations.webhookCopyUrl')}
                  </Action>
                  <Action icon="history" onClick={() => setHistoryWebhook(hook)}>
                    {t('desktop.operations.webhookDeliveryHistory')}
                  </Action>
                  <CommandButton
                    action="webhooks.testDelivery"
                    label={t('desktop.operations.webhookTestDelivery')}
                    disabled={!hook.enabled}
                    input={() => ({ id: hook.id })}
                    onSuccess={() => webhooks.refresh()}
                  />
                  <Show when={hook.accessMode === 'public_relay'}>
                    <CommandButton
                      action="webhooks.rotateUrl"
                      label={t('desktop.operations.webhookRotateUrl')}
                      confirm={t('desktop.operations.webhookRotateUrlConfirm', { name: hook.name })}
                      input={() => ({ id: hook.id })}
                      onSuccess={(res) => {
                        const data = res as { webhook?: InboundWebhookView };
                        if (data?.webhook) {
                          setRevealed({ title: t('desktop.operations.webhookRotateUrl'), webhook: data.webhook });
                        }
                        webhooks.refresh();
                      }}
                    />
                  </Show>
                  <CommandButton
                    action="webhooks.setEnabled"
                    label={hook.enabled ? t('desktop.bots.pause') : t('common.action.enable')}
                    input={() => ({ id: hook.id, enabled: !hook.enabled })}
                    onSuccess={() => webhooks.refresh()}
                  />
                  <CommandButton
                    action="webhooks.rotateSecret"
                    label={t('desktop.settingsGeneral.rotateSecret')}
                    input={() => ({ id: hook.id })}
                    onSuccess={(res) => {
                      const data = res as { webhook?: InboundWebhookView; signingSecret?: string };
                      if (data?.webhook && data?.signingSecret) {
                        setRevealed({
                          title: t('desktop.settingsGeneral.signingSecret', { name: hook.name }),
                          webhook: data.webhook,
                          signingSecret: data.signingSecret,
                        });
                      }
                      webhooks.refresh();
                    }}
                  />
                  <CommandButton
                    action="webhooks.delete"
                    label={t('common.action.delete')}
                    confirm={t('desktop.settingsGeneral.deleteWebhook', { name: hook.name })}
                    input={() => ({ id: hook.id })}
                    onSuccess={() => webhooks.refresh()}
                  />
                </div>
              </li>
            )}
          </For>
        </ul>
      </Show>

      <Show when={webhookModalOpen()}>
        <WebhookCreateModal
          targets={targets}
          onCreated={(res) => {
            setWebhookModalOpen(false);
            setRevealed({
              title: t('desktop.operations.webhookCreated'),
              webhook: res.webhook,
              signingSecret: res.signingSecret,
            });
            webhooks.refresh();
          }}
          onClose={() => setWebhookModalOpen(false)}
        />
      </Show>

      <Show when={revealed()} keyed>
        {(item) => (
          <WebhookCredentialsModal
            title={item.title}
            webhook={item.webhook}
            signingSecret={item.signingSecret}
            onClose={() => setRevealed(undefined)}
          />
        )}
      </Show>

      <Show when={historyWebhook()} keyed>
        {(item) => <WebhookDeliveryHistoryModal webhook={item} onClose={() => setHistoryWebhook(undefined)} />}
      </Show>
    </>
  );
}
