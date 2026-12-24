import { HostError, type Data, type Item } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { normalizeExecutorPermissionPolicy, permissionPolicyRank } from '../../policy/trusted-policy';
import { isOwnerPolicy } from '../acl';
import { readSafeWorkspaceFile, readSafeWorkspaceImage } from '../workspace-read';
import { remoteAvatarFields } from './legacy-avatar';
import type { GatewayNativeActionHandler } from './types';

const handleBotLifecycle: GatewayNativeActionHandler = async (ctx, input, _device, _policy, action) => {
  const botId =
    typeof input.botId === 'string' ? input.botId.trim() : typeof input.id === 'string' ? input.id.trim() : '';
  if (!botId) return { ok: false, error: { code: 'INVALID_INPUT', details: { field: 'botId' } } };
  const hostAct = action === 'remote.botArchive' ? 'bots.archive' : 'bots.restore';
  return ctx.invokeHostAction(hostAct, {
    botId,
    expectedVersion: input.expectedVersion,
  });
};

const handleFlowLifecycle: GatewayNativeActionHandler = async (ctx, input, _device, _policy, action) => {
  const flowId =
    typeof input.flowId === 'string' ? input.flowId.trim() : typeof input.id === 'string' ? input.id.trim() : '';
  if (!flowId) return { ok: false, error: { code: 'INVALID_INPUT', details: { field: 'flowId' } } };
  const hostAct =
    action === 'remote.flowArchive'
      ? 'flows.archive'
      : action === 'remote.flowRestore'
        ? 'flows.restore'
        : 'flows.delete';
  const res = await ctx.invokeHostAction(hostAct, {
    flowId,
    expectedVersion: input.expectedVersion,
  });
  if (res.ok) ctx.eventBus.emitFlowsOverview('flow.run.changed', { flowId });
  return res;
};

