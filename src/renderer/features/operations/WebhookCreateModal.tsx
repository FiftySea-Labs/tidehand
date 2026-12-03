import type {
  CustomWebhookFormatSpec,
  WebhookAccessMode,
  WebhookJsonFilter,
  WebhookOfflinePolicy,
  WebhookProviderPreset,
} from '@tidehand/remote-protocol';
import { createSignal, For, Show } from 'solid-js';
import type { ObjectRef } from '../../../shared/host';
import { createHostAction, createHostQuery, invoke } from '../../app/host';
import { href } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { Action, Field, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { ErrorNotice } from '../../ui/live';
import { SelectMenu } from '../../ui/SelectMenu';
import { CapabilityTarget, type createExecutorDirectory, parseRef } from '../settings/CapabilityTarget';

export interface InboundWebhookView {
  id: string;
  version: number;
  name: string;
  target: ObjectRef;
  enabled: boolean;
  secretHint: string;
  accessMode: WebhookAccessMode;
  providerPreset: WebhookProviderPreset;
  offlinePolicy: WebhookOfflinePolicy;
  customHeaderName?: string;
  customFormat?: CustomWebhookFormatSpec;
  jsonFilters?: WebhookJsonFilter[];
  publicUrl?: string;
  localUrl?: string;
  triggerCount: number;
  lastTriggeredAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface WebhookRelayStatusView {
  relayConnected: boolean;
  relayMode: 'default' | 'custom' | 'lan_only' | 'disabled';
  relayOrigin?: string;
  relaySupportsWebhooks: boolean;
  localBaseUrl?: string;
  activePublicCount: number;
  dailyUsed?: number;
  dailyLimit?: number;
  dailyResetAt?: number;
  droppedSinceLastDrain?: number;
}

export interface CreatedWebhookResult {
  webhook: InboundWebhookView;
  signingSecret?: string;
  secretSource: 'generated' | 'provided';
}

export function webhookPresetLabel(
  preset: WebhookProviderPreset | undefined,
  t: ReturnType<typeof usePreferences>['t'],
): string {
  switch (preset) {
    case 'github':
      return t('desktop.operations.webhookPresetGithub');
    case 'stripe':
      return t('desktop.operations.webhookPresetStripe');
    case 'linear':
      return t('desktop.operations.webhookPresetLinear');
    case 'slack':
      return t('desktop.operations.webhookPresetSlack');
    case 'feishu':
      return t('desktop.operations.webhookPresetFeishu');
    case 'standard_webhooks':
      return t('desktop.operations.webhookPresetStandard');
    case 'header_token':
      return t('desktop.operations.webhookPresetHeaderToken');
    case 'custom_hmac':
      return t('desktop.operations.webhookPresetCustomHmac');
    default:
      return t('desktop.operations.webhookPresetTidehand');
  }
}

const DEFAULT_CUSTOM_FORMAT_JSON = JSON.stringify(
  {
    header: 'x-signature',
    algorithm: 'sha256',
    encoding: 'hex',
    prefix: 'sha256=',
    payloadTemplate: '{body}',
  },
  null,
  2,
);

const PRESETS_ACCEPTING_SENDER_SECRET = new Set<WebhookProviderPreset>([
  'stripe',
  'linear',
  'slack',
  'feishu',
  'standard_webhooks',
  'header_token',
  'custom_hmac',
]);

function parseFilterValue(raw: string): string | number | boolean | null {
  const trimmed = raw.trim();
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (trimmed === 'null') return null;
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1);
  }
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num)) return num;
  }
  return trimmed;
}

