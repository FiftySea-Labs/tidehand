import { z } from 'zod';
import {
  HostError,
  type AttachmentMeta,
  type Data,
  type Execution,
  type Item,
  type PreparedRun,
  type Run,
  type Runs,
  type Store,
  type ToolAnnotations,
  type ToolApprovalTier,
  type ToolDefinition,
  type ToolExposureTier,
} from '../../shared/host';
import { formatToolStepErrorDetail } from '../../shared/tool-errors';
import { evaluateRunCapabilities } from '../capabilities/evaluate-run';
import {
  BROWSER_ACT_SPEC,
  BROWSER_HANDOFF_SPEC,
  BROWSER_OPEN_SPEC,
  BUILTIN_BROWSER_SPECS,
  isAnyBrowserToolName,
  LEGACY_BROWSER_TOOL_NAMES,
  resolveRunBrowserProfile,
  type createControlledBrowser,
} from '../integrations/browser';
import { COMPUTER_USE_GRANT_NAME, isComputerToolName, type createComputerUse } from '../integrations/computer-use';
import { clearSessionHandoffApprovals } from '../models/dispatch';
import { canAccessBotMemory, resolveRunPrincipalId, type PrincipalAclPolicy, type RemoteAclStore } from '../remote/acl';
import { canDirectApplyControlAction, createApprovalService } from '../tools/approval-service';
import { executeControlledBrowserTool } from '../tools/browser-runner';
import { executeComputerUseTool } from '../tools/computer-runner';
import { executeCrossObjectTool } from '../tools/cross-object-runner';
import {
  buildFlowToolDefinition,
  executeDeleteFlow,
  executeFlowOrScheduleNoUpdate,
  executeFlowRequestApproval,
  executeInvokeFlowTool,
  executeScheduleOpenItem,
  FLOW_NO_UPDATE_SPEC,
  INVOKE_FLOW_TOOL_DEF,
  reconcileDirectFlowToolSuccess,
  SCHEDULE_NO_UPDATE_SPEC,
  SCHEDULE_OPEN_ITEM_SPEC,
} from '../tools/flow-runtime-tools';
import {
  createGrantAndOptOutHandlers,
  isComputerUseOptedOut as isComputerUseOptedOutInStore,
  isMcpServerOptedOut as isMcpServerOptedOutInStore,
  LEDGER_TABLE,
  listRunGrants,
  type Receipt,
} from '../tools/grant-handlers';
import { isDestructiveMcpTool } from '../policy/tool-risk';
import { executeMcpTool } from '../tools/mcp-runner';
import {
  BUILTIN_MEMORY_TOOL_NAMES,
  executeMemoryOrHistoryTool,
  FORGET_MEMORY_SPEC,
  MEMORY_LIST_SPEC,
  MEMORY_SEARCH_SPEC,
  PROPOSE_MEMORY_SPEC,
  SESSION_HISTORY_READ_SPEC,
  SESSION_HISTORY_SEARCH_SPEC,
} from '../tools/memory-tools';
import {
  executeRenderHtmlPreview,
  executeRenderInteractiveCard,
  MAX_HTML_PREVIEW_BYTES,
  RENDER_HTML_PREVIEW_SPEC,
  RENDER_INTERACTIVE_CARD_SPEC,
  supportsInteractiveCard,
} from '../tools/presentation-tools';
import { buildRedactedInputPreview, buildRedactedOutputPreview, redactSummary } from '../tools/redaction';
import { createSecurityStampValidator } from '../tools/security-stamps';
import { formatToolStepLabel } from '../tools/step-labels';
import type { ToolExecutionContext } from '../tools/types';
import type { ApprovalRules } from './approval-rules';
import { ASK_USER_SPEC, executeAskUser } from './ask-user-tool';
import { ATTACH_FILE_SPEC, executeAttachFile } from './attach-file-tool';
import { truncateUtf8Safe } from './attention-presenter';
import type { createAvatars } from './avatars';
import {
  BOT_COLLAB_TOOL_NAMES,
  CANCEL_BOT_TASK_SPEC,
  executeBotCollabTool,
  GET_BOT_TASK_SPEC,
  MANAGE_GROUP_CHAT_SPEC,
  START_BOT_TASK_SPEC,
  START_SIDE_TASK_SPEC,
} from './bot-collab-tools';
import type { createBotGroups } from './bot-groups';
import {
  ARCHIVE_BOT_SPEC,
  BOT_LIFECYCLE_TOOL_NAMES,
  CREATE_BOT_SPEC,
  executeBotLifecycleTool,
  GET_BOT_SPEC,
  MANAGE_BOT_GROUP_SPEC,
  UPDATE_BOT_SPEC,
} from './bot-lifecycle-tools';
import type { Bots } from './bots';
import {
  CHANNEL_LIST_TARGETS_SPEC,
  CHANNEL_OUTBOUND_TOOL_NAMES,
  CHANNEL_SEND_MESSAGE_SPEC,
  executeChannelOutboundTool,
  type ChannelBridge,
} from './channel-outbound-tools';
import { digest, terminal } from './common';
import type { ControlActions } from './control-actions';
import { executeRequestUserLocation, REQUEST_USER_LOCATION_SPEC } from './device-location-tool';
import {
  ANDROID_TOOL_SPECS,
  CODE_NAV_SPECS,
  ENGINEERING_TOOL_NAMES,
  executeEngineeringTool,
  SSH_TOOL_SPECS,
  type EngineeringCapabilities,
  type EngineeringCommandRunner,
  type SshConfigDiscoverer,
} from './engineering-tools';
import {
  executeFlowLifecycleTool,
  FLOW_LIFECYCLE_TOOL_NAMES,
  GET_FLOW_RUN_SPEC,
  LIST_FLOW_RUNS_SPEC,
  UPDATE_FLOW_SPEC,
} from './flow-lifecycle-tools';
import type { Flows, FlowStep } from './flows';
import type { createGroupChats } from './group-chats';
import { executeHttpRequest, HTTP_REQUEST_SPEC } from './http-request-tool';
import { RENDER_INTERACTIVE_CARD_TOOL } from './interactive-card';
import type { createMcp, McpServerRecord } from './mcp';
import type { Memories } from './memory';
import type { createReviews } from './memory-reviews';
import { executeOfferMobileActions, OFFER_MOBILE_ACTIONS_SPEC } from './mobile-action-tools';
import {
  botCallTools,
  type createCalls,
  DELEGATE_TO_BOT_SPEC,
  DELETE_FLOW_SPEC,
  executeGetFlow,
  executeListBots,
  executeListFlows,
  FLOW_REQUEST_APPROVAL_SPEC,
  flowCallTool,
  LIST_BOTS_SPEC,
  OBJECT_DISCOVERY_SPECS,
  OBJECT_DISCOVERY_TOOL_NAMES,
} from './object-calls';
import {
  DOCS_INSPECT_PDF_SPEC,
  DOCS_MAKE_DOCX_SPEC,
  DOCS_MAKE_PPTX_SPEC,
  DOCS_MAKE_XLSX_SPEC,
  DOCS_READ_SHEET_SPEC,
  executeOfficeDocsTool,
  OFFICE_DOCS_TOOL_NAMES,
} from './office-docs-tools';
import type { ProactiveDomain } from './proactive';
import {
  executeProactiveTool,
  isBackgroundProactiveEligibleRun,
  PROACTIVE_CHECKLIST_MANAGE_SPEC,
  PROACTIVE_EMIT_FEEDBACK_SPEC,
  PROACTIVE_RECENT_ACTIVITY_SPEC,
  PROACTIVE_STAY_SILENT_SPEC,
  PROACTIVE_TOOL_NAMES,
} from './proactive-tools';
import {
  executeScheduleTool,
  SCHEDULE_TOOL_NAMES,
  scheduleSpecsForRun,
  type ScheduleToolHooks,
} from './schedule-tools';
import {
  executeSecretHandoffTool,
  REQUEST_MCP_SETUP_SPEC,
  REQUEST_SECRET_HANDOFF_SPEC,
  SECRET_HANDOFF_TOOL_NAMES,
  VAULT_LIST_SPEC,
} from './secret-handoff-tools';
import {
  executeSessionLifecycleTool,
  SESSION_LIFECYCLE_TOOL_NAMES,
  SESSION_LIFECYCLE_TOOL_SPECS,
  SESSION_MANAGE_SPEC,
} from './session-tools';
import {
  APP_CAPABILITIES_SPEC,
  APP_SETTINGS_RESET_SPEC,
  APP_SETTINGS_UPDATE_SPEC,
  executeSettingsTool,
  SETTINGS_TOOL_NAMES,
  SETTINGS_TOOL_SPECS,
  type SettingsBridge,
} from './settings-tools';
import { executeRunShell, isShellAllowed, RUN_SHELL_SPEC } from './shell-tool';
import { isWorkspaceSkillId } from './skill-files';
import {
  BIND_SKILL_SPEC,
  CREATE_SKILL_SPEC,
  executeSkillLifecycleTool,
  READ_SKILL_FILE_SPEC,
  READ_SKILL_SPEC,
  SKILL_LIFECYCLE_TOOL_NAMES,
  UPDATE_SKILL_SPEC,
} from './skill-lifecycle-tools';
import { checkExecutor, type createSkills } from './skills';
import { isSystemSkillId } from './system-skills';
import {
  advertisedJsonSchema,
  buildDiscoveryTools,
  DISCOVERY_TOOL_NAMES,
  executeToolDescribe,
  executeToolSearch,
  MAX_LIFECYCLE_INPUT_CHARS,
  normalizeDomainPrefixedToolName,
  normalizeToolCallInput,
  parseToolArguments,
  TOOL_CALL_NAME,
  TOOL_DESCRIBE_NAME,
  TOOL_SEARCH_NAME,
  toolCallSchema,
  toToolDefinition,
  type BuiltinToolDomain,
  type BuiltinToolSpec,
} from './tool-registry';
import { createToolResultCache, READ_TOOL_RESULT_SPEC } from './tool-result-cache';
import {
  isExternalGroupChannel,
  isInteractiveBotMessage,
  isInteractiveOwnerTurn,
  isNonOwnerRun,
  isTrustedOwnerBypass,
  isUnattendedFailClosedRun,
} from './trusted-policy';
import type { TurnChanges } from './turn-changes';
import { isVaultExecutorAllowed, type Vault } from './vault';
import { WAIT_TOOL_NAMES, WAIT_TOOL_SPECS, type WaitsDomain } from './waits';
import { WATCHER_TOOL_NAMES, WATCHER_TOOL_SPECS, type WatchersDomain } from './watchers';
import { executeWebFetch, WEB_FETCH_SPEC } from './web-fetch';
import { WEB_SEARCH_SPEC, type createWebSearch } from './web-search';
import { WEBHOOK_TOOL_NAMES, WEBHOOK_TOOL_SPECS, type createInboundWebhooks } from './webhooks';
import {
  executeListFiles,
  executeReadFile,
  executeReadImage,
  executeSearchFiles,
  executeWorkspaceWrite,
  hasWorkspaceReadAccess,
  LIST_FILES_SPEC,
  READ_FILE_SPEC,
  READ_IMAGE_SPEC,
  resolveExecutorWorkspace,
  SEARCH_FILES_SPEC,
  WORKSPACE_READ_SPECS,
  WORKSPACE_WRITE_SPECS,
} from './workspace-tools';

