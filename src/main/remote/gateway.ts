import { createHash } from 'node:crypto';
import {
  COALESCABLE_READ_ACTIONS,
  computeAllowlistHash,
  DEVICE_LOCATION_REQUEST_TYPE,
  evaluateHandshakeCompatibility,
  getRemoteActionKind,
  isValidPayloadValue,
  MAX_FRAME_BYTES,
  MIN_SUPPORTED_MOBILE_VERSION,
  MOBILE_ACTION_HANDOFF_CAPABILITY,
  MOBILE_CONTEXT_CAPABILITY,
  MOBILE_DEVICE_HANDOFF_CAPABILITY,
  normalizeMobileClientContext,
  REMOTE_PROTOCOL_VERSION,
  RemoteProtocolError,
  type RemoteMessage,
  type RemoteTopic,
} from '@tidehand/remote-protocol';
import { HostError, type Data, type HostResponse, type Item, type Run, type Store } from '../../shared/host';
import {
  createRemoteAclEnforcer,
  createRemoteAclStore,
  getBotGrantMode,
  getFlowGrantMode,
  isBotWritable,
  isOwnerPolicy,
  OWNER_PRINCIPAL_ID,
  projectEffectiveAcl,
  resolveRunAccess,
  type PrincipalAclPolicy,
  type PrincipalUsageReader,
  type RemoteAclStore,
} from './acl';
import type { RemoteAuditStore } from './audit';
import { REMOTE_DEVICES_TABLE, type RemoteClientKind, type RemoteDeviceRecord } from './devices';
import { createRemoteEventBus, type RemoteEventBus } from './event-bus';
import { evaluateRemoteGuardrail } from './guardrails';
import { projectRemoteResult } from './projector';
import type { RemotePushService } from './push';
import { createRemoteTransferManager, type RemoteTransferManager } from './transfer';
import { readSafeWorkspaceFile } from './workspace-read';

export interface RemoteDeviceContext {
  deviceId: string;
  deviceName: string;
  platform: string;
  clientKind?: RemoteClientKind;
  principalId?: string;
  transportMode?: 'lan' | 'overlay' | 'relay';
  capabilities?: ReadonlySet<string>;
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
  aclStore?: RemoteAclStore;
  readPrincipalUsage?: PrincipalUsageReader;
  now?: () => number;
  eventBus?: RemoteEventBus;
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
  const aclStore = deps.aclStore ?? createRemoteAclStore(deps.store, now);
  const aclEnforcer = createRemoteAclEnforcer({
    store: deps.store,
    aclStore,
    readUsage: deps.readPrincipalUsage,
    now,
  });
  const eventBus = deps.eventBus ?? createRemoteEventBus({ store: deps.store, aclStore });
  const transferManager: RemoteTransferManager = createRemoteTransferManager({
    store: deps.store,
    stagingRoot: deps.stagingRoot,
    invokeHostAction: deps.invokeHostAction,
    stageBuffer: deps.stageAttachmentBuffer,
    readArtifactBytes: deps.readArtifactBytes,
    readAttachmentBytes: deps.readAttachmentBytes,
    now,
  });
  const defaultCapabilities = deps.pushService
    ? [
        'diff-v1',
        'push-seal-v1',
        'voice-host-stt-v1',
        'sync-v1',
        'compress-v1',
        'no-redundant-ack-v1',
        'delta-sync-v1',
        'bot-groups-v1',
        'flow-groups-v1',
        'group-chat-v1',
        'mobile-manage-v1',
        'attachment-download-v1',
        'search-v1',
        'usage-v1',
        'capabilities-manage-v1',
        MOBILE_CONTEXT_CAPABILITY,
        MOBILE_DEVICE_HANDOFF_CAPABILITY,
        'composer-ux-v1',
        'library-v1',
        'proactive-v1',
        'webhook-remote-v1',
        'memory-lifecycle-v1',
        'unified-inbox-v1',
        'settings-overview-v1',
        'onboarding-v1',
        'device-oauth-v1',
        MOBILE_ACTION_HANDOFF_CAPABILITY,
      ]
    : [
        'diff-v1',
        'voice-host-stt-v1',
        'sync-v1',
        'compress-v1',
        'no-redundant-ack-v1',
        'delta-sync-v1',
        'bot-groups-v1',
        'flow-groups-v1',
        'group-chat-v1',
        'mobile-manage-v1',
        'attachment-download-v1',
        'search-v1',
        'usage-v1',
        'capabilities-manage-v1',
        MOBILE_CONTEXT_CAPABILITY,
        MOBILE_DEVICE_HANDOFF_CAPABILITY,
        'composer-ux-v1',
        'library-v1',
        'proactive-v1',
        'webhook-remote-v1',
        'memory-lifecycle-v1',
        'unified-inbox-v1',
        'settings-overview-v1',
        'onboarding-v1',
        'device-oauth-v1',
        MOBILE_ACTION_HANDOFF_CAPABILITY,
      ];
  const hostCapabilities = new Set(deps.supportedCapabilities ?? defaultCapabilities);
  const deviceCapabilities = new Map<string, Set<string>>();
  const inflightReads = new Map<string, Promise<HostResponse>>();
  const startedAt = now();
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

  function computePayloadEtag(value: unknown): string {
    return createHash('sha256')
      .update(JSON.stringify(value ?? null), 'utf8')
      .digest('hex')
      .slice(0, 16);
  }

