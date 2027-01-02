import {
  HostError,
  type Data,
  type Execution,
  type Handlers,
  type Item,
  type PreparedRun,
  type Run,
  type Runs,
  type Store,
} from '../../shared/host';
import { formatToolStepErrorDetail, markPostIntentToolError } from '../../shared/tool-errors';
import {
  BROWSER_OPEN_SPEC,
  isAnyBrowserToolName,
  LEGACY_BROWSER_TOOL_NAMES,
  resolveRunBrowserProfile,
  type createControlledBrowser,
} from '../integrations/browser';
import { COMPUTER_USE_GRANT_NAME, isComputerToolName, type createComputerUse } from '../integrations/computer-use';
import { clearSessionHandoffApprovals } from '../models/dispatch';
import { isOutboundMcpToolBlocked } from '../policy/run-origin';
import { isReadOnlySafeMcpTool } from '../policy/tool-risk';
import { resolveEffectiveRunPolicy, type PrincipalAclPolicy } from '../remote/acl';
import { createApprovalService } from '../tools/approval-service';
import { recordSessionFileHistory } from './session-file-history';
import { executeControlledBrowserTool } from './tools/browser-runner';
import { executeComputerUseTool } from './tools/computer-runner';
import { executeCrossObjectTool } from './tools/cross-object-runner';
import {
  executeInvokeFlowTool,
  INVOKE_FLOW_TOOL_DEF,
  reconcileDirectFlowToolSuccess,
  SCHEDULE_FAILURE_STAGE_TABLE,
} from './tools/flow-runtime-tools';
import {
  createGrantAndOptOutHandlers,
  ensureFlowExplicitMcpGrantsMigrated,
  hasExplicitMcpGrant as hasExplicitMcpGrantInStore,
  isComputerUseOptedOut as isComputerUseOptedOutInStore,
  isMcpServerOptedOut as isMcpServerOptedOutInStore,
  LEDGER_TABLE,
  listRunGrants,
  type Receipt,
} from './tools/grant-handlers';
import { executeMcpTool } from './tools/mcp-runner';
import { MAX_HTML_PREVIEW_BYTES, RENDER_HTML_PREVIEW_SPEC } from './tools/presentation-tools';
import { createToolReceiptWriter } from '../tools/receipts';
import { buildRedactedInputPreview, buildRedactedOutputPreview, unwrapExecutableToolCall } from '../tools/redaction';
import { redactOutboundText } from '../diagnostics/redact';
import { createSecurityStampValidator } from './tools/security-stamps';
import {
  enrichErrorWithMacTccContext,
  inspectShellResultForTccError,
  inspectToolTccRequirement,
  OS_PERMISSION_REMEDIATION_HINT,
  runTccPreflightGate,
  startTccStallWatchdog,
} from './tools/tcc-guard';
import { isPlanModeReadOnlyTool } from './tools/tool-allowlists';
import { isProjectMemoryCall, isProjectMemoryResult, isProjectMemoryTool } from '../tools/project-memory-privacy';
import { createToolStepRecorder } from './tools/step-recorder';
import type { ToolExecutionContext } from '../tools/types';
import { hasSecretAskUserInput, REDACTED_SECRET_INPUT_PLACEHOLDER } from './ask-user-tool';
import { ATTACH_FILE_SPEC, executeAttachFile } from './attach-file-tool';
import { truncateUtf8Safe } from '../runtime/attention-presenter';
import { START_BOT_TASK_SPEC, START_SIDE_TASK_SPEC } from './bot-collab-tools';
import { isSubagentToolAllowed, readSubagentRuntimePolicy, RUN_SUBAGENT_SPEC, SubagentStepLimiter } from './subagents';
import { digest, terminal } from './common';
import { executeHttpRequest, HTTP_REQUEST_SPEC } from './http-request-tool';
import type { createMcp } from './mcp';
import type { createReviews } from './memory-reviews';
import { type createCalls, DELEGATE_TO_BOT_SPEC } from './object-calls';
import {
  PROACTIVE_EMIT_FEEDBACK_SPEC,
  PROACTIVE_QUEUE_BRIEFING_SPEC,
  PROACTIVE_STAY_SILENT_SPEC,
} from './proactive-tools';
import { executeRunShell, RUN_SHELL_SPEC, type ShellApprovalRequest } from './shell-tool';
import { optionalText, text } from './common';
import { resolveCallerOriginAndPolicy } from './bots/conversation-ops';
import { createTerminalManager, TERMINAL_TOOL_NAMES } from './terminal-tools';
import { checkExecutor } from './skills';
import {
  DISCOVERY_TOOL_NAMES,
  executeToolDescribe,
  executeToolSearch,
  normalizeDomainPrefixedToolName,
  normalizeToolCallInput,
  parseToolArguments,
  TOOL_CALL_NAME,
  TOOL_DESCRIBE_NAME,
  TOOL_SEARCH_NAME,
  toolCallSchema,
} from './tool-registry';
import { assertLiveProjectScope } from '../policy/workspace-scope';
import { createToolResultCache, READ_TOOL_RESULT_SPEC } from './tool-result-cache';
import { executeWebFetch, WEB_FETCH_SPEC } from './web-fetch';
import { WEB_SEARCH_SPEC } from './web-search';
import {
  executeListFiles,
  executeReadFile,
  executeReadImage,
  executeSearchFiles,
  executeWorkspaceWrite,
  LIST_FILES_SPEC,
  READ_FILE_SPEC,
  READ_IMAGE_SPEC,
  SEARCH_FILES_SPEC,
} from './workspace-tools';
import { clearRunMemoryReads } from './bots/memory-read-collector';
import { dispatchDomainBuiltinTool } from './tools/dispatch-domain-tools';
import { buildToolExecutionContext } from './tools/execution-context';
import { assembleRunTools } from './tools/register-tools';
import {
  crossTools,
  INVOKE_BOT_SPEC,
  INVOKE_FLOW_SPEC,
  MAX_WRITE_INPUT_CHARS,
  MCP_PROGRESSIVE_DISCOVERY_THRESHOLD,
  toolCallInputSchema,
  workspaceWriteTools,
  type Outcome,
  type PreparedToolIndex,
  type ToolsExtras,
} from './tools/types';
import { STORE_TABLES as T } from '../../shared/store-tables';

