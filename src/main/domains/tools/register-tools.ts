import { z } from 'zod';
import {
  HostError,
  type Data,
  type Item,
  type PreparedRun,
  type Run,
  type Store,
  type ToolAnnotations,
  type ToolDefinition,
} from '../../../shared/host';
import { evaluateRunCapabilities } from '../../capabilities/evaluate-run';
import {
  BROWSER_HANDOFF_SPEC,
  BROWSER_OPEN_SPEC,
  BUILTIN_BROWSER_SPECS,
  LEGACY_BROWSER_TOOL_NAMES,
  type createControlledBrowser,
} from '../../integrations/browser';
import { COMPUTER_USE_GRANT_NAME, type createComputerUse } from '../../integrations/computer-use';
import { isRunInPrivacyIsolatedProject } from '../../policy/project-privacy';
import { isBrowserHandoffUnavailable, isOutboundMcpToolBlocked } from '../../policy/run-origin';
import {
  isDestructiveMcpTool,
  isFlowTrustedReadOnlyMcpExempt,
  isIrreversibleMcpTool,
  isReadOnlySafeMcpTool,
} from '../../policy/tool-risk';
import { isRunSessionHistoryAllowed, type PrincipalAclPolicy } from '../../remote/acl';
import { hasExplicitMcpGrant } from './grant-handlers';
import {
  buildFlowToolDefinition,
  FLOW_NO_UPDATE_SPEC,
  SCHEDULE_NO_UPDATE_SPEC,
  SCHEDULE_OPEN_ITEM_SPEC,
  SCHEDULE_REPORT_FAILURE_SPEC,
} from './flow-runtime-tools';
import type { listRunGrants } from './grant-handlers';
import {
  FORGET_MEMORY_SPEC,
  MEMORY_LIST_SPEC,
  MEMORY_SEARCH_SPEC,
  PROPOSE_MEMORY_SPEC,
  SESSION_HISTORY_READ_SPEC,
  SESSION_HISTORY_SEARCH_SPEC,
} from './memory-tools';
import {
  HTML_PREVIEW_SPEC,
  RENDER_HTML_PREVIEW_SPEC,
  RENDER_INTERACTIVE_CARD_SPEC,
  supportsInteractiveCard,
} from './presentation-tools';
import type { createSecurityStampValidator } from './security-stamps';
import { isAllowedFlowToolStepName } from './tool-allowlists';
import { ASK_USER_SPEC, WITHDRAW_ASK_USER_SPEC } from '../ask-user-tool';
import { CAPTURE_SCREEN_SPEC, isCaptureScreenEligibleRun } from '../screen-capture-tool';
import { ATTACH_FILE_SPEC } from '../attach-file-tool';
import {
  CANCEL_BOT_TASK_SPEC,
  GET_BOT_TASK_SPEC,
  MANAGE_GROUP_CHAT_SPEC,
  MESSAGE_SIDE_TASK_SPEC,
  START_BOT_TASK_SPEC,
  START_SIDE_TASK_SPEC,
} from '../bot-collab-tools';
import { isSubagentToolAllowed, readSubagentRuntimePolicy, RUN_SUBAGENT_SPEC } from '../subagents';
import {
  ARCHIVE_BOT_SPEC,
  CREATE_BOT_SPEC,
  GET_BOT_SPEC,
  MANAGE_BOT_GROUP_SPEC,
  UPDATE_BOT_SPEC,
} from '../bot-lifecycle-tools';
import {
  CHANNEL_LIST_TARGETS_SPEC,
  CHANNEL_SEND_FILE_SPEC,
  CHANNEL_SEND_MESSAGE_SPEC,
} from '../channel-outbound-tools';
import { appendContextFingerprintStamp } from '../common';
import { REQUEST_USER_LOCATION_SPEC } from '../device-location-tool';
import { CODE_NAV_SPECS } from '../engineering-tools';
import { GET_FLOW_RUN_SPEC, LIST_FLOW_RUNS_SPEC, UPDATE_FLOW_SPEC } from '../flow-lifecycle-tools';
import type { FlowStep } from '../flows';
import { GROUP_HANDOFF_SPEC, isGroupHandoffToolEligible } from '../group-chat-handoff';
import { HTTP_REQUEST_SPEC } from '../http-request-tool';
import { GENERATE_IMAGE_SPEC } from '../image-gen-tool';
import type { createMcp, McpServerRecord } from '../mcp';
import { OFFER_MOBILE_ACTIONS_SPEC } from '../mobile-action-tools';
import {
  DELEGATE_TO_BOT_SPEC,
  DELETE_FLOW_SPEC,
  FLOW_REQUEST_APPROVAL_SPEC,
  LIST_BOTS_SPEC,
  OBJECT_DISCOVERY_SPECS,
} from '../object-calls';
import {
  DOCS_INSPECT_PDF_SPEC,
  DOCS_MAKE_DOCX_SPEC,
  DOCS_MAKE_PPTX_SPEC,
  DOCS_MAKE_XLSX_SPEC,
  DOCS_READ_DOCX_SPEC,
  DOCS_READ_EPUB_SPEC,
  DOCS_READ_PPTX_SPEC,
  DOCS_READ_SHEET_SPEC,
  DOCS_RENDER_PDF_SPEC,
} from '../office-docs-tools';
import {
  isBackgroundProactiveEligibleRun,
  PROACTIVE_EMIT_FEEDBACK_SPEC,
  PROACTIVE_QUEUE_BRIEFING_SPEC,
  PROACTIVE_STAY_SILENT_SPEC,
} from '../proactive-tools';
import {
  PROJECT_MEMORY_PROPOSE_SPEC,
  PROJECT_MEMORY_READ_SPEC,
  PROJECT_MEMORY_WRITE_SPEC,
  resolveProjectMemoryRunPrivilege,
} from '../projects/memory-tools';
import { PROJECT_SEARCH_SPEC, resolveProjectSearchRunAccess } from '../projects/search-tool';
import { scheduleSpecsForRun } from '../schedule-tools';
import { REQUEST_MCP_SETUP_SPEC, REQUEST_SECRET_HANDOFF_SPEC, VAULT_LIST_SPEC } from '../secret-handoff-tools';
import { SESSION_LIFECYCLE_TOOL_SPECS } from '../session-tools';
import { SETTINGS_TOOL_SPECS } from '../settings-tools';
import { RUN_SHELL_SPEC } from '../shell-tool';
import { TERMINAL_TOOL_SPECS } from '../terminal-tools';
import {
  BIND_SKILL_SPEC,
  CREATE_SKILL_SPEC,
  PROPOSE_SKILL_LEARNING_SPEC,
  READ_SKILL_FILE_SPEC,
  READ_SKILL_SPEC,
  UPDATE_SKILL_SPEC,
} from '../skill-lifecycle-tools';
import { INSTALL_SKILL_SPEC, SEARCH_SKILL_REGISTRY_SPEC } from '../skill-remote-tools';
import { buildDiscoveryTools, TOOL_CALL_NAME, toToolDefinition, type BuiltinToolSpec } from '../tool-registry';
import { READ_TOOL_RESULT_SPEC } from '../tool-result-cache';
import {
  isExternalGroupChannel,
  isInteractiveBotMessage,
  isInteractiveOwnerTurn,
  isNativeGroupChatRun,
  isNonOwnerChannelOrigin,
  isNonOwnerRun,
  isPrivateOwnerNativeGroupChat,
  isTrustedOwnerBypass,
} from '../trusted-policy';
import { WEB_FETCH_SPEC } from '../web-fetch';
import { WEB_SEARCH_SPEC } from '../web-search';
import {
  READ_FILE_SPEC,
  READ_IMAGE_SPEC,
  resolveExecutorWorkspace,
  WORKSPACE_READ_SPECS,
  WORKSPACE_WRITE_SPECS,
} from '../workspace-tools';
import { OWNER_BUILTIN_TOOL_MODULES } from './builtin-modules';
import {
  CREATE_FLOW_SPEC,
  INVOKE_BOT_SPEC,
  INVOKE_FLOW_SPEC,
  MCP_PROGRESSIVE_DISCOVERY_THRESHOLD,
  type PreparedToolIndex,
  type ToolsExtras,
} from './types';
import { STORE_TABLES } from '../../../shared/store-tables';

