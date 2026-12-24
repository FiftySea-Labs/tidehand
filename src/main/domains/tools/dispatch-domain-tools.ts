import {
  HostError,
  type Data,
  type Execution,
  type Handlers,
  type Item,
  type PreparedRun,
  type Runs,
  type Store,
} from '../../../shared/host';
import { evaluateRunCapabilities } from '../../capabilities/evaluate-run';
import type { createControlledBrowser } from '../../integrations/browser';
import type { createComputerUse } from '../../integrations/computer-use';
import { isOwnerPolicy } from '../../remote/acl';
import type { createApprovalService } from '../../tools/approval-service';
import {
  executeDeleteFlow,
  executeFlowOrScheduleNoUpdate,
  executeFlowRequestApproval,
  executeScheduleOpenItem,
  executeScheduleReportFailure,
  FLOW_NO_UPDATE_SPEC,
  SCHEDULE_NO_UPDATE_SPEC,
  SCHEDULE_OPEN_ITEM_SPEC,
  SCHEDULE_REPORT_FAILURE_SPEC,
} from './flow-runtime-tools';
import { LEDGER_TABLE, type listRunGrants, type Receipt } from './grant-handlers';
import { BUILTIN_MEMORY_TOOL_NAMES, executeMemoryOrHistoryTool, PROPOSE_MEMORY_SPEC } from './memory-tools';
import {
  executeHtmlPreview,
  executeRenderHtmlPreview,
  executeRenderInteractiveCard,
  HTML_PREVIEW_SPEC,
  RENDER_HTML_PREVIEW_SPEC,
} from './presentation-tools';
import type { createSecurityStampValidator } from './security-stamps';
import type { ToolExecutionContext } from '../../tools/types';
import { ASK_USER_SPEC, executeAskUser, executeWithdrawAskUser, WITHDRAW_ASK_USER_SPEC } from '../ask-user-tool';
import { CAPTURE_SCREEN_SPEC, executeCaptureScreen } from '../screen-capture-tool';
import { BOT_COLLAB_TOOL_NAMES, executeBotCollabTool } from '../bot-collab-tools';
import { executeRunSubagentTool, RUN_SUBAGENT_SPEC } from '../subagents';
import { BOT_LIFECYCLE_TOOL_NAMES, executeBotLifecycleTool } from '../bot-lifecycle-tools';
import { CHANNEL_OUTBOUND_TOOL_NAMES, executeChannelOutboundTool } from '../channel-outbound-tools';
import { executeRequestUserLocation, REQUEST_USER_LOCATION_SPEC } from '../device-location-tool';
import { executeFlowLifecycleTool, FLOW_LIFECYCLE_TOOL_NAMES } from '../flow-lifecycle-tools';
import { executeGroupHandoffTool, GROUP_HANDOFF_SPEC } from '../group-chat-handoff';
import { executeGenerateImage, GENERATE_IMAGE_SPEC } from '../image-gen-tool';
import { RENDER_INTERACTIVE_CARD_TOOL } from '../interactive-card';
import type { createMcp } from '../mcp';
import { executeOfferMobileActions, OFFER_MOBILE_ACTIONS_SPEC } from '../mobile-action-tools';
import {
  type createCalls,
  DELETE_FLOW_SPEC,
  executeGetFlow,
  executeListBots,
  executeListFlows,
  FLOW_REQUEST_APPROVAL_SPEC,
  LIST_BOTS_SPEC,
  OBJECT_DISCOVERY_TOOL_NAMES,
} from '../object-calls';
import { executeOfficeDocsTool, OFFICE_DOCS_TOOL_NAMES } from '../office-docs-tools';
import { executeProjectMemoryTool, PROJECT_MEMORY_TOOL_NAMES } from '../projects/memory-tools';
import { executeProjectSearchTool, PROJECT_SEARCH_SPEC } from '../projects/search-tool';
import { executeScheduleTool, SCHEDULE_TOOL_NAMES } from '../schedule-tools';
import { executeSecretHandoffTool, REQUEST_MCP_SETUP_SPEC, SECRET_HANDOFF_TOOL_NAMES } from '../secret-handoff-tools';
import { executeSessionLifecycleTool, SESSION_LIFECYCLE_TOOL_NAMES } from '../session-tools';
import { OWNER_BUILTIN_TOOL_MODULES } from './builtin-modules';
import {
  APP_CAPABILITIES_SPEC,
  APP_SETTINGS_RESET_SPEC,
  APP_SETTINGS_UPDATE_SPEC,
  executeSettingsTool,
  SETTINGS_TOOL_NAMES,
} from '../settings-tools';
import { isShellAllowed, RUN_SHELL_SPEC } from '../shell-tool';
import { TERMINAL_TOOL_NAMES } from '../terminal-tools';
import { isWorkspaceSkillId } from '../skill-files';
import {
  CREATE_SKILL_SPEC,
  executeSkillLifecycleTool,
  PROPOSE_SKILL_LEARNING_SPEC,
  SKILL_LIFECYCLE_TOOL_NAMES,
  UPDATE_SKILL_SPEC,
} from '../skill-lifecycle-tools';
import { executeSkillRemoteTool, SKILL_REMOTE_TOOL_NAMES } from '../skill-remote-tools';
import { isSystemSkillId } from '../system-skills';
import { isNonOwnerChannelOrigin } from '../trusted-policy';
import type { PreparedToolIndex, ToolsExtras } from './types';
import { STORE_TABLES } from '../../../shared/store-tables';

