import { createSignal, For, Show } from 'solid-js';
import type { ObjectRef } from '../../../shared/host';
import { createHostAction, createHostQuery, invoke, refreshHostViews } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Action, Field, IconButton, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { ErrorNotice, Loading, SwitchControl } from '../../ui/live';

interface WebhookItem {
  id: string;
  version: number;
  name: string;
  target: ObjectRef;
  enabled: boolean;
  secretHint: string;
  triggerCount: number;
  lastTriggeredAt?: number;
  createdAt: number;
  updatedAt: number;
}

/**
 * Minimalist in-place Webhook trigger section for BOT and Flow inspectors.
 * Only rendered on local host sessions because `webhooks.*` is a local-only Tier D capability.
 */
export function EntityWebhooks(props: { target: ObjectRef; archived: boolean }) {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const webhooks = createHostQuery<WebhookItem[]>('webhooks.list', () => (remote.isRemote() ? undefined : {}), true);
  const action = createHostAction();
  const [creating, setCreating] = createSignal(false);
  const [name, setName] = createSignal('');
  const [confirmDelete, setConfirmDelete] = createSignal<WebhookItem>();
  const [createdSecret, setCreatedSecret] = createSignal<{ id: string; name: string; secret: string }>();
  const [copied, setCopied] = createSignal(false);

  const related = () =>
    (webhooks.data() ?? []).filter((wh) => wh.target.kind === props.target.kind && wh.target.id === props.target.id);

  function closeCreateModal() {
    setCreating(false);
    setName('');
  }

  function createWebhook(event: Event) {
    event.preventDefault();
    const trimmed = name().trim();
    if (!trimmed || action.pending()) return;
    void action.execute(
      () =>
        invoke<{ webhook: WebhookItem; signingSecret: string }>('webhooks.create', {
          name: trimmed,
          target: props.target,
          enabled: true,
        }),
      (res) => {
        setName('');
        setCreating(false);
        setCreatedSecret({ id: res.webhook.id, name: res.webhook.name, secret: res.signingSecret });
        refreshHostViews();
      },
    );
  }

  function toggleEnabled(item: WebhookItem, enabled: boolean) {
    void action.execute(() => invoke('webhooks.setEnabled', { id: item.id, enabled }), refreshHostViews);
  }

  function removeWebhook(item: WebhookItem) {
    void action.execute(
      () => invoke('webhooks.delete', { id: item.id }),
      () => {
        setConfirmDelete(undefined);
        refreshHostViews();
      },
    );
  }

  async function copyText(value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard may be unavailable.
    }
  }

  return (
    <Show when={!remote.isRemote()}>
      <section class="detail-section">
        <div class="detail-section-head">
          <h3>{t('desktop.operations.webhooks')}</h3>
          <Show when={!props.archived}>
            <IconButton icon="plus" label={t('desktop.operations.newWebhook')} onClick={() => setCreating(true)} />
          </Show>
        </div>
        <Loading active={webhooks.loading()} />
        <ErrorNotice error={webhooks.error() ?? action.error()} onRetry={webhooks.refresh} />
        <div class="inspector-group">
          <Show
            when={related().length}
            fallback={
              <Show when={webhooks.data()}>
                <p class="inspector-group-empty">{t('desktop.operations.noWebhooks')}</p>
              </Show>
            }
          >
            <For each={related()}>
              {(item) => (
                <div class="inspector-group-row">
                  <span class="entry-copy">
                    <strong class="live-wrap">{item.name}</strong>
                    <span class="muted">
                      {item.secretHint} · {t('desktop.operations.triggers', { triggerCount: item.triggerCount })}
                    </span>
                  </span>
                  <div class="inspector-inline-actions">
                    <Show when={!props.archived}>
                      <button
                        type="button"
                        class="mini-icon-btn danger"
                        title={t('common.action.delete')}
                        disabled={action.pending()}
                        onClick={() => setConfirmDelete(item)}
                      >
                        <Icon name="trash" />
                      </button>
                    </Show>
                    <SwitchControl
                      label={item.name}
                      checked={item.enabled}
                      disabled={props.archived || action.pending()}
                      onChange={(checked) => toggleEnabled(item, checked)}
                    />
                  </div>
                </div>
              )}
            </For>
          </Show>
        </div>
      </section>

      <Show when={creating()}>
        <Modal title={t('desktop.operations.newWebhook')} onClose={closeCreateModal}>
          <form class="live-form" aria-busy={action.pending() ? 'true' : 'false'} onSubmit={createWebhook}>
            <Field label={t('desktop.base.name')} value={name()} onInput={setName} required placeholder="GitHub Push" />
            <footer>
              <ErrorNotice error={action.error()} />
              <Action onClick={closeCreateModal}>{t('desktop.base.cancel')}</Action>
              <button type="submit" class="action primary" disabled={!name().trim() || action.pending()}>
                {action.pending() ? t('errors.ui.working') : t('desktop.base.save')}
              </button>
            </footer>
          </form>
        </Modal>
      </Show>

      <Show when={confirmDelete()} keyed>
        {(item) => (
          <Modal title={t('desktop.operations.deleteWebhook')} onClose={() => setConfirmDelete(undefined)}>
            <div class="live-form">
              <p class="muted">{t('desktop.operations.deleteItsSigningSecretWill', { name: item.name })}</p>
              <footer>
                <ErrorNotice error={action.error()} />
                <Action onClick={() => setConfirmDelete(undefined)}>{t('desktop.base.cancel')}</Action>
                <Action primary disabled={action.pending()} onClick={() => removeWebhook(item)}>
                  {t('desktop.operations.delete')}
                </Action>
              </footer>
            </div>
          </Modal>
        )}
      </Show>

      <Show when={createdSecret()}>
        {(secret) => (
          <Modal title={t('desktop.operations.webhookCreated')} onClose={() => setCreatedSecret(undefined)}>
            <div class="live-form">
              <p class="muted">{t('desktop.operations.copyThisSigningSecretNow')}</p>
              <div class="webhook-endpoint-row">
                <span class="muted">{t('desktop.operations.endpointPath')}</span>
                <code class="webhook-endpoint-code">/webhooks/{secret().id}</code>
              </div>
              <pre class="live-code webhook-secret-code">
                <code>{secret().secret}</code>
              </pre>
              <footer>
                <Action icon={copied() ? 'check' : 'copy'} onClick={() => void copyText(secret().secret)}>
                  {copied() ? t('common.action.copied') : t('desktop.operations.copySecret')}
                </Action>
                <Action primary onClick={() => setCreatedSecret(undefined)}>
                  {t('desktop.base.close')}
                </Action>
              </footer>
            </div>
          </Modal>
        )}
      </Show>
    </Show>
  );
}