  function extractRunTopicsFromResult(action: string, value: unknown): RemoteTopic[] {
    if (!value || typeof value !== 'object') return [];
    const obj = value as Record<string, unknown>;
    const ids = new Set<string>();
    if (typeof obj.runId === 'string' && obj.runId.trim()) ids.add(obj.runId.trim());
    if (obj.run && typeof obj.run === 'object' && typeof (obj.run as { id?: unknown }).id === 'string') {
      const id = (obj.run as { id: string }).id.trim();
      if (id) ids.add(id);
    }
    if ((action === 'flows.start' || action === 'flows.rerun') && typeof obj.id === 'string' && obj.id.trim()) {
      ids.add(obj.id.trim());
    }
    if (Array.isArray(obj.runIds)) {
      for (const entry of obj.runIds) {
        if (typeof entry === 'string' && entry.trim()) ids.add(entry.trim());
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

  async function executeGatewayNativeAction(
    action: string,
    input: Data,
    device: RemoteDeviceContext,
    policy: PrincipalAclPolicy,
  ): Promise<HostResponse | undefined> {
    if (action === 'remote.hostSummary') {
      return { ok: true, value: buildEnrichedHostSummary(policy) };
    }

    if (action === 'conversations.openBot') {
      const botId = typeof input.botId === 'string' ? input.botId.trim() : '';
      if (!botId) return { ok: false, error: { code: 'INVALID_INPUT', details: { field: 'botId' } } };
      const limit =
        typeof input.limit === 'number' && Number.isFinite(input.limit)
          ? Math.max(1, Math.min(200, Math.floor(input.limit)))
          : 50;
      const requestedSessionId =
        typeof input.sessionId === 'string' && input.sessionId.trim() ? input.sessionId.trim() : undefined;

      const sessionsRes = await deps.invokeHostAction('conversations.list', { botId }).catch(() => ({
        ok: false as const,
        error: { code: 'APPLICATION_ERROR' },
      }));
      if (!sessionsRes.ok) return sessionsRes;
      const scopedSessions = aclEnforcer.filterRpcResult(policy, 'conversations.list', { botId }, sessionsRes.value);
      const sessions = Array.isArray(scopedSessions) ? scopedSessions : [];
      const accessibleIds = new Set(
        sessions
          .map((item) =>
            item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string'
              ? (item as { id: string }).id
              : '',
          )
          .filter(Boolean),
      );
      const activeSessionId =
        requestedSessionId && accessibleIds.has(requestedSessionId)
          ? requestedSessionId
          : sessions[0] && typeof sessions[0] === 'object' && typeof (sessions[0] as { id?: unknown }).id === 'string'
            ? (sessions[0] as { id: string }).id
            : null;

      // Flush any buffered run deltas for this device before snapshotting `runs.list`
      // so coalesced stream frames never overlap with the returned `activeRuns` cursor.
      eventBus.flushDeviceRunDeltas(device.deviceId);

      const [pageRes, runsRes, turnChangesRes, controlActionsRes] = await Promise.all([
        activeSessionId
          ? deps.invokeHostAction('conversations.page', { botId, sessionId: activeSessionId, limit }).catch(() => ({
              ok: false as const,
              error: { code: 'APPLICATION_ERROR' },
            }))
          : Promise.resolve({ ok: true as const, value: null }),
        deps.invokeHostAction('runs.list', { botId, limit: 30 }).catch(() => ({
          ok: false as const,
          error: { code: 'APPLICATION_ERROR' },
        })),
        activeSessionId
          ? deps.invokeHostAction('turnChanges.list', { botId, sessionId: activeSessionId }).catch(() => ({
              ok: false as const,
              error: { code: 'APPLICATION_ERROR' },
            }))
          : Promise.resolve({ ok: true as const, value: [] }),
        activeSessionId
          ? deps.invokeHostAction('controlActions.list', { botId, sessionId: activeSessionId }).catch(() => ({
              ok: false as const,
              error: { code: 'APPLICATION_ERROR' },
            }))
          : Promise.resolve({ ok: true as const, value: [] }),
      ]);

      const scopedRuns = runsRes.ok ? aclEnforcer.filterRpcResult(policy, 'runs.list', { botId }, runsRes.value) : [];
      const activeRuns = Array.isArray(scopedRuns)
        ? scopedRuns.filter((r) => {
            if (!r || typeof r !== 'object') return false;
            const st = (r as { status?: unknown }).status;
            return (
              st === 'queued' ||
              st === 'preparing' ||
              st === 'running' ||
              st === 'waiting_approval' ||
              st === 'waiting_input'
            );
          })
        : [];
      const latestFailedRun = (() => {
        if (!activeSessionId || !Array.isArray(scopedRuns)) return null;
        const sessionRuns = scopedRuns
          .filter((r) => {
            if (!r || typeof r !== 'object') return false;
            const req = (r as { request?: { target?: { sessionId?: unknown } } }).request;
            return req?.target?.sessionId === activeSessionId;
          })
          .sort((a, b) => {
            const ta = Number((a as { createdAt?: unknown }).createdAt ?? 0);
            const tb = Number((b as { createdAt?: unknown }).createdAt ?? 0);
            return tb - ta;
          });
        const newest = sessionRuns[0] as { status?: unknown; error?: unknown } | undefined;
        if (!newest) return null;
        if ((newest.status === 'failed' || newest.status === 'interrupted') && typeof newest.error === 'string') {
          return newest;
        }
        return null;
      })();
      const scopedTurnChanges =
        activeSessionId && turnChangesRes.ok
          ? aclEnforcer.filterRpcResult(
              policy,
              'turnChanges.list',
              { botId, sessionId: activeSessionId },
              turnChangesRes.value,
            )
          : [];
      const scopedControlActions =
        activeSessionId && controlActionsRes.ok
          ? aclEnforcer.filterRpcResult(
              policy,
              'controlActions.list',
              { botId, sessionId: activeSessionId },
              controlActionsRes.value,
            )
          : [];
      const rawPage = pageRes.ok ? pageRes.value : null;
      const projectedPageForEtag = rawPage ? projectRemoteResult('conversations.page', rawPage) : null;
      const etag = projectedPageForEtag ? computePayloadEtag(projectedPageForEtag) : undefined;

      // Auto-subscribe to this BOT's session stream and any currently active runs.
      const autoTopics: RemoteTopic[] = [`bot:${botId}:sessions`];
      for (const r of activeRuns) {
        if (r && typeof r === 'object' && typeof (r as { id?: unknown }).id === 'string') {
          autoTopics.push(`run:${(r as { id: string }).id}`);
        }
      }
      eventBus.subscribeIfRoom(device.deviceId, autoTopics);

      return {
        ok: true,
        value: {
          sessions,
          activeSessionId,
          page: rawPage,
          ...(etag ? { etag } : {}),
          activeRuns,
          latestFailedRun,
          turnChanges: Array.isArray(scopedTurnChanges) ? scopedTurnChanges : [],
          controlActions: Array.isArray(scopedControlActions) ? scopedControlActions : [],
        },
      };
    }

    if (action === 'remote.syncSnapshot') {
      const sinceRevision =
        typeof input.sinceRevision === 'number' && Number.isInteger(input.sinceRevision) ? input.sinceRevision : 0;
      const sinceAclVersion =
        typeof input.sinceAclVersion === 'number' && Number.isInteger(input.sinceAclVersion)
          ? input.sinceAclVersion
          : -1;
      if (sinceRevision > 0 && sinceRevision === syncRevision && sinceAclVersion === policy.version) {
        return {
          ok: true,
          value: {
            unchanged: true,
            revision: syncRevision,
            aclVersion: policy.version,
          },
        };
      }
      const caps = device.capabilities ?? negotiatedCapabilities(device.deviceId);
      const includeBotGroups = caps.has('bot-groups-v1');
      const includeFlowGroups = caps.has('flow-groups-v1');
      const includeGroupChats = caps.has('group-chat-v1');
      const includeUnifiedInbox = caps.has('unified-inbox-v1');
      const [
        botsRes,
        flowsRes,
        schedulesRes,
        attRes,
        botGroupsRes,
        sidebarPrefsRes,
        groupChatsRes,
        flowGroupsRes,
        inboxRes,
      ] = await Promise.all([
        deps
          .invokeHostAction('bots.list', {})
          .catch(() => ({ ok: false as const, error: { code: 'APPLICATION_ERROR' } })),
        deps
          .invokeHostAction('flows.list', {})
          .catch(() => ({ ok: false as const, error: { code: 'APPLICATION_ERROR' } })),
        deps
          .invokeHostAction('schedules.list', {})
          .catch(() => ({ ok: false as const, error: { code: 'APPLICATION_ERROR' } })),
        deps
          .invokeHostAction('attention.list', {})
          .catch(() => ({ ok: false as const, error: { code: 'APPLICATION_ERROR' } })),
        includeBotGroups
          ? deps
              .invokeHostAction('botGroups.list', {})
              .catch(() => ({ ok: false as const, error: { code: 'APPLICATION_ERROR' } }))
          : Promise.resolve({ ok: false as const, error: { code: 'SKIPPED' } }),
        includeBotGroups
          ? deps
              .invokeHostAction('sidebarPrefs.get', { origin: buildAuthoritativeOrigin(device, policy) })
              .catch(() => ({ ok: false as const, error: { code: 'APPLICATION_ERROR' } }))
          : Promise.resolve({ ok: false as const, error: { code: 'SKIPPED' } }),
        includeGroupChats
          ? deps
              .invokeHostAction('groupChats.list', {})
              .catch(() => ({ ok: false as const, error: { code: 'APPLICATION_ERROR' } }))
          : Promise.resolve({ ok: false as const, error: { code: 'SKIPPED' } }),
        includeFlowGroups
          ? deps
              .invokeHostAction('flowGroups.list', {})
              .catch(() => ({ ok: false as const, error: { code: 'APPLICATION_ERROR' } }))
          : Promise.resolve({ ok: false as const, error: { code: 'SKIPPED' } }),
        includeUnifiedInbox
          ? deps
              .invokeHostAction('inbox.snapshot', {
                includeResolved: false,
                limit: 80,
                origin: buildAuthoritativeOrigin(device, policy),
              })
              .catch(() => ({ ok: false as const, error: { code: 'APPLICATION_ERROR' } }))
          : Promise.resolve({ ok: false as const, error: { code: 'SKIPPED' } }),
      ]);
      const scopeAndProject = (act: string, res: HostResponse) => {
        if (!res.ok) return [];
        const scoped = aclEnforcer.filterRpcResult(policy, act, {}, res.value);
        const projected = projectRemoteResult(act, scoped);
        if (Array.isArray(projected)) return projected;
        if (
          act === 'schedules.list' &&
          projected &&
          typeof projected === 'object' &&
          Array.isArray((projected as { rules?: unknown }).rules)
        ) {
          const rulesList = (projected as { rules: unknown[] }).rules;
          const occurrencesList = Array.isArray((projected as { occurrences?: unknown[] }).occurrences)
            ? (projected as { occurrences: unknown[] }).occurrences
            : [];
          const latestBySchedule = new Map<string, Record<string, unknown>>();
          for (const rawOcc of occurrencesList) {
            if (!rawOcc || typeof rawOcc !== 'object') continue;
            const occ = rawOcc as Record<string, unknown>;
            const sid = typeof occ.scheduleId === 'string' ? occ.scheduleId : '';
            if (!sid) continue;
            const occTime = Number(occ.actualStartedAt ?? occ.scheduledForUtc ?? 0);
            const occNominal = typeof occ.nominalLocal === 'string' ? occ.nominalLocal : '';
            const prev = latestBySchedule.get(sid);
            const prevTime = prev ? Number(prev.actualStartedAt ?? prev.scheduledForUtc ?? 0) : -1;
            const prevNominal = prev && typeof prev.nominalLocal === 'string' ? prev.nominalLocal : '';
            if (!prev || occTime > prevTime || (occTime === prevTime && occNominal.localeCompare(prevNominal) > 0)) {
              latestBySchedule.set(sid, occ);
            }
          }
          return rulesList.map((rawRule) => {
            if (!rawRule || typeof rawRule !== 'object') return rawRule;
            const rule = rawRule as Record<string, unknown>;
            const sid = typeof rule.id === 'string' ? rule.id : '';
            const latest = sid ? latestBySchedule.get(sid) : undefined;
            if (!latest) return rule;
            const status = typeof latest.status === 'string' ? latest.status : 'claimed';
            const runStatus = typeof latest.runStatus === 'string' ? latest.runStatus : undefined;
            const lastOutcome =
              runStatus === 'failed'
                ? 'failed'
                : status === 'blocked' || status === 'missed' || status === 'skipped'
                  ? status
                  : runStatus === 'completed' || runStatus === 'succeeded'
                    ? 'succeeded'
                    : undefined;
            return {
              ...rule,
              ...(lastOutcome ? { lastOutcome } : {}),
              lastOccurrence: {
                status,
                ...(runStatus ? { runStatus } : {}),
                ...(typeof latest.nominalLocal === 'string' ? { nominalLocal: latest.nominalLocal } : {}),
                ...(typeof latest.actualStartedAt === 'number' ? { actualStartedAt: latest.actualStartedAt } : {}),
                ...(typeof latest.scheduledForUtc === 'number' ? { scheduledForUtc: latest.scheduledForUtc } : {}),
                ...(typeof latest.runId === 'string' ? { runId: latest.runId } : {}),
                ...(typeof latest.reason === 'string' ? { reason: latest.reason } : {}),
              },
            };
          });
        }
        return [];
      };
      return {
        ok: true,
        value: {
          unchanged: false,
          revision: syncRevision,
          aclVersion: policy.version,
          hostSummary: buildEnrichedHostSummary(policy),
          bots: scopeAndProject('bots.list', botsRes),
          flows: scopeAndProject('flows.list', flowsRes),
          schedules: scopeAndProject('schedules.list', schedulesRes),
          attentions: scopeAndProject('attention.list', attRes),
          ...(includeBotGroups
            ? {
                botGroups: scopeAndProject('botGroups.list', botGroupsRes),
                ...(sidebarPrefsRes.ok
                  ? { sidebarPrefs: projectRemoteResult('sidebarPrefs.get', sidebarPrefsRes.value) }
                  : {}),
              }
            : {}),
          ...(includeGroupChats
            ? {
                groupChats: scopeAndProject('groupChats.list', groupChatsRes),
              }
            : {}),
          ...(includeFlowGroups
            ? {
                flowGroups: scopeAndProject('flowGroups.list', flowGroupsRes),
              }
            : {}),
          ...(includeUnifiedInbox && inboxRes.ok
            ? {
                inboxSnapshot: projectRemoteResult(
                  'inbox.snapshot',
                  aclEnforcer.filterRpcResult(policy, 'inbox.snapshot', {}, inboxRes.value),
                ),
              }
            : {}),
        },
      };
    }

    if (action === 'remote.botSelectModel') {
      const botId = typeof input.botId === 'string' ? input.botId.trim() : '';
      if (!botId) return { ok: false, error: { code: 'INVALID_INPUT' } };
      const existing = deps.store.get<
        Item & {
          name: string;
          role: string;
          summary?: string;
          avatarColor?: string;
          avatar?: unknown;
          workspacePath?: string;
          permissionPolicy?: string;
          autoCompactThreshold?: number;
          starterPrompts?: string[];
          version: number;
        }
      >('bots', botId);
      if (!existing) return { ok: false, error: { code: 'BOT_NOT_FOUND' } };
      // Only update model selection; preserve existing permissionPolicy and workspacePath.
      return deps.invokeHostAction('bots.save', {
        id: existing.id,
        expectedVersion: input.expectedVersion ?? existing.version,
        name: existing.name,
        role: existing.role,
        selection: input.selection,
      });
    }

    if (action === 'remote.botCreate') {
      if (
        Object.hasOwn(input, 'workspacePath') ||
        Object.hasOwn(input, 'dedicatedPrincipalId') ||
        input.allowShell === true ||
        input.permissionPolicy === 'trusted'
      ) {
        return { ok: false, error: { code: 'REMOTE_PRIVILEGE_REQUIRED' } };
      }
      const owner = isOwnerPolicy(policy);
      const safePolicy = owner ? (input.permissionPolicy === 'ask' ? 'ask' : 'workspace_auto') : 'ask';
      const payload: Data = {
        name: input.name,
        role: input.role,
        permissionPolicy: safePolicy,
        allowShell: false,
      };
      if (typeof input.summary === 'string') payload.summary = input.summary;
      if (typeof input.avatarColor === 'string') payload.avatarColor = input.avatarColor;
      if (input.avatar !== undefined) payload.avatar = input.avatar;
      if (Array.isArray(input.starterPrompts)) payload.starterPrompts = input.starterPrompts;
      if (typeof input.allowWebSearch === 'boolean') payload.allowWebSearch = input.allowWebSearch;
      if (typeof input.autoCompactThreshold === 'number') payload.autoCompactThreshold = input.autoCompactThreshold;
      if (owner && typeof input.groupId === 'string' && input.groupId.trim()) payload.groupId = input.groupId.trim();
      if (Object.hasOwn(input, 'selection') && (owner || policy.capabilities.canSelectBotModel)) {
        payload.selection = input.selection;
      }
      if (!owner) {
        payload.dedicatedPrincipalId = policy.id;
      }

      const saved = await deps.invokeHostAction('bots.save', payload);
      if (!saved.ok) return saved;
      const created = saved.value as { id?: string; version?: number; workspacePath?: string } | undefined;
      let finalBot: unknown = saved.value;
      if (created?.id) {
        const wsRes = await deps
          .invokeHostAction('bots.ensureDefaultWorkspace', { botId: created.id })
          .catch(() => null);
        if (wsRes?.ok && wsRes.value) finalBot = wsRes.value;
        if (!owner) {
          let granted = false;
          let lastError: unknown;
          for (let attempt = 0; attempt < 3; attempt++) {
            try {
              const latestPolicy = aclStore.resolvePolicy(policy.id);
              aclStore.savePrincipal({
                id: latestPolicy.id,
                expectedVersion: latestPolicy.version,
                displayName: latestPolicy.displayName,
                preset: latestPolicy.preset,
                bots: {
                  ...latestPolicy.bots,
                  grants: {
                    ...latestPolicy.bots.grants,
                    [created.id]: 'dedicated',
                  },
                },
              });
              granted = true;
              break;
            } catch (error) {
              lastError = error;
              if (error instanceof HostError && error.code === 'VERSION_CONFLICT') {
                continue;
              }
              break;
            }
          }
          if (!granted) {
            // Compensate by removing the newly created BOT so failed ACL writes never leave an orphan BOT.
            try {
              deps.store.remove('bots', created.id);
            } catch {
              // Best-effort compensation rollback.
            }
            throw lastError instanceof Error ? lastError : new HostError('ACL_GRANT_FAILED');
          }
          notifyAclChanged(policy.id);
        }
      }
      return { ok: true, value: finalBot };
    }

    if (action === 'remote.botUpdate') {
      const botId =
        typeof input.botId === 'string' ? input.botId.trim() : typeof input.id === 'string' ? input.id.trim() : '';
      if (!botId) return { ok: false, error: { code: 'INVALID_INPUT', details: { field: 'botId' } } };
      if (
        Object.hasOwn(input, 'workspacePath') ||
        Object.hasOwn(input, 'dedicatedPrincipalId') ||
        input.allowShell === true ||
        input.permissionPolicy === 'trusted'
      ) {
        return { ok: false, error: { code: 'REMOTE_PRIVILEGE_REQUIRED' } };
      }
      const existing = deps.store.get<
        Item & {
          name: string;
          role: string;
          summary?: string;
          avatarColor?: string;
          avatar?: unknown;
          workspacePath?: string;
          permissionPolicy?: string;
          allowShell?: boolean;
          allowWebSearch?: boolean;
          autoCompactThreshold?: number;
          starterPrompts?: string[];
          selection?: unknown;
          groupId?: string;
          dedicatedPrincipalId?: string;
          version: number;
        }
      >('bots', botId);
      if (!existing) return { ok: false, error: { code: 'BOT_NOT_FOUND' } };

      const policyRank = (p?: string): number => (p === 'trusted' ? 2 : p === 'workspace_auto' ? 1 : 0);
      let nextPermissionPolicy = existing.permissionPolicy ?? 'workspace_auto';
      if (Object.hasOwn(input, 'permissionPolicy') && typeof input.permissionPolicy === 'string') {
        const requested = input.permissionPolicy;
        if (policyRank(requested) > policyRank(nextPermissionPolicy)) {
          return { ok: false, error: { code: 'REMOTE_PRIVILEGE_REQUIRED', details: { field: 'permissionPolicy' } } };
        }
        nextPermissionPolicy = requested;
      }

      const nextAllowShell =
        Object.hasOwn(input, 'allowShell') && input.allowShell === false ? false : existing.allowShell !== false;

      const owner = isOwnerPolicy(policy);
      const saveInput: Data = {
        id: existing.id,
        expectedVersion: input.expectedVersion ?? existing.version,
        name: Object.hasOwn(input, 'name') ? input.name : existing.name,
        role: Object.hasOwn(input, 'role') ? input.role : existing.role,
        summary: Object.hasOwn(input, 'summary') ? input.summary : existing.summary,
        avatarColor: Object.hasOwn(input, 'avatarColor') ? input.avatarColor : existing.avatarColor,
        ...(Object.hasOwn(input, 'avatar')
          ? { avatar: input.avatar }
          : existing.avatar !== undefined
            ? { avatar: existing.avatar }
            : {}),
        starterPrompts: Object.hasOwn(input, 'starterPrompts') ? input.starterPrompts : existing.starterPrompts,
        allowWebSearch: Object.hasOwn(input, 'allowWebSearch')
          ? input.allowWebSearch === true
          : (existing.allowWebSearch ?? false),
        allowShell: nextAllowShell,
        permissionPolicy: nextPermissionPolicy,
        autoCompactThreshold: Object.hasOwn(input, 'autoCompactThreshold')
          ? input.autoCompactThreshold
          : existing.autoCompactThreshold,
        selection:
          Object.hasOwn(input, 'selection') && (owner || policy.capabilities.canSelectBotModel)
            ? input.selection
            : existing.selection,
        groupId: owner && Object.hasOwn(input, 'groupId') ? input.groupId : existing.groupId,
        ...(existing.workspacePath !== undefined ? { workspacePath: existing.workspacePath } : {}),
        ...(existing.dedicatedPrincipalId !== undefined ? { dedicatedPrincipalId: existing.dedicatedPrincipalId } : {}),
      };
      const updated = await deps.invokeHostAction('bots.save', saveInput);
      return updated;
    }

    if (action === 'remote.botArchive' || action === 'remote.botRestore') {
      const botId =
        typeof input.botId === 'string' ? input.botId.trim() : typeof input.id === 'string' ? input.id.trim() : '';
      if (!botId) return { ok: false, error: { code: 'INVALID_INPUT', details: { field: 'botId' } } };
      const hostAct = action === 'remote.botArchive' ? 'bots.archive' : 'bots.restore';
      const res = await deps.invokeHostAction(hostAct, {
        botId,
        expectedVersion: input.expectedVersion,
      });
      return res;
    }

    if (action === 'remote.botDeletePreview') {
      const botId =
        typeof input.botId === 'string' ? input.botId.trim() : typeof input.id === 'string' ? input.id.trim() : '';
      if (!botId) return { ok: false, error: { code: 'INVALID_INPUT', details: { field: 'botId' } } };
      return deps.invokeHostAction('bots.deletePreview', { botId });
    }

    if (action === 'remote.botDelete') {
      const botId =
        typeof input.botId === 'string' ? input.botId.trim() : typeof input.id === 'string' ? input.id.trim() : '';
      if (!botId) return { ok: false, error: { code: 'INVALID_INPUT', details: { field: 'botId' } } };
      return deps.invokeHostAction('bots.delete', {
        botId,
        expectedVersion: input.expectedVersion,
        deleteDefaultWorkspace: input.deleteDefaultWorkspace === true,
      });
    }

    if (action === 'remote.flowSave') {
      if (
        Object.hasOwn(input, 'workspacePath') ||
        input.allowShell === true ||
        input.allowWorkspaceWrite === true ||
        input.permissionPolicy === 'trusted'
      ) {
        return { ok: false, error: { code: 'REMOTE_PRIVILEGE_REQUIRED' } };
      }
      const existingId =
        typeof input.id === 'string' && input.id.trim()
          ? input.id.trim()
          : typeof input.flowId === 'string' && input.flowId.trim()
            ? input.flowId.trim()
            : undefined;
      const existing = existingId
        ? deps.store.get<
            Item & {
              workspacePath?: string;
              permissionPolicy?: string;
              allowShell?: boolean;
              allowWorkspaceWrite?: boolean;
              edges?: unknown;
              layout?: unknown;
              executionMode?: string;
              paused?: boolean;
              avatar?: unknown;
              version: number;
            }
          >('flows', existingId)
        : undefined;

      const policyRank = (p?: string): number => (p === 'trusted' ? 2 : p === 'workspace_auto' ? 1 : 0);
      let nextPermissionPolicy = existing?.permissionPolicy ?? 'workspace_auto';
      if (Object.hasOwn(input, 'permissionPolicy') && typeof input.permissionPolicy === 'string') {
        if (existing && policyRank(input.permissionPolicy) > policyRank(nextPermissionPolicy)) {
          return { ok: false, error: { code: 'REMOTE_PRIVILEGE_REQUIRED', details: { field: 'permissionPolicy' } } };
        }
        nextPermissionPolicy = input.permissionPolicy;
      }

      const payload: Data = {
        ...(existingId ? { id: existingId } : {}),
        ...(input.expectedVersion !== undefined ? { expectedVersion: input.expectedVersion } : {}),
        name: input.name,
        goal: input.goal,
        steps: input.steps,
        inputFields: input.inputFields ?? [],
        output: input.output,
        completion: input.completion,
        ...(Object.hasOwn(input, 'outputMode') ? { outputMode: input.outputMode } : {}),
        ...(Object.hasOwn(input, 'inputPresets') ? { inputPresets: input.inputPresets } : {}),
        ...(Object.hasOwn(input, 'notifyPolicy') ? { notifyPolicy: input.notifyPolicy } : {}),
        ...(Object.hasOwn(input, 'silentWhenNoUpdate')
          ? { silentWhenNoUpdate: input.silentWhenNoUpdate === true }
          : {}),
        ...(Object.hasOwn(input, 'allowWebSearch') ? { allowWebSearch: input.allowWebSearch === true } : {}),
        ...(Object.hasOwn(input, 'selection') ? { selection: input.selection } : {}),
        ...(Object.hasOwn(input, 'edges')
          ? { edges: input.edges }
          : existing?.edges !== undefined
            ? { edges: existing.edges }
            : {}),
        ...(Object.hasOwn(input, 'layout')
          ? { layout: input.layout }
          : existing?.layout !== undefined
            ? { layout: existing.layout }
            : {}),
        ...(Object.hasOwn(input, 'executionMode')
          ? { executionMode: input.executionMode }
          : existing?.executionMode !== undefined
            ? { executionMode: existing.executionMode }
            : {}),
        ...(Object.hasOwn(input, 'paused')
          ? { paused: input.paused === true }
          : existing?.paused !== undefined
            ? { paused: existing.paused }
            : {}),
        ...(Object.hasOwn(input, 'avatar')
          ? { avatar: input.avatar }
          : existing?.avatar !== undefined
            ? { avatar: existing.avatar }
            : {}),
        permissionPolicy: nextPermissionPolicy,
        allowShell: existing
          ? Object.hasOwn(input, 'allowShell') && input.allowShell === false
            ? false
            : (existing.allowShell ?? false)
          : false,
        allowWorkspaceWrite: existing
          ? Object.hasOwn(input, 'allowWorkspaceWrite') && input.allowWorkspaceWrite === false
            ? false
            : (existing.allowWorkspaceWrite ?? false)
          : false,
        ...(existing?.workspacePath !== undefined ? { workspacePath: existing.workspacePath } : {}),
      };
      const res = await deps.invokeHostAction('flows.save', payload);
      if (res.ok) {
        const flow = res.value as { id?: string } | undefined;
        eventBus.emitFlowsOverview('flow.run.changed', { ...(flow?.id ? { flowId: flow.id } : {}) });
      }
      return res;
    }

    if (action === 'remote.flowArchive' || action === 'remote.flowRestore' || action === 'remote.flowDelete') {
      const flowId =
        typeof input.flowId === 'string' ? input.flowId.trim() : typeof input.id === 'string' ? input.id.trim() : '';
      if (!flowId) return { ok: false, error: { code: 'INVALID_INPUT', details: { field: 'flowId' } } };
      const hostAct =
        action === 'remote.flowArchive'
          ? 'flows.archive'
          : action === 'remote.flowRestore'
            ? 'flows.restore'
            : 'flows.delete';
      const res = await deps.invokeHostAction(hostAct, {
        flowId,
        expectedVersion: input.expectedVersion,
      });
      if (res.ok) eventBus.emitFlowsOverview('flow.run.changed', { flowId });
      return res;
    }

    if (action === 'remote.scheduleSave') {
      const res = await deps.invokeHostAction('schedules.save', input);
      if (res.ok) {
        const rule = res.value as { id?: string } | undefined;
        eventBus.emitFlowsOverview('schedule.changed', { ...(rule?.id ? { scheduleId: rule.id } : {}) });
      }
      return res;
    }

    if (action === 'remote.scheduleDelete') {
      const id =
        typeof input.id === 'string'
          ? input.id.trim()
          : typeof input.scheduleId === 'string'
            ? input.scheduleId.trim()
            : '';
      if (!id) return { ok: false, error: { code: 'INVALID_INPUT', details: { field: 'id' } } };
      const res = await deps.invokeHostAction('schedules.delete', {
        id,
        expectedVersion: input.expectedVersion,
      });
      if (res.ok) eventBus.emitFlowsOverview('schedule.changed', { scheduleId: id });
      return res;
    }

    if (action === 'remote.transferInit') {
      if (input.direction === 'download' && input.kind === 'attachment') {
        const caps = device.capabilities ?? negotiatedCapabilities(device.deviceId);
        if (!caps.has('attachment-download-v1')) {
          return {
            ok: false,
            error: { code: 'REMOTE_ACTION_NOT_ALLOWED', details: { capability: 'attachment-download-v1' } },
          };
        }
      }
      try {
        return { ok: true, value: transferManager.initTransfer(device.deviceId, input) };
      } catch (error) {
        if (error instanceof HostError) return { ok: false, error: { code: error.code, details: error.details } };
        return { ok: false, error: { code: 'APPLICATION_ERROR' } };
      }
    }

    if (action === 'remote.transferCommit') {
      const committed = await transferManager.commitTransfer(device.deviceId, input);
      // Tag newly uploaded attachment with uploader principalId so non-owners cannot cross-attach each other's uploads.
      if (committed.ok && committed.value && typeof committed.value === 'object') {
        const meta = committed.value as { id?: string };
        if (typeof meta.id === 'string' && meta.id) {
          const stored = deps.store.get<Item & Data>('attachments', meta.id);
          if (stored) {
            deps.store.put('attachments', { ...stored, uploadedByPrincipalId: policy.id });
          }
        }
      }
      return committed;
    }

    if (action === 'remote.transferCancel') {
      return { ok: true, value: transferManager.cancelTransfer(device.deviceId, input) };
    }

    if (action === 'remote.transferPullChunk') {
      try {
        return { ok: true, value: transferManager.pullDownloadChunk(device.deviceId, input) };
      } catch (error) {
        if (error instanceof HostError) return { ok: false, error: { code: error.code, details: error.details } };
        return { ok: false, error: { code: 'APPLICATION_ERROR' } };
      }
    }

    if (action === 'remote.workspaceReadFile') {
      const botId = typeof input.botId === 'string' ? input.botId : '';
      const relativePath = typeof input.relativePath === 'string' ? input.relativePath : '';
      try {
        return { ok: true, value: readSafeWorkspaceFile(deps.store, botId, relativePath) };
      } catch (error) {
        if (error instanceof HostError) return { ok: false, error: { code: error.code, details: error.details } };
        return { ok: false, error: { code: 'WORKSPACE_PATH_BLOCKED' } };
      }
    }

    if (action === 'remote.pushRegister') {
      if (!deps.pushService) return { ok: false, error: { code: 'ACTION_UNSUPPORTED' } };
      try {
        return { ok: true, value: await deps.pushService.register(device.deviceId, input) };
      } catch (error) {
        if (error instanceof HostError) return { ok: false, error: { code: error.code, details: error.details } };
        return { ok: false, error: { code: 'APPLICATION_ERROR' } };
      }
    }

    if (action === 'remote.pushUnregister') {
      if (!deps.pushService) return { ok: false, error: { code: 'ACTION_UNSUPPORTED' } };
      return { ok: true, value: await deps.pushService.unregister(device.deviceId) };
    }

    if (action === 'dictation.transcribe' && typeof input.transferId === 'string' && input.transferId.trim()) {
      const consumed = transferManager.consumeRawTransferBytes(device.deviceId, input.transferId);
      if (!consumed.ok) {
        return {
          ok: false,
          error: { code: consumed.code, ...(consumed.details ? { details: consumed.details } : {}) },
        };
      }
      const { transferId: _tid, ...rest } = input;
      return deps.invokeHostAction('dictation.transcribe', {
        ...rest,
        wavBase64: consumed.bytes.toString('base64'),
        origin: buildAuthoritativeOrigin(device, policy),
      });
    }

    if (action === 'search.global') {
      const { principalId: _ignoredPrincipal, ...rest } = input;
      return deps.invokeHostAction('search.global', {
        ...rest,
        principalId: policy.id,
      });
    }

    if (action === 'composer.mentionCatalog') {
      const { principalId: _ignoredPrincipal, ...rest } = input;
      return deps.invokeHostAction('composer.mentionCatalog', {
        ...rest,
        principalId: policy.id,
        origin: buildAuthoritativeOrigin(device, policy),
      });
    }

    if (
      action === 'inbox.snapshot' ||
      action === 'inbox.dismiss' ||
      action === 'inbox.undismiss' ||
      action === 'inbox.batchAction' ||
      action === 'inbox.markAllRead' ||
      action === 'inbox.undo'
    ) {
      const { origin: _ignoredOrigin, ...rest } = input;
      return deps.invokeHostAction(action, {
        ...rest,
        origin: buildAuthoritativeOrigin(device, policy),
      });
    }

    if (
      action === 'library.list' ||
      action === 'library.get' ||
      action === 'library.preview' ||
      action === 'library.stageToTarget'
    ) {
      const { principalId: _ignoredPrincipal, remote: _ignoredRemote, ...rest } = input;
      return deps.invokeHostAction(action, {
        ...rest,
        principalId: policy.id,
        ...(action === 'library.preview' ? { remote: true } : {}),
      });
    }

    if (action === 'usage.summary' || action === 'usage.breakdown') {
      if (!isOwnerPolicy(policy)) {
        const {
          principalId: _ignoredPrincipal,
          executorId: rawExecId,
          executorKind: rawExecKind,
          groupBy: rawGroupBy,
          dimension: rawDimension,
          ...rest
        } = input;
        if (
          action === 'usage.breakdown' &&
          rawDimension !== undefined &&
          rawDimension !== 'model' &&
          rawDimension !== 'executor'
        ) {
          return { ok: true, value: [] };
        }
        const nextInput: Data = {
          ...rest,
          principalId: policy.id,
          ...(action === 'usage.summary' && rawGroupBy === 'provider'
            ? { groupBy: 'model' }
            : rawGroupBy !== undefined
              ? { groupBy: rawGroupBy }
              : {}),
          ...(rawDimension !== undefined ? { dimension: rawDimension } : {}),
        };
        if (typeof rawExecId === 'string' && rawExecId.trim()) {
          const allowedExec =
            rawExecKind === 'flow'
              ? getFlowGrantMode(policy, rawExecId.trim()) !== 'none'
              : getBotGrantMode(policy, rawExecId.trim()) !== 'none';
          if (allowedExec) {
            nextInput.executorKind = rawExecKind;
            nextInput.executorId = rawExecId.trim();
          }
        }
        return deps.invokeHostAction(action, nextInput);
      }
      return deps.invokeHostAction(action, input);
    }

    if (action === 'usage.quotas') {
      if (!isOwnerPolicy(policy)) {
        const ts = now();
        const date = new Date(ts);
        const localDay = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
        const monthPrefix = localDay.slice(0, 7);
        let dailyTokensUsed = 0;
        let monthlyUsdSpent = 0;
        if (deps.readPrincipalUsage) {
          const snap = deps.readPrincipalUsage(policy.id, localDay, monthPrefix);
          dailyTokensUsed = snap.dailyTokens;
          monthlyUsdSpent = snap.monthlyUsd;
        } else {
          const db = (deps.store as Store & { db?: import('node:sqlite').DatabaseSync }).db;
          if (db) {
            try {
              const dayRow = db
                .prepare(
                  'SELECT COALESCE(SUM(total_tokens), 0) AS total FROM usage_ledger WHERE principal_id = ? AND local_day = ?',
                )
                .get(policy.id, localDay) as { total?: number } | undefined;
              const monthRow = db
                .prepare(
                  "SELECT COALESCE(SUM(cost_usd), 0) AS total FROM usage_ledger WHERE principal_id = ? AND local_day LIKE ? AND cost_kind = 'actual_estimate'",
                )
                .get(policy.id, `${monthPrefix}%`) as { total?: number } | undefined;
              dailyTokensUsed = Number(dayRow?.total ?? 0);
              monthlyUsdSpent = Number(monthRow?.total ?? 0);
            } catch {
              // Ignore if ledger table is unavailable in minimal unit tests.
            }
          }
        }
        return {
          ok: true,
          value: {
            scope: 'member',
            principalId: policy.id,
            displayName: policy.displayName,
            dailyTokensUsed,
            dailyTokenLimit: policy.quota?.dailyTokenLimit ?? null,
            monthlyUsdSpent: Math.round(monthlyUsdSpent * 10_000) / 10_000,
            monthlyUsdSoftCap: policy.quota?.monthlyUsdSoftCap ?? null,
            monthlyUsdHardCap: policy.quota?.monthlyUsdHardCap ?? null,
          },
        };
      }
      const res = await deps.invokeHostAction('usage.quotas', { forceRefresh: input.forceRefresh === true });
      if (!res.ok) return res;
      return {
        ok: true,
        value: {
          scope: 'owner',
          connections: Array.isArray(res.value) ? res.value : [],
        },
      };
    }

    if (action === 'tools.setEnabled' && input.enabled === true) {
      const serverId =
        typeof input.id === 'string' && input.id.trim()
          ? input.id.trim()
          : typeof input.serverId === 'string' && input.serverId.trim()
            ? input.serverId.trim()
            : '';
      const beforeRow = serverId
        ? deps.store.get<Item & { enabled?: boolean; environmentIdentity?: string }>('mcp_servers', serverId)
        : undefined;
      const wasEnabled = beforeRow?.enabled === true;
      const beforeIdentity = beforeRow?.environmentIdentity;

      const enabledRes = await deps.invokeHostAction('tools.setEnabled', input);
      if (!enabledRes.ok) return enabledRes;
      const enabledRow = enabledRes.value as { id?: string; version?: number } | undefined;
      const resolvedId = enabledRow?.id ?? serverId;
      const enabledVersion = enabledRow?.version;
      const probeRes = await deps.invokeHostAction('tools.testConnection', {
        id: resolvedId,
        ...(typeof enabledVersion === 'number' ? { expectedVersion: enabledVersion } : {}),
      });
      if (!probeRes.ok) {
        let rolledBack = false;
        if (!wasEnabled && probeRes.error.code !== 'MCP_SERVER_CHANGED') {
          const latestRow = deps.store.get<
            Item & { enabled?: boolean; version?: number; environmentIdentity?: string }
          >('mcp_servers', resolvedId);
          if (
            latestRow &&
            latestRow.enabled === true &&
            (!beforeIdentity || latestRow.environmentIdentity === beforeIdentity)
          ) {
            const rollbackRes = await deps.invokeHostAction('tools.setEnabled', {
              id: resolvedId,
              enabled: false,
              ...(typeof latestRow.version === 'number' ? { expectedVersion: latestRow.version } : {}),
            });
            rolledBack = rollbackRes.ok === true;
          }
        }
        return {
          ok: false,
          error: {
            code: 'MCP_PROBE_FAILED',
            details: {
              serverId: resolvedId,
              cause: probeRes.error.code,
              rolledBack,
            },
          },
        };
      }
      return probeRes;
    }

    if (action === 'remote.switchOfferRespond') {
      const runId = typeof input.runId === 'string' ? input.runId.trim() : '';
      if (!runId || typeof input.accept !== 'boolean') {
        return { ok: false, error: { code: 'INVALID_INPUT' } };
      }
      return deps.invokeHostAction('runs.respondSwitchOffer', {
        ...input,
        origin: buildAuthoritativeOrigin(device, policy),
      });
    }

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

    const caps = device.capabilities ?? negotiatedCapabilities(device.deviceId);
    const kind = getRemoteActionKind(action, caps);
    if (kind === 'denied') {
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

    if (!isValidPayloadValue(rawInput)) {
      return { ok: false, error: { code: 'INVALID_INPUT' } };
    }

    // Strip any client-supplied origin before ACL evaluation or host dispatch (M18 §4 Layer 4).
    const { origin: _untrustedOrigin, ...sanitizedInput } = rawInput;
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
    if (action === 'runs.list' && typeof sanitizedInput.limit !== 'number') {
      // Bound default remote `runs.list` payloads so historical runs never exhaust the relay frame budget.
      effectiveInput = { ...sanitizedInput, limit: 60 };
    }
    if (kind === 'write') {
      const check = evaluateRemoteGuardrail(deps.store, action, sanitizedInput, device);
      if (!check.allowed) {
        deps.audit?.record({
          deviceId: device.deviceId,
          deviceName: device.deviceName,
          event: 'privilege.denied',
          action,
          summary: `Guardrail rejected ${action} (${check.code})`,
          outcome: 'denied',
        });
        return { ok: false, error: { code: check.code, ...(check.details ? { details: check.details } : {}) } };
      }
      effectiveInput = check.normalizedInput;
    }

    if (action === 'conversations.send' && Object.hasOwn(effectiveInput, 'clientContext')) {
      const { clientContext: rawClientContext, ...restInput } = effectiveInput;
      const isMobileClient = device.clientKind !== 'desktop';
      const normalizedContext = isMobileClient ? normalizeMobileClientContext(rawClientContext) : null;
      effectiveInput = normalizedContext ? { ...restInput, clientContext: normalizedContext } : restInput;
    }

    const execute = async (): Promise<HostResponse> => {
      const nativeResult = await executeGatewayNativeAction(action, effectiveInput, device, policy);
      let response: HostResponse;
      if (nativeResult) {
        response = nativeResult;
      } else {
        const forwardedInput: Data =
          kind === 'write' ||
          action === 'sidebarPrefs.get' ||
          action === 'conversations.list' ||
          action === 'groupChats.sessions.list'
            ? {
                ...effectiveInput,
                origin: buildAuthoritativeOrigin(device, policy),
              }
            : effectiveInput;
        try {
          response = await deps.invokeHostAction(action, forwardedInput);
        } catch (error) {
          if (error instanceof HostError) {
            return { ok: false, error: { code: error.code, details: error.details } };
          }
          return { ok: false, error: { code: 'APPLICATION_ERROR' } };
        }
      }

      if (kind === 'write') {
        if (action === 'attention.respond') {
          const decision = sanitizedInput.decision === 'deny' ? 'deny' : 'allow';
          const highRisk = sanitizedInput.confirmedHighRisk === true;
          const attentionId = typeof sanitizedInput.attentionId === 'string' ? sanitizedInput.attentionId.trim() : '';
          const attentionRecord = attentionId
            ? deps.store.get<Item & { details?: Data }>('attention_requests', attentionId)
            : undefined;
          const isLocationRequest = attentionRecord?.details?.type === DEVICE_LOCATION_REQUEST_TYPE;
          deps.audit?.record({
            deviceId: device.deviceId,
            deviceName: device.deviceName,
            event: highRisk ? 'high_risk.confirmed' : 'attention.responded',
            action,
            summary: isLocationRequest
              ? `Location ${decision === 'allow' ? 'shared' : 'declined'}`
              : `Attention ${decision}${highRisk ? ' (high-risk confirmed)' : ''}`,
            outcome: response.ok ? 'ok' : 'error',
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

      if (!response.ok) return response;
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
          action === 'flows.retrospective.apply' ||
          action === 'flows.retrospective.rollback' ||
          action === 'flows.retrospective.dismiss' ||
          action === 'flows.retrospective.undo' ||
          action === 'flows.retrospective.trigger' ||
          action === 'flows.importFile'
        ) {
          const val = response.value as
            | { id?: string; flow?: { id?: string }; suggestion?: { flowId?: string } }
            | undefined;
          const fid =
            val?.id ??
            val?.flow?.id ??
            val?.suggestion?.flowId ??
            (typeof sanitizedInput.flowId === 'string' ? sanitizedInput.flowId : undefined);
          eventBus.emitFlowsOverview('flow.run.changed', { ...(fid ? { flowId: fid } : {}) });
        }
        if (
          caps.has('delta-sync-v1') &&
          (action === 'conversations.send' ||
            action === 'conversations.retry' ||
            action === 'conversations.editAndResend' ||
            action === 'flows.start' ||
            action === 'flows.rerun' ||
            action === 'flows.handoffToBot' ||
            action === 'flows.retrospective.handoffToBot' ||
            action === 'groupChats.send')
        ) {
          const autoTopics: RemoteTopic[] = [...extractRunTopicsFromResult(action, response.value)];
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
          if (autoTopics.length > 0) {
            eventBus.subscribeIfRoom(device.deviceId, autoTopics);
          }
        }
      }
      const scoped = aclEnforcer.filterRpcResult(policy, action, sanitizedInput, response.value);
      let projected = projectRemoteResult(action, scoped);
      if (
        action === 'conversations.page' &&
        sanitizedInput.beforeSeq === undefined &&
        projected &&
        typeof projected === 'object' &&
        !Array.isArray(projected)
      ) {
        const etag = computePayloadEtag(projected);
        if (typeof sanitizedInput.ifNoneMatch === 'string' && sanitizedInput.ifNoneMatch === etag) {
          return { ok: true, value: { unchanged: true, etag } };
        }
        projected = { ...(projected as Record<string, unknown>), etag };
      }
      // Leave headroom for AES-256-GCM tag, base64url expansion (~4/3x), WirePacket, and RelayEnvelope JSON escaping
      // so responses never exceed the relay's 1 MiB MAX_FRAME_BYTES ceiling and get silently dropped.
      const maxPlaintextResultBytes = Math.min(MAX_FRAME_BYTES, 700 * 1024);
      const encodedBytes = Buffer.byteLength(JSON.stringify(projected ?? null), 'utf8');
      if (encodedBytes > maxPlaintextResultBytes) {
        return {
          ok: false,
          error: {
            code: 'PAYLOAD_TOO_LARGE',
            details: { maxBytes: maxPlaintextResultBytes, actualBytes: encodedBytes },
          },
        };
      }
      return { ok: true, value: projected };
    };

    // Per-device single-flight coalescing for high-frequency read-only list actions.
    if (kind === 'read' && COALESCABLE_READ_ACTIONS.has(action)) {
      const key = `${device.deviceId}:${policy.id}:${policy.version}:${action}:${JSON.stringify(sanitizedInput)}`;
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
      deviceCapabilities.set(device.deviceId, agreed);
      eventBus.registerSink(device.deviceId, (ev) => send(ev), device.transportMode, agreed);
      const hostHash = computeAllowlistHash(agreed);
      const identity = await deps.getHostIdentity();
      const policy = resolvePolicyForDevice(device);
      const liveLanHints = (deps.getLanHints?.() ?? [])
        .filter((item) => typeof item === 'string' && item.trim().length > 0)
        .slice(0, 8);
      // Strict M18 privacy gate: never disclose virtual LAN / Tailscale / custom overlay endpoints to non-owner principals.
      const liveOverlayHints = isOwnerPolicy(policy)
        ? (deps.getOverlayHints?.(policy) ?? [])
            .filter((item) => typeof item === 'string' && item.trim().length > 0)
            .slice(0, 8)
        : [];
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
      });
      return;
    }

    if (message.kind === 'topic.subscribe') {
      if (!deps.isEnabled()) {
        send({ kind: 'rpc.result', id: message.id, ok: false, error: { code: 'REMOTE_DISABLED' } });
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
        return getFlowGrantMode(policy, owner.id) === 'run';
      },
      allowDownloadRun: (runId) => {
        if (!policy.capabilities.artifactDownload) return false;
        const run = deps.store.get<Run>('runs', runId);
        return Boolean(run && resolveRunAccess(deps.store, policy, run).readable);
      },
      allowDownloadAttachment: (owner) => {
        if (!policy.capabilities.artifactDownload) return false;
        if (owner.kind === 'bot') return getBotGrantMode(policy, owner.id) !== 'none';
        return getFlowGrantMode(policy, owner.id) !== 'none';
      },
    });
    eventBus.emitAclUpdated(deviceId, projectEffectiveAcl(policy, deps.store));
  }

  function notifyAclChanged(principalId?: string): void {
    bumpSyncRevision();
    for (const deviceId of eventBus.connectedDeviceIds()) {
      const devPrincipal = resolvePrincipalIdForDevice({ deviceId });
      if (!principalId || devPrincipal === principalId) {
        applyLiveAclToDevice(deviceId);
      }
    }
  }

  function notifyDeviceAclChanged(deviceId: string): void {
    applyLiveAclToDevice(deviceId);
  }

  function disconnectDevice(deviceId: string): void {
    deviceCapabilities.delete(deviceId);
    eventBus.disconnectDevice(deviceId);
    transferManager.cancelDeviceTransfers(deviceId);
  }

  function close(): void {
    deviceCapabilities.clear();
    inflightReads.clear();
    eventBus.close();
    transferManager.close();
  }

  return {
    aclStore,
    eventBus,
    transfers: transferManager,
    bumpSyncRevision,
    dispatchInvoke,
    handleMessage,
    notifyAclChanged,
    notifyDeviceAclChanged,
    disconnectDevice,
    close,
  };
}

export type RemoteGateway = ReturnType<typeof createRemoteGateway>;