export interface DomainToolDispatchDeps {
  store: Store;
  runs: Runs;
  mcp: ReturnType<typeof createMcp>;
  calls: ReturnType<typeof createCalls>;
  browser?: ReturnType<typeof createControlledBrowser>;
  computer?: ReturnType<typeof createComputerUse>;
  extras?: ToolsExtras;
  handlers: Handlers;
  preparedIndices: WeakMap<PreparedRun, PreparedToolIndex>;
  preparedIndicesByRunId?: Map<string, PreparedToolIndex>;
  approve: ReturnType<typeof createApprovalService>['approve'];
  buildAuthorizationMetadata: ReturnType<typeof createSecurityStampValidator>['buildAuthorizationMetadata'];
  execution: Execution;
  runSignal?: AbortSignal;
  ctx: ToolExecutionContext;
  effectiveReadGrants: ReturnType<typeof listRunGrants>;
  key: string;
  name: string;
  input: Data;
  intent: () => void;
  consumeSubagentStepLimitFlag?: (childRunId: string) => boolean;
}

export type DomainToolDispatchResult = { handled: true; result: unknown } | { handled: false };

/**
 * Single shared static `ToolModuleRegistry` singleton for declarative built-in domain tools,
 * unifying registration specs, CapabilitySnapshot gating, and hot-path dispatch.
 */
export const DOMAIN_TOOL_MODULE_REGISTRY = OWNER_BUILTIN_TOOL_MODULES;

