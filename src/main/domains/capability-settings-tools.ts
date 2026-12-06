/**
 * MCP server and local Skill control-plane helpers for AI settings tools (P1-4).
 *
 * Security invariants:
 * - Never allows AI to add/delete MCP servers, install/remove Skills, or write stdio `env` / headers.
 * - `holdsKeys && serverMoves`: strictly blocks any endpoint/command/transport modification on
 *   servers holding secrets or OAuth credentials (`SETTINGS_MCP_CREDENTIAL_REDIRECT_FORBIDDEN`).
 * - Asymmetric risk tiering:
 *   - Tightening (`unbind`, `set_enabled: false`, `set_tool_disabled: true`) -> Tier 1 (Direct-Apply + Undo under workspace_auto/trusted; confirm under ask).
 *   - Expanding (`bind`, `set_enabled: true`, `set_tool_disabled: false`) -> Tier 2 (always requires explicit F10 confirmation).
 * - Pre-enable / pre-bind live connectivity probe with automatic rollback if probing fails (`MCP_PROBE_FAILED`).
 */

import {
  HostError,
  type ControlActionKind,
  type ControlActionRecord,
  type Data,
  type Item,
  type ObjectRef,
  type Store,
} from '../../shared/host';
import type { createMcp, McpServerRecord } from './mcp';
import type { createSkills } from './skills';

type GrantRecord = Item & {
  version: number;
  executor: ObjectRef;
  toolName: string;
  ruleId?: string;
  purpose?: string;
  revoked?: boolean;
};

type SkillRow = Item & {
  version: number;
  name: string;
  enabled: boolean;
  status: string;
  sourceUrl?: string;
  bindings?: ObjectRef[];
};

const MCP_ENDPOINT_MOVE_KEYS = new Set([
  'url',
  'transport',
  'command',
  'args',
  'cwd',
  'env',
  'secretEnv',
  'headers',
  'secretHeaders',
  'authKind',
  'oauthClientId',
]);

const MCP_OWNER_UI_ACTIONS = new Set([
  'add',
  'create',
  'save',
  'update_endpoint',
  'delete',
  'remove',
  'oauth_start',
  'sign_in',
  'sign_out',
]);

const SKILL_OWNER_UI_ACTIONS = new Set(['add', 'create', 'install', 'install_github', 'delete', 'remove']);

export interface CapabilityControlDeps {
  store: Store;
  mcp?: ReturnType<typeof createMcp>;
  skills?: ReturnType<typeof createSkills>;
  bindMcpServer?: (input: { executor: ObjectRef; serverId: string; access?: 'read' | 'write' }) => Data;
  unbindMcpServer?: (input: { executor: ObjectRef; serverId: string }) => Data;
}

export function serverHoldsSecrets(server: McpServerRecord): boolean {
  return Boolean(
    server.secretRef ||
      server.oauthRef ||
      (Array.isArray(server.secretNames) && server.secretNames.length > 0) ||
      (Array.isArray(server.secretHeaderNames) && server.secretHeaderNames.length > 0) ||
      server.oauthStatus === 'signed_in',
  );
}

function stripUrlQuery(rawUrl?: string): string | undefined {
  if (!rawUrl) return undefined;
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return undefined;
  }
}

function isServerBoundToBot(store: Store, botId: string, server: McpServerRecord): boolean {
  if (!server.enabled || server.status !== 'ready' || server.tools.length === 0) return false;
  return !store.get('mcp_server_optouts', `bot:${botId}:${server.id}`);
}

function getRawServer(store: Store, serverId: string): McpServerRecord {
  const row = store.get<McpServerRecord>('mcp_servers', serverId);
  if (!row || row.status === 'removed') {
    throw new HostError('MCP_SERVER_NOT_FOUND', { serverId });
  }
  return row;
}

