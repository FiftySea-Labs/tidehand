import QRCode from 'qrcode';
import { parseRelayConnectionInput } from '@tidehand/remote-protocol';
import type { Accessor, Setter } from 'solid-js';
import type { createHostAction } from '../../../app/host';
import { HostFailure, invoke, refreshHostViews } from '../../../app/host';
import type { usePreferences } from '../../../i18n/preferences';
import { toast } from '../../../ui/toast';
import type { PrincipalAclPolicyView, PrincipalSavePayload } from '../PrincipalAclDrawer';
import {
  applyPreviewDecidePairing,
  applyPreviewSaveDeviceAcl,
  buildPairingDecisionPayload,
  parseCustomDirectEndpoints,
} from './preview-mutations';
import {
  OFFICIAL_RELAY_URLS,
  type ActiveQrModal,
  type FeedbackMessage,
  type PairingRoleDraft,
  type PendingPinConfirmation,
  type PushDeliveryMode,
  type PushNotificationLevel,
  type RelayEnvironment,
  type RelayMode,
  type RelayProxyMode,
  type RemoteDesktopState,
  type RemoteDeviceView,
} from './types';

export type RemoteSettingsTranslateFn = ReturnType<typeof usePreferences>['t'];

export interface RemoteSettingsActionDeps {
  desktop: () => boolean | undefined;
  t: RemoteSettingsTranslateFn;
  state: Accessor<RemoteDesktopState | undefined>;
  action: ReturnType<typeof createHostAction>;
  setPreviewState: Setter<RemoteDesktopState>;
  hostNameDraft: Accessor<string>;
  setHostNameDirty: Setter<boolean>;
  setRelayModeDraft: Setter<RelayMode | undefined>;
  customRelayDraft: Accessor<string>;
  setCustomRelayDraft: Setter<string>;
  customRelayPinDraft: Accessor<string | undefined>;
  setCustomRelayPinDraft: Setter<string | undefined>;
  customRelaySecretDraft: Accessor<string>;
  setCustomRelaySecretDraft: Setter<string>;
  setShowCustomRelaySecret: Setter<boolean>;
  setPendingPinConfirmation: Setter<PendingPinConfirmation | undefined>;
  customDirectDraft: Accessor<string>;
  setCustomDirectDirty: Setter<boolean>;
  setDirectFeedback: Setter<FeedbackMessage | undefined>;
  setProbeFeedback: Setter<FeedbackMessage | undefined>;
  setEnvProbeFeedback: Setter<FeedbackMessage | undefined>;
  setTestPushFeedback: Setter<FeedbackMessage | undefined>;
  qrModal: Accessor<ActiveQrModal | undefined>;
  setQrModal: Setter<ActiveQrModal | undefined>;
  setCopiedLink: Setter<boolean>;
  setCopiedShortCode: Setter<boolean>;
  modalPendingPairing: Accessor<unknown>;
  getPairingDraft: (requestId: string) => PairingRoleDraft;
  renameDraft: Accessor<string>;
  setRenamingId: Setter<string | undefined>;
  setConfirmRevokeId: Setter<string | undefined>;
}

