import { createSignal, For, Show } from 'solid-js';
import type { ObjectRef } from '../../../shared/host';
import { createHostQuery, invoke } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Action, Empty, Field, Modal } from '../../ui/components';
import { CommandButton, ErrorNotice, LiveForm } from '../../ui/live';
import { CapabilityTarget, createExecutorDirectory, parseRef } from './CapabilityTarget';

interface InboundWebhookEntry {
  id: string;
  version: number;
  name: string;
  target: ObjectRef;
  enabled: boolean;
  secretHint: string;
  triggerCount: number;
  lastTriggeredAt?: number;
  createdAt: number;
}

export function InboundWebhooksSection() {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const localOnly = () => (remote.isRemote() ? undefined : {});
  const webhooks = createHostQuery<InboundWebhookEntry[]>('webhooks.list', localOnly, true);
  const targets = createExecutorDirectory();
  const [webhookModalOpen, setWebhookModalOpen] = createSignal(false);
  const [revealedSecret, setRevealedSecret] = createSignal<{ name: string; secret: string }>();
  const [copiedSecret, setCopiedSecret] = createSignal(false);

  async function copyRevealed(value: string) {
    try {
      await navigator.clipboard?.writeText(value);
      setCopiedSecret(true);
      setTimeout(() => setCopiedSecret(false), 1500);
    } catch {
      // Ignore clipboard failures.
    }
  }

  return (
    <>
      <header class="settings-section-head settings-subsection-head">
        <h3>{t('desktop.settingsGeneral.inboundWebhooks')}</h3>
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
                    <span class="status-chip">{hook.secretHint}</span>
                    <span class={`status-chip ${hook.enabled ? 'passed' : ''}`}>
                      {hook.enabled ? t('common.state.enabled') : t('desktop.settingsModels.paused')}
                    </span>
                  </div>
                  <span class="muted">{t('desktop.settingsGeneral.runs', { triggerCount: hook.triggerCount })}</span>
                </div>
                <div class="live-actions row-secondary">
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
                      const data = res as { signingSecret?: string };
                      if (data?.signingSecret) setRevealedSecret({ name: hook.name, secret: data.signingSecret });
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
          onCreated={(name, signingSecret) => {
            setWebhookModalOpen(false);
            setRevealedSecret({ name, secret: signingSecret });
            webhooks.refresh();
          }}
          onClose={() => setWebhookModalOpen(false)}
        />
      </Show>
      <Show when={revealedSecret()} keyed>
        {(item) => (
          <Modal
            title={t('desktop.settingsGeneral.signingSecret', { name: item.name })}
            onClose={() => setRevealedSecret(undefined)}
          >
            <div class="live-stack">
              <p class="muted">{t('desktop.settingsGeneral.copyThisHmacSha256Signing')}</p>
              <pre class="live-code">
                <code>{item.secret}</code>
              </pre>
              <div class="live-actions">
                <Action primary icon={copiedSecret() ? 'check' : 'copy'} onClick={() => void copyRevealed(item.secret)}>
                  {copiedSecret() ? t('common.action.copied') : t('desktop.operations.copySecret')}
                </Action>
                <Action onClick={() => setRevealedSecret(undefined)}>{t('desktop.base.close')}</Action>
              </div>
            </div>
          </Modal>
        )}
      </Show>
    </>
  );
}

function WebhookCreateModal(props: {
  targets: ReturnType<typeof createExecutorDirectory>;
  onCreated: (name: string, signingSecret: string) => void;
  onClose: () => void;
}) {
  const { t } = usePreferences();
  const [name, setName] = createSignal('');
  const [target, setTarget] = createSignal('');
  return (
    <Modal title={t('desktop.settingsGeneral.newInboundWebhook')} onClose={props.onClose}>
      <LiveForm
        disabled={!name().trim() || !parseRef(target())}
        onSubmit={() =>
          invoke<{ signingSecret: string }>('webhooks.create', {
            name: name().trim(),
            target: parseRef(target()),
          })
        }
        onSuccess={(res) => {
          const data = res as { signingSecret?: string };
          props.onCreated(name().trim(), data?.signingSecret ?? '');
        }}
      >
        <Field
          label={t('desktop.settingsGeneral.webhookName')}
          required
          value={name()}
          onInput={setName}
          placeholder="GitHub Push"
        />
        <CapabilityTarget chosen={target()} onChange={setTarget} directory={props.targets} />
      </LiveForm>
    </Modal>
  );
}
