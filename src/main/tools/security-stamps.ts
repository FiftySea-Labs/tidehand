import { normalizeBrowserProfileBinding } from '../../shared/browser';
import {
  HostError,
  type Data,
  type Item,
  type PreparedRun,
  type Run,
  type Store,
  type ValidatePreparedContext,
} from '../../shared/host';
import { isAnyBrowserToolName, type createControlledBrowser } from '../integrations/browser';
import { isComputerToolName } from '../integrations/computer-use';
import type { PrincipalAclPolicy } from '../remote/acl';
import { digest } from '../domains/common';
import { ANDROID_TOOL_SPECS, SSH_TOOL_SPECS, type EngineeringCapabilities } from '../domains/engineering-tools';
import type { createMcp, McpServerRecord } from '../domains/mcp';
import { isShellAllowed, RUN_SHELL_SPEC } from '../domains/shell-tool';
import { normalizeDomainPrefixedToolName, TOOL_CALL_NAME } from '../domains/tool-registry';
import { INVOKE_FLOW_TOOL_DEF } from './flow-runtime-tools';
import { isComputerUseOptedOut, isMcpServerOptedOut, listRunGrants } from './grant-handlers';

const SSH_TOOL_NAMES = new Set(SSH_TOOL_SPECS.map((spec) => spec.name));
const ANDROID_TOOL_NAMES = new Set(ANDROID_TOOL_SPECS.map((spec) => spec.name));

export type CapabilityStamps = {
  shellAllowed: boolean;
  browserEnabled: boolean;
  browserProfileDigest: string;
  computerUseAllowed: boolean;
  sshAllowed: boolean;
  androidAllowed: boolean;
};

export interface SecurityStampDeps {
  store: Store;
  mcp: ReturnType<typeof createMcp>;
  browser?: ReturnType<typeof createControlledBrowser>;
  resolveRunPolicy: (run: Run) => PrincipalAclPolicy | undefined;
  getEngineeringCapabilities?: () => EngineeringCapabilities | undefined;
}

/**
 * Encapsulates mid-run capability, grant, and MCP server security stamp
 * calculation and drift validation (`TOOL_GRANT_CHANGED`).
 */
