import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  computeAllowlistHash,
  DEVICE_LOCATION_REQUEST_TYPE,
  evaluateHandshakeCompatibility,
  isValidPayloadValue,
  MAX_FRAME_BYTES,
  MIN_SUPPORTED_MOBILE_VERSION,
  RELAY_MIGRATE_CAPABILITY,
  normalizeMobileClientContext,
  REMOTE_PROTOCOL_VERSION,
  RemoteProtocolError,
  resolveRemoteActionContract,
  type RelayEndpointDescriptor,
  type RelayMigrationAckPayload,
  type RemoteMessage,
  type RemoteTopic,
} from '@tidehand/remote-protocol';
import { buildDefaultGatewayCapabilities } from './gateway-capabilities';
import { HostError, type Data, type HostResponse, type Item, type Run, type Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import {
  createRemoteAclEnforcer,
  createRemoteAclStore,
  getBotGrantMode,
  getFlowGrantMode,
  getProjectGrantMode,
  isBotWritable,
  isOwnerPolicy,
  isProjectCollaborator,
  OWNER_PRINCIPAL_ID,
  projectEffectiveAcl,
  resolveRunAccess,
  type PrincipalAclPolicy,
  type PrincipalUsageReader,
  type RemoteAclStore,
} from './acl';
import { autoGrantCreatedDelegatedEntity } from './acl/delegated-management-policies';
import { recordAttentionGatewayAudit, type RemoteAuditStore } from './audit';
import { createAttachmentPreviewService } from './attachment-preview';
import { createVideoPreviewService } from './video-preview';
import { REMOTE_DEVICES_TABLE, type RemoteDeviceRecord } from './devices';
import { createRemoteEventBus, type RemoteEventBus } from './event-bus';
import {
  GATEWAY_NATIVE_ACTION_HANDLERS,
  type GatewayNativeActionContext,
  type RemoteDeviceContext,
} from './gateway-handlers';
import { evaluateRemoteGuardrail, type RemotePrivilegeElevationChange } from './guardrails';
import { createAccessRevisionTracker, type AccessRevisionTracker } from './peer-access-revision';
import { persistPrivilegeElevationAlert } from './privilege-notification';
import { projectRemoteResult } from './projector';
import { rewriteRemotePayloadProjectLinks } from './project-link-rewrite';
import type { RemotePushService } from './push';
import { createRemoteTransferManager, type RemoteTransferManager } from './transfer';

export type { RemoteDeviceContext };

export interface RemotePrivilegeElevationEvent {
  alertId?: string;
  deviceId: string;
  deviceName: string;
  clientKind?: 'mobile' | 'desktop';
  route?: 'lan' | 'overlay' | 'relay';
  action: string;
  entityKind: 'bot' | 'flow';
  entityId?: string;
  entityName?: string;
  fields: string[];
  summary: string;
}

export interface RemoteGatewayDeps {
  store: Store;
  hostVersion: string;
  hostCommit?: string;
  minClientVersion?: string;
  getHostIdentity: () => Promise<{ hostId: string; hostName: string }>;
  getLanHints?: () => string[];
  /** Returns owner-scoped virtual LAN / overlay direct endpoints (never advertised to non-owners). */
  getOverlayHints?: (policy: PrincipalAclPolicy) => string[];
  isEnabled: () => boolean;
  invokeHostAction: (action: string, input?: Data) => Promise<HostResponse>;
  stageAttachmentBuffer?: (params: {
    owner: { kind: 'bot' | 'flow'; id: string };
    name: string;
    mimeType: string;
    bytes: Buffer;
  }) => import('../../shared/host').AttachmentMeta | Promise<import('../../shared/host').AttachmentMeta>;
  supportedCapabilities?: readonly string[];
  stagingRoot?: string;
  readArtifactBytes?: (runId: string, artifactId: string) => { name: string; mimeType?: string; bytes: Buffer };
  readAttachmentBytes?: (
    attachmentId: string,
    owner?: { kind: 'bot' | 'flow'; id: string },
  ) => { name: string; mimeType: string; bytes: Buffer; owner: { kind: 'bot' | 'flow'; id: string } };
  pushService?: RemotePushService;
  audit?: RemoteAuditStore;
  onPrivilegeElevated?: (event: RemotePrivilegeElevationEvent) => void;
  onDeviceDisconnected?: (deviceId: string) => void;
  aclStore?: RemoteAclStore;
  accessRevisions?: AccessRevisionTracker;
  readPrincipalUsage?: PrincipalUsageReader;
  now?: () => number;
  eventBus?: RemoteEventBus;
  /** Optional deterministic sync epoch for tests; defaults to a fresh process-level UUID. */
  syncEpoch?: string;
}

/**
 * Authoritative Mac desktop host remote gateway (M01 + M18).
 * Enforces the host master switch, protocol version negotiation, default-deny
 * allowlist, Host ACL (Layer 2 & Layer 3), single-flight list read coalescing,
 * authoritative origin stamping, and DTO path/secret projection before any
 * response leaves the machine.
 */
export function createRemoteGateway(deps: RemoteGatewayDeps) {
  const now = deps.now ?? Date.now;
  const accessRevisions = deps.accessRevisions ?? createAccessRevisionTracker(now);
  const aclStore = deps.aclStore ?? createRemoteAclStore(deps.store, now);
  const aclEnforcer = createRemoteAclEnforcer({
    store: deps.store,
    aclStore,
    readUsage: deps.readPrincipalUsage,
    now,
  });
  const eventBus = deps.eventBus ?? createRemoteEventBus({ store: deps.store, aclStore });
  const videoPreview = createVideoPreviewService({
    cacheDir: deps.stagingRoot ? join(deps.stagingRoot, 'cache', 'video-previews') : undefined,
    now,
  });
  const transferManager: RemoteTransferManager = createRemoteTransferManager({
    store: deps.store,
    stagingRoot: deps.stagingRoot,
    invokeHostAction: deps.invokeHostAction,
    stageBuffer: deps.stageAttachmentBuffer,
    readArtifactBytes: deps.readArtifactBytes,
    readAttachmentBytes: deps.readAttachmentBytes,
    preparePlayableVideo: (videoInput) => videoPreview.preparePlayableMp4(videoInput),
    now,
  });
  const attachmentPreview = createAttachmentPreviewService({
    dataRoot: deps.stagingRoot,
    now,
  });
  const defaultCapabilities = buildDefaultGatewayCapabilities({
    videoPreviewAvailable: videoPreview.isAvailable(),
    pushEnabled: Boolean(deps.pushService),
  });
  const hostCapabilities = new Set(deps.supportedCapabilities ?? defaultCapabilities);
  const deviceCapabilities = new Map<string, Set<string>>();
  const activeSessionTokens = new Map<string, symbol>();
  let relayMigrationHooks:
    | {
        getRelayEndpoint: () => RelayEndpointDescriptor | undefined;
        onRelayMigrationAck: (deviceId: string, ack: RelayMigrationAckPayload) => void;
      }
    | undefined;
  const inflightReads = new Map<string, Promise<HostResponse>>();
  const startedAt = now();
  const syncEpoch = typeof deps.syncEpoch === 'string' && deps.syncEpoch.trim() ? deps.syncEpoch.trim() : randomUUID();
  let syncRevision = 1;

  function bumpSyncRevision(): number {
    syncRevision += 1;
    return syncRevision;
  }

  function buildEnrichedHostSummary(policy: PrincipalAclPolicy): Record<string, unknown> {
    return {
      ...aclEnforcer.buildScopedHostSummary(policy),
      hostVersion: deps.hostVersion,
      ...(deps.hostCommit ? { hostCommit: deps.hostCommit } : {}),
      syncRevision,
      syncEpoch,
      onlineDeviceCount: eventBus.connectedDeviceIds().length,
      uptimeSec: Math.max(0, Math.floor((now() - startedAt) / 1000)),
      platform: process.platform,
    };
  }

  function negotiatedCapabilities(deviceId: string): Set<string> {
    return deviceCapabilities.get(deviceId) ?? new Set();
  }

  function resolvePrincipalIdForDevice(device: Pick<RemoteDeviceContext, 'deviceId' | 'principalId'>): string {
    // Always read live binding from remote_devices so host-side reassignments take effect immediately.
    const stored = deps.store.get<RemoteDeviceRecord>(REMOTE_DEVICES_TABLE, device.deviceId);
    if (stored && typeof stored.principalId === 'string' && stored.principalId.trim()) {
      return stored.principalId.trim();
    }
    if (typeof device.principalId === 'string' && device.principalId.trim()) {
      return device.principalId.trim();
    }
    return OWNER_PRINCIPAL_ID;
  }

  function resolvePolicyForDevice(device: Pick<RemoteDeviceContext, 'deviceId' | 'principalId'>): PrincipalAclPolicy {
    return aclStore.resolvePolicy(resolvePrincipalIdForDevice(device));
  }

  function buildAuthoritativeOrigin(device: RemoteDeviceContext, policy: PrincipalAclPolicy): Data {
    return {
      kind: device.clientKind === 'desktop' ? 'remote_desktop' : 'remote_mobile',
      deviceId: device.deviceId,
      deviceName: device.deviceName,
      platform: device.platform,
      principalId: policy.id,
      aclVersion: policy.version,
    };
  }

  const computePayloadEtagFromJson = (serialized: string) =>
    createHash('sha256').update(serialized, 'utf8').digest('hex').slice(0, 16);
  const computePayloadEtag = (value: unknown) => computePayloadEtagFromJson(JSON.stringify(value ?? null));

  function extractRunTopicsFromResult(action: string, value: unknown): RemoteTopic[] {
    if (!value || typeof value !== 'object') return [];
    const obj = value as Record<string, unknown>;
    const ids = new Set<string>();
    if (typeof obj.runId === 'string' && obj.runId.trim()) ids.add(obj.runId.trim());
    if (obj.run && typeof obj.run === 'object' && typeof (obj.run as { id?: unknown }).id === 'string') {
      const id = (obj.run as { id: string }).id.trim();
      if (id) ids.add(id);
    }
    if (
      (action === 'flows.start' ||
        action === 'flows.rerun' ||
        action === 'schedules.runNow' ||
        action === 'remote.switchOfferRespond') &&
      typeof obj.id === 'string' &&
      obj.id.trim()
    ) {
      ids.add(obj.id.trim());
    }
    if (Array.isArray(obj.runIds)) {
      for (const entry of obj.runIds) {
        if (typeof entry === 'string' && entry.trim()) ids.add(entry.trim());
      }
    }
    if (Array.isArray(obj.retryRunIds)) {
      for (const entry of obj.retryRunIds) {
        if (typeof entry === 'string' && entry.trim()) ids.add(entry.trim());
      }
    }
    if (Array.isArray(obj.results)) {
      for (const entry of obj.results) {
        if (!entry || typeof entry !== 'object') continue;
        const rid = (entry as { runId?: unknown }).runId;
        if (typeof rid === 'string' && rid.trim()) ids.add(rid.trim());
      }
    }
    if (obj.round && typeof obj.round === 'object' && !Array.isArray(obj.round)) {
      const activeIds = (obj.round as { activeRunIds?: unknown }).activeRunIds;
      if (Array.isArray(activeIds)) {
        for (const entry of activeIds) {
          if (typeof entry === 'string' && entry.trim()) ids.add(entry.trim());
        }
      }
    }
    if (Array.isArray(obj.runs)) {
      for (const entry of obj.runs) {
        if (entry && typeof entry === 'object' && typeof (entry as { id?: unknown }).id === 'string') {
          const id = (entry as { id: string }).id.trim();
          if (id) ids.add(id);
        }
      }
    }
    if (Array.isArray(obj.memberRuns)) {
      for (const entry of obj.memberRuns) {
        if (!entry || typeof entry !== 'object') continue;
        const row = entry as { runId?: unknown; id?: unknown };
        const id = typeof row.runId === 'string' ? row.runId.trim() : typeof row.id === 'string' ? row.id.trim() : '';
        if (id) ids.add(id);
      }
    }
    return [...ids].map((id) => `run:${id}` as RemoteTopic);
  }

  const nativeActionContext: GatewayNativeActionContext = {
    store: deps.store,
    dataRoot: deps.stagingRoot,
    aclStore,
    aclEnforcer,
    eventBus,
    transferManager,
    attachmentPreview,
    readArtifactBytes: deps.readArtifactBytes,
    readAttachmentBytes: deps.readAttachmentBytes,
    pushService: deps.pushService,
    readPrincipalUsage: deps.readPrincipalUsage,
    now,
    getSyncRevision: () => syncRevision,
    getSyncEpoch: () => syncEpoch,
    invokeHostAction: deps.invokeHostAction,
    buildEnrichedHostSummary,
    buildAuthoritativeOrigin,
    computePayloadEtag,
    negotiatedCapabilities,
    notifyAclChanged: (principalId) => notifyAclChanged(principalId),
    onRelayMigrationAck: (deviceId, ack) => relayMigrationHooks?.onRelayMigrationAck(deviceId, ack),
  };

  async function executeGatewayNativeAction(
    action: string,
    input: Data,
    device: RemoteDeviceContext,
    policy: PrincipalAclPolicy,
  ): Promise<HostResponse | undefined> {
    const handler = GATEWAY_NATIVE_ACTION_HANDLERS.get(action);
    if (!handler) return undefined;
    return handler(nativeActionContext, input, device, policy, action);
  }

  function getDeviceBlockedCode(deviceId: string): 'DEVICE_REVOKED' | 'DEVICE_DISABLED' | undefined {
    const stored = deps.store.get<RemoteDeviceRecord>(REMOTE_DEVICES_TABLE, deviceId);
    if (stored?.status === 'revoked') {
      if (!accessRevisions.isPeerRevoked(deviceId)) accessRevisions.markRevoked(deviceId, 'store_revoked');
      return 'DEVICE_REVOKED';
    }
    if (stored?.status === 'disabled') {
      if (!accessRevisions.isPeerDisabled(deviceId)) accessRevisions.markDisabled(deviceId, 'store_disabled');
      return 'DEVICE_DISABLED';
    }
    if (accessRevisions.isPeerRevoked(deviceId)) return 'DEVICE_REVOKED';
    if (accessRevisions.isPeerDisabled(deviceId)) return 'DEVICE_DISABLED';
    return undefined;
  }

  async function dispatchInvoke(
    device: RemoteDeviceContext,
    action: string,
    rawInput: Data = {},
  ): Promise<HostResponse> {
    if (!deps.isEnabled()) {
      return { ok: false, error: { code: 'REMOTE_DISABLED' } };
    }
    const blockedBefore = getDeviceBlockedCode(device.deviceId);
    if (blockedBefore) {
      return { ok: false, error: { code: blockedBefore } };
    }
    const capturedAccessRevision = accessRevisions.getRevision(device.deviceId);

    const caps = device.capabilities ?? negotiatedCapabilities(device.deviceId);
    const contract = resolveRemoteActionContract(action, caps);
    if (!contract) {
      deps.audit?.record({
        deviceId: device.deviceId,
        deviceName: device.deviceName,
        event: 'privilege.denied',
        action,
        summary: `Blocked disallowed action ${action}`,
        outcome: 'denied',
      });
      return { ok: false, error: { code: 'REMOTE_ACTION_NOT_ALLOWED', details: { action } } };
    }
    const kind = contract.kind;

    if (!isValidPayloadValue(rawInput)) {
      return { ok: false, error: { code: 'INVALID_INPUT' } };
    }

    // Strip any client-supplied origin or internal host-update metadata before ACL evaluation or dispatch (M18 §4 Layer 4).
    const {
      origin: _untrustedOrigin,
      _deviceName: _untrustedDeviceName,
      _returnRawBytes: _untrustedRawBytes,
      _watchOwnerKey: _untrustedWatchOwnerKey,
      ...sanitizedInput
    } = rawInput;
    const policy = resolvePolicyForDevice(device);

    const aclCheck = aclEnforcer.authorizeRpc(policy, action, sanitizedInput);
    if (!aclCheck.allowed) {
      deps.audit?.record({
        deviceId: device.deviceId,
        deviceName: device.deviceName,
        event: 'privilege.denied',
        action,
        summary: `ACL rejected ${action} for ${policy.displayName} (${aclCheck.code})`,
        outcome: 'denied',
      });
      return {
        ok: false,
        error: { code: aclCheck.code, ...(aclCheck.details ? { details: aclCheck.details } : {}) },
      };
    }

    let effectiveInput: Data = sanitizedInput;
    if (action === 'runs.list' || action === 'groupChats.messages.page') {
      // Bound default remote `runs.list` payloads and attach caller principal for per-principal error dismissal & lane filtering.
      effectiveInput = {
        ...sanitizedInput,
        ...(action === 'runs.list' && typeof sanitizedInput.limit !== 'number' ? { limit: 60 } : {}),
        origin: { principalId: policy.id },
      };
    }
    let privilegeElevation: RemotePrivilegeElevationChange | undefined;
    if (kind === 'write') {
      const check = evaluateRemoteGuardrail(deps.store, action, sanitizedInput, device, policy);
      if (!check.allowed) {
        deps.audit?.record({
          deviceId: device.deviceId,
          deviceName: device.deviceName,
          route: device.transportMode,
          event: 'privilege.denied',
          action,
          summary: `Guardrail rejected ${action} (${check.code})`,
          outcome: 'denied',
        });
        return { ok: false, error: { code: check.code, ...(check.details ? { details: check.details } : {}) } };
      }
      effectiveInput = check.normalizedInput;
      privilegeElevation = check.privilegeElevation;
    }
    if (action.startsWith('projects.snippets.')) {
      effectiveInput = { ...effectiveInput, legacySnippets: !caps.has('project-snippets-v2') };
    }

    if (action === 'hostUpdates.install') {
      effectiveInput = { ...effectiveInput, _deviceName: device.deviceName };
    }

    if (action === 'conversations.send' && Object.hasOwn(effectiveInput, 'clientContext')) {
      const { clientContext: rawClientContext, ...restInput } = effectiveInput;
      const isMobileClient = device.clientKind !== 'desktop';
      const normalizedContext = isMobileClient ? normalizeMobileClientContext(rawClientContext) : null;
      effectiveInput = normalizedContext ? { ...restInput, clientContext: normalizedContext } : restInput;
    }

    if (
      (action === 'conversations.send' || action === 'runs.steerActive') &&
      Object.hasOwn(effectiveInput, 'voiceDictation')
    ) {
      const { voiceDictation: rawVoiceDictation, ...restInput } = effectiveInput;
      effectiveInput = rawVoiceDictation === true ? { ...restInput, voiceDictation: true } : restInput;
    }

    const execute = async (): Promise<HostResponse> => {
      const nativeResult = await executeGatewayNativeAction(action, effectiveInput, device, policy);
      let response: HostResponse;
      if (nativeResult) {
        response = nativeResult;
      } else {
        const forwardedInput: Data =
          kind === 'write' ||
          action === 'bots.list' ||
          action === 'bots.get' ||
          action === 'groupChats.list' ||
          action === 'groupChats.get' ||
          action === 'sidebarPrefs.get' ||
          action === 'conversations.list' ||
          action === 'conversations.context' ||
          action === 'conversations.deletePreview' ||
          action === 'conversations.rewindPreview' ||
          action === 'conversations.exportMarkdown' ||
          action === 'groupChats.sessions.list' ||
          action === 'schedules.list' ||
          action === 'schedules.occurrences' ||
          action === 'skills.listForExecutor' ||
          action.startsWith('memory.') ||
          action.startsWith('workspace.') ||
          action.startsWith('projects.')
            ? {
                ...effectiveInput,
                origin: buildAuthoritativeOrigin(device, policy),
              }
            : effectiveInput;
        try {
          response = await deps.invokeHostAction(action, forwardedInput);
        } catch (error) {
          if (error instanceof HostError) {
            const safeDetails =
              error.details !== undefined ? (projectRemoteResult('__error__', error.details) as Data) : undefined;
            return {
              ok: false,
              error: { code: error.code, ...(safeDetails !== undefined ? { details: safeDetails } : {}) },
            };
          }
          return { ok: false, error: { code: 'APPLICATION_ERROR' } };
        }
      }

      if (kind === 'write') {
        if (response.ok) {
          autoGrantCreatedDelegatedEntity({
            action,
            input: sanitizedInput,
            value: response.value,
            policy,
            aclStore,
            notifyAclChanged,
          });
        }
        if (action === 'attention.respond' || action === 'attention.cancelRequest') {
          recordAttentionGatewayAudit({
            audit: deps.audit,
            store: deps.store,
            deviceId: device.deviceId,
            deviceName: device.deviceName,
            action,
            input: sanitizedInput,
            ok: response.ok,
            locationRequestType: DEVICE_LOCATION_REQUEST_TYPE,
          });
        } else if (
          action === 'conversations.send' ||
          action === 'flows.start' ||
          action === 'flows.rerun' ||
          action === 'schedules.runNow'
        ) {
          // Never log conversation body or user prompt text in audit logs.
          deps.audit?.record({
            deviceId: device.deviceId,
            deviceName: device.deviceName,
            event: 'run.started',
            action,
            summary: `Triggered ${action}`,
            outcome: response.ok ? 'ok' : 'error',
          });
        } else if (action.startsWith('hostUpdates.')) {
          const auditEvent =
            action === 'hostUpdates.check'
              ? 'host_update.checked'
              : action === 'hostUpdates.download'
                ? 'host_update.downloaded'
                : action === 'hostUpdates.cancelPendingRestart'
                  ? 'host_update.drain_cancelled'
                  : 'host_update.install_requested';
          const cleanVer =
            typeof sanitizedInput.expectedVersion === 'string'
              ? sanitizedInput.expectedVersion
                  .replace(/[\r\n\t\x00-\x1f]/g, '')
                  .trim()
                  .slice(0, 64)
              : '';
          const targetVer = cleanVer ? ` v${cleanVer}` : '';
          const modeLabel =
            sanitizedInput.mode === 'now'
              ? sanitizedInput.confirmForce === true
                ? ' (now, force)'
                : ' (now)'
              : sanitizedInput.mode === 'when_idle'
                ? ' (when_idle)'
                : '';
          deps.audit?.record({
            deviceId: device.deviceId,
            deviceName: device.deviceName,
            route: device.transportMode,
            event: auditEvent,
            action,
            summary: `Remote host update ${action}${targetVer}${modeLabel}`,
            outcome: response.ok ? 'ok' : 'error',
          });
        } else if (privilegeElevation) {
          const val =
            response.ok && response.value && typeof response.value === 'object' && !Array.isArray(response.value)
              ? (response.value as { id?: unknown; name?: unknown })
              : undefined;
          const entityId =
            (typeof val?.id === 'string' && val.id.trim() ? val.id.trim() : undefined) ?? privilegeElevation.entityId;
          const entityName =
            (typeof val?.name === 'string' && val.name.trim() ? val.name.trim() : undefined) ??
            privilegeElevation.entityName;
          const entityLabel = privilegeElevation.entityKind === 'flow' ? 'Flow' : 'BOT';
          const targetLabel = entityName ? `"${entityName}"` : (entityId ?? 'entity');
          const auditSummary = `Elevated ${entityLabel} ${targetLabel}: ${privilegeElevation.summary}`;
          deps.audit?.record({
            deviceId: device.deviceId,
            deviceName: device.deviceName,
            route: device.transportMode,
            event: 'privilege.elevated',
            action,
            summary: auditSummary,
            outcome: response.ok ? 'ok' : 'error',
          });
          if (response.ok && privilegeElevation.requiresHostNotice) {
            try {
              const noticeEvent: RemotePrivilegeElevationEvent = {
                deviceId: device.deviceId,
                deviceName: device.deviceName,
                clientKind: device.clientKind,
                route: device.transportMode,
                action,
                entityKind: privilegeElevation.entityKind,
                ...(entityId ? { entityId } : {}),
                ...(entityName ? { entityName } : {}),
                fields: privilegeElevation.fields,
                summary: privilegeElevation.summary,
              };
              const desktopLang = deps.store.get<Item & { language?: string }>(
                STORE_TABLES.settings,
                'desktop',
              )?.language;
              const alert = persistPrivilegeElevationAlert(deps.store, noticeEvent, desktopLang ?? 'en', now());
              deps.onPrivilegeElevated?.({ ...noticeEvent, alertId: alert.id });
            } catch {
              // Best-effort host security notice must never fail an already committed write.
            }
          }
        } else if (sanitizedInput.confirmedHighRisk === true) {
          deps.audit?.record({
            deviceId: device.deviceId,
            deviceName: device.deviceName,
            event: 'high_risk.confirmed',
            action,
            summary: `Confirmed high-risk action ${action}`,
            outcome: response.ok ? 'ok' : 'error',
          });
        }
      }

      if (!response.ok) {
        const err = response.error;
        const safeDetails =
          err.details !== undefined ? (projectRemoteResult('__error__', err.details) as Data) : undefined;
        return {
          ok: false,
          error: {
            ...err,
            ...(safeDetails !== undefined ? { details: safeDetails } : {}),
          },
        };
      }
      const blockedAfter = getDeviceBlockedCode(device.deviceId);
      if (blockedAfter) {
        return { ok: false, error: { code: blockedAfter } };
      }
      // Write RPCs (e.g. `remote.botCreate` auto-granting a dedicated BOT) can legitimately bump
      // ACL revisions while committing; only discard stale in-flight read results on revision drift.
      if (kind !== 'write' && !accessRevisions.isCurrent(device.deviceId, capturedAccessRevision)) {
        return { ok: false, error: { code: 'ACCESS_REVISION_STALE' } };
      }
      if (kind === 'write') {
        bumpSyncRevision();
        if (
          action === 'remote.botCreate' ||
          action === 'remote.botUpdate' ||
          action === 'remote.botArchive' ||
          action === 'remote.botRestore' ||
          action === 'remote.botDelete' ||
          action.startsWith('botGroups.') ||
          action.startsWith('sidebarPrefs.') ||
          action === 'groupChats.save' ||
          action === 'groupChats.updateMembers' ||
          action === 'groupChats.archive' ||
          action === 'groupChats.restore' ||
          action === 'groupChats.delete' ||
          action === 'groupChats.createFromBot'
        ) {
          eventBus.emitSidebarChanged();
        } else if (
          action === 'flows.setPaused' ||
          action === 'flows.saveLayout' ||
          action === 'flows.applyOps' ||
          action === 'flows.rollbackVersion' ||
          action === 'flows.builder.send' ||
          action === 'flows.retrospective.apply' ||
          action === 'flows.retrospective.rollback' ||
          action === 'flows.retrospective.dismiss' ||
          action === 'flows.retrospective.undo' ||
          action === 'flows.retrospective.trigger' ||
          action === 'flows.importFile'
        ) {
          const val = response.value as
            | { id?: string; flow?: { id?: string }; suggestion?: { flowId?: string }; message?: { flowId?: string } }
            | undefined;
          const fid =
            val?.id ??
            val?.flow?.id ??
            val?.suggestion?.flowId ??
            val?.message?.flowId ??
            (typeof sanitizedInput.flowId === 'string' ? sanitizedInput.flowId : undefined);
          eventBus.emitFlowsOverview('flow.run.changed', { ...(fid ? { flowId: fid } : {}) });
        } else if (action === 'schedules.runNow') {
          const sid =
            typeof sanitizedInput.id === 'string'
              ? sanitizedInput.id
              : typeof sanitizedInput.scheduleId === 'string'
                ? sanitizedInput.scheduleId
                : undefined;
          const val = response.value as { id?: string; runId?: string } | undefined;
          const runId =
            typeof val?.runId === 'string' && val.runId.trim()
              ? val.runId.trim()
              : typeof val?.id === 'string' && val.id.trim()
                ? val.id.trim()
                : undefined;
          eventBus.emitFlowsOverview('schedule.changed', {
            ...(sid ? { scheduleId: sid } : {}),
            ...(runId ? { runId } : {}),
            ...(!isOwnerPolicy(policy) ? { principalId: policy.id } : {}),
          });
        }
        if (
          caps.has('delta-sync-v1') &&
          (action === 'conversations.send' ||
            action === 'conversations.retry' ||
            action === 'conversations.editAndResend' ||
            action === 'runs.steerActive' ||
            action === 'runs.promoteQueuedToSteer' ||
            action === 'runs.splitQueuedToNewSession' ||
            action === 'runs.resumePausedQueue' ||
            action === 'runs.queue.pause' ||
            action === 'runs.queue.resume' ||
            action === 'runs.queue.merge' ||
            action === 'followUps.respond' ||
            action === 'flows.start' ||
            action === 'flows.rerun' ||
            action === 'flows.handoffToBot' ||
            action === 'flows.retrospective.trigger' ||
            action === 'flows.retrospective.handoffToBot' ||
            action === 'groupChats.send' ||
            action === 'groupChats.retry' ||
            action === 'schedules.runNow' ||
            action === 'memory.curateNow' ||
            action === 'proactive.runCheckNow' ||
            action === 'proactive.bootstrapNow' ||
            action === 'proactive.feedbackAction' ||
            action === 'attention.respond' ||
            action === 'remote.switchOfferRespond' ||
            action === 'inbox.batchAction')
        ) {
          const autoTopics: RemoteTopic[] = [...extractRunTopicsFromResult(action, response.value)];
          if (action === 'proactive.feedbackAction' || action === 'followUps.respond') {
            const valBotId =
              response.value && typeof response.value === 'object'
                ? (response.value as { botId?: unknown }).botId
                : undefined;
            const targetBotId =
              typeof valBotId === 'string' && valBotId.trim()
                ? valBotId.trim()
                : typeof sanitizedInput.botId === 'string' && sanitizedInput.botId.trim()
                  ? sanitizedInput.botId.trim()
                  : undefined;
            if (targetBotId) {
              autoTopics.push(`bot:${targetBotId}:sessions`);
            }
          }
          if (action === 'remote.switchOfferRespond' && response.value && typeof response.value === 'object') {
            const val = response.value as { botId?: unknown; runId?: unknown };
            let targetBotId = typeof val.botId === 'string' && val.botId.trim() ? val.botId.trim() : undefined;
            if (!targetBotId && typeof val.runId === 'string' && val.runId.trim()) {
              const spawnedRun = deps.store.get<Run>(STORE_TABLES.runs, val.runId.trim());
              if (spawnedRun?.request.executor.kind === 'bot' && spawnedRun.request.executor.id) {
                targetBotId = spawnedRun.request.executor.id;
              }
            }
            if (targetBotId) {
              autoTopics.push(`bot:${targetBotId}:sessions`);
            }
          }
          if (action === 'attention.respond') {
            const attId =
              typeof sanitizedInput.attentionId === 'string' && sanitizedInput.attentionId.trim()
                ? sanitizedInput.attentionId.trim()
                : undefined;
            const attRecord = attId
              ? deps.store.get<Item & { runId?: string; kind?: string; details?: Record<string, unknown> }>(
                  STORE_TABLES.attention_requests,
                  attId,
                )
              : undefined;
            const runRecord =
              typeof attRecord?.runId === 'string' && attRecord.runId.trim()
                ? deps.store.get<Run>(STORE_TABLES.runs, attRecord.runId.trim())
                : undefined;
            const isNonBlockingInput = attRecord?.kind === 'input' && attRecord.details?.nonBlocking === true;
            if (runRecord && (isOwnerPolicy(policy) || resolveRunAccess(deps.store, policy, runRecord).readable)) {
              if (!isNonBlockingInput) {
                autoTopics.push(`run:${runRecord.id}`);
              }
              if (runRecord.request.trigger === 'group_message' && runRecord.request.target.groupChatId) {
                autoTopics.push(`group:${runRecord.request.target.groupChatId}:sessions`);
              } else {
                const effectiveBotId =
                  runRecord.request.executor.kind === 'bot' && runRecord.request.executor.id
                    ? runRecord.request.executor.id
                    : typeof attRecord?.details?.rootBotId === 'string' && attRecord.details.rootBotId.trim()
                      ? attRecord.details.rootBotId.trim()
                      : undefined;
                if (effectiveBotId) {
                  autoTopics.push(`bot:${effectiveBotId}:sessions`);
                }
              }
            }
          }
          if (
            (action === 'flows.handoffToBot' || action === 'flows.retrospective.handoffToBot') &&
            response.value &&
            typeof response.value === 'object'
          ) {
            const val = response.value as { targetKind?: unknown; botId?: unknown; groupChatId?: unknown };
            if (val.targetKind === 'group' && typeof val.groupChatId === 'string' && val.groupChatId.trim()) {
              autoTopics.push(`group:${val.groupChatId.trim()}:sessions`);
            } else if (typeof val.botId === 'string' && val.botId.trim()) {
              autoTopics.push(`bot:${val.botId.trim()}:sessions`);
            }
          }
          const authorizedAutoTopics = autoTopics.filter((topic) => {
            if (topic.startsWith('run:') && !deps.store.get<Run>(STORE_TABLES.runs, topic.slice(4))) {
              // Newly spawned run returned by this already-authorized RPC may not be persisted in stubbed
              // or deferred stores; eventBus.emitRunEvent still enforces per-device resolveRunAccess.
              return true;
            }
            return aclEnforcer.authorizeTopic(policy, topic);
          });
          if (authorizedAutoTopics.length > 0) {
            eventBus.subscribeIfRoom(device.deviceId, authorizedAutoTopics);
          }
        }
      }
      if (caps.has('delta-sync-v1') && action === 'projects.watchStart') {
        const pid =
          (response.value && typeof response.value === 'object'
            ? (response.value as { projectId?: unknown }).projectId
            : undefined) ?? sanitizedInput.projectId;
        if (typeof pid === 'string' && pid.trim()) {
          const topic: RemoteTopic = `project:${pid.trim()}:fs`;
          if (aclEnforcer.authorizeTopic(policy, topic)) {
            eventBus.subscribeIfRoom(device.deviceId, [topic]);
          }
        }
      }
      const scoped = aclEnforcer.filterRpcResult(policy, action, sanitizedInput, response.value);
      let projectionOptions: { grantedToolNames?: ReadonlySet<string> } | undefined;
      if (action === 'tools.list' || action === 'tools.setEnabled') {
        const nowMs = now();
        const grantedToolNames = new Set<string>();
        for (const grant of deps.store.list<
          Item & { toolName?: string; revoked?: boolean; expiresAt?: number; ruleId?: string; purpose?: string }
        >(STORE_TABLES.grants)) {
          if (grant.revoked === true) continue;
          if (typeof grant.expiresAt === 'number' && grant.expiresAt <= nowMs) continue;
          if (grant.ruleId || grant.purpose) continue;
          if (typeof grant.toolName === 'string' && grant.toolName) {
            grantedToolNames.add(grant.toolName);
          }
        }
        if (grantedToolNames.size > 0) {
          projectionOptions = { grantedToolNames };
        }
      }
      const rewrittenScoped = rewriteRemotePayloadProjectLinks(deps.store, policy, action, sanitizedInput, scoped, {
        dataRoot: deps.stagingRoot,
      });
      let projected = projectRemoteResult(action, rewrittenScoped, projectionOptions);
      let encodedBytes: number | undefined;
      if (
        action === 'conversations.page' &&
        sanitizedInput.beforeSeq === undefined &&
        projected &&
        typeof projected === 'object' &&
        !Array.isArray(projected)
      ) {
        const serializedBase = JSON.stringify(projected);
        const etag = computePayloadEtagFromJson(serializedBase);
        if (typeof sanitizedInput.ifNoneMatch === 'string' && sanitizedInput.ifNoneMatch === etag) {
          return { ok: true, value: { unchanged: true, etag } };
        }
        const hadEtag = Object.hasOwn(projected, 'etag');
        projected = { ...(projected as Record<string, unknown>), etag };
        if (!hadEtag) encodedBytes = Buffer.byteLength(serializedBase, 'utf8') + (serializedBase === '{}' ? 25 : 26);
      }
      // Leave headroom for AES-256-GCM tag, base64url expansion (~4/3x), WirePacket, and RelayEnvelope JSON escaping
      // so responses never exceed the relay's 1 MiB MAX_FRAME_BYTES ceiling and get silently dropped.
      const maxPlaintextResultBytes = Math.min(MAX_FRAME_BYTES, 700 * 1024);
      const finalBytes = encodedBytes ?? Buffer.byteLength(JSON.stringify(projected ?? null), 'utf8');
      if (finalBytes > maxPlaintextResultBytes) {
        return {
          ok: false,
          error: {
            code: 'PAYLOAD_TOO_LARGE',
            details: { maxBytes: maxPlaintextResultBytes, actualBytes: finalBytes },
          },
        };
      }
      return { ok: true, value: projected };
    };

    // Per-device single-flight coalescing driven directly by ActionContract metadata,
    // partitioned by monotonic peer access revision so revoked peers never reuse or resurrect cached reads.
    if (contract.kind === 'read' && contract.coalescable) {
      const key = `${device.deviceId}:${capturedAccessRevision}:${policy.id}:${policy.version}:${action}:${JSON.stringify(sanitizedInput)}`;
      const inflight = inflightReads.get(key);
      if (inflight) return inflight;
      const promise = execute().finally(() => {
        if (inflightReads.get(key) === promise) inflightReads.delete(key);
      });
      inflightReads.set(key, promise);
      return promise;
    }

    return execute();
  }

  async function handleMessage(
    device: RemoteDeviceContext,
    message: RemoteMessage,
    send: (reply: RemoteMessage) => void,
  ): Promise<void> {
    if (message.kind === 'session.hello') {
      const blockedBeforeHello = getDeviceBlockedCode(device.deviceId);
      if (blockedBeforeHello) {
        send({
          kind: 'rpc.result',
          id: 'session.hello',
          ok: false,
          error: { code: blockedBeforeHello },
        });
        return;
      }
      const minClientVersion = deps.minClientVersion ?? MIN_SUPPORTED_MOBILE_VERSION;
      const compat = evaluateHandshakeCompatibility({
        hostProtocolVersion: REMOTE_PROTOCOL_VERSION,
        clientProtocolVersion: message.protocolVersion,
        hostVersion: deps.hostVersion,
        clientVersion: message.appVersion,
        minClientVersion,
        minHostVersion: message.minHostVersion,
      });
      if (!compat.compatible) {
        send({
          kind: 'rpc.result',
          id: 'session.hello',
          ok: false,
          error: {
            code: compat.code,
            details: {
              hostProtocolVersion: REMOTE_PROTOCOL_VERSION,
              clientProtocolVersion: message.protocolVersion,
              hostVersion: deps.hostVersion,
              clientVersion: message.appVersion,
              minClientVersion,
              ...(message.minHostVersion ? { minHostVersion: message.minHostVersion } : {}),
              direction: compat.direction,
              requiredVersion: compat.requiredVersion,
            },
          },
        });
        return;
      }
      const agreed = new Set<string>();
      for (const cap of message.capabilities) {
        if (hostCapabilities.has(cap)) agreed.add(cap);
      }
      const hostHash = computeAllowlistHash(agreed);
      const identity = await deps.getHostIdentity();
      const blockedAfterHello = getDeviceBlockedCode(device.deviceId);
      if (blockedAfterHello) {
        send({
          kind: 'rpc.result',
          id: 'session.hello',
          ok: false,
          error: { code: blockedAfterHello },
        });
        return;
      }
      if (device.sessionToken) {
        activeSessionTokens.set(device.deviceId, device.sessionToken);
      } else {
        activeSessionTokens.delete(device.deviceId);
      }
      deviceCapabilities.set(device.deviceId, agreed);
      eventBus.registerSink(device.deviceId, (ev) => send(ev), device.transportMode, agreed);
      const policy = resolvePolicyForDevice(device);
      const liveLanHints = (deps.getLanHints?.() ?? [])
        .filter((item) => typeof item === 'string' && item.trim().length > 0)
        .slice(0, 8);
      // Strict M18 privacy gate: only disclose virtual LAN / Tailscale / custom overlay endpoints
      // to Owner devices or non-owner principals explicitly granted `allowOverlayDirect`.
      const liveOverlayHints =
        isOwnerPolicy(policy) || policy.capabilities.allowOverlayDirect === true
          ? (deps.getOverlayHints?.(policy) ?? [])
              .filter((item) => typeof item === 'string' && item.trim().length > 0)
              .slice(0, 8)
          : [];
      const liveRelayEndpoint = agreed.has(RELAY_MIGRATE_CAPABILITY)
        ? relayMigrationHooks?.getRelayEndpoint()
        : undefined;
      send({
        kind: 'session.ready',
        protocolVersion: REMOTE_PROTOCOL_VERSION,
        hostId: identity.hostId,
        hostName: identity.hostName,
        hostVersion: deps.hostVersion,
        ...(deps.hostCommit ? { hostCommit: deps.hostCommit } : {}),
        minClientVersion,
        allowlistHash: hostHash,
        allowlistMatched: hostHash === message.allowlistHash,
        capabilities: [...agreed],
        serverTime: now(),
        effectiveAcl: projectEffectiveAcl(policy, deps.store),
        ...(liveLanHints[0] ? { lanHint: liveLanHints[0], lanHints: liveLanHints } : {}),
        ...(liveOverlayHints.length > 0 ? { overlayHints: liveOverlayHints } : {}),
        ...(liveRelayEndpoint ? { relayEndpoint: liveRelayEndpoint } : {}),
      });
      return;
    }

    if (message.kind === 'topic.subscribe') {
      if (!deps.isEnabled()) {
        send({ kind: 'rpc.result', id: message.id, ok: false, error: { code: 'REMOTE_DISABLED' } });
        return;
      }
      const blocked = getDeviceBlockedCode(device.deviceId);
      if (blocked) {
        send({ kind: 'rpc.result', id: message.id, ok: false, error: { code: blocked } });
        return;
      }
      const policy = resolvePolicyForDevice(device);
      for (const topic of message.topics) {
        if (!aclEnforcer.authorizeTopic(policy, topic)) {
          send({
            kind: 'rpc.result',
            id: message.id,
            ok: false,
            error: { code: 'ACL_FORBIDDEN', details: { topic } },
          });
          return;
        }
      }
      try {
        const topics = eventBus.subscribe(device.deviceId, (ev) => send(ev), message.topics);
        send({ kind: 'rpc.result', id: message.id, ok: true, value: { topics } });
      } catch (error) {
        const code = error instanceof RemoteProtocolError ? error.code : 'APPLICATION_ERROR';
        const details = error instanceof RemoteProtocolError ? error.details : undefined;
        send({ kind: 'rpc.result', id: message.id, ok: false, error: { code, ...(details ? { details } : {}) } });
      }
      return;
    }

    if (message.kind === 'topic.unsubscribe') {
      const topics = eventBus.unsubscribe(device.deviceId, message.topics);
      send({ kind: 'rpc.result', id: message.id, ok: true, value: { topics } });
      return;
    }

    if (message.kind === 'bulk.chunk') {
      if (!deps.isEnabled()) {
        send({
          kind: 'bulk.ack',
          transferId: message.transferId,
          receivedIndex: message.index,
          ok: false,
          errorCode: 'REMOTE_DISABLED',
        });
        return;
      }
      const blocked = getDeviceBlockedCode(device.deviceId);
      if (blocked) {
        send({
          kind: 'bulk.ack',
          transferId: message.transferId,
          receivedIndex: message.index,
          ok: false,
          errorCode: blocked,
        });
        return;
      }
      const ack = transferManager.ingestChunk(device.deviceId, message);
      send(ack);
      return;
    }

    if (message.kind === 'rpc.invoke') {
      const result = await dispatchInvoke(device, message.action, message.input ?? {});
      if (result.ok) {
        send({ kind: 'rpc.result', id: message.id, ok: true, value: result.value });
      } else {
        send({ kind: 'rpc.result', id: message.id, ok: false, error: result.error });
      }
    }
  }

  function applyLiveAclToDevice(deviceId: string): void {
    const policy = resolvePolicyForDevice({ deviceId });
    eventBus.evictUnauthorizedTopics(deviceId, (topic) => aclEnforcer.authorizeTopic(policy, topic));
    transferManager.cancelUnauthorizedTransfers(deviceId, {
      allowUploadOwner: (owner) => {
        if (!policy.capabilities.attachmentUpload) return false;
        if (owner.kind === 'bot') return isBotWritable(getBotGrantMode(policy, owner.id));
        if (owner.kind === 'project') return isProjectCollaborator(getProjectGrantMode(policy, owner.id));
        return getFlowGrantMode(policy, owner.id) === 'run';
      },
      allowDownloadRun: (runId) => {
        if (!policy.capabilities.artifactDownload) return false;
        const run = deps.store.get<Run>(STORE_TABLES.runs, runId);
        return Boolean(run && resolveRunAccess(deps.store, policy, run).readable);
      },
      allowDownloadAttachment: (owner) =>
        policy.capabilities.artifactDownload &&
        (owner.kind === 'bot' ? getBotGrantMode(policy, owner.id) : getFlowGrantMode(policy, owner.id)) !== 'none',
      allowDownloadProject: (projectId) =>
        policy.capabilities.artifactDownload && getProjectGrantMode(policy, projectId) !== 'none',
      allowDownloadWorkspaceBot: (botId) =>
        isOwnerPolicy(policy) || (policy.capabilities.artifactDownload && getBotGrantMode(policy, botId) !== 'none'),
    });
    eventBus.emitAclUpdated(deviceId, projectEffectiveAcl(policy, deps.store));
  }

  function notifyAclChanged(principalId?: string): void {
    bumpSyncRevision();
    accessRevisions.bumpGlobal();
    for (const deviceId of eventBus.connectedDeviceIds()) {
      const devPrincipal = resolvePrincipalIdForDevice({ deviceId });
      if (!principalId || devPrincipal === principalId) {
        accessRevisions.bumpPeer(deviceId, 'acl_changed');
        applyLiveAclToDevice(deviceId);
      }
    }
  }

  function notifyDeviceAclChanged(deviceId: string): void {
    accessRevisions.bumpPeer(deviceId, 'device_acl_changed');
    applyLiveAclToDevice(deviceId);
  }

  function setRelayMigrationHooks(
    hooks:
      | {
          getRelayEndpoint: () => RelayEndpointDescriptor | undefined;
          onRelayMigrationAck: (deviceId: string, ack: RelayMigrationAckPayload) => void;
        }
      | undefined,
  ): void {
    relayMigrationHooks = hooks;
  }

  function notifyRelayEndpointChanged(
    relayEndpoint: RelayEndpointDescriptor,
    migrationId: string,
    cutoverImminent: boolean,
  ): { notifiedDeviceIds: string[]; legacyDeviceIds: string[] } {
    const notifiedDeviceIds: string[] = [];
    const legacyDeviceIds: string[] = [];
    for (const deviceId of eventBus.connectedDeviceIds()) {
      const caps = deviceCapabilities.get(deviceId);
      if (caps?.has(RELAY_MIGRATE_CAPABILITY)) {
        if (eventBus.emitRelayEndpointUpdated(deviceId, { migrationId, relayEndpoint, cutoverImminent })) {
          notifiedDeviceIds.push(deviceId);
        }
      } else {
        legacyDeviceIds.push(deviceId);
      }
    }
    return { notifiedDeviceIds, legacyDeviceIds };
  }

  function disconnectDevice(deviceId: string, expectedSessionToken?: symbol): void {
    if (expectedSessionToken !== undefined) {
      const currentToken = activeSessionTokens.get(deviceId);
      if (currentToken !== undefined && currentToken !== expectedSessionToken) {
        return;
      }
    }
    activeSessionTokens.delete(deviceId);
    accessRevisions.bumpPeer(deviceId, 'disconnected');
    deviceCapabilities.delete(deviceId);
    eventBus.disconnectDevice(deviceId);
    transferManager.cancelDeviceTransfers(deviceId);
    deps.onDeviceDisconnected?.(deviceId);
  }

  function disconnectAllDevices(): void {
    accessRevisions.bumpGlobal();
    for (const deviceId of eventBus.connectedDeviceIds()) {
      disconnectDevice(deviceId);
    }
  }

  function close(): void {
    activeSessionTokens.clear();
    deviceCapabilities.clear();
    inflightReads.clear();
    eventBus.close();
    transferManager.close();
  }

  return {
    aclStore,
    accessRevisions,
    eventBus,
    transfers: transferManager,
    bumpSyncRevision,
    dispatchInvoke,
    handleMessage,
    notifyAclChanged,
    notifyDeviceAclChanged,
    setRelayMigrationHooks,
    notifyRelayEndpointChanged,
    disconnectDevice,
    disconnectAllDevices,
    close,
  };
}

export type RemoteGateway = ReturnType<typeof createRemoteGateway>;
