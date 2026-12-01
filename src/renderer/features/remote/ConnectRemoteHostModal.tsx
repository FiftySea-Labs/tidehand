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
  const { t, tr } = usePreferences();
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
      title={tr('Connect remote computer', '连接远程电脑')}
      class="remote-connect-modal"
      onClose={() => void handleClose()}
    >
      <form class="remote-connect-form" onSubmit={(e) => void handleSubmit(e)}>
        <div class="remote-connect-field">
          <label for="remote-pair-uri">{tr('Pairing link', '配对链接')}</label>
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
            {tr(
              'On the host computer, open Settings → Remote & Mobile → Pair device and copy the pairing link.',
              '在目标电脑打开「设置 → 远程连接 → 配对设备」，点击「复制配对链接」后粘贴到此处。',
            )}
          </p>
        </div>

        <div class="remote-connect-field">
          <label for="remote-host-alias">{tr('Display name (optional)', '备注名称（可选）')}</label>
          <input
            id="remote-host-alias"
            type="text"
            class="setting-input"
            maxlength={80}
            disabled={submitting()}
            placeholder={tr('e.g. Study Mac mini', '例如：书房 Mac mini')}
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
            {tr(
              'Open this computer automatically when TideHand launches',
              '启动搭把手时自动默认进入这台电脑',
            )}
          </span>
        </label>

        <Show when={unpairedNearby().length > 0}>
          <div class="remote-nearby-list">
            <div class="remote-nearby-head">
              <Icon name="monitor" />
              <span>{tr('Nearby on this network', '同一局域网发现的搭把手电脑')}</span>
            </div>
            <ul class="remote-nearby-rows">
              <For each={unpairedNearby()}>{(item) => (
                <li class="remote-nearby-row">
                  <span class="status-dot active" />
                  <span class="remote-nearby-hint">{item.lanHint}</span>
                  <span class="muted">#{item.fingerprint}</span>
                </li>
              )}</For>
            </ul>
          </div>
        </Show>

        <Show when={submitting() || props.pendingPairing}>
          <div class="remote-verify-box" role="status">
            <span class="muted">
              {props.pendingPairing?.verifyCode
                ? tr('Confirm this 6-digit code on the host computer:', '请在目标电脑上核对 6 位确认码并点击允许：')
                : tr('Sending pairing request…', '正在发送配对请求…')}
            </span>
            <Show when={props.pendingPairing?.verifyCode}>
              <code class="remote-verify-code">{props.pendingPairing?.verifyCode}</code>
            </Show>
          </div>
        </Show>

        <ErrorNotice error={error()} />

        <div class="remote-connect-actions">
          <Action onClick={() => void handleClose()}>
            {t('cancel')}
          </Action>
          <button type="submit" class="action primary" disabled={submitting() || !pairUri().trim()}>
            {submitting() ? tr('Waiting for approval…', '等待对方确认…') : tr('Connect', '连接')}
          </button>
        </div>
      </form>
    </Modal>
  );
}
