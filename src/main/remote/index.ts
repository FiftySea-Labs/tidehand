export {
  buildFailClosedPolicy,
  buildPresetPrincipalPolicy,
  canAccessBotMemory,
  canAccessSession,
  canApproveAttention,
  canWriteSession,
  createRemoteAclEnforcer,
  createRemoteAclStore,
  getBotGrantMode,
  getFlowGrantMode,
  isBotReadable,
  isBotWritable,
  isOwnerPolicy,
  OWNER_PRINCIPAL_ID,
  projectEffectiveAcl,
  REMOTE_PRINCIPALS_TABLE,
  resolveRunAccess,
  resolveRunPrincipalId,
  type AclDecision,
  type PrincipalAclPolicy,
  type PrincipalUsageReader,
  type PrincipalUsageSnapshot,
  type RemoteAclEnforcer,
  type RemoteAclStore,
  type SavePrincipalInput,
} from './acl';
export { createHostIdentityService, type HostIdentity, type SecretVault } from './identity';
export { projectRemoteResult } from './projector';
export {
  buildPrivilegeElevationNotification,
  dispatchPrivilegeElevationNotification,
  type HostSecurityNoticePayload,
} from './privilege-notification';
export {
  evaluateRemoteGuardrail,
  isHighRiskAttentionDetails,
  type GuardrailResult,
  type RemotePrivilegeElevationChange,
} from './guardrails';
export {
  AccessRevisionTracker,
  createAccessRevisionTracker,
  type PeerAccessState,
  type PeerAccessStatus,
  type RevisionedReadResult,
} from './peer-access-revision';
export {
  createRemoteAuditStore,
  MAX_REMOTE_AUDIT_ROWS,
  REMOTE_AUDIT_TABLE,
  REMOTE_AUDIT_TTL_MS,
  type RemoteAuditEventType,
  type RemoteAuditRecord,
  type RemoteAuditStore,
} from './audit';
export { readSafeWorkspaceFile, MAX_REMOTE_WORKSPACE_READ_BYTES } from './workspace-read';
export {
  createRemotePushService,
  REMOTE_PUSH_TABLE,
  type OutboundPushDispatch,
  type RemotePushRegistration,
  type RemotePushService,
  type RemotePushServiceOptions,
} from './push';
export {
  createRemoteTransferManager,
  DEFAULT_REMOTE_CHUNK_SIZE,
  MAX_CONCURRENT_TRANSFERS_PER_DEVICE,
  MAX_REMOTE_UPLOAD_BYTES,
  TRANSFER_STAGING_TTL_MS,
  type RemoteTransferManager,
  type RemoteTransferManagerOptions,
} from './transfer';
export { createRemoteEventBus, type RemoteEventBus, type RemoteEventSink } from './event-bus';
export {
  createRemoteGateway,
  type RemoteDeviceContext,
  type RemoteGateway,
  type RemoteGatewayDeps,
  type RemotePrivilegeElevationEvent,
} from './gateway';
export {
  createRemoteDeviceStore,
  REMOTE_DEVICES_TABLE,
  REMOTE_SETTINGS_ID,
  REMOTE_SETTINGS_TABLE,
  type PushDeliveryMode,
  type RelayMode,
  type RemoteDevicePublicView,
  type RemoteDeviceRecord,
  type RemoteDeviceStore,
  type RemoteSettingsRecord,
} from './devices';
export {
  createHostPairingCoordinator,
  PAIR_CODE_TTL_MS,
  type HostPairingCoordinator,
  type HostPendingPairing,
  type PairingDecisionBackend,
} from './pairing';
export { attachHostSessionRunner, type HostSessionRunner } from './session-runner';
export { startHostLanServer, wrapWsAsTransportLink, listLocalLanIpv4, type HostLanServer } from './lan-server';
export {
  buildOverlayDirectEndpoints,
  classifyDirectPeerRoute,
  createOverlayDirectDiscovery,
  listEasyTierCliCandidates,
  listTailscaleCliCandidates,
  MAX_CUSTOM_DIRECT_ENDPOINTS,
  MAX_PUBLIC_IPV6_ENDPOINTS,
  normalizeCustomDirectEndpoints,
  parseEasyTierNodeJson,
  parseTailscaleStatusJson,
  probeEasyTierStatus,
  probeTailscaleStatus,
  selectOverlayDirectAddresses,
  selectPublicIpv6Addresses,
  type EasyTierStatusInfo,
  type OverlayDirectDiscovery,
  type OverlayDirectSnapshot,
  type TailscaleStatusInfo,
} from './overlay-network';
export {
  createRelayProxyDiagnostics,
  detectLocalProxyOrTun,
  type RelayDiagnosticsSummary,
  type RelayDisconnectSample,
  type RelayProxyDiagnostics,
} from './proxy-diagnostics';
export { createHostRelayClient, type HostRelayClient } from './relay-client';
export {
  createRemoteService,
  DEFAULT_RELAY_HTTP_URL,
  type PowerBlocker,
  type PushDeliveryTarget,
  type RemoteActiveConnection,
  type RemoteDesktopState,
  type RemoteService,
  type RemoteServiceOptions,
} from './service';
export { isDesktopTestBuild, readCompiledTestBuildFlag, type DesktopTestBuildInput } from './test-env';