export function createRemoteSettingsActions(deps: RemoteSettingsActionDeps) {
  const {
    desktop,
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
  } = deps;
  let bypassSavedPinUrl: string | undefined;

  async function toggleEnabled(enabled: boolean) {
    if (!desktop()) {
      setPreviewState((prev) => ({
        ...prev,
        settings: { ...prev.settings, enabled },
        lan: { ...prev.lan, listening: enabled },
        relay: { ...prev.relay, status: enabled ? 'online' : 'stopped' },
        activeConnections: enabled ? prev.activeConnections : [],
        keepAwakeActive: enabled && prev.settings.keepAwakeWhileConnected && prev.activeConnections.length > 0,
      }));
      return;
    }
    const version = state()?.settings.version;
    await action.execute(
      () => invoke('remote.setEnabled', { enabled, ...(version !== undefined ? { expectedVersion: version } : {}) }),
      () => refreshHostViews(),
    );
  }

  async function toggleKeepAwake(enabled: boolean) {
    if (!desktop()) {
      setPreviewState((prev) => ({
        ...prev,
        settings: { ...prev.settings, keepAwakeWhileConnected: enabled },
        keepAwakeActive: enabled && prev.settings.enabled && prev.activeConnections.length > 0,
      }));
      return;
    }
    const version = state()?.settings.version;
    await action.execute(
      () => invoke('remote.setKeepAwake', { enabled, ...(version !== undefined ? { expectedVersion: version } : {}) }),
      () => refreshHostViews(),
    );
  }

  async function toggleAllowPrivilegeElevation(enabled: boolean) {
    if (!desktop()) {
      setPreviewState((prev) => ({
        ...prev,
        settings: { ...prev.settings, allowRemotePrivilegeElevation: enabled },
      }));
      return;
    }
    const version = state()?.settings.version;
    await action.execute(
      () =>
        invoke('remote.setAllowPrivilegeElevation', {
          enabled,
          ...(version !== undefined ? { expectedVersion: version } : {}),
        }),
      () => refreshHostViews(),
    );
  }

  async function changeRelayMode(
    relayMode: RelayMode,
    explicitUrl?: string,
    extra?: { spkiPin?: string; registerSecret?: string; clearRegisterSecret?: boolean },
  ) {
    setRelayModeDraft(relayMode);
    setProbeFeedback(undefined);
    setPendingPinConfirmation(undefined);
    const customUrl = (explicitUrl ?? customRelayDraft()).trim();
    const explicitPin = extra?.spkiPin ?? customRelayPinDraft();
    const secretDraft = extra?.clearRegisterSecret ? '' : (extra?.registerSecret ?? customRelaySecretDraft()).trim();
    const sendSecret = extra?.clearRegisterSecret || secretDraft.length > 0;
    if (!desktop()) {
      setPreviewState((prev) => ({
        ...prev,
        settings: {
          ...prev.settings,
          relayMode,
          ...(relayMode === 'custom' && customUrl ? { customRelayUrl: customUrl } : {}),
          ...(relayMode === 'custom' && explicitPin ? { customRelaySpkiPin: explicitPin } : {}),
        },
        relay: {
          ...prev.relay,
          mode: relayMode,
          url: relayMode === 'custom' && customUrl ? customUrl : prev.relay.url,
          ...(relayMode === 'custom' && explicitPin ? { spkiPin: explicitPin } : {}),
          ...(sendSecret ? { hasRegisterSecret: !extra?.clearRegisterSecret } : {}),
          status: relayMode === 'lan_only' ? 'stopped' : prev.settings.enabled ? 'online' : 'stopped',
        },
      }));
      if (sendSecret) setCustomRelaySecretDraft('');
      return;
    }
    if (relayMode === 'custom' && !customUrl) return;
    const version = state()?.settings.version;
    await action.execute(
      () =>
        invoke('remote.setRelayMode', {
          relayMode,
          ...(relayMode === 'custom' ? { customRelayUrl: customUrl } : {}),
          ...(relayMode === 'custom' && explicitPin ? { customRelaySpkiPin: explicitPin } : {}),
          ...(relayMode === 'custom' && sendSecret ? { customRelayRegisterSecret: secretDraft } : {}),
          ...(version !== undefined ? { expectedVersion: version } : {}),
        }),
      (nextState) => {
        if (sendSecret) setCustomRelaySecretDraft('');
        setCustomRelayPinDraft(undefined);
        bypassSavedPinUrl = undefined;
        if (relayMode === 'custom' && customUrl) {
          try {
            const normalized = parseRelayConnectionInput(customUrl);
            setCustomRelayDraft(normalized.baseUrl);
          } catch {
            // Keep current draft if already normalized.
          }
        }
        const migratedCount = Array.isArray((nextState as RemoteDesktopState | undefined)?.devices)
          ? (nextState as RemoteDesktopState).devices.filter(
              (d) => d.status === 'active' && d.relaySyncStatus === 'synced',
            ).length
          : 0;
        toast.success(
          migratedCount > 0
            ? t('desktop.settingsRemote.relaySwitchedWithMigratedToast', { count: migratedCount })
            : t('desktop.settingsRemote.relaySwitchedToast'),
        );
        refreshHostViews();
      },
    );
    setRelayModeDraft(undefined);
  }

  async function changeRelayProxyMode(relayProxyMode: RelayProxyMode) {
    if (!desktop()) {
      setPreviewState((prev) => ({
        ...prev,
        settings: { ...prev.settings, relayProxyMode },
        relay: { ...prev.relay, proxyMode: relayProxyMode },
      }));
      return;
    }
    const version = state()?.settings.version;
    await action.execute(
      () =>
        invoke('remote.setRelayProxyMode', {
          relayProxyMode,
          ...(version !== undefined ? { expectedVersion: version } : {}),
        }),
      () => refreshHostViews(),
    );
  }

  async function changePushNotificationLevel(nextLevel: PushNotificationLevel) {
    if (!desktop()) {
      setPreviewState((prev) => ({
        ...prev,
        settings: { ...prev.settings, pushNotificationLevel: nextLevel },
      }));
      return;
    }
    const version = state()?.settings.version;
    await action.execute(
      () =>
        invoke('remote.setPushNotificationLevel', {
          pushNotificationLevel: nextLevel,
          ...(version !== undefined ? { expectedVersion: version } : {}),
        }),
      () => refreshHostViews(),
    );
  }

  async function sendTestMobilePush() {
    setTestPushFeedback(undefined);
    if (!desktop()) {
      setTestPushFeedback({
        ok: true,
        text: t('desktop.settingsRemote.previewModeTestPushSimulated'),
      });
      return;
    }
    await action.execute(async () => {
      const res = await invoke<{
        attempted: number;
        sent: number;
        forwarded: number;
        results: Array<{
          deviceId: string;
          platform: string;
          ok: boolean;
          forwarded: boolean;
          outcome?: string;
          error?: string;
        }>;
      }>('remote.testPush', {});
      if (res.attempted === 0) {
        setTestPushFeedback({
          ok: false,
          text: t('desktop.settingsRemote.noMobileDeviceHasRegistered'),
        });
      } else if (res.forwarded > 0) {
        setTestPushFeedback({
          ok: true,
          text: t('desktop.settingsRemote.testPushForwardedToDevice', {
            forwarded: res.forwarded,
            attempted: res.attempted,
          }),
        });
      } else {
        const first = res.results[0];
        const reason = first?.error || first?.outcome || 'not_forwarded';
        setTestPushFeedback({
          ok: false,
          text: t('desktop.settingsRemote.pushGatewayDidNotForward', { reason }),
        });
      }
      return res;
    });
  }

  async function toggleCustomBlindPush(enabled: boolean) {
    const nextMode: PushDeliveryMode = enabled ? 'auto' : 'disabled';
    if (!desktop()) {
      setPreviewState((prev) => ({
        ...prev,
        settings: { ...prev.settings, pushDeliveryMode: nextMode },
      }));
      return;
    }
    const version = state()?.settings.version;
    await action.execute(
      () =>
        invoke('remote.setPushDeliveryMode', {
          pushDeliveryMode: nextMode,
          ...(version !== undefined ? { expectedVersion: version } : {}),
        }),
      () => refreshHostViews(),
    );
  }

  async function toggleOverlayDirect(enabled: boolean) {
    setDirectFeedback(undefined);
    if (!desktop()) {
      setPreviewState((prev) => ({
        ...prev,
        settings: { ...prev.settings, allowOverlayDirect: enabled },
        overlay: {
          enabled,
          tailscaleDetected: prev.overlay?.tailscaleDetected ?? false,
          tailscaleDnsName: prev.overlay?.tailscaleDnsName,
          easyTierDetected: prev.overlay?.easyTierDetected ?? false,
          publicIpv6Enabled: prev.overlay?.publicIpv6Enabled ?? false,
          publicIpv6Endpoints: enabled ? (prev.overlay?.publicIpv6Endpoints ?? []) : [],
          endpoints: enabled ? (prev.overlay?.customEndpoints ?? []) : [],
          customEndpoints: prev.overlay?.customEndpoints ?? [],
        },
      }));
      return;
    }
    const version = state()?.settings.version;
    await action.execute(
      () =>
        invoke('remote.setDirectAccess', {
          allowOverlayDirect: enabled,
          ...(version !== undefined ? { expectedVersion: version } : {}),
        }),
      () => refreshHostViews(),
    );
  }

  async function togglePublicIpv6Direct(enabled: boolean) {
    setDirectFeedback(undefined);
    if (!desktop()) {
      setPreviewState((prev) => ({
        ...prev,
        settings: { ...prev.settings, allowPublicIpv6Direct: enabled },
        overlay: {
          enabled: prev.settings.allowOverlayDirect !== false,
          tailscaleDetected: prev.overlay?.tailscaleDetected ?? false,
          tailscaleDnsName: prev.overlay?.tailscaleDnsName,
          easyTierDetected: prev.overlay?.easyTierDetected ?? false,
          publicIpv6Enabled: enabled,
          publicIpv6Endpoints: enabled ? (prev.overlay?.publicIpv6Endpoints ?? ['[240e:db0:preview::1]:49218']) : [],
          endpoints: prev.overlay?.endpoints ?? [],
          customEndpoints: prev.overlay?.customEndpoints ?? [],
        },
      }));
      return;
    }
    const version = state()?.settings.version;
    await action.execute(
      () =>
        invoke('remote.setDirectAccess', {
          allowPublicIpv6Direct: enabled,
          ...(version !== undefined ? { expectedVersion: version } : {}),
        }),
      () => refreshHostViews(),
    );
  }

  async function saveCustomDirectEndpoints() {
    setDirectFeedback(undefined);
    const items = parseCustomDirectEndpoints(customDirectDraft());
    if (!desktop()) {
      setPreviewState((prev) => ({
        ...prev,
        settings: { ...prev.settings, customDirectEndpoints: items },
        overlay: {
          enabled: prev.settings.allowOverlayDirect !== false,
          tailscaleDetected: prev.overlay?.tailscaleDetected ?? false,
          tailscaleDnsName: prev.overlay?.tailscaleDnsName,
          endpoints: prev.settings.allowOverlayDirect !== false ? items : [],
          customEndpoints: items,
        },
      }));
      setCustomDirectDirty(false);
      setDirectFeedback({ ok: true, text: t('desktop.bots.saved') });
      return;
    }
    const version = state()?.settings.version;
    try {
      await invoke('remote.setDirectAccess', {
        customDirectEndpoints: items,
        ...(version !== undefined ? { expectedVersion: version } : {}),
      });
      setCustomDirectDirty(false);
      setDirectFeedback({ ok: true, text: t('desktop.settingsRemote.directEndpointsSaved') });
      refreshHostViews();
    } catch {
      setDirectFeedback({
        ok: false,
        text: t('desktop.settingsRemote.invalidEndpointFormatUseHost'),
      });
    }
  }

  async function probeCustomRelay() {
    const url = customRelayDraft().trim();
    if (!url) return;
    setPendingPinConfirmation(undefined);
    if (!desktop()) {
      setProbeFeedback({ ok: true, text: t('desktop.settingsRemote.reachableProtocolV118Ms') });
      return;
    }
    try {
      let normalizedDraftUrl = url;
      try {
        normalizedDraftUrl = parseRelayConnectionInput(url).baseUrl;
      } catch {
        // Let backend validate malformed inputs.
      }
      const savedMatchesCurrent =
        state()?.settings.customRelayUrl === url || state()?.settings.customRelayUrl === normalizedDraftUrl;
      const shouldBypassSavedPin =
        bypassSavedPinUrl !== undefined && (bypassSavedPinUrl === url || bypassSavedPinUrl === normalizedDraftUrl);
      const savedPin = savedMatchesCurrent && !shouldBypassSavedPin ? state()?.settings.customRelaySpkiPin : undefined;
      const pinToUse = customRelayPinDraft() ?? savedPin;
      const res = await invoke<{
        ok: boolean;
        url: string;
        protocolVersion: number;
        latencyMs: number;
        upgradeRecommended?: boolean;
        missingRecommendedCapabilities?: string[];
        registrationSecretRequired?: boolean;
        spkiPin?: string;
        needsPinConfirmation?: boolean;
        discoveredPin?: { spkiPin: string; shortFingerprint: string; validTo: string };
        parsedRegisterSecretPresent?: boolean;
      }>('remote.probeRelay', {
        url,
        ...(pinToUse ? { spkiPin: pinToUse } : {}),
        discoverPin: true,
      });
      bypassSavedPinUrl = undefined;
      if (res.registrationSecretRequired || res.parsedRegisterSecretPresent) {
        setShowCustomRelaySecret(true);
      }
      if (res.spkiPin) {
        setCustomRelayPinDraft(res.spkiPin);
      }
      if (res.needsPinConfirmation && res.discoveredPin) {
        setPendingPinConfirmation({
          url: res.url,
          spkiPin: res.discoveredPin.spkiPin,
          shortFingerprint: res.discoveredPin.shortFingerprint,
          registrationSecretRequired: res.registrationSecretRequired === true,
        });
        setProbeFeedback({
          ok: true,
          text: t('desktop.settingsRemote.verifyRelayFingerprintTitle'),
        });
        return;
      }
      if (res.upgradeRecommended) {
        const missing = (res.missingRecommendedCapabilities ?? []).join(', ');
        setProbeFeedback({
          ok: true,
          text: t('desktop.settingsRemote.relayUpgradeRecommended', {
            version: res.protocolVersion ?? '',
            latencyMs: res.latencyMs ?? 0,
            detail: missing || t('desktop.settingsRemote.relayOlderBuild'),
          }),
        });
      } else {
        setProbeFeedback({
          ok: true,
          text: t('desktop.settingsRemote.reachableProtocolVMs', {
            protocolVersion: res.protocolVersion,
            latencyMs: res.latencyMs,
          }),
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('RELAY_TLS_PIN_MISMATCH')) {
        setCustomRelayPinDraft(undefined);
        // Allow the next Test click on this URL to bypass the stale saved pin and run read-only TOFU discovery.
        try {
          bypassSavedPinUrl = parseRelayConnectionInput(url).baseUrl;
        } catch {
          bypassSavedPinUrl = url;
        }
        setProbeFeedback({
          ok: false,
          text: t('desktop.settingsRemote.relayPinMismatch'),
        });
        return;
      }
      setProbeFeedback({
        ok: false,
        text: t('desktop.settingsRemote.cannotReachRelayV1Info'),
      });
    }
  }

  async function trustAndSaveDiscoveredPin(pending: PendingPinConfirmation) {
    setCustomRelayDraft(pending.url);
    setCustomRelayPinDraft(pending.spkiPin);
    await changeRelayMode('custom', pending.url, { spkiPin: pending.spkiPin });
  }

  async function changeRelayEnv(relayEnv: RelayEnvironment) {
    setEnvProbeFeedback(undefined);
    setRelayModeDraft(undefined);
    if (!desktop()) {
      setPreviewState((prev) => ({
        ...prev,
        settings: { ...prev.settings, relayMode: 'default', relayEnv },
        relay: {
          ...prev.relay,
          mode: 'default',
          env: relayEnv,
          url: OFFICIAL_RELAY_URLS[relayEnv],
          status: prev.settings.enabled ? 'online' : 'stopped',
        },
      }));
      return;
    }
    const version = state()?.settings.version;
    await action.execute(
      () => invoke('remote.setRelayEnv', { relayEnv, ...(version !== undefined ? { expectedVersion: version } : {}) }),
      () => refreshHostViews(),
    );
  }

  async function probeActiveOfficialEnv(env: RelayEnvironment) {
    const url = OFFICIAL_RELAY_URLS[env];
    if (!desktop()) {
      setEnvProbeFeedback({ ok: true, text: t('desktop.settingsRemote.reachableV124Ms', { url }) });
      return;
    }
    try {
      const res = await invoke<{ ok: boolean; protocolVersion: number; latencyMs: number }>('remote.probeRelay', {
        url,
      });
      setEnvProbeFeedback({
        ok: true,
        text: t('desktop.settingsRemote.reachableVMs', {
          protocolVersion: res.protocolVersion,
          latencyMs: res.latencyMs,
        }),
      });
    } catch {
      setEnvProbeFeedback({
        ok: false,
        text: t('desktop.settingsRemote.cannotReachV1Info', { url }),
      });
    }
  }

  async function toggleLocalRelay(enabled: boolean) {
    if (!desktop()) {
      setPreviewState((prev) => ({
        ...prev,
        relay: {
          ...prev.relay,
          localRelay: enabled
            ? { running: true, port: 49320, httpUrl: 'http://127.0.0.1:49320', wsUrl: 'ws://127.0.0.1:49320/v1/ws' }
            : { running: false },
        },
      }));
      return;
    }
    await action.execute(
      () => invoke(enabled ? 'remote.startLocalRelay' : 'remote.stopLocalRelay', {}),
      () => refreshHostViews(),
    );
  }

  async function saveHostName() {
    const trimmed = hostNameDraft().trim();
    if (!trimmed) return;
    if (!desktop()) {
      setPreviewState((prev) => ({
        ...prev,
        settings: { ...prev.settings, hostName: trimmed },
        identity: { ...prev.identity, hostName: trimmed },
      }));
      setHostNameDirty(false);
      return;
    }
    const version = state()?.settings.version;
    await action.execute(
      () =>
        invoke('remote.setHostName', {
          hostName: trimmed,
          ...(version !== undefined ? { expectedVersion: version } : {}),
        }),
      () => {
        setHostNameDirty(false);
        refreshHostViews();
      },
    );
  }

  async function openQrPairing() {
    setCopiedLink(false);
    setCopiedShortCode(false);
    const existingPendingIds = (state()?.pendingPairings ?? []).map((p) => p.requestId);
    const openedAt = Date.now();
    if (!desktop()) {
      const pairUri =
        'tidehand://pair?v=1&h=preview-host-id&pk=preview-pub&r=https%3A%2F%2Frelay.tidehand.app&jc=preview-join&ps=preview-secret&lan=192.168.1.24%3A49218';
      const qrSvg = await QRCode.toString(pairUri, { type: 'svg', errorCorrectionLevel: 'M', margin: 0 });
      setQrModal({
        codeId: 'preview-qr',
        pairUri,
        shortCode: 'K7M9-P4X2',
        shortCodeScope: 'official',
        qrSvg,
        expiresAt: openedAt + 5 * 60 * 1000,
        openedAt,
        initialPendingIds: existingPendingIds,
      });
      return;
    }
    const previousModal = qrModal();
    if (previousModal && !modalPendingPairing()) {
      await invoke('remote.cancelPairing', { codeId: previousModal.codeId }).catch(() => {});
    }
    await action.execute(
      () => invoke<Omit<ActiveQrModal, 'openedAt' | 'initialPendingIds'>>('remote.startPairing', {}),
      (res) =>
        setQrModal({
          ...(res as Omit<ActiveQrModal, 'openedAt' | 'initialPendingIds'>),
          openedAt,
          initialPendingIds: existingPendingIds,
        }),
    );
  }

  async function closeQrPairing(skipCancel = false) {
    const current = qrModal();
    const hasArrivedRequest = Boolean(modalPendingPairing());
    setQrModal(undefined);
    setCopiedLink(false);
    setCopiedShortCode(false);
    if (desktop() && current && !skipCancel && !hasArrivedRequest) {
      await invoke('remote.cancelPairing', { codeId: current.codeId }).catch(() => {});
    }
  }

  async function copyPairingLink() {
    const uri = qrModal()?.pairUri;
    if (!uri) return;
    try {
      await navigator.clipboard.writeText(uri);
      setCopiedLink(true);
    } catch {
      setCopiedLink(false);
    }
  }

  async function copyPairingShortCode() {
    const code = qrModal()?.shortCode;
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      setCopiedShortCode(true);
    } catch {
      setCopiedShortCode(false);
    }
  }

  async function decidePairing(requestId: string, approve: boolean) {
    const draft = getPairingDraft(requestId);
    if (!desktop()) {
      setPreviewState((prev) => applyPreviewDecidePairing(prev, requestId, approve, draft));
      return;
    }
    const req = state()?.pendingPairings.find((p) => p.requestId === requestId);
    const payload = buildPairingDecisionPayload(requestId, approve, draft, req?.deviceName);
    await action.execute(
      () => invoke('remote.decidePairing', payload),
      () => refreshHostViews(),
    );
  }

  async function saveDeviceAcl(
    device: RemoteDeviceView,
    params: { assignPrincipalId?: string; savePrincipal?: PrincipalSavePayload },
  ) {
    if (!desktop()) {
      setPreviewState((prev) => applyPreviewSaveDeviceAcl(prev, device, params));
      return;
    }
    let blockedError: unknown;
    await action.execute(
      async () => {
        try {
          let targetPrincipalId = params.assignPrincipalId;
          if (params.savePrincipal) {
            const saved = await invoke<PrincipalAclPolicyView>(
              'remote.savePrincipal',
              params.savePrincipal as unknown as Record<string, unknown>,
            );
            targetPrincipalId = saved.id;
          }
          if (targetPrincipalId && targetPrincipalId !== device.principalId) {
            await invoke('remote.assignDevicePrincipal', {
              deviceId: device.id,
              principalId: targetPrincipalId,
              expectedVersion: device.version,
            });
          }
        } catch (err) {
          if (err instanceof HostFailure && err.code === 'PROJECT_PRIVACY_ISOLATED_SHARING_BLOCKED') {
            blockedError = err;
            return;
          }
          throw err;
        }
      },
      () => {
        if (!blockedError) refreshHostViews();
      },
      { refreshScopes: false },
    );
    if (blockedError) throw blockedError;
  }

  async function commitRename(device: RemoteDeviceView) {
    const nextName = renameDraft().trim();
    if (!nextName) return;
    if (!desktop()) {
      setPreviewState((prev) => ({
        ...prev,
        devices: prev.devices.map((d) => (d.id === device.id ? { ...d, name: nextName } : d)),
      }));
      setRenamingId(undefined);
      return;
    }
    await action.execute(
      () => invoke('remote.renameDevice', { deviceId: device.id, name: nextName, expectedVersion: device.version }),
      () => {
        setRenamingId(undefined);
        refreshHostViews();
      },
    );
  }

  async function toggleDeviceEnabled(device: RemoteDeviceView) {
    const nextEnabled = device.status !== 'active';
    if (!desktop()) {
      setPreviewState((prev) => ({
        ...prev,
        devices: prev.devices.map((d) =>
          d.id === device.id ? { ...d, status: nextEnabled ? 'active' : 'disabled' } : d,
        ),
        activeConnections: nextEnabled
          ? prev.activeConnections
          : prev.activeConnections.filter((c) => c.deviceId !== device.id),
      }));
      return;
    }
    await action.execute(
      () =>
        invoke('remote.setDeviceEnabled', {
          deviceId: device.id,
          enabled: nextEnabled,
          expectedVersion: device.version,
        }),
      () => refreshHostViews(),
    );
  }

  async function revokeDevice(device: RemoteDeviceView) {
    setConfirmRevokeId(undefined);
    if (!desktop()) {
      setPreviewState((prev) => ({
        ...prev,
        devices: prev.devices.filter((d) => d.id !== device.id),
        activeConnections: prev.activeConnections.filter((c) => c.deviceId !== device.id),
      }));
      return;
    }
    await action.execute(
      () => invoke('remote.revokeDevice', { deviceId: device.id, expectedVersion: device.version }),
      () => refreshHostViews(),
    );
  }

  async function stopRelayMigrationBridge() {
    if (!desktop()) {
      setPreviewState((prev) => ({
        ...prev,
        relay: { ...prev.relay, migrationBridge: undefined },
      }));
      return;
    }
    await action.execute(
      () => invoke('remote.stopRelayMigrationBridge', {}),
      () => refreshHostViews(),
    );
  }

  async function disconnectAll() {
    if (!desktop()) {
      setPreviewState((prev) => ({ ...prev, activeConnections: [], keepAwakeActive: false }));
      return;
    }
    await action.execute(
      () => invoke('remote.disconnectAll', {}),
      () => refreshHostViews(),
    );
  }

  return {
    toggleEnabled,
    toggleKeepAwake,
    toggleAllowPrivilegeElevation,
    changeRelayMode,
    changeRelayProxyMode,
    changePushNotificationLevel,
    sendTestMobilePush,
    toggleCustomBlindPush,
    toggleOverlayDirect,
    togglePublicIpv6Direct,
    saveCustomDirectEndpoints,
    probeCustomRelay,
    trustAndSaveDiscoveredPin,
    changeRelayEnv,
    probeActiveOfficialEnv,
    toggleLocalRelay,
    saveHostName,
    openQrPairing,
    closeQrPairing,
    copyPairingLink,
    copyPairingShortCode,
    decidePairing,
    saveDeviceAcl,
    commitRename,
    toggleDeviceEnabled,
    revokeDevice,
    stopRelayMigrationBridge,
    disconnectAll,
  };
}