export function createSecurityStampValidator(deps: SecurityStampDeps) {
  const { store, mcp, browser, resolveRunPolicy, getEngineeringCapabilities } = deps;

  function coreGrantStamp(run: Run) {
    const policy = resolveRunPolicy(run);
    return digest([policy ? [policy.id, policy.version] : null]);
  }

  function nonMcpGrantsSnapshot(run: Run): Record<string, string> {
    const snapshot: Record<string, string> = {};
    for (const row of listRunGrants(store, run)) {
      if (row.toolName.startsWith('mcp_')) continue;
      snapshot[row.id] = digest([
        row.id,
        row.version,
        row.toolName,
        row.resourcePath ?? null,
        row.resourceIdentity ?? null,
        row.access,
        row.schemaDigest ?? null,
      ]);
    }
    return snapshot;
  }

  function capabilitySecurityStamps(run: Run): CapabilityStamps {
    const entityTable = run.request.executor.kind === 'bot' ? 'bots' : 'flows';
    const entity = store.get<Item & { allowShell?: boolean; browserProfile?: unknown }>(
      entityTable,
      run.request.executor.id,
    );
    return {
      shellAllowed: isShellAllowed(run.request.executor.kind, entity),
      browserEnabled: browser?.isEnabled() === true,
      browserProfileDigest: digest(normalizeBrowserProfileBinding(entity?.browserProfile) ?? { mode: 'default' }),
      computerUseAllowed: !isComputerUseOptedOut(store, run.request.executor),
      sshAllowed: getEngineeringCapabilities?.()?.ssh === true,
      androidAllowed: getEngineeringCapabilities?.()?.android === true,
    };
  }

  function buildAuthorizationMetadata(run: Run) {
    return {
      authorizationStamp: coreGrantStamp(run),
      nonMcpGrantsSnapshot: nonMcpGrantsSnapshot(run),
      capabilityStamps: capabilitySecurityStamps(run),
    };
  }

  function validateNonMcpGrantsPrepared(run: Run, prepared: PreparedRun, details?: Data) {
    const rawSnapshot = prepared.metadata?.nonMcpGrantsSnapshot;
    if (!rawSnapshot || typeof rawSnapshot !== 'object' || Array.isArray(rawSnapshot)) return;
    const prevSnapshot = rawSnapshot as Record<string, string>;
    const currentSnapshot = nonMcpGrantsSnapshot(run);
    for (const [grantId, prevDigest] of Object.entries(prevSnapshot)) {
      if (currentSnapshot[grantId] !== prevDigest) {
        throw new HostError('TOOL_GRANT_CHANGED', details);
      }
    }
  }

  function validateCapabilityTargetPrepared(run: Run, prepared: PreparedRun, targetName: string) {
    const rawStamps = prepared.metadata?.capabilityStamps;
    const stamped =
      rawStamps && typeof rawStamps === 'object' && !Array.isArray(rawStamps)
        ? (rawStamps as Partial<CapabilityStamps>)
        : undefined;
    const current = capabilitySecurityStamps(run);
    const details = { toolName: targetName };

    if (targetName === RUN_SHELL_SPEC.name) {
      if (stamped?.shellAllowed === true && !current.shellAllowed) throw new HostError('TOOL_GRANT_CHANGED', details);
      return;
    }
    if (isAnyBrowserToolName(targetName)) {
      if (stamped?.browserEnabled === true && !current.browserEnabled) {
        throw new HostError('TOOL_GRANT_CHANGED', details);
      }
      if (stamped?.browserProfileDigest && current.browserProfileDigest !== stamped.browserProfileDigest) {
        throw new HostError('TOOL_GRANT_CHANGED', details);
      }
      return;
    }
    if (isComputerToolName(targetName)) {
      if (stamped?.computerUseAllowed === true && !current.computerUseAllowed) {
        throw new HostError('TOOL_GRANT_CHANGED', details);
      }
      return;
    }
    if (SSH_TOOL_NAMES.has(targetName)) {
      if (stamped?.sshAllowed === true && !current.sshAllowed) throw new HostError('TOOL_GRANT_CHANGED', details);
      return;
    }
    if (ANDROID_TOOL_NAMES.has(targetName)) {
      if (stamped?.androidAllowed === true && !current.androidAllowed) {
        throw new HostError('TOOL_GRANT_CHANGED', details);
      }
    }
  }

  function mcpServerSecurityStamp(run: Run, serverId: string, trackedToolNames: string[]) {
    const raw = store.get<McpServerRecord>('mcp_servers', serverId);
    const active = Boolean(raw && raw.status !== 'removed' && raw.enabled && raw.status === 'ready');
    const disabledTools = active ? [...(raw!.disabledTools ?? [])].sort() : [];
    const trackedSet = new Set(trackedToolNames);
    const serverGrants = listRunGrants(store, run)
      .filter((row) => trackedSet.has(row.toolName))
      .map((row) => [row.id, row.version, row.toolName, row.serverIdentity ?? null])
      .sort();
    return digest([
      serverId,
      isMcpServerOptedOut(store, run.request.executor, serverId),
      active,
      active ? raw!.version : null,
      active ? raw!.environmentIdentity : null,
      active ? raw!.trustReadOnlyHint === true : false,
      disabledTools,
      serverGrants,
    ]);
  }

  function mcpToolSecurityStamp(run: Run, item: NonNullable<ReturnType<typeof mcp.find>>) {
    const matchingGrants = listRunGrants(store, run)
      .filter(
        (grant) =>
          grant.toolName === item.tool.qualifiedName &&
          grant.schemaDigest === item.tool.schemaDigest &&
          grant.serverIdentity === item.server.environmentIdentity,
      )
      .map((grant) => [grant.id, grant.version, grant.serverIdentity ?? null])
      .sort();
    return [
      item.server.id,
      item.server.version,
      item.server.enabled,
      item.server.status,
      item.server.environmentIdentity,
      item.server.trustReadOnlyHint === true,
      item.tool.qualifiedName,
      matchingGrants,
    ];
  }

  function resolveTargetToolName(prepared: PreparedRun, toolName?: string, input?: Data): string | undefined {
    if (!toolName) return undefined;
    const availableNames = new Set([
      ...(prepared.tools ?? []).map((tool) => tool.name),
      ...(Array.isArray(prepared.metadata?.deferredToolNames) ? (prepared.metadata.deferredToolNames as string[]) : []),
    ]);
    const normalizedOuter = normalizeDomainPrefixedToolName(toolName, availableNames);
    if (normalizedOuter === TOOL_CALL_NAME && typeof input?.name === 'string' && input.name.trim()) {
      return normalizeDomainPrefixedToolName(input.name.trim(), availableNames);
    }
    if (normalizedOuter === INVOKE_FLOW_TOOL_DEF.name) {
      const explicitToolName =
        typeof input?.toolName === 'string' && input.toolName.trim() ? input.toolName.trim() : '';
      if (explicitToolName) {
        return normalizeDomainPrefixedToolName(explicitToolName, availableNames);
      }
      const stepId = typeof input?.stepId === 'string' ? input.stepId.trim() : '';
      if (stepId && Array.isArray(prepared.metadata?.steps)) {
        const matchedStep = (prepared.metadata.steps as Array<{ id?: unknown; toolName?: unknown }>).find(
          (step) => step?.id === stepId && typeof step.toolName === 'string' && step.toolName.trim(),
        );
        if (matchedStep && typeof matchedStep.toolName === 'string') {
          return normalizeDomainPrefixedToolName(matchedStep.toolName.trim(), availableNames);
        }
      }
    }
    return normalizedOuter;
  }

  function validateMcpTargetPrepared(run: Run, prepared: PreparedRun, targetName: string) {
    const toolServerMap =
      prepared.metadata?.mcpToolServerMap &&
      typeof prepared.metadata.mcpToolServerMap === 'object' &&
      !Array.isArray(prepared.metadata.mcpToolServerMap)
        ? (prepared.metadata.mcpToolServerMap as Record<string, string>)
        : undefined;
    const serverStamps =
      prepared.metadata?.mcpServerStamps &&
      typeof prepared.metadata.mcpServerStamps === 'object' &&
      !Array.isArray(prepared.metadata.mcpServerStamps)
        ? (prepared.metadata.mcpServerStamps as Record<string, string>)
        : undefined;
    const mappedServerId = toolServerMap?.[targetName];
    const isMcpTarget = Boolean(mappedServerId) || targetName.startsWith('mcp_');
    if (!isMcpTarget) return;
    const serverId = mappedServerId ?? mcp.find(targetName)?.server.id;
    const details = { toolName: targetName };
    if (!serverId || !serverStamps || typeof serverStamps[serverId] !== 'string') {
      throw new HostError('TOOL_GRANT_CHANGED', details);
    }
    const trackedToolNames = Object.entries(toolServerMap ?? {})
      .filter(([, id]) => id === serverId)
      .map(([name]) => name);
    if (mcpServerSecurityStamp(run, serverId, trackedToolNames) !== serverStamps[serverId]) {
      throw new HostError('TOOL_GRANT_CHANGED', details);
    }
  }

  function validatePrepared(run: Run, prepared: PreparedRun, context?: ValidatePreparedContext) {
    const targetName = resolveTargetToolName(prepared, context?.toolName, context?.input);
    const grantDetails = targetName ? { toolName: targetName } : undefined;
    if (prepared.metadata?.authorizationStamp !== coreGrantStamp(run)) {
      throw new HostError('TOOL_GRANT_CHANGED', grantDetails);
    }
    validateNonMcpGrantsPrepared(run, prepared, grantDetails);
    if (targetName) {
      validateCapabilityTargetPrepared(run, prepared, targetName);
      validateMcpTargetPrepared(run, prepared, targetName);
    }
  }

  return {
    buildAuthorizationMetadata,
    mcpServerSecurityStamp,
    mcpToolSecurityStamp,
    validateCapabilityTargetPrepared,
    validateMcpTargetPrepared,
    validatePrepared,
  };
}
