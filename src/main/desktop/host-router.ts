import { writeFile } from 'node:fs/promises';
import {
  buildLegacyInboxSnapshot,
  getRemoteActionKind,
  RemoteProtocolError,
  type LegacyAttentionInput,
  type UnifiedInboxSnapshot,
} from '@tidehand/remote-protocol';
import { HostError, type Data, type HostResponse, type ObjectRef } from '../../shared/host';
import { classifyAttachment } from '../domains/attachments';
import {
  downloadArtifactFromRemoteHost,
  uploadBufferToRemoteHost,
  uploadFilePathToRemoteHost,
  type DesktopRemoteClientPool,
  type RemoteStartupTarget,
} from '../remote-client';
import {
  buildMentionCatalogFallback,
  DESKTOP_REMOTE_CAPABILITIES,
  isDesktopRemoteBridgedAction,
  tryHandleDesktopRemoteBridgeAction,
  tryLegacyMentionCatalogFallback,
} from './remote-action-bridge';

const LOCAL_ALWAYS_PREFIXES = [
  'appearance.',
  'updates.',
  'diagnostics.',
  'telemetry.',
  'dictation.',
  'settings.',
  'systemPermissions.',
  'loginItem.',
  'artifactSandbox.',
];

// Actions under LOCAL_ALWAYS_PREFIXES that belong to the active Host's runs/workspace
// and must never silently query the local client Mac when connected to a remote Host.
const LOCAL_PREFIX_REMOTE_EXCLUSIONS = new Set<string>(['diagnostics.queryRunLogs']);

const LOCAL_ALWAYS_ACTIONS = new Set<string>([
  'mcpApps.registerView',
  'mcpApps.openLink',
  'links.open',
  'apps.openDocs',
  'apps.openMacAutomation',
  'apps.openMacPrivacy',
  'models.openProviderDocs',
  // Local Host Remote & Mobile settings stay bound to this machine's Host server.
  'remote.getState',
  'remote.setEnabled',
  'remote.setHostName',
  'remote.setKeepAwake',
  'remote.setAllowPrivilegeElevation',
  'remote.setRelayMode',
  'remote.setRelayProxyMode',
  'remote.setDirectAccess',
  'remote.setRelayEnv',
  'remote.probeRelay',
  'remote.startLocalRelay',
  'remote.stopLocalRelay',
  'remote.setPushDeliveryMode',
  'remote.setPushNotificationLevel',
  'remote.testPush',
  'remote.startPairing',
  'remote.cancelPairing',
  'remote.decidePairing',
  'remote.revokeDevice',
  'remote.setDeviceEnabled',
  'remote.renameDevice',
  'remote.disconnectAll',
  'remote.listAuditLogs',
  'remote.listPrincipals',
  'remote.savePrincipal',
  'remote.deletePrincipal',
  'remote.assignDevicePrincipal',
  // Local desktop settings views (models/tools/channels/skills/grants/localApi/usage)
  // are only reachable when Settings is open; keep settings-side local reads safe when needed
  // while blocking remote mutations on Tier D actions.
]);

export interface HostRouterOptions {
  localInvoke: (action: unknown, input?: unknown) => Promise<HostResponse>;
  remoteClients: DesktopRemoteClientPool;
  pickOpenFile?: (kind: 'file' | 'directory') => Promise<string | undefined>;
  pickOpenFiles?: () => Promise<string[]>;
  pickSaveFile?: (defaultName: string) => Promise<string | undefined>;
  onContextChanged?: () => void;
}

function asData(input: unknown): Data {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  return input as Data;
}

function parseAttachmentOwner(input: Data): ObjectRef {
  if (input.owner && typeof input.owner === 'object' && !Array.isArray(input.owner)) {
    const raw = input.owner as Data;
    if ((raw.kind === 'bot' || raw.kind === 'flow') && typeof raw.id === 'string' && raw.id.trim()) {
      return { kind: raw.kind, id: raw.id.trim() };
    }
  }
  if (typeof input.botId === 'string' && input.botId.trim()) {
    return { kind: 'bot', id: input.botId.trim() };
  }
  throw new HostError('INVALID_INPUT', { field: 'owner' });
}