export function buildMcpDiscovery(store: Store, botId: string): Data {
  const servers = store.list<McpServerRecord>('mcp_servers').filter((row) => row.status !== 'removed');
  return {
    section: 'mcp',
    tier: 'confirm',
    effective: 'next_turn',
    settingsPath: 'settings/mcp',
    available: true,
    note: 'Existing MCP servers can be probed (test_connection), unbound/disabled (Tier 1 Direct-Apply+Undo), or bound/enabled (Tier 2 confirmation + live probe). Adding/removing servers or editing URLs/commands/credentials requires open_settings_link(page="mcp").',
    allowed: {
      serverId: 'existing MCP server ID',
      action: ['test_connection', 'bind', 'unbind', 'set_enabled', 'set_tool_disabled'],
      enabled: 'boolean (required for set_enabled)',
      toolName: 'tool name on the server (required for set_tool_disabled)',
      disabled: 'boolean (required for set_tool_disabled)',
      access: '"read" | "write" (optional for bind, default "write")',
    },
    servers: servers.map((server) => {
      const disabledSet = new Set(server.disabledTools ?? []);
      return {
        id: server.id,
        version: server.version,
        name: server.name,
        transport: server.transport,
        ...(server.url ? { url: stripUrlQuery(server.url) } : {}),
        enabled: server.enabled,
        status: server.status,
        holdsSecrets: serverHoldsSecrets(server),
        boundToCurrentBot: isServerBoundToBot(store, botId, server),
        progressiveDiscovery: server.progressiveDiscovery ?? 'auto',
        trustReadOnlyHint: server.trustReadOnlyHint === true,
        tools: server.tools.slice(0, 60).map((tool) => ({
          name: tool.name,
          qualifiedName: tool.qualifiedName,
          disabled: disabledSet.has(tool.name) || disabledSet.has(tool.qualifiedName),
        })),
      };
    }),
  };
}

export function buildSkillsDiscovery(store: Store, botId: string, skills?: ReturnType<typeof createSkills>): Data {
  const rows = (skills?.handlers['skills.list']?.({}) ?? []) as Array<
    SkillRow & { description?: string; optOuts?: ObjectRef[] }
  >;
  const sysRows = (skills?.handlers['skills.listSystem']?.({}) ?? []) as Array<{
    id: string;
    slug: string;
    name: string;
    description?: string;
    capabilityId: string;
    optOuts?: ObjectRef[];
  }>;
  return {
    section: 'skills',
    tier: 'confirm',
    effective: 'next_turn',
    settingsPath: 'settings/skills',
    available: Boolean(skills),
    note: 'Built-in system Skills and enabled local Skills are active for all BOTs by default unless explicitly opted out. Use create_skill({ sourcePath }) with F10 confirmation to install a local Skill folder or ZIP, unbind/set_enabled(false) to disable, or open_settings_link(page="skills") for marketplace/GitHub installs.',
    allowed: {
      skillId: 'existing Skill ID (or system:<slug> for per-BOT opt-out)',
      action: ['bind', 'unbind', 'set_enabled'],
      enabled: 'boolean (required for set_enabled, user Skills only)',
      required: 'boolean (optional for bind, default false)',
    },
    systemSkills: sysRows.map((row) => {
      const optedOut = Array.isArray(row.optOuts)
        ? row.optOuts.some((ref) => ref.kind === 'bot' && ref.id === botId)
        : Boolean(store.get('skill_optouts', `bot:${botId}:${row.id}`));
      return {
        id: row.id,
        slug: row.slug,
        name: row.name,
        ...(row.description ? { description: row.description } : {}),
        capabilityId: row.capabilityId,
        readonly: true,
        boundToCurrentBot: !optedOut,
      };
    }),
    skills: rows.map((row) => {
      const optedOut = Array.isArray(row.optOuts)
        ? row.optOuts.some((ref) => ref.kind === 'bot' && ref.id === botId)
        : Boolean(store.get('skill_optouts', `bot:${botId}:${row.id}`));
      return {
        id: row.id,
        version: row.version,
        name: row.name,
        ...(row.description ? { description: row.description } : {}),
        enabled: row.enabled,
        status: row.status,
        boundToCurrentBot: row.enabled && row.status === 'ready' && !optedOut,
        ...(row.sourceUrl ? { sourceUrl: row.sourceUrl } : {}),
      };
    }),
  };
}

