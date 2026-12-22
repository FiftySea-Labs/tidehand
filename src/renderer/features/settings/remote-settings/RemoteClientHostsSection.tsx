import { resolveClientConnectionIndicator } from '@tidehand/remote-protocol';
import { createSignal, For, Show } from 'solid-js';
import { invoke, refreshHostViews } from '../../../app/host';
import { setQueryCacheHostScope } from '../../../app/query-cache';
import { usePreferences } from '../../../i18n/preferences';
import { Action, Empty } from '../../../ui/components';
import { ConnectionDot, connectionStatusLabel } from '../../../ui/ConnectionDot';
import { SelectMenu } from '../../../ui/SelectMenu';
import type {
  RemoteClientsPublicState,
  RemoteHostPublicEntry,
  RemoteStartupTarget,
} from '../../remote/remote-clients-types';
import { chipClassForConnection } from './types';

export function RemoteClientHostsSection(props: {
  desktop?: boolean;
  clientState: RemoteClientsPublicState | undefined;
  pending: boolean;
  executeAction: <T>(fn: () => Promise<T>, onSuccess?: (value: T) => void) => void;
  updatePreviewClientState: (updater: (prev: RemoteClientsPublicState) => RemoteClientsPublicState) => void;
  onOpenConnectModal: () => void;
}) {
  const { t } = usePreferences();
  const [renamingRemoteHostId, setRenamingRemoteHostId] = createSignal<string>();
  const [renameRemoteHostDraft, setRenameRemoteHostDraft] = createSignal('');
  const [confirmRemoveRemoteHostId, setConfirmRemoveRemoteHostId] = createSignal<string>();

  return (
    <section class="remote-section" data-testid="remote-client-hosts-section">
      <div class="remote-section-head">
        <h3>{t('desktop.settingsRemote.connectedRemoteComputers')}</h3>
        <Action icon="plus" onClick={props.onOpenConnectModal}>
          {t('desktop.settingsRemote.connectComputer')}
        </Action>
      </div>

      <Show
        when={(props.clientState?.hosts.length ?? 0) > 0}
        fallback={<Empty icon="monitor" compact label={t('desktop.settingsRemote.notConnectedToAnyRemote')} />}
      >
        <div class="settings-rows remote-client-startup-row">
          <div class="setting-row">
            <span>{t('desktop.settingsRemote.defaultWorkspaceOnLaunch')}</span>
            <SelectMenu
              variant="compact"
              align="end"
              class="setting-select"
              ariaLabel={t('desktop.settingsRemote.defaultWorkspaceOnLaunch')}
              value={
                props.clientState?.startupTarget.mode === 'host'
                  ? `host:${(props.clientState?.startupTarget as { mode: 'host'; hostId: string } | undefined)?.hostId ?? ''}`
                  : (props.clientState?.startupTarget.mode ?? 'local')
              }
              options={[
                { value: 'local', label: t('desktop.settingsRemote.thisMacLocal') },
                { value: 'last_used', label: t('desktop.settingsRemote.rememberLastUsed') },
                ...(props.clientState?.hosts ?? []).map((h) => ({ value: `host:${h.hostId}`, label: h.alias })),
              ]}
              onChange={(val) => {
                const next: RemoteStartupTarget =
                  val === 'local'
                    ? { mode: 'local' }
                    : val === 'last_used'
                      ? { mode: 'last_used' }
                      : { mode: 'host', hostId: val.replace(/^host:/, '') };
                if (!props.desktop) {
                  props.updatePreviewClientState((prev) => ({ ...prev, startupTarget: next }));
                  return;
                }
                props.executeAction(() => invoke('remoteClients.setStartupTarget', next));
              }}
            />
          </div>
        </div>

        <ul class="live-rows">
          <For each={props.clientState?.hosts ?? []}>
            {(remoteHost: RemoteHostPublicEntry) => {
              const isActive = () => props.clientState?.activeHostId === remoteHost.hostId;
              const isRenaming = () => renamingRemoteHostId() === remoteHost.hostId;
              const isConfirmingRemove = () => confirmRemoveRemoteHostId() === remoteHost.hostId;
              const isOnline = () => remoteHost.connectionState.kind === 'online';
              const hostIndicator = () => resolveClientConnectionIndicator(remoteHost.connectionState);
              const roleLabel = () => {
                const acl = remoteHost.effectiveAcl;
                if (!acl || acl.isOwner || acl.preset === 'owner') return t('desktop.nav.owner');
                if (acl.preset === 'collaborator') return t('desktop.settingsRemote.presetCollaborator');
                if (acl.preset === 'viewer') return t('common.state.readOnly');
                if (acl.preset === 'custom') return t('desktop.settingsGeneral.custom');
                return t('desktop.nav.family');
              };

              return (
                <li class="live-row remote-device-row">
                  <div class="remote-device-main">
                    <div class="remote-device-title">
                      <ConnectionDot status={hostIndicator().status} />
                      <Show
                        when={!isRenaming()}
                        fallback={
                          <div class="setting-inline-control">
                            <input
                              type="text"
                              class="setting-input"
                              value={renameRemoteHostDraft()}
                              maxlength={80}
                              onInput={(e) => setRenameRemoteHostDraft(e.currentTarget.value)}
                            />
                            <Action
                              primary
                              onClick={() => {
                                const nextAlias = renameRemoteHostDraft().trim();
                                if (!nextAlias) return;
                                if (!props.desktop) {
                                  props.updatePreviewClientState((prev) => ({
                                    ...prev,
                                    hosts: prev.hosts.map((h) =>
                                      h.hostId === remoteHost.hostId ? { ...h, alias: nextAlias } : h,
                                    ),
                                  }));
                                  setRenamingRemoteHostId(undefined);
                                  return;
                                }
                                props.executeAction(
                                  () =>
                                    invoke('remoteClients.renameHost', {
                                      hostId: remoteHost.hostId,
                                      alias: nextAlias,
                                    }),
                                  () => setRenamingRemoteHostId(undefined),
                                );
                              }}
                            >
                              {t('desktop.base.save')}
                            </Action>
                            <Action onClick={() => setRenamingRemoteHostId(undefined)}>
                              {t('desktop.base.cancel')}
                            </Action>
                          </div>
                        }
                      >
                        <strong class="remote-device-name">{remoteHost.alias}</strong>
                      </Show>
                      <span class={`status-chip ${chipClassForConnection(hostIndicator().status)}`}>
                        {connectionStatusLabel(hostIndicator().status)}
                      </span>
                      <span class="status-chip">{roleLabel()}</span>
                      <Show when={isActive()}>
                        <span class="status-chip">{t('desktop.settingsRemote.active')}</span>
                      </Show>
                    </div>
                    <p class="muted remote-device-meta">
                      #{remoteHost.fingerprint}
                      {' · '}
                      {isOnline()
                        ? remoteHost.route === 'lan'
                          ? (remoteHost.activeEndpoint ??
                            remoteHost.dynamicLanHint ??
                            remoteHost.lanHint ??
                            remoteHost.relayUrl)
                          : remoteHost.route === 'overlay'
                            ? (remoteHost.activeEndpoint ?? remoteHost.relayUrl)
                            : remoteHost.relayUrl
                        : remoteHost.relayUrl}
                    </p>
                  </div>

                  <Show
                    when={!isConfirmingRemove()}
                    fallback={
                      <div class="live-actions">
                        <span class="muted">{t('desktop.settingsRemote.disconnectAndEraseLocalCache')}</span>
                        <Action onClick={() => setConfirmRemoveRemoteHostId(undefined)}>
                          {t('desktop.base.cancel')}
                        </Action>
                        <Action
                          primary
                          onClick={() => {
                            if (!props.desktop) {
                              props.updatePreviewClientState((prev) => ({
                                ...prev,
                                activeHostId: prev.activeHostId === remoteHost.hostId ? 'local' : prev.activeHostId,
                                hosts: prev.hosts.filter((h) => h.hostId !== remoteHost.hostId),
                              }));
                              setConfirmRemoveRemoteHostId(undefined);
                              return;
                            }
                            props.executeAction(
                              () => invoke('remoteClients.removeHost', { hostId: remoteHost.hostId }),
                              () => setConfirmRemoveRemoteHostId(undefined),
                            );
                          }}
                        >
                          {t('desktop.settingsRemote.remove')}
                        </Action>
                      </div>
                    }
                  >
                    <div class="live-actions row-secondary">
                      <Action
                        disabled={!isActive() && props.pending}
                        onClick={() => {
                          const nextId = isActive() ? 'local' : remoteHost.hostId;
                          if (!props.desktop) {
                            props.updatePreviewClientState((prev) => ({ ...prev, activeHostId: nextId }));
                            return;
                          }
                          if (nextId === 'local') {
                            // Escaping back to local bypasses shared pending locks so it is always immediately responsive.
                            void invoke('remoteClients.selectHost', { hostId: 'local' })
                              .then(() => {
                                setQueryCacheHostScope('local');
                                refreshHostViews();
                              })
                              .catch(() => {});
                            return;
                          }
                          props.executeAction(() =>
                            invoke('remoteClients.selectHost', { hostId: nextId }).then((res) => {
                              setQueryCacheHostScope(nextId);
                              return res;
                            }),
                          );
                        }}
                      >
                        {isActive() ? t('desktop.settingsRemote.switchToThisMac') : t('desktop.settingsRemote.switch')}
                      </Action>
                      <Action
                        onClick={() => {
                          setRenamingRemoteHostId(remoteHost.hostId);
                          setRenameRemoteHostDraft(remoteHost.alias);
                        }}
                      >
                        {t('common.action.rename')}
                      </Action>
                      <Action disabled={props.pending} onClick={() => setConfirmRemoveRemoteHostId(remoteHost.hostId)}>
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