export { buildRedactedInputPreview, buildRedactedOutputPreview };

type Outcome = { ok: true; result: unknown } | { ok: false; error: HostError };

type PreparedToolIndex = {
  deferred: BuiltinToolSpec[];
  all: BuiltinToolSpec[];
  byName: Map<string, BuiltinToolSpec>;
};

const ledger = LEDGER_TABLE;

const MAX_WRITE_INPUT_CHARS = 2_100_000;
export const MCP_PROGRESSIVE_DISCOVERY_THRESHOLD = 12;

function wrapStaticSpec(
  def: ToolDefinition,
  domain: BuiltinToolDomain,
  approvalTier: ToolApprovalTier,
  exposure: ToolExposureTier,
  annotations: ToolAnnotations,
  guidance?: string,
  extra?: Pick<BuiltinToolSpec, 'maxInputChars' | 'spillEligible' | 'terminalHint'>,
): BuiltinToolSpec {
  return {
    name: def.name,
    domain,
    description: def.description ?? def.name,
    guidance,
    schema: z.record(z.string(), z.unknown()),
    inputSchema: def.inputSchema ?? { type: 'object', properties: {} },
    annotations: def.annotations ?? annotations,
    approvalTier,
    exposure,
    ...extra,
  };
}

const CREATE_FLOW_TOOL = botCallTools.find((tool) => tool.name === 'create_flow')!;
const INVOKE_FLOW_TOOL = botCallTools.find((tool) => tool.name === 'invoke_flow')!;