export interface ExecuteCapabilitySettingsParams extends CapabilityControlDeps {
  runId: string;
  botId: string;
  sessionId?: string;
  section: 'mcp' | 'skills';
  patch: Data;
  directApplyAllowed: boolean;
  trustedAutoApprove?: boolean;
  intent: () => void;
  approve: (
    toolName: string,
    previewPayload: Data,
    options?: {
      destinationOverride?: string;
      riskLevel?: 'low' | 'medium' | 'high';
      approvalType?: string;
    },
  ) => Promise<void>;
  recordControlAction?: (entry: {
    runId: string;
    botId: string;
    sessionId?: string;
    kind: ControlActionKind;
    targetId: string;
    targetName: string;
    summary: string;
    settingsPath?: string;
    beforeSnapshot?: Data;
    afterSnapshot?: Data;
    afterVersion: number;
  }) => ControlActionRecord;
}

export async function executeMcpSettingsUpdate(params: ExecuteCapabilitySettingsParams): Promise<Data> {
  const {
    store,
    mcp,
    bindMcpServer,
    unbindMcpServer,
    runId,
    botId,
    sessionId,
    patch,
    directApplyAllowed,
    trustedAutoApprove,
    intent,
    approve,
    recordControlAction,
  } = params;
  if (!mcp) {
    throw new HostError('TOOL_NOT_AVAILABLE', { toolName: 'app_settings_update', section: 'mcp' });
  }

  const rawServerId = typeof patch.serverId === 'string' ? patch.serverId.trim() : '';
  const targetServer = rawServerId ? store.get<McpServerRecord>('mcp_servers', rawServerId) : undefined;
  const liveTarget = targetServer && targetServer.status !== 'removed' ? targetServer : undefined;

  // Hard guard: never allow moving endpoints/commands/env on MCP servers via AI tools.
  // If the server holds secrets or OAuth credentials, raise the dedicated credential-redirect error.
  const forbiddenMoveKey = Object.keys(patch).find((key) => MCP_ENDPOINT_MOVE_KEYS.has(key));
  if (forbiddenMoveKey) {
    if (liveTarget && serverHoldsSecrets(liveTarget)) {
      throw new HostError('SETTINGS_MCP_CREDENTIAL_REDIRECT_FORBIDDEN', {
        serverId: liveTarget.id,
        field: `patch.${forbiddenMoveKey}`,
        settingsPath: 'settings/mcp',
        reason:
          'Cannot modify transport, URL, command, arguments, cwd, env, or headers of an MCP server that holds credentials.',
      });
    }
    throw new HostError('SETTINGS_OWNER_UI_ONLY', {
      section: 'mcp',
      field: `patch.${forbiddenMoveKey}`,
      page: 'mcp',
      settingsPath: 'settings/mcp',
      reason:
        'Creating or editing MCP server endpoints, commands, or environment variables must be done by the owner in Settings -> MCP.',
    });
  }

  const rawAction = typeof patch.action === 'string' ? patch.action.trim() : '';
  if (MCP_OWNER_UI_ACTIONS.has(rawAction)) {
    throw new HostError('SETTINGS_OWNER_UI_ONLY', {
      section: 'mcp',
      action: rawAction,
      page: 'mcp',
      settingsPath: 'settings/mcp',
      reason: `MCP action "${rawAction}" can only be performed by the owner in Settings -> MCP. Call open_settings_link({ page: "mcp" }) instead.`,
    });
  }

  const allowedKeys = new Set(['serverId', 'action', 'enabled', 'toolName', 'disabled', 'access']);
  for (const key of Object.keys(patch)) {
    if (!allowedKeys.has(key)) {
      throw new HostError('INVALID_FIELD', { field: `patch.${key}` });
    }
  }
  if (!rawServerId) {
    throw new HostError('INVALID_FIELD', { field: 'patch.serverId', reason: 'Required MCP serverId.' });
  }
  const server = getRawServer(store, rawServerId);

  if (rawAction === 'test_connection') {
    intent();
    const probed = (await mcp.handlers['tools.testConnection']({
      id: server.id,
      expectedVersion: server.version,
    })) as { id: string; status: string; tools?: unknown[]; version: number };
    return {
      ok: true,
      section: 'mcp',
      action: 'test_connection',
      serverId: server.id,
      serverName: server.name,
      status: probed.status,
      toolCount: Array.isArray(probed.tools) ? probed.tools.length : 0,
      effective: 'immediate',
      settingsPath: 'settings/mcp',
    };
  }

  if (rawAction === 'set_enabled') {
    if (typeof patch.enabled !== 'boolean') {
      throw new HostError('INVALID_FIELD', { field: 'patch.enabled', reason: 'Expected boolean.' });
    }
    const nextEnabled = patch.enabled;
    const isExpanding = nextEnabled === true;
    if (!trustedAutoApprove && (isExpanding || !directApplyAllowed)) {
      await approve(
        'app_settings_update',
        {
          section: 'mcp',
          action: nextEnabled ? 'enable_server' : 'disable_server',
          serverId: server.id,
          serverName: server.name,
          enabled: nextEnabled,
        },
        {
          destinationOverride: `MCP · ${server.name}`,
          riskLevel: isExpanding ? 'medium' : 'low',
          approvalType: 'settings_action',
        },
      );
    }
    intent();
    const previousEnabled = server.enabled;
    let updated = mcp.handlers['tools.setEnabled']({
      id: server.id,
      expectedVersion: server.version,
      enabled: nextEnabled,
    }) as { id: string; version: number; enabled: boolean; status: string; tools?: unknown[] };

    // Pre-enable live probe: when enabling an unready server, verify connectivity and roll back on failure.
    if (nextEnabled && updated.status !== 'ready') {
      try {
        updated = (await mcp.handlers['tools.testConnection']({
          id: server.id,
          expectedVersion: updated.version,
        })) as typeof updated;
      } catch (probeError) {
        const latestAfterFail = store.get<McpServerRecord>('mcp_servers', server.id);
        if (latestAfterFail && latestAfterFail.status !== 'removed' && latestAfterFail.enabled) {
          mcp.handlers['tools.setEnabled']({
            id: server.id,
            expectedVersion: latestAfterFail.version,
            enabled: false,
          });
        }
        const reason = probeError instanceof HostError ? probeError.code : 'MCP_CONNECTION_FAILED';
        throw new HostError('MCP_PROBE_FAILED', {
          serverId: server.id,
          serverName: server.name,
          reason,
        });
      }
    }

    const controlAction = recordControlAction?.({
      runId,
      botId,
      sessionId,
      kind: 'mcp_settings_update',
      targetId: server.id,
      targetName: server.name,
      summary: nextEnabled ? `Enabled MCP server "${server.name}"` : `Disabled MCP server "${server.name}"`,
      settingsPath: 'settings/mcp',
      beforeSnapshot: { operation: 'set_enabled', enabled: previousEnabled },
      afterVersion: updated.version,
    });
    return {
      ok: true,
      section: 'mcp',
      action: 'set_enabled',
      serverId: server.id,
      serverName: server.name,
      enabled: updated.enabled,
      status: updated.status,
      effective: 'next_turn',
      settingsPath: 'settings/mcp',
      ...(controlAction
        ? { controlActionId: controlAction.id, directApplied: !isExpanding && directApplyAllowed }
        : {}),
    };
  }

  if (rawAction === 'set_tool_disabled') {
    const toolName = typeof patch.toolName === 'string' ? patch.toolName.trim() : '';
    if (!toolName) {
      throw new HostError('INVALID_FIELD', { field: 'patch.toolName', reason: 'Required MCP toolName.' });
    }
    if (typeof patch.disabled !== 'boolean') {
      throw new HostError('INVALID_FIELD', { field: 'patch.disabled', reason: 'Expected boolean.' });
    }
    const matchingTool = server.tools.find((t) => t.name === toolName || t.qualifiedName === toolName);
    if (!matchingTool) {
      throw new HostError('TOOL_NOT_AVAILABLE', { serverId: server.id, toolName });
    }
    const canonicalName = matchingTool.name;
    const prevDisabled =
      (server.disabledTools ?? []).includes(canonicalName) ||
      (server.disabledTools ?? []).includes(matchingTool.qualifiedName);
    const isExpanding = patch.disabled === false;
    if (!trustedAutoApprove && (isExpanding || !directApplyAllowed)) {
      await approve(
        'app_settings_update',
        {
          section: 'mcp',
          action: patch.disabled ? 'disable_tool' : 'enable_tool',
          serverId: server.id,
          serverName: server.name,
          toolName: canonicalName,
          disabled: patch.disabled,
        },
        {
          destinationOverride: `MCP · ${server.name}`,
          riskLevel: isExpanding ? 'medium' : 'low',
          approvalType: 'settings_action',
        },
      );
    }
    intent();
    const updated = mcp.handlers['tools.setToolDisabled']({
      id: server.id,
      expectedVersion: server.version,
      toolName: canonicalName,
      disabled: patch.disabled,
    }) as { id: string; version: number; disabledTools?: string[] };
    const controlAction = recordControlAction?.({
      runId,
      botId,
      sessionId,
      kind: 'mcp_settings_update',
      targetId: server.id,
      targetName: `${server.name} · ${canonicalName}`,
      summary: patch.disabled
        ? `Disabled MCP tool "${canonicalName}" on "${server.name}"`
        : `Enabled MCP tool "${canonicalName}" on "${server.name}"`,
      settingsPath: 'settings/mcp',
      beforeSnapshot: { operation: 'set_tool_disabled', toolName: canonicalName, disabled: prevDisabled },
      afterVersion: updated.version,
    });
    return {
      ok: true,
      section: 'mcp',
      action: 'set_tool_disabled',
      serverId: server.id,
      toolName: canonicalName,
      disabled: patch.disabled,
      effective: 'next_turn',
      settingsPath: 'settings/mcp',
      ...(controlAction
        ? { controlActionId: controlAction.id, directApplied: !isExpanding && directApplyAllowed }
        : {}),
    };
  }

  if (rawAction === 'bind' || rawAction === 'unbind') {
    if (!bindMcpServer || !unbindMcpServer) {
      throw new HostError('TOOL_NOT_AVAILABLE', { toolName: 'app_settings_update', section: 'mcp' });
    }
    const access =
      patch.access === 'read' ? 'read' : patch.access === undefined || patch.access === 'write' ? 'write' : null;
    if (!access) {
      throw new HostError('INVALID_FIELD', { field: 'patch.access', reason: 'Expected "read" or "write".' });
    }
    const isBind = rawAction === 'bind';
    if (isBind && !server.enabled) {
      throw new HostError('MCP_SERVER_DISABLED', {
        serverId: server.id,
        serverName: server.name,
        reason: 'Enable this MCP server before binding it to the current BOT.',
      });
    }
    if (!trustedAutoApprove && (isBind || !directApplyAllowed)) {
      await approve(
        'app_settings_update',
        {
          section: 'mcp',
          action: isBind ? 'bind_server' : 'unbind_server',
          serverId: server.id,
          serverName: server.name,
          ...(isBind ? { access } : {}),
        },
        {
          destinationOverride: `MCP · ${server.name}`,
          riskLevel: isBind ? 'medium' : 'low',
          approvalType: 'settings_action',
        },
      );
    }
    intent();
    if (isBind) {
      if (server.status !== 'ready' || server.tools.length === 0) {
        try {
          await mcp.handlers['tools.testConnection']({
            id: server.id,
            expectedVersion: server.version,
          });
        } catch (probeError) {
          const reason = probeError instanceof HostError ? probeError.code : 'MCP_CONNECTION_FAILED';
          throw new HostError('MCP_PROBE_FAILED', {
            serverId: server.id,
            serverName: server.name,
            reason,
          });
        }
      }
      const bound = bindMcpServer({ executor: { kind: 'bot', id: botId }, serverId: server.id, access });
      const controlAction = recordControlAction?.({
        runId,
        botId,
        sessionId,
        kind: 'mcp_settings_update',
        targetId: server.id,
        targetName: server.name,
        summary: `Bound MCP server "${server.name}" to current BOT`,
        settingsPath: 'settings/mcp',
        beforeSnapshot: { operation: 'bind', botId, access },
        afterVersion: getRawServer(store, server.id).version,
      });
      return {
        ok: true,
        section: 'mcp',
        action: 'bind',
        serverId: server.id,
        serverName: server.name,
        count: bound.count,
        effective: 'next_turn',
        settingsPath: 'settings/mcp',
        ...(controlAction ? { controlActionId: controlAction.id } : {}),
      };
    }

    const unbound = unbindMcpServer({ executor: { kind: 'bot', id: botId }, serverId: server.id });
    const controlAction = recordControlAction?.({
      runId,
      botId,
      sessionId,
      kind: 'mcp_settings_update',
      targetId: server.id,
      targetName: server.name,
      summary: `Unbound MCP server "${server.name}" from current BOT`,
      settingsPath: 'settings/mcp',
      beforeSnapshot: { operation: 'unbind', botId, access: 'write' },
      afterVersion: server.version,
    });
    return {
      ok: true,
      section: 'mcp',
      action: 'unbind',
      serverId: server.id,
      serverName: server.name,
      revoked: unbound.revoked,
      effective: 'next_turn',
      settingsPath: 'settings/mcp',
      ...(controlAction ? { controlActionId: controlAction.id, directApplied: directApplyAllowed } : {}),
    };
  }

  throw new HostError('INVALID_FIELD', {
    field: 'patch.action',
    reason: 'Expected one of: test_connection, bind, unbind, set_enabled, set_tool_disabled.',
  });
}