export const ENTITY_MUTATION_HANDLERS: Readonly<Record<string, GatewayNativeActionHandler>> = {
  'remote.botSelectModel': async (ctx, input) => {
    const botId = typeof input.botId === 'string' ? input.botId.trim() : '';
    if (!botId) return { ok: false, error: { code: 'INVALID_INPUT' } };
    const existing = ctx.store.get<
      Item & {
        name: string;
        role: string;
        summary?: string;
        avatarColor?: string;
        avatar?: unknown;
        workspacePath?: string;
        permissionPolicy?: string;
        autoCompactThreshold?: number;
        allowExtendedContextWindow?: boolean;
        starterPrompts?: string[];
        version: number;
      }
    >(STORE_TABLES.bots, botId);
    if (!existing) return { ok: false, error: { code: 'BOT_NOT_FOUND' } };
    // Only update model selection; preserve existing permissionPolicy and workspacePath.
    return ctx.invokeHostAction('bots.save', {
      id: existing.id,
      expectedVersion: input.expectedVersion ?? existing.version,
      name: existing.name,
      role: existing.role,
      selection: input.selection,
    });
  },

  'remote.botCreate': async (ctx, input, _device, policy) => {
    const owner = isOwnerPolicy(policy);
    if (
      Object.hasOwn(input, 'workspacePath') ||
      Object.hasOwn(input, 'dedicatedPrincipalId') ||
      (!owner && (input.allowShell === true || input.permissionPolicy === 'trusted'))
    ) {
      return { ok: false, error: { code: 'REMOTE_PRIVILEGE_REQUIRED' } };
    }
    const safePolicy = owner
      ? input.permissionPolicy === 'ask' || input.permissionPolicy === 'trusted'
        ? input.permissionPolicy
        : 'workspace_auto'
      : 'ask';
    const payload: Data = {
      name: input.name,
      role: input.role,
      ...remoteAvatarFields(input, 'bot'),
      permissionPolicy: safePolicy,
      allowShell: owner ? input.allowShell === true : false,
    };
    if (typeof input.summary === 'string') payload.summary = input.summary;
    if (Array.isArray(input.starterPrompts)) payload.starterPrompts = input.starterPrompts;
    if (typeof input.allowWebSearch === 'boolean') payload.allowWebSearch = input.allowWebSearch;
    if (typeof input.autoCompactThreshold === 'number') payload.autoCompactThreshold = input.autoCompactThreshold;
    if (typeof input.allowExtendedContextWindow === 'boolean') {
      if (input.allowExtendedContextWindow === true && !owner && !policy.capabilities.canSelectBotModel) {
        return { ok: false, error: { code: 'ACL_FORBIDDEN', details: { field: 'allowExtendedContextWindow' } } };
      }
      payload.allowExtendedContextWindow = input.allowExtendedContextWindow;
    }
    if (owner && typeof input.groupId === 'string' && input.groupId.trim()) payload.groupId = input.groupId.trim();
    if (Object.hasOwn(input, 'selection') && (owner || policy.capabilities.canSelectBotModel)) {
      payload.selection = input.selection;
    }
    if (!owner) {
      payload.dedicatedPrincipalId = policy.id;
    }

    const saved = await ctx.invokeHostAction('bots.save', payload);
    if (!saved.ok) return saved;
    const created = saved.value as { id?: string; version?: number; workspacePath?: string } | undefined;
    let finalBot: unknown = saved.value;
    if (created?.id) {
      const wsRes = await ctx.invokeHostAction('bots.ensureDefaultWorkspace', { botId: created.id }).catch(() => null);
      if (wsRes?.ok && wsRes.value) finalBot = wsRes.value;
      if (!owner) {
        let granted = false;
        let lastError: unknown;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            const latestPolicy = ctx.aclStore.resolvePolicy(policy.id);
            ctx.aclStore.savePrincipal({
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
            ctx.store.remove(STORE_TABLES.bots, created.id);
          } catch {
            // Best-effort compensation rollback.
          }
          throw lastError instanceof Error ? lastError : new HostError('ACL_GRANT_FAILED');
        }
        ctx.notifyAclChanged(policy.id);
      }
    }
    return { ok: true, value: finalBot };
  },

  'remote.botUpdate': async (ctx, input, _device, policy) => {
    const botId =
      typeof input.botId === 'string' ? input.botId.trim() : typeof input.id === 'string' ? input.id.trim() : '';
    if (!botId) return { ok: false, error: { code: 'INVALID_INPUT', details: { field: 'botId' } } };
    const owner = isOwnerPolicy(policy);
    if (
      Object.hasOwn(input, 'workspacePath') ||
      Object.hasOwn(input, 'dedicatedPrincipalId') ||
      (!owner && (input.allowShell === true || input.permissionPolicy === 'trusted'))
    ) {
      return { ok: false, error: { code: 'REMOTE_PRIVILEGE_REQUIRED' } };
    }
    const existing = ctx.store.get<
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
        allowExtendedContextWindow?: boolean;
        starterPrompts?: string[];
        selection?: unknown;
        groupId?: string;
        dedicatedPrincipalId?: string;
        version: number;
      }
    >(STORE_TABLES.bots, botId);
    if (!existing) return { ok: false, error: { code: 'BOT_NOT_FOUND' } };

    let nextPermissionPolicy = normalizeExecutorPermissionPolicy('bot', existing.permissionPolicy);
    if (Object.hasOwn(input, 'permissionPolicy') && typeof input.permissionPolicy === 'string') {
      const requested = input.permissionPolicy;
      if (requested !== 'ask' && requested !== 'workspace_auto' && requested !== 'trusted') {
        return { ok: false, error: { code: 'REMOTE_PRIVILEGE_REQUIRED', details: { field: 'permissionPolicy' } } };
      }
      if (!owner && permissionPolicyRank(requested, 'bot') > permissionPolicyRank(nextPermissionPolicy, 'bot')) {
        return { ok: false, error: { code: 'REMOTE_PRIVILEGE_REQUIRED', details: { field: 'permissionPolicy' } } };
      }
      nextPermissionPolicy = requested;
    }

    const nextAllowShell = owner
      ? typeof input.allowShell === 'boolean'
        ? input.allowShell
        : existing.allowShell !== false
      : Object.hasOwn(input, 'allowShell') && input.allowShell === false
        ? false
        : existing.allowShell !== false;
    if (
      input.allowExtendedContextWindow === true &&
      existing.allowExtendedContextWindow !== true &&
      !owner &&
      !policy.capabilities.canSelectBotModel
    ) {
      return { ok: false, error: { code: 'ACL_FORBIDDEN', details: { field: 'allowExtendedContextWindow' } } };
    }
    const saveInput: Data = {
      id: existing.id,
      expectedVersion: input.expectedVersion ?? existing.version,
      name: Object.hasOwn(input, 'name') ? input.name : existing.name,
      role: Object.hasOwn(input, 'role') ? input.role : existing.role,
      summary: Object.hasOwn(input, 'summary') ? input.summary : existing.summary,
      ...remoteAvatarFields(input, 'bot'),
      starterPrompts: Object.hasOwn(input, 'starterPrompts') ? input.starterPrompts : existing.starterPrompts,
      allowWebSearch: Object.hasOwn(input, 'allowWebSearch')
        ? input.allowWebSearch === true
        : (existing.allowWebSearch ?? false),
      allowShell: nextAllowShell,
      permissionPolicy: nextPermissionPolicy,
      autoCompactThreshold: Object.hasOwn(input, 'autoCompactThreshold')
        ? input.autoCompactThreshold
        : existing.autoCompactThreshold,
      allowExtendedContextWindow:
        typeof input.allowExtendedContextWindow === 'boolean'
          ? input.allowExtendedContextWindow
          : (existing.allowExtendedContextWindow ?? false),
      selection:
        Object.hasOwn(input, 'selection') && (owner || policy.capabilities.canSelectBotModel)
          ? input.selection
          : existing.selection,
      groupId: owner && Object.hasOwn(input, 'groupId') ? input.groupId : existing.groupId,
      ...(existing.workspacePath !== undefined ? { workspacePath: existing.workspacePath } : {}),
      ...(existing.dedicatedPrincipalId !== undefined ? { dedicatedPrincipalId: existing.dedicatedPrincipalId } : {}),
    };
    return ctx.invokeHostAction('bots.save', saveInput);
  },

  'remote.botArchive': handleBotLifecycle,
  'remote.botRestore': handleBotLifecycle,

  'remote.botDeletePreview': async (ctx, input) => {
    const botId =
      typeof input.botId === 'string' ? input.botId.trim() : typeof input.id === 'string' ? input.id.trim() : '';
    if (!botId) return { ok: false, error: { code: 'INVALID_INPUT', details: { field: 'botId' } } };
    return ctx.invokeHostAction('bots.deletePreview', { botId });
  },

  'remote.botDelete': async (ctx, input) => {
    const botId =
      typeof input.botId === 'string' ? input.botId.trim() : typeof input.id === 'string' ? input.id.trim() : '';
    if (!botId) return { ok: false, error: { code: 'INVALID_INPUT', details: { field: 'botId' } } };
    return ctx.invokeHostAction('bots.delete', {
      botId,
      expectedVersion: input.expectedVersion,
      deleteDefaultWorkspace: input.deleteDefaultWorkspace === true,
    });
  },

  'remote.flowSave': async (ctx, input, _device, policy) => {
    const owner = isOwnerPolicy(policy);
    if (
      Object.hasOwn(input, 'workspacePath') ||
      (!owner &&
        (input.allowShell === true || input.allowWorkspaceWrite === true || input.permissionPolicy === 'trusted'))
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
      ? ctx.store.get<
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
            inputFields?: Array<Record<string, unknown>>;
            version: number;
          }
        >(STORE_TABLES.flows, existingId)
      : undefined;

    let nextPermissionPolicy = existing
      ? normalizeExecutorPermissionPolicy('flow', existing.permissionPolicy)
      : 'workspace_auto';
    if (Object.hasOwn(input, 'permissionPolicy') && typeof input.permissionPolicy === 'string') {
      const requested = input.permissionPolicy;
      if (requested !== 'ask' && requested !== 'workspace_auto' && requested !== 'trusted') {
        return { ok: false, error: { code: 'REMOTE_PRIVILEGE_REQUIRED', details: { field: 'permissionPolicy' } } };
      }
      if (
        !owner &&
        existing &&
        permissionPolicyRank(requested, 'flow') > permissionPolicyRank(nextPermissionPolicy, 'flow')
      ) {
        return { ok: false, error: { code: 'REMOTE_PRIVILEGE_REQUIRED', details: { field: 'permissionPolicy' } } };
      }
      nextPermissionPolicy = requested;
    }

    // Preserve Mac-side `directory` input defaultValues when a remote client omits them
    // (Mobile strips projector-sanitized directory defaults on metadata/policy saves so
    // it never echoes redacted paths back over remote RPC).
    const existingDirDefaults = new Map<string, unknown>();
    if (Array.isArray(existing?.inputFields)) {
      for (const rawField of existing.inputFields) {
        if (!rawField || typeof rawField !== 'object' || rawField.type !== 'directory') continue;
        const name = typeof rawField.name === 'string' && rawField.name.trim() ? rawField.name.trim() : '';
        if (name && rawField.defaultValue !== undefined) {
          existingDirDefaults.set(name, rawField.defaultValue);
        }
      }
    }
    const mergedInputFields = Array.isArray(input.inputFields)
      ? input.inputFields.map((rawField) => {
          if (!rawField || typeof rawField !== 'object' || Array.isArray(rawField)) return rawField;
          const field = rawField as Record<string, unknown>;
          if (field.type !== 'directory') return field;
          const name = typeof field.name === 'string' && field.name.trim() ? field.name.trim() : '';
          if (
            name &&
            existingDirDefaults.has(name) &&
            (!Object.hasOwn(field, 'defaultValue') || field.defaultValue === undefined)
          ) {
            return { ...field, defaultValue: existingDirDefaults.get(name) };
          }
          return field;
        })
      : (input.inputFields ?? []);

    const payload: Data = {
      ...(existingId ? { id: existingId } : {}),
      ...(input.expectedVersion !== undefined ? { expectedVersion: input.expectedVersion } : {}),
      name: input.name,
      goal: input.goal,
      steps: input.steps,
      inputFields: mergedInputFields,
      output: input.output,
      completion: input.completion,
      ...(Object.hasOwn(input, 'outputMode') ? { outputMode: input.outputMode } : {}),
      ...(Object.hasOwn(input, 'inputPresets') ? { inputPresets: input.inputPresets } : {}),
      ...(Object.hasOwn(input, 'notifyPolicy') ? { notifyPolicy: input.notifyPolicy } : {}),
      ...(Object.hasOwn(input, 'silentWhenNoUpdate') ? { silentWhenNoUpdate: input.silentWhenNoUpdate === true } : {}),
      ...(Object.hasOwn(input, 'preRunGuard') ? { preRunGuard: input.preRunGuard } : {}),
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
      ...remoteAvatarFields(input, 'flow'),
      permissionPolicy: nextPermissionPolicy,
      allowShell: owner
        ? typeof input.allowShell === 'boolean'
          ? input.allowShell
          : existing
            ? existing.allowShell !== false
            : false
        : existing
          ? Object.hasOwn(input, 'allowShell') && input.allowShell === false
            ? false
            : existing.allowShell === true
          : false,
      allowWorkspaceWrite: owner
        ? typeof input.allowWorkspaceWrite === 'boolean'
          ? input.allowWorkspaceWrite
          : (existing?.allowWorkspaceWrite ?? false)
        : existing
          ? Object.hasOwn(input, 'allowWorkspaceWrite') && input.allowWorkspaceWrite === false
            ? false
            : (existing.allowWorkspaceWrite ?? false)
          : false,
      ...(existing?.workspacePath !== undefined ? { workspacePath: existing.workspacePath } : {}),
    };
    const onlyAvatar =
      existingId &&
      input.avatar !== undefined &&
      Object.keys(input).every((key) => ['id', 'flowId', 'expectedVersion', 'avatar'].includes(key));
    const res = await ctx.invokeHostAction(
      'flows.save',
      onlyAvatar
        ? {
            id: existingId,
            expectedVersion: input.expectedVersion,
            avatar: payload.avatar === undefined ? existing?.avatar : payload.avatar,
          }
        : payload,
    );
    if (res.ok) {
      const flow = res.value as { id?: string } | undefined;
      if (!owner && !existingId && flow?.id) {
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            const latest = ctx.aclStore.resolvePolicy(policy.id);
            ctx.aclStore.savePrincipal({
              id: latest.id,
              expectedVersion: latest.version,
              displayName: latest.displayName,
              preset: latest.preset,
              flows: { ...latest.flows, grants: { ...latest.flows.grants, [flow.id]: 'run' } },
            });
            ctx.notifyAclChanged(policy.id);
            break;
          } catch (err) {
            if (err instanceof HostError && err.code === 'VERSION_CONFLICT') continue;
            break;
          }
        }
      }
      ctx.eventBus.emitFlowsOverview('flow.run.changed', { ...(flow?.id ? { flowId: flow.id } : {}) });
    }
    return res;
  },

  'remote.flowArchive': handleFlowLifecycle,
  'remote.flowRestore': handleFlowLifecycle,
  'remote.flowDelete': handleFlowLifecycle,

  'remote.scheduleSave': async (ctx, input, device, policy) => {
    if (policy && !isOwnerPolicy(policy) && input.channelDelivery !== undefined) {
      return { ok: false, error: { code: 'FORBIDDEN', details: { field: 'channelDelivery' } } };
    }
    const origin =
      typeof ctx.buildAuthoritativeOrigin === 'function'
        ? ctx.buildAuthoritativeOrigin(device, policy)
        : policy && !isOwnerPolicy(policy)
          ? { principalId: policy.id }
          : undefined;
    let payload: Data = origin ? { ...input, origin } : input;
    const scheduleId = typeof input.id === 'string' && input.id.trim() ? input.id.trim() : undefined;
    if (scheduleId && input.mode === 'flow' && typeof input.targetId === 'string' && input.targetId.trim()) {
      const targetId = input.targetId.trim();
      const existingRule = ctx.store.get<Item & { mode?: string; targetId?: string; input?: Record<string, unknown> }>(
        STORE_TABLES.schedules,
        scheduleId,
      );
      const flow = ctx.store.get<Item & { inputFields?: Array<{ name?: string; type?: string }> }>(
        STORE_TABLES.flows,
        targetId,
      );
      if (
        existingRule &&
        existingRule.mode === 'flow' &&
        existingRule.targetId === targetId &&
        existingRule.input &&
        typeof existingRule.input === 'object' &&
        !Array.isArray(existingRule.input) &&
        Array.isArray(flow?.inputFields)
      ) {
        const nextInput: Record<string, unknown> =
          input.input && typeof input.input === 'object' && !Array.isArray(input.input)
            ? { ...(input.input as Record<string, unknown>) }
            : {};
        let restored = false;
        for (const field of flow.inputFields) {
          if (field?.type !== 'directory' || typeof field.name !== 'string' || !field.name.trim()) continue;
          const fieldName = field.name.trim();
          if (
            (!Object.hasOwn(nextInput, fieldName) || nextInput[fieldName] === undefined) &&
            existingRule.input[fieldName] !== undefined
          ) {
            nextInput[fieldName] = existingRule.input[fieldName];
            restored = true;
          }
        }
        if (restored) {
          payload = { ...input, input: nextInput };
        }
      }
    }
    const res = await ctx.invokeHostAction('schedules.save', payload);
    if (res.ok) {
      const rule = res.value as { id?: string; mode?: string; targetId?: string; sessionId?: string } | undefined;
      ctx.eventBus.emitFlowsOverview('schedule.changed', { ...(rule?.id ? { scheduleId: rule.id } : {}) });
      if (input.autoCreateSession === true && rule?.mode === 'bot' && rule.targetId && rule.sessionId) {
        ctx.eventBus.emitBotSessionsChanged(rule.targetId, rule.sessionId);
      }
    }
    return res;
  },

  'remote.scheduleDelete': async (ctx, input) => {
    const id =
      typeof input.id === 'string'
        ? input.id.trim()
        : typeof input.scheduleId === 'string'
          ? input.scheduleId.trim()
          : '';
    if (!id) return { ok: false, error: { code: 'INVALID_INPUT', details: { field: 'id' } } };
    const res = await ctx.invokeHostAction('schedules.delete', {
      id,
      expectedVersion: input.expectedVersion,
    });
    if (res.ok) ctx.eventBus.emitFlowsOverview('schedule.changed', { scheduleId: id });
    return res;
  },

  'remote.workspaceReadFile': async (ctx, input, _device, policy) => {
    const botId = typeof input.botId === 'string' ? input.botId : '';
    const relativePath = typeof input.relativePath === 'string' ? input.relativePath : '';
    try {
      return { ok: true, value: readSafeWorkspaceFile(ctx.store, botId, relativePath, policy) };
    } catch (error) {
      if (error instanceof HostError) return { ok: false, error: { code: error.code, details: error.details } };
      return { ok: false, error: { code: 'WORKSPACE_PATH_BLOCKED' } };
    }
  },

  'remote.workspaceReadImage': async (ctx, input, _device, policy) => {
    const botId = typeof input.botId === 'string' ? input.botId : '';
    const relativePath = typeof input.relativePath === 'string' ? input.relativePath : '';
    try {
      return { ok: true, value: await readSafeWorkspaceImage(ctx.store, botId, relativePath, policy) };
    } catch (error) {
      if (error instanceof HostError) return { ok: false, error: { code: error.code, details: error.details } };
      return { ok: false, error: { code: 'WORKSPACE_PATH_BLOCKED' } };
    }
  },

  'tools.setEnabled': async (ctx, input) => {
    if (input.enabled !== true) return undefined;
    const serverId =
      typeof input.id === 'string' && input.id.trim()
        ? input.id.trim()
        : typeof input.serverId === 'string' && input.serverId.trim()
          ? input.serverId.trim()
          : '';
    const beforeRow = serverId
      ? ctx.store.get<Item & { enabled?: boolean; environmentIdentity?: string }>(STORE_TABLES.mcp_servers, serverId)
      : undefined;
    const wasEnabled = beforeRow?.enabled === true;
    const beforeIdentity = beforeRow?.environmentIdentity;

    const enabledRes = await ctx.invokeHostAction('tools.setEnabled', input);
    if (!enabledRes.ok) return enabledRes;
    const enabledRow = enabledRes.value as { id?: string; version?: number } | undefined;
    const resolvedId = enabledRow?.id ?? serverId;
    const enabledVersion = enabledRow?.version;
    const probeRes = await ctx.invokeHostAction('tools.testConnection', {
      id: resolvedId,
      ...(typeof enabledVersion === 'number' ? { expectedVersion: enabledVersion } : {}),
    });
    if (!probeRes.ok) {
      let rolledBack = false;
      if (!wasEnabled && probeRes.error.code !== 'MCP_SERVER_CHANGED') {
        const latestRow = ctx.store.get<Item & { enabled?: boolean; version?: number; environmentIdentity?: string }>(
          STORE_TABLES.mcp_servers,
          resolvedId,
        );
        if (
          latestRow &&
          latestRow.enabled === true &&
          (!beforeIdentity || latestRow.environmentIdentity === beforeIdentity)
        ) {
          const rollbackRes = await ctx.invokeHostAction('tools.setEnabled', {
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
  },

  'remote.switchOfferRespond': async (ctx, input, device, policy) => {
    const runId = typeof input.runId === 'string' ? input.runId.trim() : '';
    if (!runId || typeof input.accept !== 'boolean') {
      return { ok: false, error: { code: 'INVALID_INPUT' } };
    }
    return ctx.invokeHostAction('runs.respondSwitchOffer', {
      ...input,
      origin: ctx.buildAuthoritativeOrigin(device, policy),
    });
  },
};