export function WebhookCreateModal(props: {
  owner?: ObjectRef;
  defaultSessionId?: string;
  targets?: ReturnType<typeof createExecutorDirectory>;
  onCreated: (result: CreatedWebhookResult) => void;
  onClose: () => void;
}) {
  const { t } = usePreferences();
  const action = createHostAction();
  const relayStatus = createHostQuery<WebhookRelayStatusView>('webhooks.getRelayStatus', () => ({}), true);

  const [name, setName] = createSignal('');
  const [target, setTarget] = createSignal('');
  const [accessMode, setAccessMode] = createSignal<WebhookAccessMode>('public_relay');
  const [providerPreset, setProviderPreset] = createSignal<WebhookProviderPreset>('github');
  const [senderSecret, setSenderSecret] = createSignal('');
  const [customHeaderName, setCustomHeaderName] = createSignal('x-gitlab-token');
  const [customFormatText, setCustomFormatText] = createSignal(DEFAULT_CUSTOM_FORMAT_JSON);
  const [formatError, setFormatError] = createSignal<string>();
  const [filterRows, setFilterRows] = createSignal<Array<{ pointer: string; value: string }>>([]);
  const [offlinePolicy, setOfflinePolicy] = createSignal<WebhookOfflinePolicy>('buffer_202');

  const resolvedTarget = () => props.owner ?? parseRef(target());
  const canSubmit = () => Boolean(name().trim() && resolvedTarget() && !action.pending());
  const relayReady = () => Boolean(relayStatus.data()?.relayConnected && relayStatus.data()?.relaySupportsWebhooks);
  const relayNeedsUpgrade = () =>
    Boolean(relayStatus.data()?.relayConnected && relayStatus.data()?.relaySupportsWebhooks === false);
  const relayDisabledOrLanOnly = () => {
    const mode = relayStatus.data()?.relayMode;
    return mode === 'disabled' || mode === 'lan_only';
  };

  function addFilterRow() {
    setFilterRows((rows) => [...rows, { pointer: '', value: '' }]);
  }

  function updateFilterRow(index: number, patch: Partial<{ pointer: string; value: string }>) {
    setFilterRows((rows) => rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  }

  function removeFilterRow(index: number) {
    setFilterRows((rows) => rows.filter((_, i) => i !== index));
  }

  function handleSubmit(event: Event) {
    event.preventDefault();
    const targetRef = resolvedTarget();
    const trimmedName = name().trim();
    if (!trimmedName || !targetRef || action.pending()) return;
    setFormatError(undefined);

    let parsedCustomFormat: CustomWebhookFormatSpec | undefined;
    if (providerPreset() === 'custom_hmac') {
      try {
        const parsed = JSON.parse(customFormatText());
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          setFormatError(t('desktop.operations.webhookCustomFormatInvalid'));
          return;
        }
        parsedCustomFormat = parsed as CustomWebhookFormatSpec;
      } catch {
        setFormatError(t('desktop.operations.webhookCustomFormatInvalid'));
        return;
      }
    }

    const jsonFilters: WebhookJsonFilter[] = filterRows()
      .map((r) => ({ pointer: r.pointer.trim(), rawValue: r.value.trim() }))
      .filter((r) => r.pointer.length > 0 && r.rawValue.length > 0)
      .map((r) => ({ pointer: r.pointer, value: parseFilterValue(r.rawValue) }));

    void action.execute(
      () =>
        invoke<CreatedWebhookResult>('webhooks.create', {
          name: trimmedName,
          target: targetRef,
          enabled: true,
          accessMode: accessMode(),
          providerPreset: providerPreset(),
          offlinePolicy: offlinePolicy(),
          ...(props.defaultSessionId ? { sessionId: props.defaultSessionId } : {}),
          ...(PRESETS_ACCEPTING_SENDER_SECRET.has(providerPreset()) && senderSecret().trim()
            ? { signingSecret: senderSecret().trim() }
            : {}),
          ...(providerPreset() === 'header_token' && customHeaderName().trim()
            ? { customHeaderName: customHeaderName().trim().toLowerCase() }
            : {}),
          ...(parsedCustomFormat ? { customFormat: parsedCustomFormat } : {}),
          ...(jsonFilters.length > 0 ? { jsonFilters } : {}),
        }),
      (res) => {
        props.onCreated(res);
      },
    );
  }

  return (
    <Modal title={t('desktop.operations.newWebhook')} onClose={props.onClose}>
      <form class="live-form" aria-busy={action.pending() ? 'true' : 'false'} onSubmit={handleSubmit}>
        <Field label={t('desktop.base.name')} required value={name()} onInput={setName} placeholder="GitHub Push" />

        <Show when={!props.owner && props.targets}>
          {(directory) => <CapabilityTarget chosen={target()} onChange={setTarget} directory={directory()} />}
        </Show>

        <div class="field">
          <span>{t('desktop.operations.webhookAccessMode')}</span>
          <div class="choices" role="group" aria-label={t('desktop.operations.webhookAccessMode')}>
            <button
              type="button"
              aria-pressed={accessMode() === 'public_relay' ? 'true' : 'false'}
              onClick={() => setAccessMode('public_relay')}
            >
              {t('desktop.operations.webhookAccessPublic')}
            </button>
            <button
              type="button"
              aria-pressed={accessMode() === 'local' ? 'true' : 'false'}
              onClick={() => setAccessMode('local')}
            >
              {t('desktop.operations.webhookAccessLocal')}
            </button>
          </div>
        </div>

        <Show when={accessMode() === 'public_relay' && !relayReady() && relayStatus.data()}>
          <div class="webhook-relay-hint">
            <span>
              {relayNeedsUpgrade()
                ? t('desktop.operations.webhookRelayUpgradeRequired')
                : relayDisabledOrLanOnly()
                  ? t('desktop.operations.webhookRelayRequired')
                  : t('desktop.operations.webhookRelayOffline')}
            </span>
            <a class="text-link" href={href('settings/remote')} onClick={props.onClose}>
              {t('desktop.operations.webhookRelayOpenSettings')}
            </a>
          </div>
        </Show>

        <div class="field">
          <span>{t('desktop.operations.webhookPreset')}</span>
          <SelectMenu
            variant="field"
            value={providerPreset()}
            ariaLabel={t('desktop.operations.webhookPreset')}
            options={[
              { value: 'github', label: t('desktop.operations.webhookPresetGithub') },
              { value: 'stripe', label: t('desktop.operations.webhookPresetStripe') },
              { value: 'linear', label: t('desktop.operations.webhookPresetLinear') },
              { value: 'slack', label: t('desktop.operations.webhookPresetSlack') },
              { value: 'feishu', label: t('desktop.operations.webhookPresetFeishu') },
              { value: 'standard_webhooks', label: t('desktop.operations.webhookPresetStandard') },
              { value: 'tidehand', label: t('desktop.operations.webhookPresetTidehand') },
              { value: 'header_token', label: t('desktop.operations.webhookPresetHeaderToken') },
              { value: 'custom_hmac', label: t('desktop.operations.webhookPresetCustomHmac') },
            ]}
            onChange={(value) => {
              setFormatError(undefined);
              setProviderPreset(value as WebhookProviderPreset);
            }}
          />
        </div>

        <Show when={providerPreset() === 'header_token'}>
          <Field
            label={t('desktop.operations.webhookCustomHeader')}
            value={customHeaderName()}
            onInput={setCustomHeaderName}
            placeholder="x-gitlab-token"
          />
        </Show>

        <Show when={providerPreset() === 'custom_hmac'}>
          <label class="field">
            <span>{t('desktop.operations.webhookCustomFormat')}</span>
            <textarea
              class="webhook-format-textarea"
              rows={6}
              value={customFormatText()}
              onInput={(e) => {
                setFormatError(undefined);
                setCustomFormatText(e.currentTarget.value);
              }}
            />
          </label>
        </Show>

        <Show when={PRESETS_ACCEPTING_SENDER_SECRET.has(providerPreset())}>
          <Field
            label={t('desktop.operations.webhookSenderSecret')}
            type="password"
            value={senderSecret()}
            onInput={setSenderSecret}
            placeholder={t('desktop.operations.webhookSenderSecretPlaceholder')}
          />
        </Show>

        <details class="webhook-advanced">
          <summary>{t('desktop.operations.webhookAdvanced')}</summary>
          <Show when={accessMode() === 'public_relay'}>
            <div class="field">
              <span>{t('desktop.operations.webhookOfflinePolicy')}</span>
              <SelectMenu
                variant="field"
                value={offlinePolicy()}
                ariaLabel={t('desktop.operations.webhookOfflinePolicy')}
                options={[
                  { value: 'buffer_202', label: t('desktop.operations.webhookOfflineBuffer') },
                  { value: 'reject_503', label: t('desktop.operations.webhookOfflineReject') },
                ]}
                onChange={(value) => setOfflinePolicy(value as WebhookOfflinePolicy)}
              />
            </div>
          </Show>

          <div class="field">
            <div class="webhook-filter-head">
              <span>{t('desktop.operations.webhookJsonFilters')}</span>
              <Action icon="plus" onClick={addFilterRow}>
                {t('desktop.operations.webhookJsonFilterAdd')}
              </Action>
            </div>
            <Show when={filterRows().length > 0}>
              <div class="webhook-filter-rows">
                <For each={filterRows()}>
                  {(row, idx) => (
                    <div class="webhook-filter-row">
                      <input
                        type="text"
                        value={row.pointer}
                        placeholder={t('desktop.operations.webhookJsonFilterPointerPlaceholder')}
                        aria-label="JSON Pointer"
                        onInput={(e) => updateFilterRow(idx(), { pointer: e.currentTarget.value })}
                      />
                      <input
                        type="text"
                        value={row.value}
                        placeholder={t('desktop.operations.webhookJsonFilterValuePlaceholder')}
                        aria-label="Expected value"
                        onInput={(e) => updateFilterRow(idx(), { value: e.currentTarget.value })}
                      />
                      <button
                        type="button"
                        class="mini-icon-btn"
                        aria-label={t('common.action.delete')}
                        onClick={() => removeFilterRow(idx())}
                      >
                        <Icon name="close" />
                      </button>
                    </div>
                  )}
                </For>
              </div>
            </Show>
          </div>
        </details>

        <footer>
          <Show when={formatError()}>{(msg) => <span class="webhook-inline-error">{msg()}</span>}</Show>
          <ErrorNotice error={action.error()} />
          <Action onClick={props.onClose}>{t('desktop.base.cancel')}</Action>
          <button type="submit" class="action primary" disabled={!canSubmit()}>
            {action.pending() ? t('errors.ui.working') : t('desktop.base.save')}
          </button>
        </footer>
      </form>
    </Modal>
  );
}