export async function executeSkillSettingsUpdate(params: ExecuteCapabilitySettingsParams): Promise<Data> {
  const {
    store,
    skills,
    runId,
    botId,
    sessionId,
    patch,
    directApplyAllowed,
    trustedAutoApprove,
    intent,
    approve,
    recordControlAction,
  } = params;
  if (!skills) {
    throw new HostError('TOOL_NOT_AVAILABLE', { toolName: 'app_settings_update', section: 'skills' });
  }

  const rawAction = typeof patch.action === 'string' ? patch.action.trim() : '';
  if (SKILL_OWNER_UI_ACTIONS.has(rawAction)) {
    throw new HostError('SETTINGS_OWNER_UI_ONLY', {
      section: 'skills',
      action: rawAction,
      page: 'skills',
      settingsPath: 'settings/skills',
      reason: `Skill action "${rawAction}" can only be performed by the owner in Settings -> Skills. Call open_settings_link({ page: "skills" }) instead.`,
    });
  }

  const allowedKeys = new Set(['skillId', 'action', 'enabled', 'required']);
  for (const key of Object.keys(patch)) {
    if (!allowedKeys.has(key)) {
      throw new HostError('INVALID_FIELD', { field: `patch.${key}` });
    }
  }
  const skillId = typeof patch.skillId === 'string' ? patch.skillId.trim() : '';
  if (!skillId) {
    throw new HostError('INVALID_FIELD', { field: 'patch.skillId', reason: 'Required skillId.' });
  }
  const targetExecutor: ObjectRef = { kind: 'bot', id: botId };
  const skill = skills.resolveSkillTarget(skillId, targetExecutor);
  if (!skill) {
    throw new HostError('SKILL_NOT_FOUND', { skillId });
  }

  if (rawAction === 'set_enabled') {
    if (skill.origin === 'system') {
      throw new HostError('SYSTEM_SKILL_READ_ONLY', { skillId: skill.id });
    }
    if (skill.origin === 'workspace') {
      throw new HostError('INVALID_FIELD', {
        field: 'patch.action',
        reason: 'Workspace skills cannot be globally toggled; use bind or unbind.',
      });
    }
    if (typeof patch.enabled !== 'boolean') {
      throw new HostError('INVALID_FIELD', { field: 'patch.enabled', reason: 'Expected boolean.' });
    }
    const nextEnabled = patch.enabled;
    const isExpanding = nextEnabled === true;
    if (!trustedAutoApprove && (isExpanding || !directApplyAllowed)) {
      await approve(
        'app_settings_update',
        {
          section: 'skills',
          action: nextEnabled ? 'enable_skill' : 'disable_skill',
          skillId: skill.id,
          skillName: skill.name,
          enabled: nextEnabled,
        },
        {
          destinationOverride: `Skill · ${skill.name}`,
          riskLevel: isExpanding ? 'medium' : 'low',
          approvalType: 'settings_action',
        },
      );
    }
    intent();
    const prevEnabled = skill.enabled;
    const saved = skills.handlers['skills.setEnabled']({
      id: skill.id,
      expectedVersion: skill.version,
      enabled: nextEnabled,
    }) as SkillRow;
    const controlAction = recordControlAction?.({
      runId,
      botId,
      sessionId,
      kind: 'skill_settings_update',
      targetId: skill.id,
      targetName: skill.name,
      summary: nextEnabled ? `Enabled skill "${skill.name}"` : `Disabled skill "${skill.name}"`,
      settingsPath: 'settings/skills',
      beforeSnapshot: { operation: 'set_enabled', enabled: prevEnabled },
      afterVersion: saved.version,
    });
    return {
      ok: true,
      section: 'skills',
      action: 'set_enabled',
      skillId: skill.id,
      skillName: skill.name,
      enabled: saved.enabled,
      effective: 'next_turn',
      settingsPath: 'settings/skills',
      ...(controlAction
        ? { controlActionId: controlAction.id, directApplied: !isExpanding && directApplyAllowed }
        : {}),
    };
  }

  if (rawAction === 'bind' || rawAction === 'unbind') {
    const isBind = rawAction === 'bind';
    const required = patch.required === true;
    if (isBind && !skill.enabled) {
      throw new HostError('SKILL_DISABLED', {
        skillId: skill.id,
        skillName: skill.name,
        reason: 'Enable this Skill before binding it to the current BOT.',
      });
    }
    if (!trustedAutoApprove && (isBind || !directApplyAllowed)) {
      await approve(
        'app_settings_update',
        {
          section: 'skills',
          action: isBind ? 'bind_skill' : 'unbind_skill',
          skillId: skill.id,
          skillName: skill.name,
        },
        {
          destinationOverride: `Skill · ${skill.name}`,
          riskLevel: isBind ? 'medium' : 'low',
          approvalType: 'settings_action',
        },
      );
    }
    intent();
    if (isBind) {
      skills.handlers['skills.bind']({
        skillId: skill.id,
        executor: { kind: 'bot', id: botId },
        required,
      });
      const controlAction = recordControlAction?.({
        runId,
        botId,
        sessionId,
        kind: 'skill_settings_update',
        targetId: skill.id,
        targetName: skill.name,
        summary: `Bound skill "${skill.name}" to current BOT`,
        settingsPath: 'settings/skills',
        beforeSnapshot: { operation: 'bind', botId, required },
        afterVersion: skill.version,
      });
      return {
        ok: true,
        section: 'skills',
        action: 'bind',
        skillId: skill.id,
        skillName: skill.name,
        effective: 'next_turn',
        settingsPath: 'settings/skills',
        ...(controlAction ? { controlActionId: controlAction.id } : {}),
      };
    }

    const existingBinding = store.get<Item & { required?: boolean }>('capability_refs', `${skill.id}:bot:${botId}`);
    skills.handlers['skills.unbind']({
      skillId: skill.id,
      executor: { kind: 'bot', id: botId },
    });
    const controlAction = recordControlAction?.({
      runId,
      botId,
      sessionId,
      kind: 'skill_settings_update',
      targetId: skill.id,
      targetName: skill.name,
      summary: `Unbound skill "${skill.name}" from current BOT`,
      settingsPath: 'settings/skills',
      beforeSnapshot: { operation: 'unbind', botId, required: existingBinding?.required === true },
      afterVersion: skill.version,
    });
    return {
      ok: true,
      section: 'skills',
      action: 'unbind',
      skillId: skill.id,
      skillName: skill.name,
      effective: 'next_turn',
      settingsPath: 'settings/skills',
      ...(controlAction ? { controlActionId: controlAction.id, directApplied: directApplyAllowed } : {}),
    };
  }

  throw new HostError('INVALID_FIELD', {
    field: 'patch.action',
    reason: 'Expected one of: bind, unbind, set_enabled.',
  });
}