const CREATE_FLOW_SPEC = wrapStaticSpec(
  CREATE_FLOW_TOOL,
  'flow_bot',
  'L2_confirm',
  'direct',
  { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  'Pass definition as a JSON object (never a JSON string). Use schedule_create instead for simple timed reminders.',
  { maxInputChars: MAX_LIFECYCLE_INPUT_CHARS },
);
const INVOKE_FLOW_SPEC = wrapStaticSpec(INVOKE_FLOW_TOOL, 'flow_bot', 'L2_confirm', 'direct', {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
});
const INVOKE_BOT_SPEC = wrapStaticSpec(flowCallTool, 'flow_bot', 'L2_confirm', 'direct', {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
});

const workspaceReadTools = new Set(WORKSPACE_READ_SPECS.map((spec) => spec.name));
const workspaceWriteTools = new Set(WORKSPACE_WRITE_SPECS.map((spec) => spec.name));
const crossTools = new Set(['create_flow', 'invoke_flow', 'invoke_bot', 'delegate_to_bot']);
const toolCallInputSchema = advertisedJsonSchema(toolCallSchema);

export function createTools(
  store: Store,
  runs: Runs,
  mcp: ReturnType<typeof createMcp>,
  calls: ReturnType<typeof createCalls>,
  reviews: ReturnType<typeof createReviews>,
  browser?: ReturnType<typeof createControlledBrowser>,
  computer?: ReturnType<typeof createComputerUse>,
  extras?: {
    memory?: Memories;
    bots?: () => Bots;
    avatars?: ReturnType<typeof createAvatars>;
    botGroups?: ReturnType<typeof createBotGroups>;
    groupChats?: ReturnType<typeof createGroupChats>;
    flows?: () => Flows;
    turnChanges?: TurnChanges;
    scheduleHooks?: ScheduleToolHooks;
    webSearch?: ReturnType<typeof createWebSearch>;
    aclStore?: RemoteAclStore;
    dataRoot?: string;
    approvalRules?: ApprovalRules;
    controlActions?: ControlActions;
    skills?: ReturnType<typeof createSkills>;
    vault?: Vault;
    stageRunAttachment?: (
      run: Run,
      params: {
        name: string;
        mimeType?: string;
        bytes: Buffer;
        caption?: string;
        origin?: import('../../shared/host').AttachmentOrigin;
      },
    ) => AttachmentMeta;
    getSettingsBridge?: () => SettingsBridge | undefined;
    getChannelBridge?: () => ChannelBridge | undefined;
    getEngineeringCapabilities?: () => EngineeringCapabilities | undefined;
    engineeringCommandRunner?: EngineeringCommandRunner;
    sshConfigDiscover?: SshConfigDiscoverer;
    onSessionBoundary?: (botId: string) => void;
    proactive?: ProactiveDomain;
    waits?: WaitsDomain;
    watchers?: WatchersDomain;
    webhooks?: ReturnType<typeof createInboundWebhooks>;
  },
) {
  const active = new Map<string, Promise<Outcome>>();
  const completed = new Map<string, Outcome>();
  const preparedIndices = new WeakMap<PreparedRun, PreparedToolIndex>();
  const toolResultCache = createToolResultCache();
  const primedBrowserRuns = new Set<string>();

  function resolveRunPolicy(run: Run): PrincipalAclPolicy | undefined {
    if (!extras?.aclStore) return undefined;
    return extras.aclStore.resolvePolicy(resolveRunPrincipalId(run));
  }

  function remember(key: string, outcome: Outcome) {
    completed.set(key, outcome);
    if (completed.size > 120) {
      const first = completed.keys().next().value;
      if (first) completed.delete(first);
    }
    return outcome;
  }

  const grants = (run: Run) => listRunGrants(store, run);
  const isMcpServerOptedOut = (executor: Parameters<typeof isMcpServerOptedOutInStore>[1], serverId: string) =>
    isMcpServerOptedOutInStore(store, executor, serverId);
  const isComputerUseOptedOut = (executor: Parameters<typeof isComputerUseOptedOutInStore>[1]) =>
    isComputerUseOptedOutInStore(store, executor);

  function enforceLive(execution: Execution) {
    if (execution.signal.aborted) throw new HostError('RUN_CANCELLED');
    const latest = runs.get(execution.run.id);
    if (!latest || terminal.has(latest.status) || latest.status === 'cancelling') throw new HostError('RUN_CANCELLED');
    checkExecutor(store, latest.request.executor);
  }

  const approvalService = createApprovalService({
    store,
    mcp,
    approvalRules: extras?.approvalRules,
    resolveRunPolicy,
    enforceLive,
    onClearSessionHandoffApprovals: clearSessionHandoffApprovals,
  });
  const { approve } = approvalService;

  const stamps = createSecurityStampValidator({
    store,
    mcp,
    browser,
    resolveRunPolicy,
    getEngineeringCapabilities: extras?.getEngineeringCapabilities,
  });
  const {
    buildAuthorizationMetadata,
    mcpServerSecurityStamp,
    mcpToolSecurityStamp,
    validateCapabilityTargetPrepared,
    validateMcpTargetPrepared,
    validatePrepared,
  } = stamps;

  function buildExecutionContext(execution: Execution): ToolExecutionContext {
    const run = execution.run;
    const principalPolicy = resolveRunPolicy(run);
    const nonOwnerRun = isNonOwnerRun(run, principalPolicy);
    const isGroupChannel = isExternalGroupChannel(run);
    const isNativeGroupChat = run.request.trigger === 'group_message' || run.request.origin?.isGroupChat === true;
    const isReadOnlyHeartbeat = run.request.trigger === 'proactive' && run.request.origin?.readOnlyOnly === true;
    const allowHostMcpAndCua = !nonOwnerRun || principalPolicy?.capabilities.allowHostMcpAndCua === true;
    const workspace = resolveExecutorWorkspace(store, run, principalPolicy, extras?.dataRoot);
    const permissionPolicy = workspace.policy;
    const trustedAutoApprove = isTrustedOwnerBypass(permissionPolicy, { isGroupChannel, nonOwnerRun });
    const directApplyAllowed = canDirectApplyControlAction(run, permissionPolicy, nonOwnerRun);
    return {
      run,
      principalPolicy,
      nonOwnerRun,
      isGroupChannel,
      isNativeGroupChat,
      isReadOnlyHeartbeat,
      allowHostMcpAndCua,
      workspace,
      permissionPolicy,
      trustedAutoApprove,
      directApplyAllowed,
    };
  }

  const handlers = createGrantAndOptOutHandlers({
    store,
    runs,
    mcp,
    listSessionApprovals: approvalService.listSessionApprovals,
    clearSessionApprovals: approvalService.clearSessionApprovals,
  });

  function decorate(run: Run, prepared: PreparedRun) {
    const policy = resolveRunPolicy(run);
    const nonOwner = isNonOwnerRun(run, policy);
    const allowHostMcpAndCua = !nonOwner || policy?.capabilities.allowHostMcpAndCua === true;
    const available = grants(run);
    const used = new Set(available.map((row) => row.toolName));
    const tools: ToolDefinition[] = [];
    const deferredSpecs: BuiltinToolSpec[] = [];
    const allBuiltinSpecs: BuiltinToolSpec[] = [];
    const mcpToolServerMap: Record<string, string> = {};
    const trackedToolsByServer = new Map<string, string[]>();

    const runOutputDir =
      typeof prepared.metadata?.runOutputDir === 'string' ? prepared.metadata.runOutputDir : undefined;
    const runDirs = Array.isArray(prepared.metadata?.runDirectoryPaths)
      ? (prepared.metadata.runDirectoryPaths as string[])
      : [];
    const runReadFilePaths = Array.isArray(prepared.metadata?.runReadFilePaths)
      ? (prepared.metadata.runReadFilePaths as string[]).filter((p): p is string => typeof p === 'string')
      : [];
    const planMode = prepared.metadata?.planMode === true;

    // Single authoritative CapabilitySnapshot evaluated once per run.
    const capSnapshot = evaluateRunCapabilities({
      store,
      run,
      principalPolicy: policy,
      planMode,
      runOutputDir,
      runDirectoryPaths: runDirs,
      probes: {
        browser,
        computer,
        getEngineeringCapabilities: extras?.getEngineeringCapabilities,
        dataRoot: extras?.dataRoot,
      },
    });

    const registerSpec = (spec: BuiltinToolSpec) => {
      allBuiltinSpecs.push(spec);
      if (spec.exposure === 'deferred') {
        deferredSpecs.push(spec);
      } else {
        tools.push(toToolDefinition(spec));
      }
    };

    if (run.request.trigger !== 'follow_up') {
      if (extras?.webSearch) {
        registerSpec(WEB_SEARCH_SPEC);
      }
      registerSpec(WEB_FETCH_SPEC);
      registerSpec(HTTP_REQUEST_SPEC);
      if (extras?.vault && !nonOwner && !isExternalGroupChannel(run)) {
        registerSpec(VAULT_LIST_SPEC);
      }
      registerSpec(READ_TOOL_RESULT_SPEC);
      if (extras?.stageRunAttachment) {
        registerSpec(ATTACH_FILE_SPEC);
      }
      registerSpec(RENDER_HTML_PREVIEW_SPEC);
      const isReadOnlyHeartbeat = run.request.trigger === 'proactive' && run.request.origin?.readOnlyOnly === true;
      const interactiveBotMessage = isInteractiveBotMessage(run);
      const interactiveOwner = isInteractiveOwnerTurn(run, policy);
      if (run.request.executor.kind === 'bot') {
        if (interactiveBotMessage && !nonOwner) {
          registerSpec(CREATE_FLOW_SPEC);
          if (extras?.flows) {
            registerSpec(UPDATE_FLOW_SPEC);
            registerSpec(DELETE_FLOW_SPEC);
          }
        }
        if (!isReadOnlyHeartbeat) {
          registerSpec(INVOKE_FLOW_SPEC);
        }
        if (
          extras?.flows &&
          (run.request.trigger === 'bot_message' ||
            run.request.trigger === 'group_message' ||
            run.request.trigger === 'schedule' ||
            run.request.trigger === 'schedule_trial' ||
            run.request.trigger === 'object_call')
        ) {
          for (const spec of OBJECT_DISCOVERY_SPECS) registerSpec(spec);
          registerSpec(LIST_FLOW_RUNS_SPEC);
          registerSpec(GET_FLOW_RUN_SPEC);
        }
        if (supportsInteractiveCard(run)) {
          registerSpec(RENDER_INTERACTIVE_CARD_SPEC);
        }
        if (interactiveBotMessage) {
          const isExternalChannel = run.request.origin?.kind === 'channel';
          const isGroupChannel = isExternalChannel && run.request.origin?.chatType === 'group';
          const isNativeGroupChat = run.request.origin?.isGroupChat === true;
          if (!isExternalChannel) {
            registerSpec(OFFER_MOBILE_ACTIONS_SPEC);
          }
          for (const spec of SETTINGS_TOOL_SPECS) registerSpec(spec);
          if (!isGroupChannel && !isNativeGroupChat) {
            registerSpec(ASK_USER_SPEC);
            const targetSessionId =
              typeof run.request.target?.sessionId === 'string' ? run.request.target.sessionId : '';
            const targetSession = targetSessionId
              ? store.get<Item & { visibility?: 'private' | 'shared' }>('bot_sessions', targetSessionId)
              : undefined;
            if (!isExternalChannel && targetSession?.visibility !== 'shared') {
              registerSpec(REQUEST_USER_LOCATION_SPEC);
            }
            if (!nonOwner) {
              if (extras?.vault) registerSpec(REQUEST_SECRET_HANDOFF_SPEC);
              registerSpec(REQUEST_MCP_SETUP_SPEC);
            }
          }
          if (extras?.bots) {
            if (interactiveOwner) {
              registerSpec(START_SIDE_TASK_SPEC);
              for (const spec of SESSION_LIFECYCLE_TOOL_SPECS) registerSpec(spec);
            }
            if (!nonOwner) {
              registerSpec(CREATE_BOT_SPEC);
              registerSpec(UPDATE_BOT_SPEC);
              registerSpec(ARCHIVE_BOT_SPEC);
              if (extras?.botGroups) registerSpec(MANAGE_BOT_GROUP_SPEC);
              if (extras?.groupChats) registerSpec(MANAGE_GROUP_CHAT_SPEC);
            }
          }
          if (extras?.skills && !nonOwner) {
            registerSpec(CREATE_SKILL_SPEC);
            registerSpec(UPDATE_SKILL_SPEC);
            if (!extras.skills.hasActiveSkillsFor(run.request.executor)) {
              registerSpec(READ_SKILL_SPEC);
              registerSpec(READ_SKILL_FILE_SPEC);
            }
            registerSpec(BIND_SKILL_SPEC);
          }
          if (!nonOwner && extras?.getChannelBridge?.()) {
            registerSpec(CHANNEL_LIST_TARGETS_SPEC);
            registerSpec(CHANNEL_SEND_MESSAGE_SPEC);
          }
          if (interactiveOwner) {
            if (capSnapshot.byId.ssh.ready) {
              for (const spec of SSH_TOOL_SPECS) registerSpec(spec);
            }
            if (capSnapshot.byId.android.ready) {
              for (const spec of ANDROID_TOOL_SPECS) registerSpec(spec);
            }
            if (extras?.proactive) {
              registerSpec(PROACTIVE_RECENT_ACTIVITY_SPEC);
              registerSpec(PROACTIVE_CHECKLIST_MANAGE_SPEC);
            }
            if (extras?.waits) {
              for (const spec of WAIT_TOOL_SPECS) registerSpec(spec);
            }
            if (extras?.watchers) {
              for (const spec of WATCHER_TOOL_SPECS) registerSpec(spec);
            }
            if (extras?.webhooks) {
              for (const spec of WEBHOOK_TOOL_SPECS) registerSpec(spec);
            }
          }
        }
        if (
          extras?.bots &&
          !isReadOnlyHeartbeat &&
          (run.request.trigger === 'bot_message' ||
            run.request.trigger === 'object_call' ||
            run.request.trigger === 'schedule' ||
            run.request.trigger === 'schedule_trial')
        ) {
          registerSpec(GET_BOT_SPEC);
          registerSpec(DELEGATE_TO_BOT_SPEC);
        }
        if (extras?.bots && !isReadOnlyHeartbeat && run.request.trigger === 'bot_message') {
          registerSpec(START_BOT_TASK_SPEC);
          registerSpec(GET_BOT_TASK_SPEC);
          registerSpec(CANCEL_BOT_TASK_SPEC);
        }
        if (extras?.proactive && isBackgroundProactiveEligibleRun(run)) {
          registerSpec(PROACTIVE_EMIT_FEEDBACK_SPEC);
          registerSpec(PROACTIVE_STAY_SILENT_SPEC);
        }
        if (run.request.trigger === 'schedule' || run.request.trigger === 'schedule_trial') {
          if (!nonOwner && extras?.getChannelBridge?.()) {
            registerSpec(CHANNEL_LIST_TARGETS_SPEC);
            registerSpec(CHANNEL_SEND_MESSAGE_SPEC);
          }
        }
        if (run.request.trigger === 'schedule') {
          registerSpec(SCHEDULE_NO_UPDATE_SPEC);
        }
        const memoryAllowed = !policy || canAccessBotMemory(policy, run.request.executor.id);
        if (extras?.memory && memoryAllowed) {
          registerSpec(MEMORY_SEARCH_SPEC);
          registerSpec(MEMORY_LIST_SPEC);
          if (interactiveBotMessage) {
            registerSpec(PROPOSE_MEMORY_SPEC);
            registerSpec(FORGET_MEMORY_SPEC);
          }
        }
        if (extras?.bots && run.request.trigger !== 'object_call') {
          registerSpec(SESSION_HISTORY_SEARCH_SPEC);
          registerSpec(SESSION_HISTORY_READ_SPEC);
        }
      }

      const steps = prepared.metadata?.steps;
      if (run.request.executor.kind === 'flow') {
        registerSpec(LIST_BOTS_SPEC);
        if (Array.isArray(steps) && steps.some((step) => step?.kind === 'object_call')) {
          registerSpec(INVOKE_BOT_SPEC);
        }
        if (Array.isArray(steps) && steps.some((step) => step?.kind === 'approval')) {
          registerSpec(FLOW_REQUEST_APPROVAL_SPEC);
        }
        if (Array.isArray(steps) && steps.some((step) => step?.kind === 'flow_call')) {
          registerSpec(INVOKE_FLOW_SPEC);
        }
        if (!nonOwner && extras?.getChannelBridge?.()) {
          registerSpec(CHANNEL_LIST_TARGETS_SPEC);
          registerSpec(CHANNEL_SEND_MESSAGE_SPEC);
        }
      }

      if (extras?.flows) {
        for (const spec of scheduleSpecsForRun(run, policy)) {
          registerSpec(spec);
        }
      }

      const ws = resolveExecutorWorkspace(store, run, policy, extras?.dataRoot, runOutputDir);
      const hasWsRead = hasWorkspaceReadAccess(
        run,
        ws,
        !nonOwner && used.has(READ_FILE_SPEC.name),
        runDirs,
        runReadFilePaths,
        policy,
      );
      const hasRunBrowserAccess = capSnapshot.byId.browser.ready;
      if (hasWsRead) {
        for (const spec of WORKSPACE_READ_SPECS) registerSpec(spec);
        registerSpec(DOCS_INSPECT_PDF_SPEC);
        registerSpec(DOCS_READ_SHEET_SPEC);
        for (const spec of CODE_NAV_SPECS) registerSpec(spec);
      } else if (runOutputDir || hasRunBrowserAccess) {
        registerSpec(READ_IMAGE_SPEC);
      }
      if (ws.allowWorkspaceWrite && !isReadOnlyHeartbeat) {
        for (const spec of WORKSPACE_WRITE_SPECS) registerSpec(spec);
        registerSpec(DOCS_MAKE_XLSX_SPEC);
        registerSpec(DOCS_MAKE_DOCX_SPEC);
        registerSpec(DOCS_MAKE_PPTX_SPEC);
      }
      if (!nonOwner && extras?.skills && extras.skills.hasActiveSkillsFor(run.request.executor)) {
        if (extras.skills.hasActiveUserSkillsFor(run.request.executor)) {
          registerSpec({ ...READ_SKILL_SPEC, exposure: 'direct' });
        } else {
          registerSpec(READ_SKILL_SPEC);
        }
        registerSpec(READ_SKILL_FILE_SPEC);
      }
      // Shell visibility is gated by the unified CapabilitySnapshot (including Plan Mode).
      if (capSnapshot.byId.shell.ready) {
        registerSpec(RUN_SHELL_SPEC);
      }
      if (run.request.executor.kind === 'flow') {
        registerSpec(FLOW_NO_UPDATE_SPEC);
      }
      if (allowHostMcpAndCua) {
        if (capSnapshot.byId.browser.ready) {
          const isGroupChannel = run.request.origin?.kind === 'channel' && run.request.origin?.chatType === 'group';
          const isNativeGroupChat = run.request.trigger === 'group_message' || run.request.origin?.isGroupChat === true;
          const unattended =
            run.request.executor.kind === 'flow' ||
            isUnattendedFailClosedRun(run) ||
            isGroupChannel ||
            isNativeGroupChat ||
            nonOwner;
          for (const spec of BUILTIN_BROWSER_SPECS) {
            if (unattended && spec.name === BROWSER_HANDOFF_SPEC.name) continue;
            if (isReadOnlyHeartbeat && spec.annotations.readOnlyHint !== true) continue;
            registerSpec(spec);
          }
        }
        if (computer?.isReady() && !isReadOnlyHeartbeat) {
          const hasWildcard = used.has(COMPUTER_USE_GRANT_NAME);
          const botDefaultComputerUse =
            run.request.executor.kind === 'bot' && !isComputerUseOptedOut(run.request.executor);
          for (const item of computer.listToolDefinitions()) {
            if (botDefaultComputerUse || hasWildcard || used.has(item.name)) tools.push(item);
          }
        }
        const authorizedMcp = mcp
          .listTools()
          .filter(
            (item) =>
              !isMcpServerOptedOut(run.request.executor, item.server.id) &&
              (!isReadOnlyHeartbeat ||
                (item.tool.annotations?.readOnlyHint === true &&
                  !isDestructiveMcpTool(item.tool.name, item.tool.annotations))),
          );
        const autoDeferMcp = authorizedMcp.length > MCP_PROGRESSIVE_DISCOVERY_THRESHOLD;
        for (const item of authorizedMcp) {
          mcpToolServerMap[item.tool.qualifiedName] = item.server.id;
          const tracked = trackedToolsByServer.get(item.server.id) ?? [];
          tracked.push(item.tool.qualifiedName);
          trackedToolsByServer.set(item.server.id, tracked);
          const mode = item.server.progressiveDiscovery ?? 'auto';
          const shouldDefer = mode === 'always' || (mode !== 'never' && autoDeferMcp);
          const destructive = isDestructiveMcpTool(item.tool.name, item.tool.annotations);
          if (shouldDefer) {
            const mcpSpec: BuiltinToolSpec = {
              name: item.tool.qualifiedName,
              domain: 'mcp',
              description: `[${item.server.name} · ${item.tool.name}] ${item.tool.description ?? item.tool.name}`,
              guidance: `MCP app "${item.server.name}" tool "${item.tool.name}". Invoke via ${TOOL_CALL_NAME}({ name: "${item.tool.qualifiedName}", arguments: ... }).`,
              searchAlias: `${item.server.name} ${item.tool.name}`,
              schema: z.record(z.string(), z.unknown()),
              inputSchema: item.tool.inputSchema ?? { type: 'object', properties: {} },
              annotations: item.tool.annotations ?? {
                readOnlyHint: false,
                destructiveHint: destructive,
                openWorldHint: true,
              },
              approvalTier: destructive ? 'L3_destructive' : 'L2_confirm',
              exposure: 'deferred',
              spillEligible: true,
            };
            registerSpec(mcpSpec);
          } else {
            tools.push({
              name: item.tool.qualifiedName,
              description: item.tool.description,
              inputSchema: item.tool.inputSchema,
              ...(item.tool.annotations ? { annotations: item.tool.annotations } : {}),
            });
          }
        }
      }
    }

    if (
      (run.request.trigger === 'schedule' || run.request.trigger === 'schedule_trial') &&
      run.request.executor.kind === 'bot' &&
      typeof run.request.origin?.scheduleId === 'string'
    ) {
      registerSpec(SCHEDULE_OPEN_ITEM_SPEC);
    }

    const steps = prepared.metadata?.steps;
    if (Array.isArray(steps)) {
      const explicit = (steps as FlowStep[]).filter((step) => step.kind === 'tool');
      const allAuthorizedToolNames = new Set([...tools.map((t) => t.name), ...deferredSpecs.map((s) => s.name)]);
      const supported = [...allAuthorizedToolNames].filter(
        (toolName) =>
          workspaceReadTools.has(toolName) ||
          workspaceWriteTools.has(toolName) ||
          OFFICE_DOCS_TOOL_NAMES.has(toolName) ||
          CHANNEL_OUTBOUND_TOOL_NAMES.has(toolName) ||
          toolName === 'code_outline' ||
          toolName === 'code_references' ||
          toolName === RUN_SHELL_SPEC.name ||
          toolName === WEB_SEARCH_SPEC.name ||
          toolName === WEB_FETCH_SPEC.name ||
          toolName === HTTP_REQUEST_SPEC.name ||
          toolName === VAULT_LIST_SPEC.name ||
          toolName.startsWith('mcp_') ||
          isAnyBrowserToolName(toolName) ||
          isComputerToolName(toolName),
      );
      const missing = explicit.find(
        (step) =>
          step.required &&
          !supported.some(
            (toolName) =>
              !step.toolName ||
              toolName === step.toolName ||
              (LEGACY_BROWSER_TOOL_NAMES.has(step.toolName) && toolName === BROWSER_OPEN_SPEC.name),
          ),
      );
      if (missing) {
        let details: Data = { stepId: missing.id };
        if (missing.toolName) {
          details.toolName = missing.toolName;
          if (missing.toolName.startsWith('mcp_')) {
            const ownerServer = store
              .list<McpServerRecord>('mcp_servers')
              .find(
                (srv) => srv.status !== 'removed' && srv.tools.some((tool) => tool.qualifiedName === missing.toolName),
              );
            if (ownerServer) {
              const matchedTool = ownerServer.tools.find((tool) => tool.qualifiedName === missing.toolName);
              const label = matchedTool ? `"${matchedTool.name}" from "${ownerServer.name}"` : `"${ownerServer.name}"`;
              details = {
                ...details,
                serverName: ownerServer.name,
                serverStatus: ownerServer.enabled ? ownerServer.status : 'paused',
                ...(matchedTool ? { toolDisplayName: matchedTool.name } : {}),
                reason: !ownerServer.enabled
                  ? `Tool ${label} is unavailable because MCP app "${ownerServer.name}" is paused.`
                  : isMcpServerOptedOut(run.request.executor, ownerServer.id)
                    ? `Tool ${label} is unavailable because MCP app "${ownerServer.name}" is turned off for this Flow.`
                    : matchedTool && ownerServer.disabledTools?.includes(matchedTool.name)
                      ? `Tool ${label} is disabled in Settings.`
                      : `Tool ${label} is unavailable because MCP app "${ownerServer.name}" is not ready (status: ${ownerServer.status}).`,
              };
            } else {
              const unreadyServers = store
                .list<McpServerRecord>('mcp_servers')
                .filter(
                  (srv) =>
                    srv.status !== 'removed' &&
                    (!srv.enabled ||
                      srv.status !== 'ready' ||
                      srv.tools.length === 0 ||
                      isMcpServerOptedOut(run.request.executor, srv.id)),
                );
              if (unreadyServers.length > 0) {
                const summary = unreadyServers
                  .map((srv) => {
                    const effectiveStatus = !srv.enabled
                      ? 'paused'
                      : isMcpServerOptedOut(run.request.executor, srv.id)
                        ? 'opted_out'
                        : srv.status;
                    return `"${srv.name}" (${effectiveStatus})`;
                  })
                  .join(', ');
                details = {
                  ...details,
                  unreadyServers: unreadyServers.map((srv) => srv.name),
                  reason: `Required MCP tool is unavailable; unready or disconnected MCP app(s): ${summary}. Please reconnect or enable the app in Settings → Apps.`,
                };
              } else {
                details = {
                  ...details,
                  reason:
                    'Required MCP tool is unavailable; please verify the MCP app is connected and enabled in Settings → Apps.',
                };
              }
            }
          }
        }
        throw new HostError('FLOW_REQUIRED_TOOL_UNAVAILABLE', details);
      }
      const supportedExplicit = explicit.filter((step) =>
        supported.some(
          (toolName) =>
            !step.toolName ||
            toolName === step.toolName ||
            (LEGACY_BROWSER_TOOL_NAMES.has(step.toolName) && toolName === BROWSER_OPEN_SPEC.name),
        ),
      );
      if (supportedExplicit.length && supported.length) tools.push(buildFlowToolDefinition(supportedExplicit));
    }

    if (deferredSpecs.length > 0) {
      tools.push(...buildDiscoveryTools(deferredSpecs));
    }

    preparedIndices.set(prepared, {
      deferred: deferredSpecs,
      all: allBuiltinSpecs,
      byName: new Map(allBuiltinSpecs.map((spec) => [spec.name, spec])),
    });
    prepared.tools = tools;
    (prepared as PreparedRun & { requiresTools?: boolean }).requiresTools =
      Array.isArray(steps) &&
      steps.some(
        (step) =>
          step?.required &&
          (step.kind === 'tool' ||
            step.kind === 'object_call' ||
            step.kind === 'flow_call' ||
            step.kind === 'approval'),
      );
    prepared.resourceKeys = available.flatMap((row) =>
      row.resourcePath ? [{ path: row.resourcePath, write: row.access === 'write' }] : [],
    );
    const authMeta = buildAuthorizationMetadata(run);
    const mcpServerStamps: Record<string, string> = {};
    for (const serverId of [...trackedToolsByServer.keys()].sort()) {
      mcpServerStamps[serverId] = mcpServerSecurityStamp(run, serverId, trackedToolsByServer.get(serverId) ?? []);
    }
    const deferredToolNames = deferredSpecs.map((spec) => spec.name);
    const isReadOnlyProactive = run.request.trigger === 'proactive' && run.request.origin?.readOnlyOnly === true;
    const runtimeComputerReady =
      allowHostMcpAndCua &&
      !isReadOnlyProactive &&
      Boolean(
        computer?.isReady() &&
          (run.request.executor.kind === 'bot'
            ? !isComputerUseOptedOut(run.request.executor)
            : used.has(COMPUTER_USE_GRANT_NAME)),
      );
    const computerUseEnabledForRun =
      typeof prepared.metadata?.computerUseEnabled === 'boolean'
        ? prepared.metadata.computerUseEnabled && runtimeComputerReady
        : runtimeComputerReady;
    prepared.metadata = {
      ...prepared.metadata,
      ...authMeta,
      mcpServerStamps,
      mcpToolServerMap,
      deferredToolNames,
      computerUseEnabled: computerUseEnabledForRun,
    };
    prepared.contextFingerprint = digest([
      prepared.contextFingerprint,
      tools.map((tool) => tool.name),
      deferredToolNames,
      authMeta.authorizationStamp,
      Object.entries(authMeta.nonMcpGrantsSnapshot).sort(),
      authMeta.capabilityStamps.browserProfileDigest,
      mcpServerStamps,
    ]);
  }

  async function perform(
    execution: Execution,
    key: string,
    name: string,
    input: Data,
    intent: () => void,
  ): Promise<unknown> {
    enforceLive(execution);

    // Progressive tool discovery meta-tools
    if (name === TOOL_SEARCH_NAME) {
      const index = preparedIndices.get(execution.prepared);
      if (!index || index.deferred.length === 0) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
      intent();
      return executeToolSearch(index.deferred, input);
    }
    if (name === TOOL_DESCRIBE_NAME) {
      const index = preparedIndices.get(execution.prepared);
      if (!index || index.all.length === 0) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
      intent();
      return executeToolDescribe(index.all, input);
    }
    if (name === TOOL_CALL_NAME) {
      const index = preparedIndices.get(execution.prepared);
      if (!index) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
      const parsed = parseToolArguments(
        TOOL_CALL_NAME,
        toolCallSchema,
        normalizeToolCallInput(input),
        toolCallInputSchema,
      );
      const availableSet = new Set(index.all.map((spec) => spec.name));
      const normalizedTarget = normalizeDomainPrefixedToolName(parsed.name, availableSet);
      if (
        DISCOVERY_TOOL_NAMES.has(normalizedTarget) ||
        normalizedTarget === INVOKE_FLOW_TOOL_DEF.name ||
        normalizedTarget === 'review_propose_memory'
      ) {
        throw new HostError('TOOL_NOT_AVAILABLE', { toolName: parsed.name });
      }
      if (!availableSet.has(normalizedTarget)) {
        throw new HostError('TOOL_NOT_AVAILABLE', {
          toolName: parsed.name,
          hint: `Available deferred tools: ${index.deferred.map((spec) => spec.name).join(', ')}`,
        });
      }
      const targetArgs = (parsed.arguments ?? {}) as Data;
      return perform(execution, key, normalizedTarget, targetArgs, intent);
    }

    // Session-level Plan Mode hard read-only guard
    if (execution.prepared.metadata?.planMode === true) {
      const spec = preparedIndices.get(execution.prepared)?.byName.get(name);
      const isReadOnlyManageAction =
        (name === SESSION_MANAGE_SPEC.name || name === MANAGE_GROUP_CHAT_SPEC.name) && input.action === 'list';
      const isReadOnlyBrowserAct =
        name === BROWSER_ACT_SPEC.name &&
        (input.action === 'scroll' || input.action === 'wait' || input.action === 'hover');
      const allowedInPlanMode =
        DISCOVERY_TOOL_NAMES.has(name) ||
        isReadOnlyManageAction ||
        isReadOnlyBrowserAct ||
        (spec !== undefined && spec.annotations.readOnlyHint === true);
      if (!allowedInPlanMode) {
        throw new HostError('PLAN_MODE_READ_ONLY', {
          toolName: name,
          hint: 'Plan Mode is enabled on this conversation. Only read-only analysis and inspection tools are allowed until Plan Mode is turned off.',
        });
      }
    }

    // Read-Only-First Heartbeat hard allowlist / default-deny guard
    if (execution.run.request.trigger === 'proactive' && execution.run.request.origin?.readOnlyOnly === true) {
      const spec = preparedIndices.get(execution.prepared)?.byName.get(name);
      const mcpFound = name.startsWith('mcp_') ? mcp.find(name) : undefined;
      const isReadOnlyHeartbeatAllowed =
        DISCOVERY_TOOL_NAMES.has(name) ||
        name === PROACTIVE_EMIT_FEEDBACK_SPEC.name ||
        name === PROACTIVE_STAY_SILENT_SPEC.name ||
        (mcpFound !== undefined &&
          mcpFound.tool.annotations?.readOnlyHint === true &&
          !isDestructiveMcpTool(mcpFound.tool.name, mcpFound.tool.annotations)) ||
        (spec !== undefined &&
          spec.annotations.readOnlyHint === true &&
          name !== INVOKE_FLOW_SPEC.name &&
          name !== INVOKE_BOT_SPEC.name &&
          name !== DELEGATE_TO_BOT_SPEC.name &&
          name !== START_BOT_TASK_SPEC.name &&
          name !== START_SIDE_TASK_SPEC.name);
      if (!isReadOnlyHeartbeatAllowed) {
        throw new HostError('PROACTIVE_READ_ONLY_BLOCKED', {
          toolName: name,
          reason:
            'Proactive check-ins run in read-only mode. Emit a proposal action via proactive_emit_feedback so the owner can approve and run it interactively.',
        });
      }
    }

    if (name === INVOKE_FLOW_TOOL_DEF.name) {
      return executeInvokeFlowTool({
        store,
        mcp,
        execution,
        key,
        input,
        intent,
        validateCapabilityTargetPrepared,
        validateMcpTargetPrepared,
        performTarget: perform,
      });
    }

    if (name === 'review_propose_memory') {
      intent();
      return reviews.stage(execution.run, execution.prepared, input);
    }

    // Resolve execution context ONCE per tool invocation.
    const ctx = buildExecutionContext(execution);
    const { principalPolicy: runPolicy, nonOwnerRun, allowHostMcpAndCua } = ctx;
    const effectiveReadGrants = nonOwnerRun ? [] : grants(execution.run);

    // Foundational read-only web access tools
    if (name === WEB_SEARCH_SPEC.name) {
      if (!extras?.webSearch) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
      intent();
      return extras.webSearch.executeTool(input, execution.signal);
    }
    if (name === WEB_FETCH_SPEC.name) {
      intent();
      return executeWebFetch(input, execution.signal);
    }
    if (name === HTTP_REQUEST_SPEC.name) {
      return executeHttpRequest({
        store,
        execution,
        rawInput: input,
        intent,
        vault: extras?.vault,
        principalPolicy: runPolicy,
        dataRoot: extras?.dataRoot,
        approveRequest: async (req) => {
          const usesVault = req.vaultNames.length > 0;
          await approve(
            execution,
            HTTP_REQUEST_SPEC.name,
            {
              method: req.method,
              url: req.url,
              ...(usesVault ? { vaultNames: req.vaultNames, vaultHeaders: req.vaultHeaders } : {}),
              ...(req.bodyPreview !== undefined ? { bodyPreview: req.bodyPreview } : {}),
            },
            undefined,
            {
              approvalType: 'controlled_http',
              destinationOverride: `${req.method} ${req.host}`,
              destructive: req.isMutating,
              riskLevel: usesVault || req.isMutating ? 'high' : 'medium',
              sensitiveReason: usesVault
                ? 'VAULT_HTTP_INJECTION_REVIEW'
                : req.isMutating
                  ? 'HTTP_MUTATING_REQUEST_REVIEW'
                  : 'TOOL_APPROVAL_REQUIRED',
              extraDetails: {
                method: req.method,
                url: req.url,
                host: req.host,
                path: req.path,
                isMutating: req.isMutating,
                ...(usesVault ? { vaultNames: req.vaultNames, vaultHeaders: req.vaultHeaders } : {}),
                ...(req.bodyPreview !== undefined ? { bodyPreview: req.bodyPreview } : {}),
              },
            },
          );
        },
      });
    }

    if (name === READ_TOOL_RESULT_SPEC.name) {
      intent();
      return toolResultCache.read(execution.run.id, input);
    }

    if (name === ATTACH_FILE_SPEC.name) {
      intent();
      return executeAttachFile({
        store,
        execution,
        activeGrants: effectiveReadGrants,
        rawInput: input,
        principalPolicy: runPolicy,
        dataRoot: extras?.dataRoot,
        stageRunAttachment: extras?.stageRunAttachment,
      });
    }

    // Workspace read tools
    if (name === READ_FILE_SPEC.name) {
      intent();
      return executeReadFile(store, execution, effectiveReadGrants, input, runPolicy, extras?.dataRoot);
    }
    if (name === READ_IMAGE_SPEC.name) {
      intent();
      const runHasBrowserAccess =
        allowHostMcpAndCua &&
        Boolean(browser?.isEnabled() && resolveRunBrowserProfile(store, execution.run, nonOwnerRun));
      const allowedScreenshotPaths =
        runHasBrowserAccess && Array.isArray(execution.prepared.metadata?.browserScreenshotPaths)
          ? (execution.prepared.metadata.browserScreenshotPaths as string[])
          : [];
      return executeReadImage(
        store,
        execution,
        effectiveReadGrants,
        input,
        runPolicy,
        extras?.dataRoot,
        allowedScreenshotPaths,
      );
    }
    if (name === LIST_FILES_SPEC.name) {
      intent();
      return executeListFiles(store, execution, effectiveReadGrants, input, runPolicy, extras?.dataRoot);
    }
    if (name === SEARCH_FILES_SPEC.name) {
      intent();
      return executeSearchFiles(store, execution, effectiveReadGrants, input, extras?.dataRoot, runPolicy);
    }

    // Controlled workspace shell execution
    if (name === RUN_SHELL_SPEC.name) {
      return executeRunShell(
        store,
        execution,
        input,
        intent,
        async (req) => {
          const usesVault = req.vaultEnv.length > 0;
          const isDangerous = req.assessment.risk === 'dangerous_blocked' || req.allowNetwork || usesVault;
          const shellRiskLevel: 'low' | 'medium' | 'high' =
            isDangerous || !req.sandboxed ? 'high' : req.assessment.risk === 'safe_readonly' ? 'low' : 'medium';
          await approve(
            execution,
            RUN_SHELL_SPEC.name,
            {
              command: req.command,
              cwd: req.cwd,
              ...(req.allowNetwork ? { allowNetwork: true } : {}),
              ...(usesVault ? { vaultEnv: req.vaultEnv } : {}),
            },
            undefined,
            {
              approvalType: 'controlled_shell',
              destinationOverride: req.sandboxed
                ? `Workspace Shell (${req.cwd} · Sandboxed)`
                : `Workspace Shell (${req.cwd} · Unsandboxed)`,
              destructive: isDangerous,
              riskLevel: shellRiskLevel,
              sensitiveReason:
                req.assessment.risk === 'dangerous_blocked'
                  ? 'SHELL_DANGEROUS_COMMAND_REVIEW'
                  : usesVault
                    ? 'SHELL_VAULT_ENV_REVIEW'
                    : req.allowNetwork
                      ? 'SHELL_NETWORK_ACCESS_REVIEW'
                      : !req.sandboxed
                        ? 'SHELL_UNSANDBOXED_REVIEW'
                        : 'TOOL_APPROVAL_REQUIRED',
              sessionScopeKey: isDangerous ? undefined : req.assessment.prefixKey,
              sessionScopeLabel: isDangerous ? undefined : req.assessment.prefixLabel,
              extraDetails: {
                shellRisk: req.assessment.risk,
                shellCatastrophic: req.assessment.catastrophic,
                shellReasons: req.assessment.catastrophic ? req.assessment.catastrophicReasons : req.assessment.reasons,
                sandboxed: req.sandboxed,
                sandboxEngine: req.sandboxEngine,
                ...(usesVault ? { vaultEnv: req.vaultEnv } : {}),
              },
            },
          );
        },
        runPolicy,
        extras?.dataRoot,
        extras?.vault,
        {
          computerUseEnabled:
            execution.prepared.metadata?.computerUseEnabled === true &&
            allowHostMcpAndCua &&
            !ctx.isReadOnlyHeartbeat &&
            Boolean(
              computer?.isReady() &&
                (execution.run.request.executor.kind === 'bot'
                  ? !isComputerUseOptedOut(execution.run.request.executor)
                  : grants(execution.run).some((grant) => grant.toolName === COMPUTER_USE_GRANT_NAME)),
            ),
        },
      );
    }

    // Workspace write tools
    if (workspaceWriteTools.has(name)) {
      return executeWorkspaceWrite(
        store,
        execution,
        name as 'write_file' | 'edit_file',
        input,
        intent,
        async (relPath, writePreview) => {
          const MAX_FILE_PAYLOAD_PREVIEW_BYTES = 128 * 1024;
          const capTextField = (raw: string): { value: string; totalBytes: number; clipped: boolean } => {
            const totalBytes = Buffer.byteLength(raw, 'utf8');
            if (totalBytes <= MAX_FILE_PAYLOAD_PREVIEW_BYTES) {
              return { value: raw, totalBytes, clipped: false };
            }
            return {
              value: `${truncateUtf8Safe(raw, MAX_FILE_PAYLOAD_PREVIEW_BYTES)}\n…`,
              totalBytes,
              clipped: true,
            };
          };
          let presenterRawInput: Data;
          if (name === 'write_file') {
            if (typeof input.content === 'string') {
              const capped = capTextField(input.content);
              presenterRawInput = {
                path: relPath,
                content: capped.value,
                ...(capped.clipped ? { contentTotalBytes: capped.totalBytes, contentPreviewTruncated: true } : {}),
              };
            } else {
              presenterRawInput = { path: relPath };
            }
          } else {
            const oldCapped = typeof input.oldText === 'string' ? capTextField(input.oldText) : undefined;
            const newCapped = typeof input.newText === 'string' ? capTextField(input.newText) : undefined;
            presenterRawInput = {
              path: relPath,
              ...(oldCapped ? { oldText: oldCapped.value } : {}),
              ...(oldCapped?.clipped ? { oldTextTotalBytes: oldCapped.totalBytes } : {}),
              ...(newCapped ? { newText: newCapped.value } : {}),
              ...(newCapped?.clipped ? { newTextTotalBytes: newCapped.totalBytes } : {}),
              ...(oldCapped?.clipped || newCapped?.clipped ? { contentPreviewTruncated: true } : {}),
              ...(input.replaceAll === true ? { replaceAll: true } : {}),
            };
          }
          const isExternalWrite = writePreview?.external === true;
          await approve(execution, name, { path: relPath }, undefined, {
            destinationOverride: isExternalWrite ? `External file (${relPath})` : `Workspace (${relPath})`,
            riskLevel: isExternalWrite ? 'medium' : 'low',
            ...(isExternalWrite
              ? { sensitiveReason: 'EXTERNAL_FILE_WRITE_REVIEW' }
              : {
                  sessionScopeKey: 'workspace:edit',
                  sessionScopeLabel: 'Edit workspace files',
                }),
            presenterRawInput,
            ...(writePreview
              ? {
                  extraDetails: {
                    fileOperation: writePreview.operation,
                    fileExists: writePreview.fileExists,
                    fileBytes: writePreview.fileBytes,
                    ...(isExternalWrite ? { externalFile: true } : {}),
                    ...(writePreview.diffPreview ? { diffPreview: writePreview.diffPreview } : {}),
                  },
                }
              : {}),
          });
        },
        extras?.turnChanges,
        runPolicy,
        extras?.dataRoot,
      );
    }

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
            .list<Receipt>(ledger)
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
          'bots',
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
                  const row = store.get<Item & { enabled?: boolean; status?: string }>('skills', item.id);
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
      return result;
    }

    // Schedule management tools
    if (SCHEDULE_TOOL_NAMES.has(name)) {
      if (!extras?.flows) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
      return executeScheduleTool(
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
          'bots',
          execution.run.request.executor.id,
        );
        if (!isShellAllowed('bot', entity)) {
          if (Array.isArray(execution.prepared.tools)) {
            execution.prepared.tools = execution.prepared.tools.filter((tool) => tool.name !== RUN_SHELL_SPEC.name);
          }
          const currentIndex = preparedIndices.get(execution.prepared);
          if (currentIndex?.byName.has(RUN_SHELL_SPEC.name)) {
            const nextByName = new Map(currentIndex.byName);
            nextByName.delete(RUN_SHELL_SPEC.name);
            preparedIndices.set(execution.prepared, {
              deferred: currentIndex.deferred.filter((spec) => spec.name !== RUN_SHELL_SPEC.name),
              all: currentIndex.all.filter((spec) => spec.name !== RUN_SHELL_SPEC.name),
              byName: nextByName,
            });
          }
        }
        execution.prepared.metadata = {
          ...execution.prepared.metadata,
          ...(typeof entity?.version === 'number' ? { botVersion: entity.version } : {}),
          ...buildAuthorizationMetadata(execution.run),
        };
      }
      return result;
    }

    // Session lifecycle tools
    if (SESSION_LIFECYCLE_TOOL_NAMES.has(name)) {
      if (!extras?.bots) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
      return executeSessionLifecycleTool({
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
        skills: extras?.skills,
        approve: async (toolName, previewPayload, options) => {
          await approve(execution, toolName, previewPayload, undefined, options);
        },
        recordControlAction: extras?.controlActions ? (entry) => extras.controlActions!.record(entry) : undefined,
      });
      if (result.updatedSelf === true || name === CREATE_SKILL_SPEC.name || name === UPDATE_SKILL_SPEC.name) {
        const executor = execution.run.request.executor;
        const activeSkills = Array.isArray(execution.prepared.metadata?.skills)
          ? (execution.prepared.metadata.skills as Array<{ id: string; version: number; digest: string }>).filter(
              (item) => {
                if (isSystemSkillId(item.id) || isWorkspaceSkillId(item.id)) {
                  return !extras?.skills?.isOptedOut(executor, item.id);
                }
                const row = store.get<Item & { enabled?: boolean; status?: string }>('skills', item.id);
                return Boolean(
                  row?.enabled && row.status !== 'removed' && !extras?.skills?.isOptedOut(executor, item.id),
                );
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
      return result;
    }

    if (name === ASK_USER_SPEC.name) {
      return executeAskUser({ execution, input, intent });
    }

    if (name === REQUEST_USER_LOCATION_SPEC.name) {
      return executeRequestUserLocation({ store, execution, input, intent });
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
      return result;
    }

    if (name === FLOW_REQUEST_APPROVAL_SPEC.name) {
      return executeFlowRequestApproval(execution, input, intent);
    }

    if (BOT_COLLAB_TOOL_NAMES.has(name)) {
      if (!extras?.bots) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
      return executeBotCollabTool({
        store,
        runs,
        calls,
        bots: extras.bots,
        groupChats: extras.groupChats,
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
    }

    if (PROACTIVE_TOOL_NAMES.has(name)) {
      if (!extras?.proactive) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
      return executeProactiveTool({
        store,
        proactive: extras.proactive,
        execution,
        name,
        input,
        intent,
        principalPolicy: runPolicy,
        trustedAutoApprove: ctx.trustedAutoApprove,
        approve: async (toolName, previewPayload, options) => {
          await approve(execution, toolName, previewPayload, undefined, options);
        },
      });
    }

    if (WAIT_TOOL_NAMES.has(name)) {
      if (!extras?.waits) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
      return extras.waits.executeTool({
        execution,
        name,
        input,
        intent,
        principalPolicy: runPolicy,
      });
    }

    if (WATCHER_TOOL_NAMES.has(name)) {
      if (!extras?.watchers) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
      return extras.watchers.executeTool({
        execution,
        name,
        input,
        intent,
        principalPolicy: runPolicy,
        trustedAutoApprove: ctx.trustedAutoApprove,
        approve: async (toolName, previewPayload) => {
          await approve(execution, toolName, previewPayload);
        },
      });
    }

    if (WEBHOOK_TOOL_NAMES.has(name)) {
      if (!extras?.webhooks) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
      return extras.webhooks.executeTool({
        execution,
        name,
        input,
        intent,
        principalPolicy: runPolicy,
        trustedAutoApprove: ctx.trustedAutoApprove,
        approve: async (toolName, previewPayload) => {
          await approve(execution, toolName, previewPayload);
        },
      });
    }

    if (CHANNEL_OUTBOUND_TOOL_NAMES.has(name)) {
      return executeChannelOutboundTool({
        store,
        execution,
        name,
        input,
        intent,
        principalPolicy: runPolicy,
        trustedAutoApprove: ctx.trustedAutoApprove,
        channelBridge: extras?.getChannelBridge?.(),
        approve: async (toolName, previewPayload, options) => {
          await approve(execution, toolName, previewPayload, undefined, options);
        },
      });
    }

    if (OFFICE_DOCS_TOOL_NAMES.has(name)) {
      return executeOfficeDocsTool({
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
      });
    }

    if (ENGINEERING_TOOL_NAMES.has(name)) {
      return executeEngineeringTool({
        store,
        execution,
        activeGrants: effectiveReadGrants,
        name,
        input,
        intent,
        principalPolicy: runPolicy,
        nonOwnerRun,
        trustedAutoApprove: ctx.trustedAutoApprove,
        dataRoot: extras?.dataRoot,
        capabilities: extras?.getEngineeringCapabilities?.(),
        commandRunner: extras?.engineeringCommandRunner,
        sshConfigDiscover: extras?.sshConfigDiscover,
        resolveVaultSecret: extras?.vault
          ? async (vaultName) => {
              const meta = extras.vault!.getEntryMeta(vaultName);
              if (!meta) return undefined;
              if (!isVaultExecutorAllowed(meta, execution.run.request.executor)) {
                throw new HostError('VAULT_ACCESS_DENIED', {
                  name: meta.name,
                  reason: 'This Vault credential is restricted to specific BOTs.',
                });
              }
              return extras.vault!.resolveSecret(vaultName);
            }
          : undefined,
        getVaultEntryMeta: extras?.vault ? (vaultName) => extras.vault!.getEntryMeta(vaultName) : undefined,
        approve: async (toolName, previewPayload, options) => {
          await approve(execution, toolName, previewPayload, undefined, options);
        },
      });
    }

    if (FLOW_LIFECYCLE_TOOL_NAMES.has(name)) {
      if (!extras?.flows) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
      return executeFlowLifecycleTool({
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
    }

    if (OBJECT_DISCOVERY_TOOL_NAMES.has(name)) {
      if (name === LIST_BOTS_SPEC.name) {
        intent();
        const selfBotId = execution.run.request.executor.kind === 'bot' ? execution.run.request.executor.id : undefined;
        return executeListBots(store, input, runPolicy, selfBotId, nonOwnerRun);
      }
      if (execution.run.request.executor.kind !== 'bot' || !extras?.flows) {
        throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
      }
      intent();
      if (name === 'list_flows') return executeListFlows(store, input, runPolicy, nonOwnerRun);
      return executeGetFlow(extras.flows(), input, runPolicy, nonOwnerRun);
    }

    if (name === DELETE_FLOW_SPEC.name) {
      return executeDeleteFlow({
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
    }

    if (BUILTIN_MEMORY_TOOL_NAMES.has(name)) {
      return executeMemoryOrHistoryTool({
        store,
        execution,
        ctx,
        name,
        input,
        intent,
        approve,
        countConfirmedProposalsInRun: () =>
          store
            .list<Receipt>(ledger)
            .filter(
              (row) =>
                row.runId === execution.run.id &&
                row.toolName === PROPOSE_MEMORY_SPEC.name &&
                row.status === 'confirmed',
            ).length,
        memory: extras?.memory,
        bots: extras?.bots,
        controlActions: extras?.controlActions,
      });
    }

    if (name === FLOW_NO_UPDATE_SPEC.name || name === SCHEDULE_NO_UPDATE_SPEC.name) {
      return executeFlowOrScheduleNoUpdate(store, execution, name, input, intent);
    }

    if (name === RENDER_HTML_PREVIEW_SPEC.name) {
      return executeRenderHtmlPreview(execution, input, intent);
    }

    if (name === OFFER_MOBILE_ACTIONS_SPEC.name) {
      return executeOfferMobileActions({ execution, input, intent });
    }

    if (name === RENDER_INTERACTIVE_CARD_TOOL.name) {
      return executeRenderInteractiveCard(execution, input, intent);
    }

    if (name === SCHEDULE_OPEN_ITEM_SPEC.name) {
      return executeScheduleOpenItem(store, execution, input, intent);
    }

    if (isAnyBrowserToolName(name)) {
      return executeControlledBrowserTool({
        store,
        browser,
        execution,
        ctx,
        name,
        input,
        intent,
        approve,
        enforceLive,
        effectiveReadGrants,
        dataRoot: extras?.dataRoot,
        vault: extras?.vault,
        stageRunAttachment: extras?.stageRunAttachment,
        primedBrowserRuns,
        deferredSpecs: preparedIndices.get(execution.prepared)?.deferred,
      });
    }

    if (isComputerToolName(name)) {
      return executeComputerUseTool({ store, computer, execution, ctx, name, input, intent, approve });
    }

    if (crossTools.has(name)) {
      return executeCrossObjectTool({
        store,
        calls,
        execution,
        ctx,
        key,
        name,
        input,
        intent,
        approve,
        skills: extras?.skills,
        controlActions: extras?.controlActions,
      });
    }

    return executeMcpTool({
      mcp,
      execution,
      ctx,
      name,
      input,
      intent,
      approve,
      enforceLive,
      validateMcpTargetPrepared,
      isMcpServerOptedOut,
      mcpToolSecurityStamp,
    });
  }

  async function callTool(execution: Execution, attemptId: string, callId: string, rawName: string, input: Data) {
    const directNames = new Set((execution.prepared.tools ?? []).map((tool) => tool.name));
    const deferredList = Array.isArray(execution.prepared.metadata?.deferredToolNames)
      ? (execution.prepared.metadata.deferredToolNames as string[])
      : [];
    const availableNames = new Set([...directNames, ...deferredList]);
    const name = normalizeDomainPrefixedToolName(rawName, availableNames);
    const isDirect = directNames.has(name);
    const isDeferred = deferredList.includes(name);
    const isLegacyBrowserAlias =
      LEGACY_BROWSER_TOOL_NAMES.has(name) &&
      execution.prepared.tools?.some((tool) => tool.name === BROWSER_OPEN_SPEC.name) === true;
    if (!isDirect && !isDeferred && !isLegacyBrowserAlias) {
      throw new HostError('TOOL_NOT_AVAILABLE', { toolName: rawName });
    }

    const rawEffectiveName = name === TOOL_CALL_NAME && typeof input.name === 'string' ? input.name : name;
    const effectiveName = normalizeDomainPrefixedToolName(rawEffectiveName, availableNames);
    const effectiveSpec = preparedIndices.get(execution.prepared)?.byName.get(effectiveName);
    const maxInputChars =
      effectiveSpec?.maxInputChars ??
      (effectiveName === RENDER_HTML_PREVIEW_SPEC.name
        ? MAX_HTML_PREVIEW_BYTES + 4096
        : workspaceWriteTools.has(effectiveName)
          ? MAX_WRITE_INPUT_CHARS
          : 32_000);
    if (callId.length > 200 || JSON.stringify(input).length > maxInputChars) throw new HostError('INVALID_TOOL_INPUT');
    const key = digest([attemptId, callId]);
    const fingerprint = digest([name, input]);
    const previous = store.get<Receipt>(ledger, key);
    if (previous && previous.fingerprint !== fingerprint) throw new HostError('TOOL_REQUEST_CONFLICT');
    const pending = active.get(key);
    const replay = completed.get(key) ?? (pending ? await pending : undefined);
    if (replay) {
      if (replay.ok) return replay.result;
      throw replay.error;
    }
    if (previous) {
      if (previous.status === 'unknown' || previous.status === 'intent') {
        throw new HostError('TOOL_RESULT_UNKNOWN', { needsVerification: true });
      }
      throw new HostError(previous.error ?? 'TOOL_RESULT_UNAVAILABLE');
    }
    const row: Receipt = {
      id: key,
      runId: execution.run.id,
      attemptId,
      toolCallId: callId,
      toolName: name,
      fingerprint,
      status: 'waiting',
      updatedAt: Date.now(),
    };
    const write = (status: Receipt['status'], error?: string) =>
      store.put<Receipt>(ledger, { ...row, status, error, updatedAt: Date.now() });
    const foundMeta = mcp.find(effectiveName);
    const startedAt = Date.now();
    const inputPreview = buildRedactedInputPreview(input);
    const baseStep = {
      id: key,
      kind: (crossTools.has(effectiveName) ? 'child_run' : 'tool') as 'tool' | 'child_run',
      name: effectiveName,
      label: formatToolStepLabel(name, input, foundMeta?.server.name, foundMeta?.tool.name),
      startedAt,
      summary: redactSummary(input),
      ...(inputPreview ? { inputPreview } : {}),
    };
    write('waiting');
    execution.recordStep?.({ ...baseStep, status: 'running' });
    const work = (async (): Promise<Outcome> => {
      try {
        const rawResult = await perform(execution, key, name, input, () => write('intent'));
        if (name !== INVOKE_FLOW_TOOL_DEF.name) {
          reconcileDirectFlowToolSuccess(execution, effectiveName, availableNames);
        }
        const result = toolResultCache.spillIfNeeded(
          execution.run.id,
          effectiveName,
          rawResult,
          effectiveSpec?.spillEligible,
        );
        const outputMeta = buildRedactedOutputPreview(rawResult, result !== rawResult);
        write('confirmed');
        execution.recordStep?.({ ...baseStep, ...outputMeta, status: 'confirmed', endedAt: Date.now() });
        return remember(key, { ok: true, result });
      } catch (cause) {
        const error = cause instanceof HostError ? cause : new HostError('TOOL_EXECUTION_FAILED');
        const errorDetail = formatToolStepErrorDetail(error);
        if (error.details?.needsVerification === true) {
          write('unknown', error.code);
          execution.phase(attemptId, 'unknown', { toolCallId: callId, needsVerification: true });
          execution.recordStep?.({
            ...baseStep,
            status: 'unknown',
            endedAt: Date.now(),
            error: error.code,
            ...(errorDetail ? { errorDetail } : {}),
          });
        } else {
          write('failed', error.code);
          execution.recordStep?.({
            ...baseStep,
            status: 'failed',
            endedAt: Date.now(),
            error: error.code,
            ...(errorDetail ? { errorDetail } : {}),
          });
        }
        return remember(key, { ok: false, error });
      }
    })();
    active.set(key, work);
    try {
      const outcome = await work;
      if (outcome.ok) return outcome.result;
      throw outcome.error;
    } finally {
      active.delete(key);
    }
  }

  function settle(run: Run) {
    toolResultCache.clearRun(run.id);
    primedBrowserRuns.delete(run.id);
    if (store.get('flow_no_update_stage', run.id)) store.remove('flow_no_update_stage', run.id);
    const stage = store.get<Item & { scheduleId: string; sessionId: string; text: string }>(
      'schedule_open_item_stage',
      run.id,
    );
    if (!stage) return;
    if (run.status === 'succeeded') {
      const key = stage.sessionId + ':' + stage.scheduleId;
      if (stage.text) {
        store.put('schedule_open_items', { id: key, runId: run.id, text: stage.text, sessionId: stage.sessionId });
      } else {
        store.remove('schedule_open_items', key);
      }
    }
    store.remove('schedule_open_item_stage', run.id);
  }

  return { handlers, decorate, validatePrepared, callTool, settle };
}