export function WebhookCredentialsModal(props: {
  title: string;
  webhook: InboundWebhookView;
  signingSecret?: string;
  onClose: () => void;
}) {
  const { t } = usePreferences();
  const [copiedUrl, setCopiedUrl] = createSignal(false);
  const [copiedSecret, setCopiedSecret] = createSignal(false);

  const primaryUrl = () => props.webhook.publicUrl ?? props.webhook.localUrl ?? `/webhooks/${props.webhook.id}`;

  async function copy(value: string, setter: (v: boolean) => void) {
    try {
      await navigator.clipboard?.writeText(value);
      setter(true);
      setTimeout(() => setter(false), 1500);
    } catch {
      // Ignore clipboard failures.
    }
  }

  return (
    <Modal title={props.title} onClose={props.onClose}>
      <div class="live-form">
        <div class="field">
          <span>
            {props.webhook.publicUrl ? t('desktop.operations.webhookPublicUrl') : t('desktop.operations.endpointPath')}
          </span>
          <div class="webhook-url-box">
            <code class="webhook-endpoint-code">{primaryUrl()}</code>
            <Action icon={copiedUrl() ? 'check' : 'copy'} onClick={() => void copy(primaryUrl(), setCopiedUrl)}>
              {copiedUrl() ? t('common.action.copied') : t('desktop.operations.webhookCopyUrl')}
            </Action>
          </div>
        </div>

        <Show when={props.signingSecret}>
          {(secret) => (
            <>
              <p class="muted">{t('desktop.operations.copyThisSigningSecretNow')}</p>
              <pre class="live-code webhook-secret-code">
                <code>{secret()}</code>
              </pre>
            </>
          )}
        </Show>

        <footer>
          <Show when={props.signingSecret}>
            {(secret) => (
              <Action icon={copiedSecret() ? 'check' : 'copy'} onClick={() => void copy(secret(), setCopiedSecret)}>
                {copiedSecret() ? t('common.action.copied') : t('desktop.operations.copySecret')}
              </Action>
            )}
          </Show>
          <Action primary onClick={props.onClose}>
            {t('desktop.base.close')}
          </Action>
        </footer>
      </div>
    </Modal>
  );
}
