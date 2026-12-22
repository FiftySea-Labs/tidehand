import { createEffect, createMemo, createSignal, Show } from 'solid-js';
import {
  parseRelayConnectionInput,
  resolveHostServiceIndicator,
  type ConnectionIndicatorStatus,
} from '@tidehand/remote-protocol';
import { createHostAction, createHostQuery } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Action } from '../../ui/components';
import { ConnectionDot, connectionStatusLabel } from '../../ui/ConnectionDot';
import { ErrorNotice, Loading } from '../../ui/live';
import { ConnectRemoteHostModal } from '../remote/ConnectRemoteHostModal';
import { createPreviewRemoteClientsState, type RemoteClientsPublicState } from '../remote/remote-clients-types';
import {
  PrincipalAclDrawer,
  type AclBotOption,
  type AclFlowOption,
  type AclGroupChatOption,
  type AclProjectOption,
  type PrincipalAclPolicyView,
} from './PrincipalAclDrawer';
import {
  createPreviewAuditRows,
  createPreviewState,
  PREVIEW_BOTS,
  PREVIEW_FLOWS,
} from './remote-settings/preview-fixtures';
import { RemoteAuditSection } from './remote-settings/RemoteAuditSection';
import { OutboundMcpSection } from './remote-settings/OutboundMcpSection';
import { RemoteClientHostsSection } from './remote-settings/RemoteClientHostsSection';
import { RemoteHostTransportSection } from './remote-settings/RemoteHostTransportSection';
import { RemotePairedDevicesSection } from './remote-settings/RemotePairedDevicesSection';
import { RemotePendingPairingsSection } from './remote-settings/RemotePendingPairingsSection';
import { RemoteQrPairingModal } from './remote-settings/RemoteQrPairingModal';
import {
  chipClassForConnection,
  type ActiveQrModal,
  type FeedbackMessage,
  type PairingRoleDraft,
  type PendingPinConfirmation,
  type RelayMode,
  type RemoteAuditRow,
  type RemoteDesktopState,
  type RemoteDeviceView,
} from './remote-settings/types';
import { createRemoteSettingsActions } from './remote-settings/useRemoteSettingsActions';

