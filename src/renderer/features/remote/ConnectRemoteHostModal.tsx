import { createEffect, createSignal, For, Show } from 'solid-js';
import { invoke, refreshHostViews } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Action, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { ErrorNotice } from '../../ui/live';
import type { DiscoveredLanHostView, PendingDesktopPairingView } from './remote-clients-types';

export function ConnectRemoteHostModal(props: {
  desktop: boolean;
  initialUri?: string;
  defaultStartupTarget?: boolean;
  discoveredLanHosts: readonly DiscoveredLanHostView[];
  pendingPairing?: PendingDesktopPairingView;
  onPaired?: (hostId: string) => void;
  onClose: () => void;
}) {
  const { t, i18nT } = usePreferences();
  const [pairUri, setPairUri] = createSignal(props.initialUri ?? '');
  const [alias, setAlias] = createSignal('');
  const [setStartup, setSetStartup] = createSignal(Boolean(props.defaultStartupTarget));
  const [submitting, setSubmitting] = createSignal(false);
  const [error, setError] = createSignal<unknown>();

  createEffect(
    () => props.initialUri,
    (uri) => {
      if (uri) setPairUri(uri);
    },
  );

  const unpairedNearby = () => props.discoveredLanHosts.filter((d) => !d.alreadyPairedHostId);

  async function handleSubmit(event: SubmitEvent) {
    event.preventDefault();
    const raw = pairUri().trim();
    if (!raw || submitting()) return;
    if (!props.desktop) {
      props.onPaired?.('preview-host-mini');
      props.onClose();
      return;
    }
    setSubmitting(true);
    setError(undefined);
    try {
      const result = await invoke<{ hostId: string; alias: string; verifyCode: string }>('remoteClients.pairWithUri', {
        pairUri: raw,
        ...(alias().trim() ? { alias: alias().trim() } : {}),
        setAsStartupTarget: setStartup(),
      });
      refreshHostViews();
      props.onPaired?.(result.hostId);
      props.onClose();
    } catch (err) {
      setError(err);
    } finally {
      setSubmitting(false);
    }
  }

  async function handleClose() {
    if (submitting() && props.desktop) {
      await invoke('remoteClients.cancelPairing').catch(() => {});
    }
    props.onClose();
  }

  return (
    <Modal
      title={i18nT('desktop.nav.connectRemoteComputer2')}
      class="remote-connect-modal"
      onClose={() => void handleClose()}
    >
      <form class="remote-connect-form" onSubmit={(e) => void handleSubmit(e)}>
        <div class="remote-connect-field">
          <label for="remote-pair-uri">{i18nT('desktop.nav.pairingLink')}</label>
          <textarea
            id="remote-pair-uri"
            class="setting-textarea"
            rows={3}
            required
            disabled={submitting()}
            placeholder="tidehand://pair?v=1&h=...&pk=...&r=...&c=...&s=..."
            value={pairUri()}
            onInput={(e) => setPairUri(e.currentTarget.value)}
          />
          <p class="muted remote-device-meta">
            {i18nT('desktop.nav.onTheHostComputerOpen')}
          </p>
        </div>

        <div class="remote-connect-field">
          <label for="remote-host-alias">{i18nT('desktop.nav.displayNameOptional')}</label>
          <input
            id="remote-host-alias"
            type="text"
            class="setting-input"
            maxlength={80}
            disabled={submitting()}
            placeholder={i18nT('desktop.nav.eGStudyMacMini')}
            value={alias()}
            onInput={(e) => setAlias(e.currentTarget.value)}
          />
        </div>

        <label class="remote-connect-check">
          <input
            type="checkbox"
            checked={setStartup()}
            disabled={submitting()}
            onChange={(e) => setSetStartup(e.currentTarget.checked)}
          />
          <span>
            {i18nT('desktop.nav.openThisComputerAutomaticallyWhen')}
          </span>
        </label>

        <Show when={unpairedNearby().length > 0}>
          <div class="remote-nearby-list">
            <div class="remote-nearby-head">
              <Icon name="monitor" />
              <span>{i18nT('desktop.nav.nearbyOnThisNetwork')}</span>
            </div>
            <ul class="remote-nearby-rows">
              <For each={unpairedNearby()}>
                {(item) => (
                  <li class="remote-nearby-row">
                    <span class="status-dot active" />
                    <span class="remote-nearby-hint">{item.lanHint}</span>
                    <span class="muted">#{item.fingerprint}</span>
                  </li>
                )}
              </For>
            </ul>
          </div>
        </Show>

        <Show when={submitting() || props.pendingPairing}>
          <div class="remote-verify-box" role="status">
            <span class="muted">
              {props.pendingPairing?.verifyCode
                ? i18nT('desktop.nav.confirmThis6DigitCode')
                : i18nT('desktop.nav.sendingPairingRequest')}
            </span>
            <Show when={props.pendingPairing?.verifyCode}>
              <code class="remote-verify-code">{props.pendingPairing?.verifyCode}</code>
            </Show>
          </div>
        </Show>

        <ErrorNotice error={error()} />

        <div class="remote-connect-actions">
          <Action onClick={() => void handleClose()}>{t('cancel')}</Action>
          <button type="submit" class="action primary" disabled={submitting() || !pairUri().trim()}>
            {submitting() ? i18nT('desktop.nav.waitingForApproval') : i18nT('desktop.nav.connect')}
          </button>
        </div>
      </form>
    </Modal>
  );
}