export async function dispatchDomainBuiltinTool(deps: DomainToolDispatchDeps): Promise<DomainToolDispatchResult> {
  const {
    store,
    runs,
    mcp,
    calls,
    browser,
    computer,
    extras,
    handlers,
    preparedIndices,
    approve,
    buildAuthorizationMetadata,
    execution,
    ctx,
    effectiveReadGrants,
    key,
    name,
    input,
    intent,
  } = deps;
  const { principalPolicy: runPolicy, nonOwnerRun } = ctx;

  // Product settings & capability control-plane tools
  if (SETTINGS_TOOL_NAMES.has(name)) {
    const runOutputDir =
      typeof execution.prepared.metadata?.runOutputDir === 'string'
        ? execution.prepared.metadata.runOutputDir
        : undefined;
    const runDirectoryPaths = Array.isArray(execution.prepared.metadata?.runDirectoryPaths)
      ? (execution.prepared.metadata.runDirectoryPaths as string[])
      : undefined;
    const capabilitySnapshot =
      name === APP_CAPABILITIES_SPEC.name
        ? evaluateRunCapabilities({
            store,
            run: execution.run,
            principalPolicy: runPolicy,
            planMode: execution.prepared.metadata?.planMode === true,
            runOutputDir,
            runDirectoryPaths,
            probes: {
              browser,
              computer,
              getEngineeringCapabilities: extras?.getEngineeringCapabilities,
              dataRoot: extras?.dataRoot,
            },
          })
        : undefined;
    const result = await executeSettingsTool({
      store,
      execution,
      name,
      input,
      intent,
      nonOwnerRun,
      directApplyAllowed: ctx.directApplyAllowed,
      trustedAutoApprove: ctx.trustedAutoApprove,
      saveUserProfile: extras?.memory ? (payload) => extras.memory!.saveUserProfile(payload) : undefined,
      countConfirmedSettingsWrites: () => {
        const fromActions = extras?.controlActions
          ?.list({ runId: execution.run.id })
          .filter(
            (row) =>
              row.kind === 'app_settings_update' ||
              row.kind === 'app_settings_reset' ||
              row.kind === 'bot_settings_update' ||
              row.kind === 'mcp_settings_update' ||
              row.kind === 'skill_settings_update',
          ).length;
        if (typeof fromActions === 'number') return fromActions;
        return store
          .list<Receipt>(LEDGER_TABLE)
          .filter(
            (row) =>
              row.runId === execution.run.id &&
              (row.toolName === APP_SETTINGS_UPDATE_SPEC.name || row.toolName === APP_SETTINGS_RESET_SPEC.name) &&
              row.status === 'confirmed',
          ).length;
      },
      approve: async (toolName, previewPayload, options) => {
        await approve(execution, toolName, previewPayload, undefined, options);
      },
      bridge: extras?.getSettingsBridge?.(),
      bots: extras?.bots,
      capabilities: {
        store,
        mcp,
        skills: extras?.skills,
        bindMcpServer: (bindInput) => handlers['tools.bindServer'](bindInput) as Data,
        unbindMcpServer: (unbindInput) => handlers['tools.unbindServer'](unbindInput) as Data,
      },
      capabilitySnapshot,
      recordControlAction: extras?.controlActions ? (entry) => extras.controlActions!.record(entry) : undefined,
    });
    if (name === APP_SETTINGS_UPDATE_SPEC.name && (result.section === 'mcp' || result.section === 'skills')) {
      const entity = store.get<Item & { version?: number; allowShell?: boolean }>(
        STORE_TABLES.bots,
        execution.run.request.executor.id,
      );
      let nextSkillMeta: Data = {};
      if (result.section === 'skills') {
        const executor = execution.run.request.executor;
        const activeSkills = Array.isArray(execution.prepared.metadata?.skills)
          ? (execution.prepared.metadata.skills as Array<{ id: string; version: number; digest: string }>).filter(
              (item) => {
                if (isSystemSkillId(item.id) || isWorkspaceSkillId(item.id)) {
                  return !extras?.skills?.isOptedOut(executor, item.id);
                }
                const row = store.get<Item & { enabled?: boolean; status?: string }>(STORE_TABLES.skills, item.id);
                return Boolean(
                  row?.enabled && row.status !== 'removed' && !extras?.skills?.isOptedOut(executor, item.id),
                );
              },
            )
          : undefined;
        nextSkillMeta = {
          ...(extras?.skills
            ? {
                skillBindingDigest: extras.skills.computeSkillBindingDigest(executor, execution.prepared),
                requiredSkillDigest: extras.skills.computeRequiredSkillDigest(executor, execution.prepared),
              }
            : {}),
          ...(activeSkills ? { skills: activeSkills } : {}),
        };
      }
      execution.prepared.metadata = {
        ...execution.prepared.metadata,
        ...(typeof entity?.version === 'number' ? { botVersion: entity.version } : {}),
        ...buildAuthorizationMetadata(execution.run),
        ...nextSkillMeta,
      };
    }
    return { handled: true, result };
  }

  // Schedule management tools
  if (SCHEDULE_TOOL_NAMES.has(name)) {
    if (!extras?.flows) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
    const result = await executeScheduleTool(
      store,
      extras.flows(),
      execution,
      name,
      input,
      intent,
      async (toolName, previewPayload, options) => {
        await approve(execution, toolName, previewPayload, undefined, options);
      },
      {
        ...extras.scheduleHooks,
        ...(extras.controlActions
          ? {
              recordControlAction: (entry) => extras.controlActions!.record(entry),
            }
          : {}),
      },
      runPolicy,
      ctx.directApplyAllowed,
      ctx.trustedAutoApprove,
    );
    return { handled: true, result };
  }

  // BOT & BOT Group lifecycle tools
  if (BOT_LIFECYCLE_TOOL_NAMES.has(name)) {
    if (!extras?.bots) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
    const result = await executeBotLifecycleTool({
      store,
      execution,
      name,
      input,
      intent,
      principalPolicy: runPolicy,
      nonOwnerRun,
      directApplyAllowed: ctx.directApplyAllowed,
      trustedAutoApprove: ctx.trustedAutoApprove,
      approve: async (toolName, previewPayload, options) => {
        await approve(execution, toolName, previewPayload, undefined, options);
      },
      bots: extras.bots,
      avatars: extras.avatars,
      botGroups: extras.botGroups,
      skills: extras.skills,
      mcp,
      unbindMcpServer: (unbindInput) => handlers['tools.unbindServer'](unbindInput) as Data,
      bridge: extras.getSettingsBridge?.(),
      onScheduleChanged: (scheduleId) => extras.scheduleHooks?.onScheduleChanged?.(scheduleId),
      recordControlAction: extras.controlActions ? (entry) => extras.controlActions!.record(entry) : undefined,
    });
    if (result.updatedSelf === true) {
      const entity = store.get<Item & { version?: number; allowShell?: boolean }>(
        STORE_TABLES.bots,
        execution.run.request.executor.id,
      );
      if (!isShellAllowed('bot', entity)) {
        const isShellTool = (toolName: string) => toolName === RUN_SHELL_SPEC.name || TERMINAL_TOOL_NAMES.has(toolName);
        if (Array.isArray(execution.prepared.tools)) {
          execution.prepared.tools = execution.prepared.tools.filter((tool) => !isShellTool(tool.name));
        }
        const currentIndex =
          preparedIndices.get(execution.prepared) ??
          (execution.run?.id ? deps.preparedIndicesByRunId?.get(execution.run.id) : undefined);
        if (currentIndex && [...currentIndex.byName.keys()].some(isShellTool)) {
          const nextByName = new Map(currentIndex.byName);
          for (const k of [...nextByName.keys()]) {
            if (isShellTool(k)) nextByName.delete(k);
          }
          const nextIndex: PreparedToolIndex = {
            deferred: currentIndex.deferred.filter((spec) => !isShellTool(spec.name)),
            all: currentIndex.all.filter((spec) => !isShellTool(spec.name)),
            byName: nextByName,
          };
          preparedIndices.set(execution.prepared, nextIndex);
          if (execution.run?.id) {
            deps.preparedIndicesByRunId?.set(execution.run.id, nextIndex);
          }
        }
        if (Array.isArray(execution.prepared.metadata?.deferredToolNames)) {
          execution.prepared.metadata = {
            ...execution.prepared.metadata,
            deferredToolNames: (execution.prepared.metadata.deferredToolNames as string[]).filter(
              (toolName) => !isShellTool(toolName),
            ),
          };
        }
      }
      execution.prepared.metadata = {
        ...execution.prepared.metadata,
        ...(typeof entity?.version === 'number' ? { botVersion: entity.version } : {}),
        ...buildAuthorizationMetadata(execution.run),
      };
    }
    return { handled: true, result };
  }

  // Session lifecycle tools
  if (SESSION_LIFECYCLE_TOOL_NAMES.has(name)) {
    if (!extras?.bots) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
    const result = await executeSessionLifecycleTool({
      store,
      bots: extras.bots,
      execution,
      name,
      input,
      nonOwnerRun,
      intent,
      onSessionBoundary: extras.onSessionBoundary,
      recordControlAction: extras.controlActions ? (entry) => extras.controlActions!.record(entry) : undefined,
    });
    return { handled: true, result };
  }

  // Controlled remote Skill registry search & install tools
  if (SKILL_REMOTE_TOOL_NAMES.has(name)) {
    const result = await executeSkillRemoteTool({
      store,
      dataRoot: extras?.dataRoot,
      execution,
      name,
      input,
      intent,
      nonOwnerRun,
      directApplyAllowed: ctx.directApplyAllowed,
      trustedAutoApprove: ctx.trustedAutoApprove,
      redactSecret: extras?.redactSecret,
      skills: extras?.skills,
      approve: async (toolName, previewPayload, options) => {
        await approve(execution, toolName, previewPayload, undefined, options);
      },
      recordControlAction: extras?.controlActions ? (entry) => extras.controlActions!.record(entry) : undefined,
    });
    if (extras?.skills) {
      const executor = execution.run.request.executor;
      execution.prepared.metadata = {
        ...execution.prepared.metadata,
        skillBindingDigest: extras.skills.computeSkillBindingDigest(executor, execution.prepared),
        requiredSkillDigest: extras.skills.computeRequiredSkillDigest(executor, execution.prepared),
        ...buildAuthorizationMetadata(execution.run),
      };
    }
    return { handled: true, result };
  }

  // Managed local Skill lifecycle & cross-executor binding tools
  if (SKILL_LIFECYCLE_TOOL_NAMES.has(name)) {
    const result = await executeSkillLifecycleTool({
      store,
      execution,
      name,
      input,
      intent,
      nonOwnerRun,
      directApplyAllowed: ctx.directApplyAllowed,
      trustedAutoApprove: ctx.trustedAutoApprove,
      activeGrants: effectiveReadGrants,
      principalPolicy: runPolicy,
      dataRoot: extras?.dataRoot,
      redactSecret: extras?.redactSecret,
      skills: extras?.skills,
      approve: async (toolName, previewPayload, options) => {
        await approve(execution, toolName, previewPayload, undefined, options);
      },
      recordControlAction: extras?.controlActions ? (entry) => extras.controlActions!.record(entry) : undefined,
    });
    if (
      result.updatedSelf === true ||
      name === CREATE_SKILL_SPEC.name ||
      name === UPDATE_SKILL_SPEC.name ||
      name === PROPOSE_SKILL_LEARNING_SPEC.name
    ) {
      const executor = execution.run.request.executor;
      const activeSkills = Array.isArray(execution.prepared.metadata?.skills)
        ? (execution.prepared.metadata.skills as Array<{ id: string; version: number; digest: string }>).flatMap(
            (item) => {
              if (isSystemSkillId(item.id) || isWorkspaceSkillId(item.id)) {
                return extras?.skills?.isOptedOut(executor, item.id) ? [] : [item];
              }
              const row = store.get<
                Item & { enabled?: boolean; status?: string; version?: number; contentDigest?: string }
              >(STORE_TABLES.skills, item.id);
              if (!row?.enabled || row.status === 'removed' || extras?.skills?.isOptedOut(executor, item.id)) {
                return [];
              }
              return [
                {
                  ...item,
                  version: typeof row.version === 'number' ? row.version : item.version,
                  digest: typeof row.contentDigest === 'string' && row.contentDigest ? row.contentDigest : item.digest,
                },
              ];
            },
          )
        : undefined;
      execution.prepared.metadata = {
        ...execution.prepared.metadata,
        ...(extras?.skills
          ? {
              skillBindingDigest: extras.skills.computeSkillBindingDigest(executor, execution.prepared),
              requiredSkillDigest: extras.skills.computeRequiredSkillDigest(executor, execution.prepared),
            }
          : {}),
        ...(activeSkills ? { skills: activeSkills } : {}),
        ...buildAuthorizationMetadata(execution.run),
      };
    }
    return { handled: true, result };
  }

  if (name === ASK_USER_SPEC.name) {
    return {
      handled: true,
      result: await executeAskUser({
        execution,
        input,
        intent,
        createNonBlockingAskUser: extras?.nonBlockingAskUser?.create,
      }),
    };
  }

  if (name === WITHDRAW_ASK_USER_SPEC.name) {
    return {
      handled: true,
      result: executeWithdrawAskUser({
        execution,
        input,
        intent,
        withdrawNonBlockingAskUser: extras?.nonBlockingAskUser?.withdraw,
      }),
    };
  }

  if (name === CAPTURE_SCREEN_SPEC.name) {
    return {
      handled: true,
      result: await executeCaptureScreen(
        {
          nonOwnerRun,
          trustedAutoApprove: ctx.trustedAutoApprove,
          tccGuard: extras?.getTccGuard?.(),
          host: extras?.screenCaptureHost,
          intent,
          approve: (toolName, previewPayload, options) =>
            approve(execution, toolName, previewPayload, undefined, options),
        },
        execution,
        input,
      ),
    };
  }

  if (name === REQUEST_USER_LOCATION_SPEC.name) {
    return { handled: true, result: await executeRequestUserLocation({ store, execution, input, intent }) };
  }

  if (SECRET_HANDOFF_TOOL_NAMES.has(name)) {
    const result = await executeSecretHandoffTool({
      store,
      execution,
      name,
      input,
      intent,
      nonOwnerRun,
      vault: extras?.vault,
      mcp,
    });
    if (name === REQUEST_MCP_SETUP_SPEC.name && typeof result.serverId === 'string') {
      execution.prepared.metadata = {
        ...execution.prepared.metadata,
        ...buildAuthorizationMetadata(execution.run),
      };
    }
    return { handled: true, result };
  }

  if (name === FLOW_REQUEST_APPROVAL_SPEC.name) {
    return { handled: true, result: await executeFlowRequestApproval(execution, input, intent) };
  }

  if (name === RUN_SUBAGENT_SPEC.name) {
    if (!extras?.bots) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
    const result = await executeRunSubagentTool({
      store,
      runs,
      bots: extras.bots,
      attachments: extras.attachments,
      activeGrants: effectiveReadGrants,
      dataRoot: extras.dataRoot,
      execution,
      key,
      input,
      intent,
      principalPolicy: runPolicy,
      consumeStepLimitFlag: deps.consumeSubagentStepLimitFlag,
    });
    return { handled: true, result };
  }

  if (BOT_COLLAB_TOOL_NAMES.has(name)) {
    if (!extras?.bots) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
    const result = await executeBotCollabTool({
      store,
      runs,
      calls,
      bots: extras.bots,
      groupChats: extras.groupChats,
      attachments: extras.attachments,
      activeGrants: effectiveReadGrants,
      dataRoot: extras.dataRoot,
      execution,
      key,
      name,
      input,
      intent,
      principalPolicy: runPolicy,
      nonOwnerRun,
      trustedAutoApprove: ctx.trustedAutoApprove,
      approve: async (toolName, previewPayload, options) => {
        await approve(execution, toolName, previewPayload, undefined, options);
      },
    });
    return { handled: true, result };
  }

  const matchedModule = DOMAIN_TOOL_MODULE_REGISTRY.findModuleForTool(name);
  if (matchedModule?.execute) {
    const result = await matchedModule.execute(name, deps);
    return { handled: true, result };
  }

  if (CHANNEL_OUTBOUND_TOOL_NAMES.has(name)) {
    const result = await executeChannelOutboundTool({
      store,
      execution,
      name,
      input,
      intent,
      principalPolicy: runPolicy,
      trustedAutoApprove: ctx.trustedAutoApprove,
      channelBridge: extras?.getChannelBridge?.(),
      activeGrants: effectiveReadGrants,
      dataRoot: extras?.dataRoot,
      approve: async (toolName, previewPayload, options) => {
        await approve(execution, toolName, previewPayload, undefined, options);
      },
    });
    return { handled: true, result };
  }

  if (OFFICE_DOCS_TOOL_NAMES.has(name)) {
    if (ctx.isGroupChannel) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
    const result = await executeOfficeDocsTool({
      store,
      execution,
      activeGrants: effectiveReadGrants,
      name,
      input,
      intent,
      approveWrite: async (relPath) => {
        await approve(execution, name, { path: relPath }, undefined, {
          destinationOverride: `Workspace (${relPath})`,
          riskLevel: 'low',
          sessionScopeKey: 'workspace:edit',
          sessionScopeLabel: 'Edit workspace files',
        });
      },
      turnChanges: extras?.turnChanges,
      principalPolicy: runPolicy,
      dataRoot: extras?.dataRoot,
      htmlRenderer: extras?.htmlRenderer,
    });
    return { handled: true, result };
  }

  if (FLOW_LIFECYCLE_TOOL_NAMES.has(name)) {
    if (!extras?.flows) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
    const result = await executeFlowLifecycleTool({
      store,
      execution,
      name,
      input,
      intent,
      principalPolicy: runPolicy,
      nonOwnerRun,
      trustedAutoApprove: ctx.trustedAutoApprove,
      flows: extras.flows,
      skills: extras.skills,
      approve: async (toolName, previewPayload, options) => {
        await approve(execution, toolName, previewPayload, undefined, options);
      },
      recordControlAction: extras.controlActions ? (entry) => extras.controlActions!.record(entry) : undefined,
    });
    return { handled: true, result };
  }

  if (OBJECT_DISCOVERY_TOOL_NAMES.has(name)) {
    if (name === LIST_BOTS_SPEC.name) {
      intent();
      const selfBotId = execution.run.request.executor.kind === 'bot' ? execution.run.request.executor.id : undefined;
      return {
        handled: true,
        result: executeListBots(store, input, runPolicy, selfBotId, nonOwnerRun || ctx.isGroupChannel),
      };
    }
    const isFlowBuilder =
      execution.run.request.trigger === 'flow_builder' && execution.run.request.executor.kind === 'flow';
    if (
      !extras?.flows ||
      ctx.isGroupChannel ||
      isNonOwnerChannelOrigin(execution.run.request.origin) ||
      (execution.run.request.executor.kind !== 'bot' && !(isFlowBuilder && name === 'get_flow'))
    ) {
      throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
    }
    if (isFlowBuilder) {
      if (nonOwnerRun || (runPolicy && !isOwnerPolicy(runPolicy))) {
        throw new HostError('PERMISSION_DENIED', {
          toolName: name,
          reason: 'Flow Builder is restricted to the host owner.',
        });
      }
      const requestedFlowId = typeof input.flowId === 'string' ? input.flowId.trim() : '';
      if (!requestedFlowId) {
        throw new HostError('INVALID_FIELD', { field: 'flowId', reason: 'flowId is required.' });
      }
      if (requestedFlowId !== execution.run.request.executor.id) {
        throw new HostError('PERMISSION_DENIED', {
          toolName: name,
          flowId: requestedFlowId,
          expectedFlowId: execution.run.request.executor.id,
          reason: 'Flow Builder can only inspect its own Flow.',
        });
      }
    }
    intent();
    if (name === 'list_flows') {
      return { handled: true, result: executeListFlows(store, input, runPolicy, nonOwnerRun) };
    }
    const flowsApi = extras.flows();
    const baseResult = executeGetFlow(flowsApi, input, runPolicy, nonOwnerRun);
    const flowRecord = baseResult.flow as Data | undefined;
    if (flowRecord && typeof flowRecord.id === 'string') {
      const activeFlow = flowsApi.active(flowRecord.id);
      flowRecord.executionMode =
        activeFlow.executionMode ??
        (Array.isArray(activeFlow.edges) && activeFlow.edges.length > 0 ? 'dag' : 'single_turn');
      flowRecord.edges = Array.isArray(activeFlow.edges) ? activeFlow.edges : [];
    }
    return { handled: true, result: baseResult };
  }

  if (name === DELETE_FLOW_SPEC.name) {
    const result = await executeDeleteFlow({
      store,
      execution,
      ctx,
      input,
      intent,
      approve,
      flows: extras?.flows,
      scheduleHooks: extras?.scheduleHooks,
      controlActions: extras?.controlActions,
    });
    return { handled: true, result };
  }

  if (name === PROJECT_SEARCH_SPEC.name && extras?.projectIndexer) {
    const result = await executeProjectSearchTool({
      store,
      execution,
      ctx,
      input,
      intent,
      indexer: extras.projectIndexer,
    });
    return { handled: true, result };
  }

  if (PROJECT_MEMORY_TOOL_NAMES.has(name)) {
    const result = executeProjectMemoryTool({
      store,
      execution,
      ctx,
      name,
      input,
      intent,
      controlActions: extras?.controlActions,
      markProjectInternalWrite: extras?.markProjectInternalWrite,
    });
    return { handled: true, result };
  }

  if (BUILTIN_MEMORY_TOOL_NAMES.has(name)) {
    const result = await executeMemoryOrHistoryTool({
      store,
      execution,
      ctx,
      name,
      input,
      intent,
      approve,
      countConfirmedProposalsInRun: () =>
        store
          .list<Receipt>(LEDGER_TABLE)
          .filter(
            (row) =>
              row.runId === execution.run.id && row.toolName === PROPOSE_MEMORY_SPEC.name && row.status === 'confirmed',
          ).length,
      memory: extras?.memory,
      bots: extras?.bots,
      controlActions: extras?.controlActions,
    });
    return { handled: true, result };
  }

  if (name === FLOW_NO_UPDATE_SPEC.name || name === SCHEDULE_NO_UPDATE_SPEC.name) {
    return { handled: true, result: executeFlowOrScheduleNoUpdate(store, execution, name, input, intent) };
  }

  if (name === SCHEDULE_REPORT_FAILURE_SPEC.name) {
    return { handled: true, result: executeScheduleReportFailure(store, execution, input, intent) };
  }

  if (name === RENDER_HTML_PREVIEW_SPEC.name) {
    return { handled: true, result: executeRenderHtmlPreview(execution, input, intent) };
  }

  if (name === HTML_PREVIEW_SPEC.name) {
    return {
      handled: true,
      result: await executeHtmlPreview(input, extras?.htmlRenderer, { signal: execution.signal, intent }),
    };
  }

  if (name === GENERATE_IMAGE_SPEC.name) {
    return {
      handled: true,
      result: await executeGenerateImage(
        {
          store,
          secrets: extras?.secrets,
          activeGrants: effectiveReadGrants,
          principalPolicy: runPolicy,
          dataRoot: extras?.dataRoot,
          stageRunAttachment: extras?.stageRunAttachment,
          turnChanges: extras?.turnChanges,
          onIntent: intent,
          fetchImpl: extras?.imageFetch,
          approveWrite: async (relPath) => {
            await approve(execution, name, { path: relPath }, undefined, {
              destinationOverride: `Workspace (${relPath})`,
              riskLevel: 'low',
              sessionScopeKey: 'workspace:edit',
              sessionScopeLabel: 'Edit workspace files',
            });
          },
        },
        execution,
        input,
      ),
    };
  }

  if (name === OFFER_MOBILE_ACTIONS_SPEC.name) {
    return { handled: true, result: executeOfferMobileActions({ execution, input, intent }) };
  }

  if (name === RENDER_INTERACTIVE_CARD_TOOL.name) {
    return { handled: true, result: executeRenderInteractiveCard(execution, input, intent) };
  }

  if (name === GROUP_HANDOFF_SPEC.name) {
    return {
      handled: true,
      result: executeGroupHandoffTool({
        store,
        execution,
        input,
        intent,
        callerPolicy: runPolicy,
      }),
    };
  }

  if (name === SCHEDULE_OPEN_ITEM_SPEC.name) {
    return { handled: true, result: executeScheduleOpenItem(store, execution, input, intent) };
  }

  return { handled: false };
}