export function RemoteSettings(props: { desktop?: boolean }) {
  const { t } = usePreferences();
  const locale = () => t('desktop.operations.enUs');
  const query = props.desktop ? createHostQuery<RemoteDesktopState>('remote.getState', () => ({}), true) : undefined;
  const auditQuery = props.desktop
    ? createHostQuery<RemoteAuditRow[]>('remote.listAuditLogs', () => ({ limit: 20 }), true)
    : undefined;
  const localAclTargetsQuery = props.desktop
    ? createHostQuery<{
        bots: AclBotOption[];
        groupChats: AclGroupChatOption[];
        flows: AclFlowOption[];
        projects?: AclProjectOption[];
      }>('remote.listLocalAclTargets', () => ({}), true)
    : undefined;
  const remoteClientsQuery = props.desktop
    ? createHostQuery<RemoteClientsPublicState>('remoteClients.getState', () => ({}), true)
    : undefined;
  const [previewState, setPreviewState] = createSignal<RemoteDesktopState>(createPreviewState());
  const [previewClientState, setPreviewClientState] = createSignal<RemoteClientsPublicState>(
    createPreviewRemoteClientsState('multi'),
  );
  const [connectHostOpen, setConnectHostOpen] = createSignal(false);
  const [aclDrawerDeviceId, setAclDrawerDeviceId] = createSignal<string | undefined>();
  const [pairingDrafts, setPairingDrafts] = createSignal<Record<string, PairingRoleDraft>>({});
  const action = createHostAction();

  const state = () => (props.desktop ? query?.data() : previewState());
  const clientState = () => (props.desktop ? remoteClientsQuery?.data() : previewClientState());
  const auditRows = () => (props.desktop ? (auditQuery?.data() ?? []) : createPreviewAuditRows());
  const availableBots = () => (props.desktop ? (localAclTargetsQuery?.data()?.bots ?? []) : PREVIEW_BOTS);
  const availableGroupChats = () => (props.desktop ? (localAclTargetsQuery?.data()?.groupChats ?? []) : []);
  const availableFlows = () => (props.desktop ? (localAclTargetsQuery?.data()?.flows ?? []) : PREVIEW_FLOWS);
  const availableProjects = () => (props.desktop ? (localAclTargetsQuery?.data()?.projects ?? []) : []);
  const principalsById = createMemo(() => {
    const map = new Map<string, PrincipalAclPolicyView>();
    for (const p of state()?.principals ?? []) map.set(p.id, p);
    return map;
  });
  const familyPrincipals = createMemo(() => (state()?.principals ?? []).filter((p) => p.id !== 'owner'));

  function getPairingDraft(requestId: string): PairingRoleDraft {
    return (
      pairingDrafts()[requestId] ?? {
        role: 'owner',
        targetPrincipalId: '__new__',
        newMemberName: '',
        grantedBotIds: [],
      }
    );
  }

  function updatePairingDraft(requestId: string, patch: Partial<PairingRoleDraft>) {
    setPairingDrafts((prev) => ({
      ...prev,
      [requestId]: { ...getPairingDraft(requestId), ...patch },
    }));
  }

  function togglePairingBot(requestId: string, botId: string) {
    const current = getPairingDraft(requestId);
    const exists = current.grantedBotIds.includes(botId);
    updatePairingDraft(requestId, {
      grantedBotIds: exists ? current.grantedBotIds.filter((id) => id !== botId) : [...current.grantedBotIds, botId],
    });
  }

  function describeDevicePrincipal(device: RemoteDeviceView): string {
    const policy = principalsById().get(device.principalId);
    if (!policy || policy.id === 'owner') return t('desktop.settingsRemote.owner');
    const roleLabel =
      policy.preset === 'viewer'
        ? t('common.state.readOnly')
        : policy.preset === 'collaborator'
          ? t('desktop.settingsRemote.presetCollaborator')
          : policy.preset === 'custom'
            ? t('desktop.settingsGeneral.custom')
            : t('desktop.nav.family');
    const botCount = Object.values(policy.bots.grants).filter((m) => m !== 'none').length;
    return t('desktop.settingsRemote.bot', { displayName: policy.displayName, roleLabel, botCount });
  }

  const [hostNameDraft, setHostNameDraft] = createSignal('');
  const [hostNameDirty, setHostNameDirty] = createSignal(false);
  const [relayModeDraft, setRelayModeDraft] = createSignal<RelayMode | undefined>();
  const [customRelayDraft, setCustomRelayDraft] = createSignal('');
  const [customRelayPinDraft, setCustomRelayPinDraft] = createSignal<string | undefined>();
  const [customRelaySecretDraft, setCustomRelaySecretDraft] = createSignal('');
  const [showCustomRelaySecret, setShowCustomRelaySecret] = createSignal(false);
  const [pendingPinConfirmation, setPendingPinConfirmation] = createSignal<PendingPinConfirmation | undefined>();
  const [customDirectDraft, setCustomDirectDraft] = createSignal('');
  const [customDirectDirty, setCustomDirectDirty] = createSignal(false);
  const [directFeedback, setDirectFeedback] = createSignal<FeedbackMessage | undefined>();
  const [probeFeedback, setProbeFeedback] = createSignal<FeedbackMessage | undefined>();
  const [envProbeFeedback, setEnvProbeFeedback] = createSignal<FeedbackMessage | undefined>();
  const [testPushFeedback, setTestPushFeedback] = createSignal<FeedbackMessage | undefined>();
  const [qrModal, setQrModal] = createSignal<ActiveQrModal | undefined>();
  const [copiedLink, setCopiedLink] = createSignal(false);
  const [copiedShortCode, setCopiedShortCode] = createSignal(false);
  const [nowTick, setNowTick] = createSignal(Date.now());
  const [renamingId, setRenamingId] = createSignal<string | undefined>();
  const [renameDraft, setRenameDraft] = createSignal('');
  const [confirmRevokeId, setConfirmRevokeId] = createSignal<string | undefined>();

  createEffect(
    () => state()?.identity.hostName,
    (name) => {
      if (name && !hostNameDirty()) setHostNameDraft(name);
    },
  );

  createEffect(
    () => state()?.settings.customRelayUrl,
    (url) => {
      if (url && !customRelayDraft()) setCustomRelayDraft(url);
    },
  );

  createEffect(
    () => (state()?.settings.customDirectEndpoints ?? []).join(', '),
    (joined) => {
      if (!customDirectDirty()) setCustomDirectDraft(joined);
    },
  );

  createEffect(
    () => Boolean(qrModal()),
    (open) => {
      if (!open) return;
      setNowTick(Date.now());
      const timer = setInterval(() => setNowTick(Date.now()), 1000);
      return () => clearInterval(timer);
    },
  );

  const activeRouteByDevice = createMemo(() => {
    const map = new Map<string, 'lan' | 'overlay' | 'relay'>();
    for (const conn of state()?.activeConnections ?? []) {
      map.set(conn.deviceId, conn.route);
    }
    return map;
  });

  const statusBadge = createMemo(() => {
    const current = state();
    if (!current?.settings.enabled) {
      return {
        status: 'disconnected' as ConnectionIndicatorStatus,
        chip: '',
        label: t('desktop.nav.connectionDisconnected'),
      };
    }
    const indicator = resolveHostServiceIndicator({
      enabled: current.settings.enabled,
      lanListening: current.lan.listening,
      relayStatus: current.relay.status,
    });
    const label =
      current.relay.status === 'error' && !current.lan.listening
        ? t('desktop.settingsRemote.relayError')
        : connectionStatusLabel(indicator.status);
    return {
      status: indicator.status,
      chip: chipClassForConnection(indicator.status),
      label,
    };
  });

  const modalPendingPairing = createMemo(() => {
    const modal = qrModal();
    if (!modal) return undefined;
    const list = state()?.pendingPairings ?? [];
    // Prefer a freshly arrived pairing request created after the QR modal opened.
    return list.find((p) => !modal.initialPendingIds.includes(p.requestId) || p.createdAt >= modal.openedAt - 5_000);
  });

  const actions = createRemoteSettingsActions({
    desktop: () => props.desktop,
    t,
    state,
    action,
    setPreviewState,
    hostNameDraft,
    setHostNameDirty,
    setRelayModeDraft,
    customRelayDraft,
    setCustomRelayDraft,
    customRelayPinDraft,
    setCustomRelayPinDraft,
    customRelaySecretDraft,
    setCustomRelaySecretDraft,
    setShowCustomRelaySecret,
    setPendingPinConfirmation,
    customDirectDraft,
    setCustomDirectDirty,
    setDirectFeedback,
    setProbeFeedback,
    setEnvProbeFeedback,
    setTestPushFeedback,
    qrModal,
    setQrModal,
    setCopiedLink,
    setCopiedShortCode,
    modalPendingPairing,
    getPairingDraft,
    renameDraft,
    setRenamingId,
    setConfirmRevokeId,
  });

  const remainingQrMs = () => {
    const modal = qrModal();
    return modal ? Math.max(0, modal.expiresAt - nowTick()) : 0;
  };

  return (
    <div class="remote-settings">
      {/* Section 1: Header & Master Kill Switch */}
      <div class="model-settings-header">
        <div class="model-settings-top">
          <div class="remote-heading">
            <h2>{t('desktop.base.remote')}</h2>
            <span class={`status-chip ${statusBadge().chip}`}>
              <ConnectionDot status={statusBadge().status} />
              {statusBadge().label}
            </span>
          </div>
          <div class="live-actions model-settings-actions">
            <Action
              primary
              icon="plus"
              disabled={!state()?.settings.enabled || action.pending()}
              onClick={() => void actions.openQrPairing()}
            >
              {t('desktop.settingsRemote.connectNewPhone')}
            </Action>
          </div>
        </div>
      </div>

      <Show when={props.desktop}>
        <Loading active={query?.loading() ?? false} />
        <ErrorNotice error={query?.error() ?? action.error()} onRetry={query?.refresh} />
      </Show>

      <Show when={state()}>
        {(current) => (
          <>
            <RemoteHostTransportSection
              current={current()}
              pending={action.pending()}
              hostNameDraft={hostNameDraft()}
              hostNameDirty={hostNameDirty()}
              onHostNameInput={(value) => {
                setHostNameDraft(value);
                setHostNameDirty(true);
              }}
              onSaveHostName={() => void actions.saveHostName()}
              onToggleEnabled={(checked) => void actions.toggleEnabled(checked)}
              onToggleKeepAwake={(checked) => void actions.toggleKeepAwake(checked)}
              onToggleAllowPrivilegeElevation={(checked) => void actions.toggleAllowPrivilegeElevation(checked)}
              relayModeDraft={relayModeDraft()}
              customRelayDraft={customRelayDraft()}
              customRelaySecretDraft={customRelaySecretDraft()}
              showCustomRelaySecret={showCustomRelaySecret()}
              pendingPinConfirmation={pendingPinConfirmation()}
              probeFeedback={probeFeedback()}
              onRelayModeSelect={(mode) => {
                setRelayModeDraft(mode);
                setPendingPinConfirmation(undefined);
                if (mode === 'custom' && !customRelayDraft().trim()) {
                  setCustomRelayDraft(current().settings.customRelayUrl ?? 'https://relay.example.com');
                  if (!props.desktop) void actions.changeRelayMode('custom', 'https://relay.example.com');
                } else {
                  void actions.changeRelayMode(mode);
                }
              }}
              onCustomRelayInput={(value) => {
                setPendingPinConfirmation(undefined);
                setProbeFeedback(undefined);
                // Immediately strip `#pin=` / `#key=` fragments when pasting a `th-relay://` setup URI
                // so plaintext access secrets never linger in the visible text input.
                if (value.includes('#') || /^th-relay:\/\//i.test(value.trim())) {
                  try {
                    const parsed = parseRelayConnectionInput(value);
                    setCustomRelayDraft(parsed.baseUrl);
                    setCustomRelayPinDraft(parsed.spkiPin);
                    if (parsed.registerSecret) {
                      setCustomRelaySecretDraft(parsed.registerSecret);
                      setShowCustomRelaySecret(true);
                    }
                    return;
                  } catch {
                    // User may still be typing; keep raw draft until complete.
                  }
                }
                setCustomRelayDraft(value);
                setCustomRelayPinDraft(undefined);
              }}
              onCustomRelaySecretInput={(value) => setCustomRelaySecretDraft(value)}
              onRevealCustomRelaySecret={() => setShowCustomRelaySecret(true)}
              onClearCustomRelaySecret={() =>
                void actions.changeRelayMode('custom', customRelayDraft(), { clearRegisterSecret: true })
              }
              onTrustDiscoveredPin={(pending) => void actions.trustAndSaveDiscoveredPin(pending)}
              onProbeCustomRelay={() => void actions.probeCustomRelay()}
              onSaveCustomRelay={() => void actions.changeRelayMode('custom', customRelayDraft())}
              onStopRelayMigrationBridge={() => void actions.stopRelayMigrationBridge()}
              onChangeRelayProxyMode={(mode) => void actions.changeRelayProxyMode(mode)}
              onToggleCustomBlindPush={(checked) => void actions.toggleCustomBlindPush(checked)}
              envProbeFeedback={envProbeFeedback()}
              onChangeRelayEnv={(nextEnv) => void actions.changeRelayEnv(nextEnv)}
              onProbeOfficialEnv={(env) => void actions.probeActiveOfficialEnv(env)}
              testPushFeedback={testPushFeedback()}
              onChangePushNotificationLevel={(next) => void actions.changePushNotificationLevel(next)}
              onSendTestMobilePush={() => void actions.sendTestMobilePush()}
              onToggleOverlayDirect={(checked) => void actions.toggleOverlayDirect(checked)}
              onTogglePublicIpv6Direct={(checked) => void actions.togglePublicIpv6Direct(checked)}
              customDirectDraft={customDirectDraft()}
              customDirectDirty={customDirectDirty()}
              directFeedback={directFeedback()}
              onCustomDirectInput={(value) => {
                setCustomDirectDraft(value);
                setCustomDirectDirty(true);
                setDirectFeedback(undefined);
              }}
              onSaveCustomDirectEndpoints={() => void actions.saveCustomDirectEndpoints()}
              onToggleLocalRelay={(checked) => void actions.toggleLocalRelay(checked)}
            />

            <RemotePendingPairingsSection
              pendingPairings={current().pendingPairings}
              availableBots={availableBots()}
              familyPrincipals={familyPrincipals()}
              pending={action.pending()}
              getPairingDraft={getPairingDraft}
              updatePairingDraft={updatePairingDraft}
              togglePairingBot={togglePairingBot}
              onDecidePairing={(reqId, approve) => void actions.decidePairing(reqId, approve)}
            />

            <RemotePairedDevicesSection
              devices={current().devices}
              activeConnectionCount={current().activeConnections.length}
              activeRouteByDevice={activeRouteByDevice()}
              locale={locale()}
              pending={action.pending()}
              renamingId={renamingId()}
              renameDraft={renameDraft()}
              confirmRevokeId={confirmRevokeId()}
              describeDevicePrincipal={describeDevicePrincipal}
              onDisconnectAll={() => void actions.disconnectAll()}
              onStartRename={(device) => {
                setRenamingId(device.id);
                setRenameDraft(device.name);
              }}
              onRenameInput={(value) => setRenameDraft(value)}
              onCommitRename={(device) => void actions.commitRename(device)}
              onCancelRename={() => setRenamingId(undefined)}
              onOpenAclDrawer={(deviceId) => setAclDrawerDeviceId(deviceId)}
              onToggleDeviceEnabled={(device) => void actions.toggleDeviceEnabled(device)}
              onRequestRevoke={(deviceId) => setConfirmRevokeId(deviceId)}
              onCancelRevoke={() => setConfirmRevokeId(undefined)}
              onConfirmRevoke={(device) => void actions.revokeDevice(device)}
            />

            <RemoteClientHostsSection
              desktop={props.desktop}
              clientState={clientState()}
              pending={action.pending()}
              executeAction={(fn, onSuccess) => void action.execute(fn, onSuccess)}
              updatePreviewClientState={(updater) => setPreviewClientState(updater)}
              onOpenConnectModal={() => setConnectHostOpen(true)}
            />

            <OutboundMcpSection
              desktop={props.desktop}
              bots={availableBots()}
              projects={availableProjects()}
              flows={availableFlows()}
            />

            <RemoteAuditSection rows={auditRows()} locale={locale()} />
          </>
        )}
      </Show>

      {/* Host ACL Permissions Modal (M18) */}
      <Show when={aclDrawerDeviceId() ? state()?.devices.find((d) => d.id === aclDrawerDeviceId()) : undefined}>
        {(device) => (
          <PrincipalAclDrawer
            deviceId={device().id}
            deviceName={device().name}
            currentPrincipalId={device().principalId}
            principals={state()?.principals ?? []}
            bots={availableBots()}
            groupChats={availableGroupChats()}
            flows={availableFlows()}
            projects={availableProjects()}
            pending={action.pending()}
            onClose={() => setAclDrawerDeviceId(undefined)}
            onSave={(params) => actions.saveDeviceAcl(device(), params)}
          />
        )}
      </Show>

      {/* Connect Remote Computer Modal (M19) */}
      <Show when={connectHostOpen()}>
        <ConnectRemoteHostModal
          desktop={Boolean(props.desktop)}
          discoveredLanHosts={clientState()?.discoveredLanHosts ?? []}
          pendingPairing={clientState()?.pendingPairing}
          onPaired={() => {
            if (!props.desktop) {
              setPreviewClientState(createPreviewRemoteClientsState('multi'));
            }
          }}
          onClose={() => setConnectHostOpen(false)}
        />
      </Show>

      {/* QR Code Pairing Modal — seamlessly transitions to inline confirmation once scanned (M1) */}
      <Show when={qrModal()}>
        {(modal) => (
          <RemoteQrPairingModal
            modal={modal()}
            pendingPairing={modalPendingPairing()}
            remainingQrMs={remainingQrMs()}
            copiedLink={copiedLink()}
            copiedShortCode={copiedShortCode()}
            pending={action.pending()}
            availableBots={availableBots()}
            familyPrincipals={familyPrincipals()}
            getPairingDraft={getPairingDraft}
            updatePairingDraft={updatePairingDraft}
            togglePairingBot={togglePairingBot}
            onRefreshQr={actions.openQrPairing}
            onCopyLink={actions.copyPairingLink}
            onCopyShortCode={actions.copyPairingShortCode}
            onDecidePairing={actions.decidePairing}
            onClose={actions.closeQrPairing}
          />
        )}
      </Show>
    </div>
  );
}