export { buildRedactedInputPreview, buildRedactedOutputPreview, MCP_PROGRESSIVE_DISCOVERY_THRESHOLD };

const ledger = LEDGER_TABLE;

export function createTools(
  store: Store,
  runs: Runs,
  mcp: ReturnType<typeof createMcp>,
  calls: ReturnType<typeof createCalls>,
  reviews: ReturnType<typeof createReviews>,
  browser?: ReturnType<typeof createControlledBrowser>,
  computer?: ReturnType<typeof createComputerUse>,
  extras?: ToolsExtras,
) {
  const active = new Map<string, Promise<Outcome>>();
  const completed = new Map<string, Outcome>();
  const preparedIndices = new WeakMap<PreparedRun, PreparedToolIndex>();
  const preparedIndicesByRunId = new Map<string, PreparedToolIndex>();
  const toolResultCache = createToolResultCache();
  const primedBrowserRuns = new Set<string>();
  ensureFlowExplicitMcpGrantsMigrated(store, mcp);

  function getPreparedToolIndex(execution: {
    run?: { id?: string };
    prepared: PreparedRun;
  }): PreparedToolIndex | undefined {
    const byObj = preparedIndices.get(execution.prepared);
    if (byObj) return byObj;
    const rid = execution.run?.id;
    return rid ? preparedIndicesByRunId.get(rid) : undefined;
  }

  function resolveRunPolicy(run: Run): PrincipalAclPolicy | undefined {
    return resolveEffectiveRunPolicy(extras?.aclStore, run);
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
  const hasExplicitMcpGrant = (run: Run, item: NonNullable<ReturnType<typeof mcp.find>>) =>
    hasExplicitMcpGrantInStore(store, run, item);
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
    dataRoot: extras?.dataRoot,
    approvalRules: extras?.approvalRules,
    getPermissionAutoReviewer: extras?.getPermissionAutoReviewer,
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
    getToolSpec: (run, prepared, toolName) => getPreparedToolIndex({ run, prepared })?.byName.get(toolName),
  });
  const {
    buildAuthorizationMetadata,
    mcpServerSecurityStamp,
    mcpToolSecurityStamp,
    validateCapabilityTargetPrepared,
    validateMcpTargetPrepared,
    validatePrepared,
  } = stamps;

  const terminalManager = createTerminalManager({
    onChanged: () => {
      store.emitScopeChange?.('terminals', false);
      store.emitScopeChange?.('terminals:changed', false);
    },
  });
  const subagentStepLimiter = new SubagentStepLimiter();
  const buildExecutionContext = (execution: Execution): ToolExecutionContext =>
    buildToolExecutionContext({ store, execution, resolveRunPolicy, dataRoot: extras?.dataRoot });

  const assertTerminalUiAccess = (input: Data) => {
    const { policy } = resolveCallerOriginAndPolicy(input, extras?.aclStore);
    if (policy && !policy.isOwner) {
      throw new HostError('ACL_FORBIDDEN', { resource: 'terminals' });
    }
  };

  const handlers: Handlers = {
    ...createGrantAndOptOutHandlers({
      store,
      runs,
      mcp,
      dataRoot: extras?.dataRoot,
      listSessionApprovals: approvalService.listSessionApprovals,
      clearSessionApprovals: approvalService.clearSessionApprovals,
      clearGroupSessionApprovals: approvalService.clearGroupSessionApprovals,
    }),
    'terminals.list': (input: Data) => {
      assertTerminalUiAccess(input);
      const botId = optionalText(input.botId, 'botId', 200);
      const sessionId = optionalText(input.sessionId, 'sessionId', 200);
      return terminalManager.listForUi({
        ...(botId ? { botId } : {}),
        ...(sessionId ? { sessionId } : {}),
      });
    },
    'terminals.readTail': (input: Data) => {
      assertTerminalUiAccess(input);
      const terminalId = text(input.terminalId, 'terminalId', 160);
      const maxLines =
        typeof input.maxLines === 'number' && Number.isFinite(input.maxLines) ? Math.floor(input.maxLines) : 8;
      return terminalManager.readTailForUi(terminalId, maxLines);
    },
    'terminals.stop': async (input: Data) => {
      assertTerminalUiAccess(input);
      const terminalId = text(input.terminalId, 'terminalId', 160);
      return terminalManager.stopForUi(terminalId);
    },
  };

  function decorate(run: Run, prepared: PreparedRun) {
    assembleRunTools(
      {
        store,
        mcp,
        browser,
        computer,
        extras,
        preparedIndices,
        preparedIndicesByRunId,
        resolveRunPolicy,
        grants,
        isMcpServerOptedOut,
        isComputerUseOptedOut,
        buildAuthorizationMetadata,
        mcpServerSecurityStamp,
      },
      run,
      prepared,
    );
  }

  async function perform(
    execution: Execution,
    key: string,
    name: string,
    input: Data,
    intent: () => void,
    beforeExecute?: () => Promise<void>,
    runSignal?: AbortSignal,
    onShellRoute?: (memory: boolean) => void,
  ): Promise<unknown> {
    enforceLive(execution);

    // Progressive tool discovery meta-tools
    if (name === TOOL_SEARCH_NAME) {
      const index = getPreparedToolIndex(execution);
      if (!index || index.deferred.length === 0) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
      intent();
      return executeToolSearch(index.deferred, input);
    }
    if (name === TOOL_DESCRIBE_NAME) {
      const index = getPreparedToolIndex(execution);
      if (!index || index.all.length === 0) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
      intent();
      return executeToolDescribe(index.all, input);
    }
    if (name === TOOL_CALL_NAME) {
      const index = getPreparedToolIndex(execution);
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
      return perform(execution, key, normalizedTarget, targetArgs, intent, beforeExecute, runSignal, onShellRoute);
    }

    // Session-level Plan Mode hard read-only guard (consistent across eager and deferred MCP tools)
    if (execution.prepared.metadata?.planMode === true) {
      const spec = getPreparedToolIndex(execution)?.byName.get(name);
      const mcpFound = name.startsWith('mcp_') ? mcp.find(name) : undefined;
      const allowedInPlanMode = isPlanModeReadOnlyTool(name, spec, {
        input,
        mcpTool: mcpFound?.tool,
      });
      if (!allowedInPlanMode) {
        throw new HostError('PLAN_MODE_READ_ONLY', {
          toolName: name,
          hint: 'Plan Mode is enabled on this conversation. Only read-only analysis and inspection tools are allowed until Plan Mode is turned off.',
        });
      }
    }

    // Flow Builder drawer runs are strictly scoped to Flow inspection and editing tools.
    if (
      execution.run.request.trigger === 'flow_builder' &&
      name !== 'get_flow' &&
      name !== 'update_flow' &&
      name !== 'list_flow_runs' &&
      name !== 'get_flow_run'
    ) {
      throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
    }

    // Open-loop capture reflection runs must execute with zero tool access.
    if (execution.run.request.trigger === 'proactive' && execution.run.request.origin?.kind === 'loop_capture') {
      throw new HostError('PROACTIVE_READ_ONLY_BLOCKED', {
        toolName: name,
        reason: 'Open loop reflection runs without tool access.',
      });
    }

    // Read-Only hard allowlist / default-deny guard (covers proactive heartbeats and readOnly side tasks)
    if (execution.run.request.origin?.readOnlyOnly === true) {
      const isProactiveTrigger = execution.run.request.trigger === 'proactive';
      const spec = getPreparedToolIndex(execution)?.byName.get(name);
      const mcpFound = name.startsWith('mcp_') ? mcp.find(name) : undefined;
      const isReadOnlyAllowed =
        DISCOVERY_TOOL_NAMES.has(name) ||
        (isProactiveTrigger &&
          (name === PROACTIVE_EMIT_FEEDBACK_SPEC.name ||
            name === PROACTIVE_QUEUE_BRIEFING_SPEC.name ||
            name === PROACTIVE_STAY_SILENT_SPEC.name)) ||
        (mcpFound !== undefined && isReadOnlySafeMcpTool(mcpFound.tool.name, mcpFound.tool.annotations)) ||
        (spec !== undefined &&
          spec.domain !== 'mcp' &&
          spec.annotations.readOnlyHint === true &&
          name !== INVOKE_FLOW_SPEC.name &&
          name !== INVOKE_BOT_SPEC.name &&
          name !== DELEGATE_TO_BOT_SPEC.name &&
          name !== START_BOT_TASK_SPEC.name &&
          name !== START_SIDE_TASK_SPEC.name &&
          name !== RUN_SUBAGENT_SPEC.name);
      if (!isReadOnlyAllowed) {
        throw new HostError('PROACTIVE_READ_ONLY_BLOCKED', {
          toolName: name,
          reason: isProactiveTrigger
            ? 'Proactive check-ins run in read-only mode. Emit a proposal action via proactive_emit_feedback so the owner can approve and run it interactively.'
            : 'This run is restricted to read-only tools.',
        });
      }
    }

    if (isOutboundMcpToolBlocked(execution.run.request.origin, name)) {
      throw new HostError('FORBIDDEN_OUTBOUND_MCP_TOOL', { toolName: name });
    }

    // Ephemeral dynamic subagent runtime tool policy & soft/hard step budget circuit breaker
    const subagentPolicy = readSubagentRuntimePolicy(execution.run.request.origin);
    if (subagentPolicy) {
      const spec = getPreparedToolIndex(execution)?.byName.get(name);
      const mcpFound = name.startsWith('mcp_') ? mcp.find(name) : undefined;
      if (!isSubagentToolAllowed({ policy: subagentPolicy, toolName: name, spec, mcpTool: mcpFound?.tool })) {
        throw new HostError('SUBAGENT_TOOL_FORBIDDEN', {
          toolName: name,
          toolProfile: subagentPolicy.toolProfile,
        });
      }
      const stepLimitReply = subagentStepLimiter.checkBeforeTool(execution.run, name);
      if (stepLimitReply) {
        intent();
        return stepLimitReply;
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
        performTarget: (targetExecution, targetKey, targetName, targetInput, targetIntent) =>
          perform(
            targetExecution,
            targetKey,
            targetName,
            targetInput,
            targetIntent,
            beforeExecute,
            runSignal,
            onShellRoute,
          ),
      });
    }

    if (name === 'review_propose_memory') {
      intent();
      return reviews.stage(execution.run, execution.prepared, input);
    }

    // Resolve execution context ONCE per tool invocation.
    const ctx = buildExecutionContext(execution);
    const { principalPolicy: runPolicy, nonOwnerRun, allowHostMcpAndCua } = ctx;
    const effectiveReadGrants = nonOwnerRun || ctx.isGroupChannel ? [] : grants(execution.run);

    const effectiveVault = execution.run.request.origin?.kind === 'outbound_mcp' ? undefined : extras?.vault;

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
        vault: effectiveVault,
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

    const approveExternalGroupRead = async (req: { toolName: string; target: string; previewInput: Data }) => {
      await approve(execution, req.toolName, req.previewInput, undefined, {
        destinationOverride: `Workspace Read (${req.target})`,
        riskLevel: 'high',
        sensitiveReason: 'EXTERNAL_GROUP_WORKSPACE_READ',
        nonBypassableOnTrustedUpgrade: true,
        sessionScopeKey: undefined,
      });
    };

    if (name === ATTACH_FILE_SPEC.name) {
      return executeAttachFile({
        store,
        execution,
        activeGrants: effectiveReadGrants,
        rawInput: input,
        principalPolicy: runPolicy,
        dataRoot: extras?.dataRoot,
        stageRunAttachment: extras?.stageRunAttachment,
        approveRead: approveExternalGroupRead,
        onIntent: intent,
      });
    }

    const recordBotSessionFileTouch = (filePath?: string, folderPath?: string) => {
      if (execution.run.request.executor.kind !== 'bot') return;
      const sessionId =
        typeof execution.run.request.target.sessionId === 'string'
          ? execution.run.request.target.sessionId
          : typeof execution.prepared.metadata?.sessionId === 'string'
            ? execution.prepared.metadata.sessionId
            : '';
      if (!sessionId) return;
      const files = filePath && !filePath.startsWith('/') ? [filePath] : [];
      const folders = folderPath && !folderPath.startsWith('/') ? [folderPath] : [];
      if (files.length === 0 && folders.length === 0) return;
      try {
        recordSessionFileHistory(store, {
          sessionId,
          ownerKind: 'bot',
          ownerId: execution.run.request.executor.id,
          ...(files.length > 0 ? { filePaths: files } : {}),
          ...(folders.length > 0 ? { folderPaths: folders } : {}),
        });
      } catch {
        // Best-effort link resolution history; never block tool execution.
      }
    };

    // Workspace read tools
    if (name === READ_FILE_SPEC.name) {
      const res = await executeReadFile(store, execution, effectiveReadGrants, input, runPolicy, extras?.dataRoot, {
        approveRead: approveExternalGroupRead,
        onIntent: intent,
      });
      if (!isProjectMemoryResult(res) && typeof input.path === 'string') recordBotSessionFileTouch(input.path);
      return res;
    }
    if (name === READ_IMAGE_SPEC.name) {
      const allowBrowser = !nonOwnerRun || runPolicy?.capabilities.allowHostMcpAndCua === true;
      const runHasBrowserAccess =
        allowBrowser && Boolean(browser?.isEnabled() && resolveRunBrowserProfile(store, execution.run, nonOwnerRun));
      const allowedScreenshotPaths =
        runHasBrowserAccess && Array.isArray(execution.prepared.metadata?.browserScreenshotPaths)
          ? (execution.prepared.metadata.browserScreenshotPaths as string[])
          : [];
      const res = await executeReadImage(
        store,
        execution,
        effectiveReadGrants,
        input,
        runPolicy,
        extras?.dataRoot,
        allowedScreenshotPaths,
        {
          approveRead: approveExternalGroupRead,
          onIntent: intent,
        },
      );
      if (typeof input.path === 'string') recordBotSessionFileTouch(input.path);
      return res;
    }
    if (name === LIST_FILES_SPEC.name) {
      const res = await executeListFiles(store, execution, effectiveReadGrants, input, runPolicy, extras?.dataRoot, {
        approveRead: approveExternalGroupRead,
        onIntent: intent,
      });
      if (typeof input.path === 'string') recordBotSessionFileTouch(undefined, input.path);
      return res;
    }
    if (name === SEARCH_FILES_SPEC.name) {
      const res = await executeSearchFiles(store, execution, effectiveReadGrants, input, extras?.dataRoot, runPolicy, {
        approveRead: approveExternalGroupRead,
        onIntent: intent,
      });
      if (typeof input.path === 'string') recordBotSessionFileTouch(undefined, input.path);
      return res;
    }

    // Controlled workspace shell & managed background terminal execution
    if (name === RUN_SHELL_SPEC.name || TERMINAL_TOOL_NAMES.has(name)) {
      const approveShell = async (req: ShellApprovalRequest) => {
        const usesVault = req.vaultEnv.length > 0;
        const isUnsandboxed = !req.sandboxed;
        const hasExplicitOrInferredNetwork =
          req.networkRequested === true ||
          (!req.trustedOwnerBypass && req.allowNetwork) ||
          req.assessment.hasNetworkIntent === true;
        const isDangerous =
          req.assessment.risk === 'dangerous_blocked' ||
          req.assessment.promptEachTime === true ||
          hasExplicitOrInferredNetwork ||
          usesVault;
        const isHighRiskShell = isDangerous || isUnsandboxed;
        const shellRiskLevel: 'low' | 'medium' | 'high' = isHighRiskShell
          ? 'high'
          : req.assessment.risk === 'safe_readonly'
            ? 'low'
            : 'medium';
        await approve(
          execution,
          name,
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
                : req.assessment.promptEachTime === true
                  ? 'ENV_DUMP_CONFIRM'
                  : usesVault
                    ? 'SHELL_VAULT_ENV_REVIEW'
                    : req.networkRequested
                      ? 'SHELL_NETWORK_ACCESS_REVIEW'
                      : !req.sandboxed
                        ? 'SHELL_UNSANDBOXED_REVIEW'
                        : 'TOOL_APPROVAL_REQUIRED',
            sessionScopeKey: isHighRiskShell ? undefined : req.assessment.prefixKey,
            sessionScopeLabel: isHighRiskShell ? undefined : req.assessment.prefixLabel,
            extraDetails: {
              shellRisk: req.assessment.risk,
              networkRequested: req.networkRequested === true,
              hasNetworkIntent: req.assessment.hasNetworkIntent === true,
              shellCatastrophic: req.assessment.catastrophic,
              shellReasons: req.assessment.catastrophic ? req.assessment.catastrophicReasons : req.assessment.reasons,
              ...(req.projectProtectedTargets?.length ? { projectProtectedTargets: req.projectProtectedTargets } : {}),
              sandboxed: req.sandboxed,
              sandboxEngine: req.sandboxEngine,
              ...(usesVault ? { vaultEnv: req.vaultEnv } : {}),
            },
          },
        );
      };
      const shellExecOptions = {
        computerUseEnabled:
          execution.prepared.metadata?.computerUseEnabled === true &&
          allowHostMcpAndCua &&
          !ctx.isReadOnlyHeartbeat &&
          Boolean(
            computer?.isReady() &&
              (execution.run.request.executor.kind === 'bot' || ctx.trustedAutoApprove
                ? !isComputerUseOptedOut(execution.run.request.executor)
                : grants(execution.run).some((grant) => grant.toolName === COMPUTER_USE_GRANT_NAME)),
          ),
        beforeExecute,
      };
      if (TERMINAL_TOOL_NAMES.has(name)) {
        const effectiveRunSignal = runSignal ?? execution.signal;
        return terminalManager.execute({
          name,
          store,
          execution,
          runSignal: effectiveRunSignal,
          input,
          intent,
          approveShell,
          principalPolicy: runPolicy,
          dataRoot: extras?.dataRoot,
          vault: effectiveVault,
          options: {
            ...shellExecOptions,
            runSignal: effectiveRunSignal,
          },
        });
      }
      return executeRunShell(
        store,
        execution,
        input,
        intent,
        approveShell,
        runPolicy,
        extras?.dataRoot,
        effectiveVault,
        { ...shellExecOptions, onRoute: onShellRoute },
      );
    }

    // Workspace write tools
    if (workspaceWriteTools.has(name)) {
      const written = await executeWorkspaceWrite(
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
            riskLevel: isExternalWrite ? 'high' : 'low',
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
                    ...(isExternalWrite ? { externalFile: true, external: true, outsideWorkspace: true } : {}),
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
      if (typeof input.path === 'string') recordBotSessionFileTouch(input.path);
      return written;
    }

    const domainResult = await dispatchDomainBuiltinTool({
      store,
      runs,
      mcp,
      calls,
      browser,
      computer,
      extras,
      handlers,
      preparedIndices,
      preparedIndicesByRunId,
      approve,
      buildAuthorizationMetadata,
      execution,
      runSignal: runSignal ?? execution.signal,
      ctx,
      effectiveReadGrants,
      key,
      name,
      input,
      intent,
      consumeSubagentStepLimitFlag: (childRunId) => subagentStepLimiter.consumeReachedFlag(childRunId),
    });
    if (domainResult.handled) {
      return domainResult.result;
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
        vault: effectiveVault,
        stageRunAttachment: extras?.stageRunAttachment,
        primedBrowserRuns,
        deferredSpecs: getPreparedToolIndex(execution)?.deferred,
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
        attachments: extras?.attachments,
        activeGrants: effectiveReadGrants,
        dataRoot: extras?.dataRoot,
      });
    }

    return executeMcpTool({
      store,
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
      hasExplicitMcpGrant,
      mcpToolSecurityStamp,
      beforeExecute,
    });
  }

  async function callTool(
    execution: Execution,
    attemptId: string,
    callId: string,
    rawName: string,
    input: Data,
    options?: { signal?: AbortSignal },
  ) {
    const callSignal = options?.signal;
    if (callSignal?.aborted) {
      throw new HostError('EXECUTION_CANCELLED');
    }
    assertLiveProjectScope(store, execution.run, execution.prepared);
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

    const resolveFlowStepToolName = (stepId: string): string | undefined => {
      const steps = execution.prepared.metadata?.steps;
      if (!Array.isArray(steps)) return undefined;
      const matched = (steps as Array<{ id?: unknown; kind?: unknown; toolName?: unknown }>).find(
        (item) => item?.id === stepId && item?.kind === 'tool',
      );
      return typeof matched?.toolName === 'string' && matched.toolName.trim() ? matched.toolName.trim() : undefined;
    };
    const unwrapped = unwrapExecutableToolCall(name, input, { resolveFlowStepToolName });
    const effectiveName = normalizeDomainPrefixedToolName(unwrapped.effectiveName, availableNames);
    const effectiveInput = unwrapped.effectiveInput;
    const effectiveSpec = getPreparedToolIndex(execution)?.byName.get(effectiveName);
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
    // Memory reads have a bounded, structured response. Never flatten them into
    // generic pages or serve a previous authorization via a repeated call ID.
    let sensitiveRead = isProjectMemoryCall(effectiveName, effectiveInput);
    const pending = active.get(key);
    if (sensitiveRead && (previous || pending || completed.has(key))) throw new HostError('TOOL_RESULT_UNAVAILABLE');
    const replay = completed.get(key) ?? (pending ? await pending : undefined);
    if (replay) {
      if (replay.ok && isProjectMemoryResult(replay.result)) throw new HostError('TOOL_RESULT_UNAVAILABLE');
      if (replay.ok) return replay.result;
      throw replay.error;
    }
    if (previous) {
      if (previous.status === 'unknown' || previous.status === 'intent') {
        throw new HostError('TOOL_RESULT_UNKNOWN', { needsVerification: true });
      }
      throw new HostError(previous.error ?? 'TOOL_RESULT_UNAVAILABLE');
    }
    const receipt = createToolReceiptWriter(store, {
      id: key,
      runId: execution.run.id,
      attemptId,
      toolCallId: callId,
      toolName: name,
      fingerprint,
    });
    const foundMeta = mcp.find(effectiveName);
    receipt.markWaiting();
    const { baseStep, startStep } = createToolStepRecorder(
      execution,
      key,
      effectiveName,
      effectiveInput,
      foundMeta?.server.name,
      foundMeta?.tool.name,
    );
    const scopedSignal =
      callSignal && callSignal !== execution.signal
        ? AbortSignal.any([execution.signal, callSignal])
        : execution.signal;
    const scopedExecution: Execution = callSignal
      ? {
          ...execution,
          signal: scopedSignal,
          ask: (kind, details, askOptions) => {
            const mergedSignal =
              askOptions?.signal && askOptions.signal !== scopedSignal
                ? AbortSignal.any([scopedSignal, askOptions.signal])
                : scopedSignal;
            return execution.ask(kind, details, { ...askOptions, signal: mergedSignal });
          },
        }
      : execution;
    const tccGuard = extras?.getTccGuard?.();
    const tccRequirement = inspectToolTccRequirement({
      toolName: effectiveName,
      input: effectiveInput,
      mcpServerName: foundMeta?.server.name,
      mcpServerCommand: foundMeta?.server.command,
      mcpServerArgs: foundMeta?.server.args,
      mcpToolName: foundMeta?.tool.name,
      platform: tccGuard?.platform,
    });
    const work = (async (): Promise<Outcome> => {
      let stopTccWatchdog: (() => void) | undefined;
      // Run TCC pre-flight and arm the Layer 2 stall watchdog strictly AFTER
      // Plan Mode, Proactive read-only, ACL, MCP opt-out, and TideHand's own
      // approval gates have succeeded inside `executeRunShell` / `executeMcpTool`.
      const tccBeforeExecute =
        tccRequirement && tccGuard
          ? async () => {
              await runTccPreflightGate({
                execution: scopedExecution,
                toolName: effectiveName,
                requirement: tccRequirement,
                baseStep,
                hooks: tccGuard,
              });
              stopTccWatchdog = startTccStallWatchdog({
                execution: scopedExecution,
                toolName: effectiveName,
                baseStep,
                requirement: tccRequirement,
                hooks: tccGuard,
              });
            }
          : undefined;
      let intentMarked = false;
      try {
        let rawResult: unknown;
        try {
          rawResult = await perform(
            scopedExecution,
            key,
            name,
            input,
            () => {
              intentMarked = true;
              receipt.markIntent();
            },
            tccBeforeExecute,
            execution.signal,
            startStep,
          );
        } finally {
          stopTccWatchdog?.();
          stopTccWatchdog = undefined;
        }
        if (effectiveName === RUN_SHELL_SPEC.name) {
          const shellTcc = inspectShellResultForTccError(rawResult, { platform: tccGuard?.platform });
          if (shellTcc) {
            const rawStderr = typeof (rawResult as Data)?.stderr === 'string' ? String((rawResult as Data).stderr) : '';
            const redactedReason = rawStderr
              ? redactOutboundText(rawStderr).slice(0, 320)
              : 'macOS denied system permission for this command.';
            throw new HostError('OS_PERMISSION_REQUIRED', {
              toolName: effectiveName,
              osPermission: shellTcc,
              hint: OS_PERMISSION_REMEDIATION_HINT,
              reason: redactedReason,
            });
          }
        }
        if (name !== INVOKE_FLOW_TOOL_DEF.name) {
          reconcileDirectFlowToolSuccess(scopedExecution, effectiveName, availableNames);
        }
        sensitiveRead ||= isProjectMemoryResult(rawResult);
        const secretAskUser = hasSecretAskUserInput(effectiveName, effectiveInput);
        startStep();
        const result =
          secretAskUser || sensitiveRead
            ? rawResult
            : toolResultCache.spillIfNeeded(execution.run.id, effectiveName, rawResult, effectiveSpec?.spillEligible);
        const outputMeta = sensitiveRead
          ? {}
          : secretAskUser
            ? { outputPreview: REDACTED_SECRET_INPUT_PLACEHOLDER }
            : buildRedactedOutputPreview(rawResult, result !== rawResult);
        receipt.markConfirmed();
        execution.recordStep?.({ ...baseStep, ...outputMeta, status: 'confirmed', endedAt: Date.now() });
        if (sensitiveRead) return { ok: true, result };
        return remember(key, { ok: true, result });
      } catch (cause) {
        const normalizedCause =
          callSignal?.aborted &&
          !execution.signal.aborted &&
          (!(cause instanceof HostError) || cause.code === 'RUN_CANCELLED')
            ? new HostError('EXECUTION_CANCELLED')
            : cause;
        const baseError =
          normalizedCause instanceof HostError ? normalizedCause : new HostError('TOOL_EXECUTION_FAILED');
        const error = enrichErrorWithMacTccContext(baseError, {
          extraText:
            normalizedCause instanceof Error && !(normalizedCause instanceof HostError)
              ? normalizedCause.message
              : undefined,
          platform: tccGuard?.platform,
        });
        if (intentMarked) {
          markPostIntentToolError(error);
        }
        startStep();
        const errorDetail = sensitiveRead ? undefined : formatToolStepErrorDetail(error);
        if (error.details?.needsVerification === true) {
          receipt.markUnknown(error.code);
          execution.phase(attemptId, 'unknown', { toolCallId: callId, needsVerification: true });
          execution.recordStep?.({
            ...baseStep,
            status: 'unknown',
            endedAt: Date.now(),
            error: error.code,
            ...(errorDetail ? { errorDetail } : {}),
          });
        } else {
          receipt.markFailed(error.code);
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
    approvalService.clearRunApprovals(run.id);
    terminalManager.disposeForRun(run.id);
    preparedIndicesByRunId.delete(run.id);
    toolResultCache.clearRun(run.id);
    primedBrowserRuns.delete(run.id);
    clearRunMemoryReads(run.id);
    subagentStepLimiter.clear(run.id);
    if (store.get(T.flow_no_update_stage, run.id)) store.remove(T.flow_no_update_stage, run.id);
    if (store.get(SCHEDULE_FAILURE_STAGE_TABLE, run.id)) store.remove(SCHEDULE_FAILURE_STAGE_TABLE, run.id);
    const stage = store.get<Item & { scheduleId: string; sessionId: string; text: string }>(
      T.schedule_open_item_stage,
      run.id,
    );
    if (!stage) return;
    if (run.status === 'succeeded') {
      const key = stage.sessionId + ':' + stage.scheduleId;
      if (stage.text) {
        store.put(T.schedule_open_items, { id: key, runId: run.id, text: stage.text, sessionId: stage.sessionId });
      } else {
        store.remove(T.schedule_open_items, key);
      }
    }
    store.remove(T.schedule_open_item_stage, run.id);
  }

  function spillToolOutput(runId: string, toolName: string, rawText: string): { resultId: string } | undefined {
    if (isProjectMemoryTool(toolName)) return undefined;
    return toolResultCache.cacheRawText(runId, toolName, rawText);
  }

  function consumeSubagentStepLimitFlag(runId: string): boolean {
    return subagentStepLimiter.consumeReachedFlag(runId);
  }

  return {
    handlers,
    decorate,
    validatePrepared,
    spillToolOutput,
    callTool,
    approveNativeTool: approvalService.approveNativeTool,
    clearAutoReviewCache: approvalService.clearAutoReviewCache,
    consumeSubagentStepLimitFlag,
    settle,
    disposeTerminalsForSession: (sessionId: string) => terminalManager.disposeForSession(sessionId),
    disposeTerminalsForBot: (botId: string) => terminalManager.disposeForBot(botId),
    close: () => terminalManager.closeAll(),
  };
}