export interface AssembleRunToolsDeps {
  store: Store;
  mcp: ReturnType<typeof createMcp>;
  browser?: ReturnType<typeof createControlledBrowser>;
  computer?: ReturnType<typeof createComputerUse>;
  extras?: ToolsExtras;
  preparedIndices: WeakMap<PreparedRun, PreparedToolIndex>;
  preparedIndicesByRunId?: Map<string, PreparedToolIndex>;
  resolveRunPolicy: (run: Run) => PrincipalAclPolicy | undefined;
  grants: (run: Run) => ReturnType<typeof listRunGrants>;
  isMcpServerOptedOut: (executor: Run['request']['executor'], serverId: string) => boolean;
  isComputerUseOptedOut: (executor: Run['request']['executor']) => boolean;
  buildAuthorizationMetadata: ReturnType<typeof createSecurityStampValidator>['buildAuthorizationMetadata'];
  mcpServerSecurityStamp: ReturnType<typeof createSecurityStampValidator>['mcpServerSecurityStamp'];
}

export function assembleRunTools(deps: AssembleRunToolsDeps, run: Run, prepared: PreparedRun): void {
  const {
    store,
    mcp,
    browser,
    computer,
    extras,
    preparedIndices,
    resolveRunPolicy,
    grants,
    isMcpServerOptedOut,
    isComputerUseOptedOut,
    buildAuthorizationMetadata,
    mcpServerSecurityStamp,
  } = deps;

  // First-use text requests and open-loop reflection must expose no host or provider tools.
  if (
    (run.request.trigger === 'proactive' && run.request.origin?.kind === 'loop_capture') ||
    prepared.metadata?.onboardingTextOnly === true
  ) {
    const emptyIndex: PreparedToolIndex = {
      all: [],
      deferred: [],
      byName: new Map(),
    };
    const authMeta = buildAuthorizationMetadata(run);
    prepared.tools = [];
    prepared.metadata = {
      ...prepared.metadata,
      ...authMeta,
      mcpServerStamps: {},
      mcpToolServerMap: {},
      deferredToolNames: [],
      computerUseEnabled: false,
      allowWebSearch: false,
      toolExecutionMode: 'host_controlled_strict',
    };
    appendContextFingerprintStamp(prepared, [
      [],
      [],
      authMeta.authorizationStamp,
      Object.entries(authMeta.nonMcpGrantsSnapshot).sort(),
      authMeta.capabilityStamps.browserProfileDigest,
      {},
    ]);
    preparedIndices.set(prepared, emptyIndex);
    deps.preparedIndicesByRunId?.set(run.id, emptyIndex);
    return;
  }

  const policy = resolveRunPolicy(run);
  const nonOwner = isNonOwnerRun(run, policy);
  const isGroupChannel = isExternalGroupChannel(run);
  const isExternalNonOwner = isNonOwnerChannelOrigin(run.request.origin);
  const allowBrowser = !nonOwner || policy?.capabilities.allowHostMcpAndCua === true;
  const allowHostMcpAndCua = !isGroupChannel && allowBrowser;
  const available = grants(run);
  const used = new Set(available.map((row) => row.toolName));
  const tools: ToolDefinition[] = [];
  const deferredSpecs: BuiltinToolSpec[] = [];
  const allBuiltinSpecs: BuiltinToolSpec[] = [];
  const mcpToolServerMap: Record<string, string> = {};
  const trackedToolsByServer = new Map<string, string[]>();
  const eagerMcpServerIds = new Set<string>();

  const runOutputDir = typeof prepared.metadata?.runOutputDir === 'string' ? prepared.metadata.runOutputDir : undefined;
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
    hasExplicitReadGrant: !nonOwner && !isGroupChannel && used.has(READ_FILE_SPEC.name),
    runReadFilePaths,
    probes: {
      browser,
      computer,
      getEngineeringCapabilities: extras?.getEngineeringCapabilities,
      dataRoot: extras?.dataRoot,
    },
  });

  const isReadOnlyRun = run.request.origin?.readOnlyOnly === true;
  const subagentPolicy = readSubagentRuntimePolicy(run.request.origin);
  const isReadOnlyHeartbeat = run.request.trigger === 'proactive' && isReadOnlyRun;
  const isReadOnlySpecAllowed = (spec: BuiltinToolSpec): boolean => {
    if (!isReadOnlyRun) return true;
    if (spec.domain === 'mcp') return true;
    if (
      isReadOnlyHeartbeat &&
      (spec.name === PROACTIVE_EMIT_FEEDBACK_SPEC.name ||
        spec.name === PROACTIVE_QUEUE_BRIEFING_SPEC.name ||
        spec.name === PROACTIVE_STAY_SILENT_SPEC.name)
    ) {
      return true;
    }
    return (
      spec.annotations.readOnlyHint === true &&
      spec.name !== INVOKE_FLOW_SPEC.name &&
      spec.name !== INVOKE_BOT_SPEC.name &&
      spec.name !== DELEGATE_TO_BOT_SPEC.name &&
      spec.name !== START_BOT_TASK_SPEC.name &&
      spec.name !== START_SIDE_TASK_SPEC.name &&
      spec.name !== MESSAGE_SIDE_TASK_SPEC.name &&
      spec.name !== RUN_SUBAGENT_SPEC.name
    );
  };

  const registerSpec = (spec: BuiltinToolSpec, mcpTool?: { name: string; annotations?: ToolAnnotations }) => {
    if (isOutboundMcpToolBlocked(run.request.origin, spec.name)) return;
    if (!isReadOnlySpecAllowed(spec)) return;
    if (
      subagentPolicy &&
      !isSubagentToolAllowed({
        policy: subagentPolicy,
        toolName: spec.name,
        spec,
        ...(mcpTool ? { mcpTool } : {}),
      })
    ) {
      return;
    }
    allBuiltinSpecs.push(spec);
    if (spec.exposure === 'deferred') {
      deferredSpecs.push(spec);
    } else {
      tools.push(toToolDefinition(spec));
    }
  };

  if (capSnapshot.byId.web.ready) {
    if (extras?.webSearch) {
      registerSpec(WEB_SEARCH_SPEC);
    }
    registerSpec(WEB_FETCH_SPEC);
    if (!isReadOnlyRun) {
      registerSpec(HTTP_REQUEST_SPEC);
    }
    if (extras?.vault && !nonOwner && !isExternalGroupChannel(run)) {
      registerSpec(VAULT_LIST_SPEC);
    }
    registerSpec(READ_TOOL_RESULT_SPEC);
    if (extras?.stageRunAttachment) {
      registerSpec(ATTACH_FILE_SPEC);
      if (!isReadOnlyRun && !isGroupChannel) {
        registerSpec(GENERATE_IMAGE_SPEC);
      }
    }
    registerSpec(RENDER_HTML_PREVIEW_SPEC);
    registerSpec(HTML_PREVIEW_SPEC);
    const interactiveBotMessage = isInteractiveBotMessage(run);
    const interactiveOwner = isInteractiveOwnerTurn(run, policy);
    if (run.request.executor.kind === 'bot') {
      if (interactiveBotMessage && !nonOwner && !isGroupChannel) {
        registerSpec(CREATE_FLOW_SPEC);
        if (extras?.flows) {
          registerSpec(UPDATE_FLOW_SPEC);
          registerSpec(DELETE_FLOW_SPEC);
        }
      }
      if (!isReadOnlyRun && !isGroupChannel && !isExternalNonOwner) {
        registerSpec(INVOKE_FLOW_SPEC);
      }
      if (
        extras?.flows &&
        (run.request.trigger === 'bot_message' ||
          run.request.trigger === 'group_message' ||
          run.request.trigger === 'schedule' ||
          run.request.trigger === 'schedule_trial' ||
          run.request.trigger === 'object_call' ||
          isReadOnlyHeartbeat)
      ) {
        if (!isGroupChannel && !isExternalNonOwner) {
          for (const spec of OBJECT_DISCOVERY_SPECS) registerSpec(spec);
          registerSpec(LIST_FLOW_RUNS_SPEC);
          registerSpec(GET_FLOW_RUN_SPEC);
        } else {
          registerSpec(LIST_BOTS_SPEC);
        }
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
        if (
          !nonOwner &&
          !isGroupChannel &&
          !isNativeGroupChat &&
          (capSnapshot.byId.app_control.ready || interactiveBotMessage)
        ) {
          // Product introspection & settings tools are strictly restricted to owner 1:1 turns.
          for (const spec of SETTINGS_TOOL_SPECS) registerSpec(spec);
        }
        if (!isGroupChannel && !isNativeGroupChat) {
          registerSpec(ASK_USER_SPEC);
          registerSpec(WITHDRAW_ASK_USER_SPEC);
          const targetSessionId = typeof run.request.target?.sessionId === 'string' ? run.request.target.sessionId : '';
          const targetSession = targetSessionId
            ? store.get<Item & { visibility?: 'private' | 'shared' }>(STORE_TABLES.bot_sessions, targetSessionId)
            : undefined;
          if (!isExternalChannel && targetSession?.visibility !== 'shared') {
            registerSpec(REQUEST_USER_LOCATION_SPEC);
          }
          if (!nonOwner) {
            if (extras?.vault) registerSpec(REQUEST_SECRET_HANDOFF_SPEC);
            registerSpec(REQUEST_MCP_SETUP_SPEC);
            if (isCaptureScreenEligibleRun(run, nonOwner)) registerSpec(CAPTURE_SCREEN_SPEC);
          }
        }
        if (extras?.bots) {
          if (capSnapshot.byId.session.ready) {
            if (!isReadOnlyRun) {
              registerSpec(START_SIDE_TASK_SPEC);
              registerSpec(MESSAGE_SIDE_TASK_SPEC);
              if (!nonOwner && !isGroupChannel && !isNativeGroupChat) {
                registerSpec(RUN_SUBAGENT_SPEC);
              }
            }
            for (const spec of SESSION_LIFECYCLE_TOOL_SPECS) registerSpec(spec);
          }
          if (!nonOwner && !isGroupChannel) {
            registerSpec(CREATE_BOT_SPEC);
            registerSpec(UPDATE_BOT_SPEC);
            registerSpec(ARCHIVE_BOT_SPEC);
            if (extras?.botGroups) registerSpec(MANAGE_BOT_GROUP_SPEC);
            if (extras?.groupChats) registerSpec(MANAGE_GROUP_CHAT_SPEC);
          }
        }
        if (extras?.skills && capSnapshot.byId.skill_runtime.ready) {
          if (!nonOwner) {
            registerSpec(CREATE_SKILL_SPEC);
            registerSpec(UPDATE_SKILL_SPEC);
          }
          if (interactiveOwner) {
            registerSpec(PROPOSE_SKILL_LEARNING_SPEC);
            registerSpec(SEARCH_SKILL_REGISTRY_SPEC);
            registerSpec(INSTALL_SKILL_SPEC);
          }
          if (!extras.skills.hasActiveSkillsFor(run.request.executor, capSnapshot)) {
            registerSpec(READ_SKILL_SPEC);
            registerSpec(READ_SKILL_FILE_SPEC);
          }
          if (!nonOwner) {
            registerSpec(BIND_SKILL_SPEC);
          }
        }
        if (!nonOwner && !isGroupChannel && extras?.getChannelBridge?.()) {
          registerSpec(CHANNEL_LIST_TARGETS_SPEC);
          registerSpec(CHANNEL_SEND_MESSAGE_SPEC);
          registerSpec(CHANNEL_SEND_FILE_SPEC);
        }
        if (interactiveOwner) {
          for (const spec of OWNER_BUILTIN_TOOL_MODULES.collectEnabledSpecs(capSnapshot, {
            proactive: Boolean(extras?.proactive),
            waits: Boolean(extras?.waits),
            watchers: Boolean(extras?.watchers),
            webhooks: Boolean(extras?.webhooks),
          })) {
            registerSpec(spec);
          }
        }
      }
      if (extras?.bots && !isExternalNonOwner) {
        if (capSnapshot.byId.bot_collab.ready && !isReadOnlyRun) {
          registerSpec(GET_BOT_SPEC);
          registerSpec(DELEGATE_TO_BOT_SPEC);
        } else if (isReadOnlyRun && !nonOwner && !isGroupChannel) {
          registerSpec(GET_BOT_SPEC);
        }
      }
      if (
        extras?.bots &&
        !isReadOnlyRun &&
        !isGroupChannel &&
        !isExternalNonOwner &&
        run.request.trigger === 'bot_message'
      ) {
        registerSpec(START_BOT_TASK_SPEC);
        registerSpec(GET_BOT_TASK_SPEC);
        registerSpec(CANCEL_BOT_TASK_SPEC);
      }
      if (!isReadOnlyRun && !planMode && isGroupHandoffToolEligible(store, run, policy)) {
        registerSpec(GROUP_HANDOFF_SPEC);
      }
      if (extras?.proactive && isBackgroundProactiveEligibleRun(run)) {
        registerSpec(PROACTIVE_EMIT_FEEDBACK_SPEC);
        registerSpec(PROACTIVE_QUEUE_BRIEFING_SPEC);
        registerSpec(PROACTIVE_STAY_SILENT_SPEC);
      }
      if (run.request.trigger === 'schedule' || run.request.trigger === 'schedule_trial') {
        if (!nonOwner && extras?.getChannelBridge?.()) {
          registerSpec(CHANNEL_LIST_TARGETS_SPEC);
          registerSpec(CHANNEL_SEND_MESSAGE_SPEC);
          registerSpec(CHANNEL_SEND_FILE_SPEC);
        }
      }
      if (run.request.trigger === 'schedule') {
        registerSpec(SCHEDULE_NO_UPDATE_SPEC);
      }
      if (run.request.trigger === 'schedule' || run.request.trigger === 'schedule_trial') {
        registerSpec(SCHEDULE_REPORT_FAILURE_SPEC);
      }
      if (extras?.memory && capSnapshot.byId.memory.ready) {
        registerSpec(MEMORY_SEARCH_SPEC);
        registerSpec(MEMORY_LIST_SPEC);
        const preparedProjectId =
          typeof prepared.metadata?.projectId === 'string' ? prepared.metadata.projectId : undefined;
        if (interactiveBotMessage && !isRunInPrivacyIsolatedProject(store, run, preparedProjectId)) {
          registerSpec(PROPOSE_MEMORY_SPEC);
          registerSpec(FORGET_MEMORY_SPEC);
        }
      }
      const projMemPriv = resolveProjectMemoryRunPrivilege(
        store,
        run,
        typeof prepared.metadata?.projectId === 'string' ? prepared.metadata.projectId : undefined,
        policy,
      );
      if (projMemPriv?.canRead) {
        registerSpec(PROJECT_MEMORY_READ_SPEC);
        if (projMemPriv.canDirectWrite) {
          registerSpec(PROJECT_MEMORY_WRITE_SPEC);
        }
        if (projMemPriv.canPropose) {
          registerSpec(PROJECT_MEMORY_PROPOSE_SPEC);
        }
      }
      if (
        extras?.projectIndexer &&
        resolveProjectSearchRunAccess(
          store,
          run,
          typeof prepared.metadata?.projectId === 'string' ? prepared.metadata.projectId : undefined,
          policy,
        )
      ) {
        registerSpec(PROJECT_SEARCH_SPEC);
      }
      if (extras?.bots && isRunSessionHistoryAllowed(run, policy)) {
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
        registerSpec(CHANNEL_SEND_FILE_SPEC);
      }
    }

    if (extras?.flows) {
      for (const spec of scheduleSpecsForRun(run, policy)) {
        registerSpec(spec);
      }
    }

    const ws = resolveExecutorWorkspace(store, run, policy, extras?.dataRoot, runOutputDir);
    const hasWsRead = capSnapshot.byId.workspace.ready && capSnapshot.byId.code_nav.ready;
    const hasRunBrowserAccess = capSnapshot.byId.browser.ready;
    if (hasWsRead) {
      for (const spec of WORKSPACE_READ_SPECS) registerSpec(spec);
      if (capSnapshot.byId.docs.ready && !isGroupChannel) {
        registerSpec(DOCS_INSPECT_PDF_SPEC);
        registerSpec(DOCS_READ_SHEET_SPEC);
        registerSpec(DOCS_READ_DOCX_SPEC);
        registerSpec(DOCS_READ_PPTX_SPEC);
        registerSpec(DOCS_READ_EPUB_SPEC);
      }
      if (!isGroupChannel) {
        for (const spec of CODE_NAV_SPECS) registerSpec(spec);
      }
    } else if (runOutputDir || hasRunBrowserAccess) {
      registerSpec(READ_IMAGE_SPEC);
    }
    if (capSnapshot.byId.workspace.ready && ws.allowWorkspaceWrite && !isReadOnlyRun) {
      for (const spec of WORKSPACE_WRITE_SPECS) registerSpec(spec);
      if (capSnapshot.byId.docs.ready) {
        registerSpec(DOCS_MAKE_XLSX_SPEC);
        registerSpec(DOCS_MAKE_DOCX_SPEC);
        registerSpec(DOCS_MAKE_PPTX_SPEC);
        registerSpec(DOCS_RENDER_PDF_SPEC);
      }
    }
    if (capSnapshot.byId.skill_runtime.ready && extras?.skills?.hasActiveSkillsFor(run.request.executor, capSnapshot)) {
      // Only promote `read_skill` to direct exposure when the executor has global/managed
      // skills or skills from an explicitly trusted workspace (never solely from untrusted repos).
      const hasTrustedUserSkills =
        extras.skills.hasActiveUserSkillsFor(run.request.executor) &&
        (extras.skills.activeFor(run.request.executor).length > 0 ||
          extras.skills.isExecutorWorkspaceSkillTrusted(run.request.executor));
      if (hasTrustedUserSkills) {
        registerSpec({ ...READ_SKILL_SPEC, exposure: 'direct' });
      } else {
        registerSpec(READ_SKILL_SPEC);
      }
      registerSpec(READ_SKILL_FILE_SPEC);
    }
    // Shell & managed background terminal visibility is gated by CapabilitySnapshot (including Plan Mode).
    if (capSnapshot.byId.shell.ready && !isReadOnlyRun) {
      registerSpec(RUN_SHELL_SPEC);
      for (const spec of TERMINAL_TOOL_SPECS) registerSpec(spec);
    }
    if (run.request.executor.kind === 'flow') {
      registerSpec(FLOW_NO_UPDATE_SPEC);
    }
    if (allowBrowser && capSnapshot.byId.browser.ready) {
      const isNativeGroupChat = isNativeGroupChatRun(run);
      const unattended = isBrowserHandoffUnavailable(run, {
        nonOwnerRun: nonOwner,
        isGroupChannel,
        isNativeGroupChat,
      });
      for (const spec of BUILTIN_BROWSER_SPECS) {
        if (unattended && spec.name === BROWSER_HANDOFF_SPEC.name) continue;
        if (isReadOnlyRun && spec.annotations.readOnlyHint !== true) continue;
        registerSpec(spec);
      }
    }
    if (allowHostMcpAndCua) {
      const isNativeGroupChat = isNativeGroupChatRun(run);
      const privateOwnerGroup = isNativeGroupChat ? isPrivateOwnerNativeGroupChat(store, run, policy) : false;
      const trustedFlowOptOut =
        run.request.executor.kind === 'flow' &&
        isTrustedOwnerBypass(ws.policy, {
          isGroupChannel,
          nonOwnerRun: nonOwner,
          isNativeGroupChat,
          privateOwnerGroup,
          allowNonOwnerTrusted: policy?.capabilities.allowTrustedMode === true,
        });
      if (computer && capSnapshot.byId.computer_use.ready && !isReadOnlyRun && !subagentPolicy) {
        const hasWildcard = used.has(COMPUTER_USE_GRANT_NAME);
        const defaultOptOutComputerUse =
          (run.request.executor.kind === 'bot' || trustedFlowOptOut) && !isComputerUseOptedOut(run.request.executor);
        for (const item of computer.listToolDefinitions()) {
          if (defaultOptOutComputerUse || hasWildcard || used.has(item.name)) tools.push(item);
        }
      }
      const isFlowExecutor = run.request.executor.kind === 'flow';
      const authorizedMcp = mcp.listTools().filter(
        (item) =>
          !isMcpServerOptedOut(run.request.executor, item.server.id) &&
          (!isFlowExecutor ||
            trustedFlowOptOut ||
            hasExplicitMcpGrant(store, run, item) ||
            isFlowTrustedReadOnlyMcpExempt({
              policy: ws.policy,
              nonOwnerRun: nonOwner,
              isGroupChannel,
              isNativeGroupChat,
              privateOwnerGroup,
              serverTrustReadOnlyHint: item.server.trustReadOnlyHint === true,
              toolName: item.tool.name,
              annotations: item.tool.annotations,
              riskEscalated: item.tool.riskEscalated === true,
            })) &&
          (!isReadOnlyRun || isReadOnlySafeMcpTool(item.tool.name, item.tool.annotations)) &&
          (!subagentPolicy ||
            isSubagentToolAllowed({
              policy: subagentPolicy,
              toolName: item.tool.qualifiedName,
              mcpTool: item.tool,
            })),
      );
      const autoDeferMcp = authorizedMcp.length > MCP_PROGRESSIVE_DISCOVERY_THRESHOLD;
      const readOnlySafeMcpToolNames: string[] = [];
      for (const item of authorizedMcp) {
        mcpToolServerMap[item.tool.qualifiedName] = item.server.id;
        if (isReadOnlySafeMcpTool(item.tool.name, item.tool.annotations)) {
          readOnlySafeMcpToolNames.push(item.tool.qualifiedName);
        }
        const tracked = trackedToolsByServer.get(item.server.id) ?? [];
        tracked.push(item.tool.qualifiedName);
        trackedToolsByServer.set(item.server.id, tracked);
        const mode = item.server.progressiveDiscovery ?? 'auto';
        const shouldDefer = mode === 'always' || (mode !== 'never' && autoDeferMcp);
        const destructive = isDestructiveMcpTool(item.tool.name, item.tool.annotations);
        const irreversible = isIrreversibleMcpTool(item.tool.name, item.tool.annotations);
        const formattedDescription = `[${item.server.name} · ${item.tool.name}] ${item.tool.description ?? item.tool.name}`;
        const mcpSpec: BuiltinToolSpec = {
          name: item.tool.qualifiedName,
          domain: 'mcp',
          description: formattedDescription,
          guidance: shouldDefer
            ? `MCP app "${item.server.name}" tool "${item.tool.name}". Invoke via ${TOOL_CALL_NAME}({ name: "${item.tool.qualifiedName}", arguments: ... }).`
            : `MCP app "${item.server.name}" tool "${item.tool.name}". Call "${item.tool.qualifiedName}" directly (or via ${TOOL_CALL_NAME}).`,
          searchAlias: `${item.server.name} ${item.tool.name}`,
          schema: z.record(z.string(), z.unknown()),
          inputSchema: item.tool.inputSchema ?? { type: 'object', properties: {} },
          annotations: item.tool.annotations ?? {
            readOnlyHint: false,
            destructiveHint: destructive,
            openWorldHint: true,
          },
          approvalTier: irreversible ? 'L3_destructive' : 'L2_confirm',
          exposure: shouldDefer ? 'deferred' : 'direct',
          spillEligible: true,
        };
        if (shouldDefer) {
          registerSpec(mcpSpec, item.tool);
        } else {
          eagerMcpServerIds.add(item.server.id);
          allBuiltinSpecs.push(mcpSpec);
          tools.push({
            name: item.tool.qualifiedName,
            description: formattedDescription,
            inputSchema: item.tool.inputSchema,
            ...(item.tool.annotations ? { annotations: item.tool.annotations } : {}),
          });
        }
      }
      prepared.metadata = {
        ...prepared.metadata,
        readOnlySafeMcpToolNames,
      };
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
    const supported = [...allAuthorizedToolNames].filter((toolName) => isAllowedFlowToolStepName(toolName));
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
            .list<McpServerRecord>(STORE_TABLES.mcp_servers)
            .find(
              (srv) => srv.status !== 'removed' && srv.tools.some((tool) => tool.qualifiedName === missing.toolName),
            );
          if (ownerServer) {
            const matchedTool = ownerServer.tools.find((tool) => tool.qualifiedName === missing.toolName);
            const label = matchedTool ? `"${matchedTool.name}" from "${ownerServer.name}"` : `"${ownerServer.name}"`;
            const flowWs = resolveExecutorWorkspace(store, run, policy, extras?.dataRoot, runOutputDir);
            const isNativeGroupChat = isNativeGroupChatRun(run);
            const needsExplicitFlowGrant =
              run.request.executor.kind === 'flow' &&
              !isTrustedOwnerBypass(flowWs.policy, {
                isGroupChannel,
                nonOwnerRun: nonOwner,
                isNativeGroupChat,
                privateOwnerGroup: isNativeGroupChat ? isPrivateOwnerNativeGroupChat(store, run, policy) : false,
                allowNonOwnerTrusted: policy?.capabilities.allowTrustedMode === true,
              }) &&
              ownerServer.enabled &&
              ownerServer.status === 'ready' &&
              !isMcpServerOptedOut(run.request.executor, ownerServer.id) &&
              Boolean(matchedTool) &&
              !ownerServer.disabledTools?.includes(matchedTool!.name) &&
              !hasExplicitMcpGrant(store, run, { server: ownerServer, tool: matchedTool! });
            details = {
              ...details,
              serverId: ownerServer.id,
              serverName: ownerServer.name,
              serverStatus: ownerServer.enabled ? ownerServer.status : 'paused',
              ...(matchedTool ? { toolDisplayName: matchedTool.name } : {}),
              reason: !ownerServer.enabled
                ? `Tool ${label} is unavailable because MCP app "${ownerServer.name}" is paused.`
                : isMcpServerOptedOut(run.request.executor, ownerServer.id)
                  ? `Tool ${label} is unavailable because MCP app "${ownerServer.name}" is turned off for this Flow.`
                  : matchedTool && ownerServer.disabledTools?.includes(matchedTool.name)
                    ? `Tool ${label} is disabled in Settings.`
                    : needsExplicitFlowGrant
                      ? 'FLOW_EXPLICIT_GRANT_REQUIRED'
                      : `Tool ${label} is unavailable because MCP app "${ownerServer.name}" is not ready (status: ${ownerServer.status}).`,
              ...(needsExplicitFlowGrant
                ? {
                    hint: `Tool ${label} requires explicit permission for this Flow. Enable "${ownerServer.name}" in Flow Inspector → Apps & skills.`,
                  }
                : {}),
            };
          } else {
            const unreadyServers = store
              .list<McpServerRecord>(STORE_TABLES.mcp_servers)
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

  const toolIndex: PreparedToolIndex = {
    deferred: deferredSpecs,
    all: allBuiltinSpecs,
    byName: new Map(allBuiltinSpecs.map((spec) => [spec.name, spec])),
  };
  preparedIndices.set(prepared, toolIndex);
  if (run?.id) {
    deps.preparedIndicesByRunId?.set(run.id, toolIndex);
  }
  prepared.tools = tools;
  (prepared as PreparedRun & { requiresTools?: boolean }).requiresTools =
    Array.isArray(steps) &&
    steps.some(
      (step) =>
        step?.required &&
        (step.kind === 'tool' || step.kind === 'object_call' || step.kind === 'flow_call' || step.kind === 'approval'),
    );
  prepared.resourceKeys = available.flatMap((row) =>
    row.resourcePath ? [{ path: row.resourcePath, write: row.access === 'write' }] : [],
  );
  const authMeta = buildAuthorizationMetadata(run);
  const mcpServerStamps: Record<string, string> = {};
  for (const serverId of [...trackedToolsByServer.keys()].sort()) {
    mcpServerStamps[serverId] = mcpServerSecurityStamp(run, serverId, trackedToolsByServer.get(serverId) ?? []);
  }
  const eagerMcpServerStamps: Record<string, string> = {};
  for (const serverId of [...eagerMcpServerIds].sort()) {
    eagerMcpServerStamps[serverId] = mcpServerStamps[serverId]!;
  }
  const deferredToolNames = deferredSpecs.map((spec) => spec.name);
  const runtimeComputerReady = capSnapshot.byId.computer_use.ready;
  const outboundMcpBlocksCua =
    run.request.origin?.kind === 'outbound_mcp' && run.request.origin?.disableComputerUse !== false;
  const computerUseEnabledForRun = outboundMcpBlocksCua
    ? false
    : typeof prepared.metadata?.computerUseEnabled === 'boolean'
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
  // Scope contextFingerprint to the eager/prompt-visible tool and MCP surface so
  // internal schema/version churn on hidden deferred MCP servers does not bust
  // owned-session KV caches, while `mcpServerStamps` retains full runtime checks.
  appendContextFingerprintStamp(prepared, [
    tools.map((tool) => [tool.name, tool.description, tool.inputSchema ?? null]),
    deferredSpecs.filter((spec) => spec.domain !== 'mcp').map((spec) => spec.name),
    authMeta.authorizationStamp,
    Object.entries(authMeta.nonMcpGrantsSnapshot).sort(),
    authMeta.capabilityStamps.browserProfileDigest,
    eagerMcpServerStamps,
  ]);
}