function isLocalAlwaysAction(action: string): boolean {
  if (LOCAL_PREFIX_REMOTE_EXCLUSIONS.has(action)) return false;
  if (LOCAL_ALWAYS_ACTIONS.has(action)) return true;
  return LOCAL_ALWAYS_PREFIXES.some((prefix) => action.startsWith(prefix));
}

function mapError(error: unknown): HostResponse {
  if (error instanceof HostError) {
    return { ok: false, error: { code: error.code, details: error.details } };
  }
  if (error instanceof RemoteProtocolError) {
    return { ok: false, error: { code: error.code, details: error.details } };
  }
  return { ok: false, error: { code: 'APPLICATION_ERROR' } };
}

/**
 * Main-process IPC HostRouter (M19 §3).
 *
 * Routes renderer `tidehand:invoke` calls between the local DesktopHost and the
 * currently active remote Host in `DesktopRemoteClientPool`:
 * - Local-only client settings/appearance/updates/diagnostics & `remoteClients.*` always run locally.
 * - File dialogs (`files.select*`, `files.saveText`) and bulk transfers
 *   (`attachments.stageFromPath/Data`, `artifacts.export`, `artifacts.read`) bridge
 *   transparently between the Client OS filesystem and the remote Host over E2EE `bulk` transfers.
 * - Host-exclusive Tier D actions are blocked with `REMOTE_HOST_ACTION_LOCAL_ONLY` when a remote Host is active.
 */