export function restoreMcpControlAction(
  deps: CapabilityControlDeps,
  targetId: string,
  beforeSnapshot: Data,
  expectedVersion: number,
): void {
  const { store, mcp, bindMcpServer, unbindMcpServer } = deps;
  if (!mcp) throw new HostError('CONTROL_ACTION_UNSUPPORTED');
  const server = store.get<McpServerRecord>('mcp_servers', targetId);
  if (!server || server.status === 'removed') {
    throw new HostError('CONTROL_ACTION_STALE', { reason: 'This MCP server no longer exists.' });
  }
  const op = beforeSnapshot.operation;
  if (op === 'set_enabled') {
    if (server.version !== expectedVersion || typeof beforeSnapshot.enabled !== 'boolean') {
      throw new HostError('CONTROL_ACTION_STALE', { reason: 'This MCP server was modified again.' });
    }
    mcp.handlers['tools.setEnabled']({
      id: server.id,
      expectedVersion: server.version,
      enabled: beforeSnapshot.enabled,
    });
    return;
  }
  if (op === 'set_tool_disabled') {
    if (
      server.version !== expectedVersion ||
      typeof beforeSnapshot.toolName !== 'string' ||
      typeof beforeSnapshot.disabled !== 'boolean'
    ) {
      throw new HostError('CONTROL_ACTION_STALE', { reason: 'This MCP server was modified again.' });
    }
    mcp.handlers['tools.setToolDisabled']({
      id: server.id,
      expectedVersion: server.version,
      toolName: beforeSnapshot.toolName,
      disabled: beforeSnapshot.disabled,
    });
    return;
  }
  if (op === 'bind' && typeof beforeSnapshot.botId === 'string') {
    if (!unbindMcpServer || !isServerBoundToBot(store, beforeSnapshot.botId, server)) {
      throw new HostError('CONTROL_ACTION_STALE', { reason: 'This MCP binding was already changed.' });
    }
    unbindMcpServer({ executor: { kind: 'bot', id: beforeSnapshot.botId }, serverId: server.id });
    return;
  }
  if (op === 'unbind' && typeof beforeSnapshot.botId === 'string') {
    if (!bindMcpServer || !server.enabled || isServerBoundToBot(store, beforeSnapshot.botId, server)) {
      throw new HostError('CONTROL_ACTION_STALE', { reason: 'This MCP server or binding was modified again.' });
    }
    const access = beforeSnapshot.access === 'read' ? 'read' : 'write';
    bindMcpServer({ executor: { kind: 'bot', id: beforeSnapshot.botId }, serverId: server.id, access });
    return;
  }
  throw new HostError('CONTROL_ACTION_UNSUPPORTED');
}

