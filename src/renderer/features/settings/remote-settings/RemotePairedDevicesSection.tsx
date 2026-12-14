import { For, Show } from 'solid-js';
import { resolveRouteConnectionIndicator } from '@tidehand/remote-protocol';
import { usePreferences } from '../../../i18n/preferences';
import { Action, Empty } from '../../../ui/components';
import { ConnectionDot, connectionStatusLabel } from '../../../ui/ConnectionDot';
import { timestamp } from '../../../ui/live';
import { chipClassForConnection, type RemoteDeviceView } from './types';

export function RemotePairedDevicesSection(props: {
  devices: readonly RemoteDeviceView[];
  activeConnectionCount: number;
  activeRouteByDevice: ReadonlyMap<string, 'lan' | 'overlay' | 'relay'>;
  locale: string;
  pending: boolean;
  renamingId?: string;
  renameDraft: string;
  confirmRevokeId?: string;
  describeDevicePrincipal: (device: RemoteDeviceView) => string;
  onDisconnectAll: () => void;
  onStartRename: (device: RemoteDeviceView) => void;
  onRenameInput: (value: string) => void;
  onCommitRename: (device: RemoteDeviceView) => void;
  onCancelRename: () => void;
  onOpenAclDrawer: (deviceId: string) => void;
  onToggleDeviceEnabled: (device: RemoteDeviceView) => void;
  onRequestRevoke: (deviceId: string) => void;
  onCancelRevoke: () => void;
  onConfirmRevoke: (device: RemoteDeviceView) => void;
}) {
  const { t } = usePreferences();

  return (
    <section class="remote-section" data-setting-target="remote.pairing">
      <div class="remote-section-head">
        <h3>{t('desktop.settingsRemote.pairedDevices')}</h3>
        <Show when={props.activeConnectionCount > 0}>
          <Action disabled={props.pending} onClick={() => props.onDisconnectAll()}>
            {t('desktop.settingsRemote.disconnectAll')}
          </Action>
        </Show>
      </div>

      <Show
        when={props.devices.length > 0}
        fallback={<Empty icon="devices" compact label={t('desktop.settingsRemote.noPhonesOrComputersPaired')} />}
      >
        <ul class="live-rows">
          <For each={props.devices}>
            {(device) => {
              const route = () => props.activeRouteByDevice.get(device.id);
              const isRenaming = () => props.renamingId === device.id;
              const isConfirmingRevoke = () => props.confirmRevokeId === device.id;
              const deviceIndicator = () => resolveRouteConnectionIndicator(Boolean(route()), route());

              return (
                <li class="live-row remote-device-row">
                  <div class="remote-device-main">
                    <div class="remote-device-title">
                      <ConnectionDot status={deviceIndicator().status} />
                      <Show
                        when={!isRenaming()}
                        fallback={
                          <div class="setting-inline-control">
                            <input
                              type="text"
                              class="setting-input"
                              value={props.renameDraft}
                              maxlength={80}
                              onInput={(e) => props.onRenameInput(e.currentTarget.value)}
                            />
                            <Action primary onClick={() => props.onCommitRename(device)}>
                              {t('desktop.base.save')}
                            </Action>
                            <Action onClick={() => props.onCancelRename()}>{t('desktop.base.cancel')}</Action>
                          </div>
                        }
                      >
                        <strong class="remote-device-name">{device.name}</strong>
                      </Show>
                      <Show when={route()}>
                        {(_r) => (
                          <span class={`status-chip ${chipClassForConnection(deviceIndicator().status)}`}>
                            {connectionStatusLabel(deviceIndicator().status)}
                          </span>
                        )}
                      </Show>
                      <span class="status-chip">{props.describeDevicePrincipal(device)}</span>
                      <Show when={!route() && device.status === 'disabled'}>
                        <span class="status-chip warn">{t('common.state.paused')}</span>
                      </Show>
                    </div>
                    <p class="muted remote-device-meta">
                      {device.clientKind === 'desktop' ||
                      device.platform === 'macos' ||
                      device.platform === 'windows' ||
                      device.platform === 'linux'
                        ? `${t('desktop.settingsRemote.desktop')} · ${device.platform.toUpperCase()}`
                        : device.platform.toUpperCase()}
                      {' · '}
                      {t('desktop.settingsRemote.lastActive')}{' '}
                      {timestamp(device.lastSeenAt ?? device.pairedAt, props.locale)}
                      <Show when={device.relaySyncStatus && device.relaySyncStatus !== 'synced'}>
                        {' · '}
                        {device.relaySyncStatus === 'needs_client_update'
                          ? t('desktop.settingsRemote.deviceRelaySyncNeedsUpdate')
                          : device.relaySyncStatus === 'legacy_repair_needed'
                            ? t('desktop.settingsRemote.deviceRelaySyncLegacy')
                            : t('desktop.settingsRemote.deviceRelaySyncPending')}
                      </Show>
                    </p>
                  </div>

                  <Show
                    when={!isConfirmingRevoke()}
                    fallback={
                      <div class="live-actions">
                        <span class="muted">{t('desktop.settingsRemote.removeDeviceAndWipeCache')}</span>
                        <Action onClick={() => props.onCancelRevoke()}>{t('desktop.base.cancel')}</Action>
                        <Action primary onClick={() => props.onConfirmRevoke(device)}>
                          {t('desktop.settingsRemote.remove')}
                        </Action>
                      </div>
                    }
                  >
                    <div class="live-actions row-secondary">
                      <Action onClick={() => props.onOpenAclDrawer(device.id)}>
                        {t('desktop.settingsRemote.permissions2')}
                      </Action>
                      <Action onClick={() => props.onStartRename(device)}>{t('common.action.rename')}</Action>
                      <Action disabled={props.pending} onClick={() => props.onToggleDeviceEnabled(device)}>
                        {device.status === 'active' ? t('common.action.pause') : t('desktop.operations.resume')}
                      </Action>
                      <Action disabled={props.pending} onClick={() => props.onRequestRevoke(device.id)}>
                        <span class="danger-link">{t('common.action.remove')}</span>
                      </Action>
                    </div>
                  </Show>
                </li>
              );
            }}
          </For>
        </ul>
      </Show>
    </section>
  );
}