export function createHostRouter(options: HostRouterOptions) {
  const { localInvoke, remoteClients } = options;

  async function handleRemoteClientsAction(action: string, input: Data): Promise<HostResponse> {
    try {
      switch (action) {
        case 'remoteClients.getState':
          return { ok: true, value: remoteClients.getPublicState() };

        case 'remoteClients.selectHost': {
          const hostId = typeof input.hostId === 'string' ? input.hostId.trim() : '';
          if (!hostId) return { ok: false, error: { code: 'INVALID_INPUT', details: { field: 'hostId' } } };
          const result = await remoteClients.selectHost(hostId === 'local' ? 'local' : hostId);
          options.onContextChanged?.();
          return { ok: true, value: result };
        }

        case 'remoteClients.pairWithUri': {
          const pairUri = typeof input.pairUri === 'string' ? input.pairUri.trim() : '';
          if (!pairUri) return { ok: false, error: { code: 'INVALID_INPUT', details: { field: 'pairUri' } } };
          const alias = typeof input.alias === 'string' ? input.alias : undefined;
          const setAsStartupTarget = input.setAsStartupTarget === true;
          const paired = await remoteClients.pairWithUri({ pairUri, alias, setAsStartupTarget });
          options.onContextChanged?.();
          return { ok: true, value: paired };
        }

        case 'remoteClients.cancelPairing':
          return { ok: true, value: remoteClients.cancelPairing() };

        case 'remoteClients.renameHost': {
          const hostId = typeof input.hostId === 'string' ? input.hostId.trim() : '';
          const alias = typeof input.alias === 'string' ? input.alias : '';
          if (!hostId || !alias.trim()) return { ok: false, error: { code: 'INVALID_INPUT' } };
          return { ok: true, value: remoteClients.renameHost(hostId, alias) };
        }

        case 'remoteClients.removeHost': {
          const hostId = typeof input.hostId === 'string' ? input.hostId.trim() : '';
          if (!hostId) return { ok: false, error: { code: 'INVALID_INPUT' } };
          const res = await remoteClients.removeHost(hostId);
          options.onContextChanged?.();
          return { ok: true, value: res };
        }

        case 'remoteClients.setStartupTarget': {
          const mode = input.mode;
          let target: RemoteStartupTarget;
          if (mode === 'local') {
            target = { mode: 'local' };
          } else if (mode === 'last_used') {
            target = { mode: 'last_used' };
          } else if (mode === 'host' && typeof input.hostId === 'string' && input.hostId.trim()) {
            target = { mode: 'host', hostId: input.hostId.trim() };
          } else {
            return { ok: false, error: { code: 'INVALID_INPUT' } };
          }
          return { ok: true, value: remoteClients.setStartupTarget(target) };
        }

        case 'remoteClients.setViewedTopics': {
          const topics = Array.isArray(input.topics)
            ? input.topics.filter((t): t is string => typeof t === 'string')
            : [];
          return { ok: true, value: await remoteClients.setViewedTopics(topics) };
        }

        case 'remoteClients.getOfflineCache': {
          const requestedHostId =
            typeof input.hostId === 'string' && input.hostId.trim() ? input.hostId.trim() : remoteClients.activeHostId;
          if (!requestedHostId || requestedHostId === 'local') {
            return { ok: true, value: null };
          }
          return { ok: true, value: await remoteClients.readOfflineCache(requestedHostId) };
        }

        default:
          return { ok: false, error: { code: 'ACTION_UNAVAILABLE' } };
      }
    } catch (error) {
      return mapError(error);
    }
  }

  async function tryOfflineReadFallback(
    hostId: string,
    action: string,
    input: Data,
  ): Promise<HostResponse | undefined> {
    const cache = await remoteClients.readOfflineCache(hostId);
    switch (action) {
      case 'bots.list': {
        const includeArchived = input.includeArchived === true;
        return {
          ok: true,
          offlineFallback: true,
          value: (cache?.bots ?? [])
            .filter((b) => includeArchived || !b.archived)
            .map((b) => ({
              id: b.id,
              version: b.version ?? 0,
              name: b.name,
              role: b.role ?? '',
              ...(b.summary ? { summary: b.summary } : {}),
              ...(b.avatarColor ? { avatarColor: b.avatarColor } : {}),
              ...(b.avatar ? { avatar: b.avatar } : {}),
              ...(b.groupId ? { groupId: b.groupId } : {}),
              ...(b.permissionPolicy ? { permissionPolicy: b.permissionPolicy } : {}),
              ...(b.dedicatedPrincipalId ? { dedicatedPrincipalId: b.dedicatedPrincipalId } : {}),
              archived: Boolean(b.archived),
              updatedAt: b.updatedAt ?? 0,
            })),
        };
      }
      case 'botGroups.list':
        return {
          ok: true,
          offlineFallback: true,
          value: (cache?.botGroups ?? []).map((g) => ({
            id: g.id,
            version: g.version ?? 0,
            name: g.name,
            order: g.order ?? 0,
          })),
        };
      case 'flowGroups.list':
        return {
          ok: true,
          offlineFallback: true,
          value: (cache?.flowGroups ?? []).map((g) => ({
            id: g.id,
            version: g.version ?? 0,
            name: g.name,
            order: g.order ?? 0,
            ...(g.createdAt !== undefined ? { createdAt: g.createdAt } : {}),
            ...(g.updatedAt !== undefined ? { updatedAt: g.updatedAt } : {}),
          })),
        };
      case 'groupChats.list': {
        const includeArchived = input.includeArchived === true;
        return {
          ok: true,
          offlineFallback: true,
          value: (cache?.groupChats ?? [])
            .filter((gc) => includeArchived || !gc.archived)
            .map((gc) => ({
              id: gc.id,
              version: gc.version ?? 0,
              name: gc.name,
              ...(gc.summary ? { summary: gc.summary } : {}),
              ...(gc.groupId ? { groupId: gc.groupId } : {}),
              memberBotIds: gc.memberBotIds ?? [],
              leadBotId: gc.leadBotId,
              defaultResponder: gc.defaultResponder ?? 'lead',
              archived: Boolean(gc.archived),
              ...(gc.lastActivityAt !== undefined ? { lastActivityAt: gc.lastActivityAt } : {}),
              updatedAt: gc.updatedAt ?? 0,
            })),
        };
      }
      case 'sidebarPrefs.get':
        return {
          ok: true,
          offlineFallback: true,
          value: cache?.sidebarPrefs
            ? {
                id: cache.sidebarPrefs.id,
                version: cache.sidebarPrefs.version,
                sortMode: cache.sidebarPrefs.sortMode,
                pins: cache.sidebarPrefs.pins,
                itemOrder: cache.sidebarPrefs.itemOrder,
                updatedAt: cache.savedAt ?? 0,
              }
            : { id: 'offline', version: 0, sortMode: 'recent', pins: [], itemOrder: [], updatedAt: 0 },
        };
      case 'flows.list': {
        const includeArchived = input.includeArchived === true;
        return {
          ok: true,
          offlineFallback: true,
          value: (cache?.flows ?? [])
            .filter((f) => includeArchived || !f.archived)
            .map((f) => ({
              id: f.id,
              version: f.version ?? 0,
              name: f.name,
              goal: f.goal ?? '',
              ...(f.avatar ? { avatar: f.avatar } : {}),
              ...(f.groupId ? { groupId: f.groupId } : {}),
              ...(f.paused !== undefined ? { paused: f.paused } : {}),
              steps: [],
              inputFields: [],
              output: '',
              completion: '',
              archived: Boolean(f.archived),
              updatedAt: f.updatedAt ?? 0,
            })),
        };
      }
      case 'conversations.list': {
        const botId = typeof input.botId === 'string' ? input.botId : '';
        const includeArchived = input.includeArchived === true;
        const byId = new Map<
          string,
          {
            id: string;
            version: number;
            botId: string;
            title: string;
            purpose: 'chat';
            archived: boolean;
            pinned?: boolean;
            updatedAt: number;
          }
        >();
        const cachedList = botId
          ? (cache?.conversationsByBot?.[botId] ?? [])
          : Object.values(cache?.conversationsByBot ?? {}).flat();
        for (const c of cachedList) {
          if (!includeArchived && c.archived) continue;
          byId.set(c.id, {
            id: c.id,
            version: 0,
            botId: c.botId,
            title: c.title ?? '',
            purpose: 'chat',
            archived: Boolean(c.archived),
            ...(c.pinned ? { pinned: true } : {}),
            updatedAt: c.updatedAt ?? 0,
          });
        }
        for (const s of cache?.recentSessions ?? []) {
          if (botId && s.botId !== botId) continue;
          if (!byId.has(s.sessionId)) {
            byId.set(s.sessionId, {
              id: s.sessionId,
              version: 0,
              botId: s.botId,
              title: s.title ?? '',
              purpose: 'chat',
              archived: false,
              updatedAt: s.updatedAt,
            });
          }
        }
        const sessions = [...byId.values()].sort(
          (a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || b.updatedAt - a.updatedAt,
        );
        return { ok: true, offlineFallback: true, value: sessions };
      }
      case 'conversations.page': {
        if (input.beforeSeq !== undefined) {
          return { ok: true, offlineFallback: true, value: { items: [], hasMore: false } };
        }
        const botId = typeof input.botId === 'string' ? input.botId : '';
        const sessionId = typeof input.sessionId === 'string' ? input.sessionId : '';
        const found = (cache?.recentSessions ?? []).find(
          (s) => s.sessionId === sessionId && (!botId || s.botId === botId),
        );
        const items = (found?.messages ?? []).map((m, idx) => ({
          ...m,
          seq: idx + 1,
        }));
        return { ok: true, offlineFallback: true, value: { items, hasMore: false } };
      }
      case 'groupChats.sessions.list': {
        const groupChatId = typeof input.groupChatId === 'string' ? input.groupChatId : '';
        const sessions = (cache?.recentGroupSessions ?? [])
          .filter((s) => !groupChatId || s.groupChatId === groupChatId)
          .map((s) => ({
            id: s.sessionId,
            version: 0,
            groupChatId: s.groupChatId,
            title: s.title ?? '',
            archived: false,
            updatedAt: s.updatedAt,
          }));
        return { ok: true, offlineFallback: true, value: sessions };
      }
      case 'groupChats.messages.page': {
        const sessionId = typeof input.groupSessionId === 'string' ? input.groupSessionId : '';
        const found = (cache?.recentGroupSessions ?? []).find((s) => s.sessionId === sessionId);
        return { ok: true, offlineFallback: true, value: { items: found?.messages ?? [], hasMore: false } };
      }
      case 'attention.list':
      case 'runs.list':
        return { ok: true, offlineFallback: true, value: [] };
      case 'inbox.snapshot':
        return {
          ok: true,
          offlineFallback: true,
          value: cache?.inboxSnapshot ?? buildLegacyInboxSnapshot({ attentions: [] }),
        };
      case 'schedules.list':
        return { ok: true, offlineFallback: true, value: { rules: [], occurrences: [] } };
      case 'composer.mentionCatalog': {
        const botId = typeof input.botId === 'string' && input.botId.trim() ? input.botId.trim() : undefined;
        const groupChatId =
          typeof input.groupChatId === 'string' && input.groupChatId.trim() ? input.groupChatId.trim() : undefined;
        return {
          ok: true,
          offlineFallback: true,
          value: buildMentionCatalogFallback({
            botId,
            groupChatId,
            bots: cache?.bots ?? [],
            flows: cache?.flows ?? [],
            sessions: (cache?.recentSessions ?? []).map((s) => ({
              id: s.sessionId,
              botId: s.botId,
              title: s.title,
              purpose: 'chat',
              updatedAt: s.updatedAt,
            })),
          }),
        };
      }
      case 'models.list':
        return {
          ok: true,
          offlineFallback: true,
          value: {
            connections: [],
            models: [],
            routes: [],
            pickerPrefs: { pinned: [], recent: [] },
            routingCapabilities: { remoteDevices: false, images: false },
            botInheritsFlow: true,
            runtimes: [],
          },
        };
      default:
        return undefined;
    }
  }

  async function handleRemoteAction(activeHostId: string, action: string, input: Data): Promise<HostResponse> {
    // Client-local OS dialogs & E2EE bulk transfer bridging (AC-M19-4).
    if (action === 'files.select') {
      if (!options.pickOpenFile) return { ok: false, error: { code: 'ACTION_UNSUPPORTED' } };
      const kind = input.kind === 'directory' ? 'directory' : 'file';
      return { ok: true, value: await options.pickOpenFile(kind) };
    }

    if (action === 'files.selectMultiple') {
      if (!options.pickOpenFiles) return { ok: false, error: { code: 'ACTION_UNSUPPORTED' } };
      return { ok: true, value: await options.pickOpenFiles() };
    }

    if (action === 'files.saveText') {
      if (!options.pickSaveFile) return { ok: false, error: { code: 'ACTION_UNSUPPORTED' } };
      const rawName = typeof input.defaultName === 'string' ? input.defaultName : 'export.md';
      const safeName = rawName.replace(/[/\\\0]/g, '_').slice(0, 120) || 'export.md';
      const content = typeof input.content === 'string' ? input.content : '';
      if (Buffer.byteLength(content, 'utf8') > 20_000_000) {
        return { ok: false, error: { code: 'FILE_TOO_LARGE' } };
      }
      const dest = await options.pickSaveFile(safeName);
      if (!dest) return { ok: true, value: { saved: false } };
      await writeFile(dest, content, { encoding: 'utf8', mode: 0o600 });
      return { ok: true, value: { saved: true, path: dest } };
    }

    if (action === 'attachments.stageFromPath') {
      const session = remoteClients.getSession(activeHostId);
      if (!session) return { ok: false, error: { code: 'HOST_OFFLINE', details: { hostId: activeHostId } } };
      const filePath = typeof input.path === 'string' ? input.path.trim() : '';
      if (!filePath) return { ok: false, error: { code: 'INVALID_INPUT', details: { field: 'path' } } };
      try {
        const owner = parseAttachmentOwner(input);
        const staged = await uploadFilePathToRemoteHost(session.rpc, { owner, filePath, transport: session.route });
        return { ok: true, value: staged };
      } catch (error) {
        return mapError(error);
      }
    }

    if (action === 'attachments.stageFromData') {
      const session = remoteClients.getSession(activeHostId);
      if (!session) return { ok: false, error: { code: 'HOST_OFFLINE', details: { hostId: activeHostId } } };
      const name = typeof input.name === 'string' && input.name.trim() ? input.name.trim() : 'attachment';
      const base64 = typeof input.base64 === 'string' ? input.base64 : '';
      const mimeType = typeof input.mimeType === 'string' ? input.mimeType : undefined;
      if (!base64) return { ok: false, error: { code: 'ATTACHMENT_EMPTY' } };
      try {
        const owner = parseAttachmentOwner(input);
        const bytes = Buffer.from(base64, 'base64');
        const staged = await uploadBufferToRemoteHost(session.rpc, {
          owner,
          name,
          mimeType,
          bytes,
          transport: session.route,
        });
        return { ok: true, value: staged };
      } catch (error) {
        return mapError(error);
      }
    }

    if (action === 'artifacts.export') {
      const session = remoteClients.getSession(activeHostId);
      if (!session) return { ok: false, error: { code: 'HOST_OFFLINE', details: { hostId: activeHostId } } };
      if (!options.pickSaveFile) return { ok: false, error: { code: 'ACTION_UNSUPPORTED' } };
      const runId = typeof input.runId === 'string' ? input.runId.trim() : '';
      const artifactId = typeof input.artifactId === 'string' ? input.artifactId.trim() : '';
      if (!runId || !artifactId) return { ok: false, error: { code: 'INVALID_INPUT' } };
      try {
        const downloaded = await downloadArtifactFromRemoteHost(session.rpc, {
          runId,
          artifactId,
          transport: session.route,
        });
        const safeName = downloaded.name.replace(/[/\\\0]/g, '_') || 'artifact';
        const outputPath = await options.pickSaveFile(safeName);
        if (!outputPath) return { ok: true, value: false };
        await writeFile(outputPath, downloaded.bytes, { mode: 0o600 });
        return { ok: true, value: true };
      } catch (error) {
        return mapError(error);
      }
    }

    if (action === 'artifacts.read') {
      const session = remoteClients.getSession(activeHostId);
      if (!session) return { ok: false, error: { code: 'HOST_OFFLINE', details: { hostId: activeHostId } } };
      const runId = typeof input.runId === 'string' ? input.runId.trim() : '';
      const artifactId = typeof input.artifactId === 'string' ? input.artifactId.trim() : '';
      if (!runId || !artifactId) return { ok: false, error: { code: 'INVALID_INPUT' } };
      try {
        const downloaded = await downloadArtifactFromRemoteHost(session.rpc, {
          runId,
          artifactId,
          transport: session.route,
        });
        const { kind, mimeType, dangerous } = classifyAttachment(downloaded.name, downloaded.mimeType);
        const meta = {
          id: artifactId,
          botId: '',
          runId,
          name: downloaded.name,
          mimeType,
          bytes: downloaded.bytes.byteLength,
          kind,
          ...(dangerous ? { dangerous: true } : {}),
          sha256: downloaded.sha256,
          createdAt: Date.now(),
        };
        const maxTextPreview = 128_000;
        const maxBinaryPreview = 15 * 1024 * 1024;
        if (kind === 'text') {
          return {
            ok: true,
            value: {
              meta,
              text: downloaded.bytes.subarray(0, maxTextPreview).toString('utf8'),
              truncated: downloaded.bytes.byteLength > maxTextPreview,
            },
          };
        }
        if ((kind === 'image' || kind === 'pdf') && downloaded.bytes.byteLength <= maxBinaryPreview) {
          const base64 = downloaded.bytes.toString('base64');
          return {
            ok: true,
            value: {
              meta,
              base64,
              dataUrl: `data:${mimeType};base64,${base64}`,
            },
          };
        }
        return { ok: true, value: { meta } };
      } catch (error) {
        return mapError(error);
      }
    }

    if (isDesktopRemoteBridgedAction(action)) {
      const bridged = await tryHandleDesktopRemoteBridgeAction(activeHostId, action, input, {
        remoteClients,
        pickSaveFile: options.pickSaveFile,
        mapError,
      });
      if (bridged) return bridged;
    }

    // Standard remote RPC allowlist check (fast-fail on Host-exclusive Tier D actions).
    const actionKind = getRemoteActionKind(action, DESKTOP_REMOTE_CAPABILITIES);
    if (actionKind === 'denied') {
      return {
        ok: false,
        error: { code: 'REMOTE_HOST_ACTION_LOCAL_ONLY', details: { action } },
      };
    }

    if (remoteClients.activeHostId !== activeHostId) {
      return { ok: false, error: { code: 'RPC_CANCELLED', details: { reason: 'host_switched' } } };
    }

    try {
      // Fast-path fallback when connected to a legacy remote host predating `flow-groups-v1`.
      if (action === 'flowGroups.list') {
        const session = remoteClients.getSession(activeHostId);
        if (
          session &&
          typeof session.rpc?.hasNegotiatedCapability === 'function' &&
          !session.rpc.hasNegotiatedCapability('flow-groups-v1')
        ) {
          return { ok: true, value: [] };
        }
      }
      // Fast-path fallback when connected to a legacy remote host predating `composer-ux-v1`.
      if (action === 'composer.mentionCatalog') {
        const session = remoteClients.getSession(activeHostId);
        if (
          session &&
          typeof session.rpc?.hasNegotiatedCapability === 'function' &&
          !session.rpc.hasNegotiatedCapability('composer-ux-v1')
        ) {
          return await tryLegacyMentionCatalogFallback(activeHostId, input, remoteClients);
        }
      }
      // Fast-path fallback when connected to a legacy remote host predating `unified-inbox-v1`.
      if (action === 'inbox.snapshot') {
        const session = remoteClients.getSession(activeHostId);
        if (
          session &&
          typeof session.rpc?.hasNegotiatedCapability === 'function' &&
          !session.rpc.hasNegotiatedCapability('unified-inbox-v1')
        ) {
          const attentions = await remoteClients
            .invokeHost<LegacyAttentionInput[]>(activeHostId, 'attention.list', {})
            .catch(() => [] as LegacyAttentionInput[]);
          const value: UnifiedInboxSnapshot = buildLegacyInboxSnapshot({ attentions });
          return { ok: true, value };
        }
      }
      const value = await remoteClients.invokeHost(activeHostId, action, input);
      return { ok: true, value };
    } catch (error) {
      if (
        action === 'flowGroups.list' &&
        (error instanceof RemoteProtocolError || error instanceof HostError) &&
        (error.code === 'REMOTE_ACTION_NOT_ALLOWED' || error.code === 'ACTION_UNSUPPORTED')
      ) {
        return { ok: true, value: [] };
      }
      if (
        action === 'composer.mentionCatalog' &&
        (error instanceof RemoteProtocolError || error instanceof HostError) &&
        (error.code === 'REMOTE_ACTION_NOT_ALLOWED' || error.code === 'ACTION_UNSUPPORTED')
      ) {
        try {
          return await tryLegacyMentionCatalogFallback(activeHostId, input, remoteClients);
        } catch (fallbackError) {
          if (
            fallbackError instanceof RemoteProtocolError &&
            (fallbackError.code === 'HOST_OFFLINE' || fallbackError.code === 'TRANSPORT_CLOSED')
          ) {
            const offlineFallback = await tryOfflineReadFallback(activeHostId, action, input);
            if (offlineFallback) return offlineFallback;
          }
          return mapError(fallbackError);
        }
      }
      if (
        error instanceof RemoteProtocolError &&
        (error.code === 'HOST_OFFLINE' || error.code === 'TRANSPORT_CLOSED')
      ) {
        const fallback = await tryOfflineReadFallback(activeHostId, action, input);
        if (fallback) return fallback;
      }
      return mapError(error);
    }
  }

  async function invoke(action: unknown, rawInput: unknown = {}): Promise<HostResponse> {
    if (typeof action !== 'string' || !action.trim()) {
      return { ok: false, error: { code: 'ACTION_UNAVAILABLE' } };
    }
    const input = asData(rawInput);

    if (action.startsWith('remoteClients.')) {
      return handleRemoteClientsAction(action, input);
    }

    if (isLocalAlwaysAction(action)) {
      return localInvoke(action, rawInput);
    }

    const activeHostId = remoteClients.activeHostId;
    if (activeHostId === 'local') {
      return localInvoke(action, rawInput);
    }

    return handleRemoteAction(activeHostId, action, input);
  }

  return {
    invoke,
  };
}

export type HostRouter = ReturnType<typeof createHostRouter>;