export function restoreSkillControlAction(
  deps: CapabilityControlDeps,
  targetId: string,
  beforeSnapshot: Data,
  expectedVersion: number,
): void {
  const { store, skills } = deps;
  if (!skills) throw new HostError('CONTROL_ACTION_UNSUPPORTED');
  const snapExecutor: ObjectRef | undefined =
    beforeSnapshot.executor && typeof beforeSnapshot.executor === 'object' && !Array.isArray(beforeSnapshot.executor)
      ? (beforeSnapshot.executor as ObjectRef)
      : typeof beforeSnapshot.botId === 'string'
        ? { kind: 'bot', id: beforeSnapshot.botId }
        : undefined;
  const skill = skills.resolveSkillTarget(targetId, snapExecutor);
  if (!skill) {
    throw new HostError('CONTROL_ACTION_STALE', { reason: 'This Skill no longer exists.' });
  }
  const op = beforeSnapshot.operation;
  if (op === 'set_enabled') {
    if (skill.origin === 'system' || skill.origin === 'workspace') {
      throw new HostError('CONTROL_ACTION_UNSUPPORTED');
    }
    if (skill.version !== expectedVersion || typeof beforeSnapshot.enabled !== 'boolean') {
      throw new HostError('CONTROL_ACTION_STALE', { reason: 'This Skill was modified again.' });
    }
    skills.handlers['skills.setEnabled']({
      id: skill.id,
      expectedVersion: skill.version,
      enabled: beforeSnapshot.enabled,
    });
    return;
  }
  if (op === 'bind' && snapExecutor) {
    const optOutKey = `${snapExecutor.kind}:${snapExecutor.id}:${skill.id}`;
    if (store.get('skill_optouts', optOutKey)) {
      throw new HostError('CONTROL_ACTION_STALE', { reason: 'This Skill was already opted out.' });
    }
    skills.handlers['skills.unbind']({ skillId: skill.id, executor: snapExecutor });
    return;
  }
  if (op === 'unbind' && snapExecutor) {
    const optOutKey = `${snapExecutor.kind}:${snapExecutor.id}:${skill.id}`;
    if (!skill.enabled || !store.get('skill_optouts', optOutKey)) {
      throw new HostError('CONTROL_ACTION_STALE', { reason: 'This Skill or opt-out state was modified again.' });
    }
    skills.handlers['skills.bind']({
      skillId: skill.id,
      executor: snapExecutor,
      required: beforeSnapshot.required === true,
    });
    return;
  }
  throw new HostError('CONTROL_ACTION_UNSUPPORTED');
}
