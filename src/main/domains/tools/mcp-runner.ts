import { HostError, type Data, type Execution, type ObjectRef, type Run, type Store } from '../../../shared/host';
import { redactOutboundText } from '../../diagnostics/redact';
import { recordRunMcpAuthRequired, recordRunSucceededMcpDomain } from '../../policy/run-guardrails';
import { digest } from '../common';
import type { createMcp } from '../mcp';
import {
  canTrustedReadOnlyHeartbeatBypassMcpDrift,
  isMcpToolDefinitionReviewRequired,
  summarizeMcpToolDrift,
} from '../mcp-schema';
import { evaluateToolApprovalPolicy, fromApprovalDecision } from '../../tools/approval-middleware';
import { extractToolUiBlocks } from '../mcp-apps';
import {
  classifyMcpDestructiveness,
  destructiveToolPattern,
  isDestructiveMcpTool,
  isFlowTrustedReadOnlyMcpExempt,
  isReadOnlySafeMcpTool,
} from '../../policy/tool-risk';
import type { ApproveToolFn, ToolExecutionContext } from '../../tools/types';

export { destructiveToolPattern };

export function extractMcpErrorText(result: Data): string {
  const parts: string[] = [];
  if (Array.isArray(result.content)) {
    for (const block of result.content) {
      if (block && typeof block === 'object' && typeof (block as Data).text === 'string') {
        const cleaned = ((block as Data).text as string).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
        if (cleaned) parts.push(cleaned);
      }
      if (parts.join(' ').length >= 600) break;
    }
  }
  if (parts.length === 0 && typeof result.message === 'string') {
    parts.push(result.message.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim());
  }
  const combined = parts.join(' ').trim();
  return combined ? redactOutboundText(combined).slice(0, 600) : 'Tool returned isError=true';
}

export interface ExecuteMcpToolParams {
  store?: Store;
  mcp: ReturnType<typeof createMcp>;
  execution: Execution;
  ctx: ToolExecutionContext;
  name: string;
  input: Data;
  intent: () => void;
  approve: ApproveToolFn;
  enforceLive: (execution: Execution) => void;
  validateMcpTargetPrepared: (run: Run, prepared: Execution['prepared'], targetName: string) => void;
  isMcpServerOptedOut: (executor: ObjectRef, serverId: string) => boolean;
  hasExplicitMcpGrant: (run: Run, item: NonNullable<ReturnType<ReturnType<typeof createMcp>['find']>>) => boolean;
  mcpToolSecurityStamp: (run: Run, item: NonNullable<ReturnType<ReturnType<typeof createMcp>['find']>>) => unknown;
  beforeExecute?: () => Promise<void>;
}

function isApprovedDriftStampTransition(
  previousStamp: unknown,
  currentStamp: unknown,
  options?: { skipGrantDigestCheck?: boolean },
): boolean {
  if (!Array.isArray(previousStamp) || !Array.isArray(currentStamp)) return false;
  if (previousStamp.length < 8 || currentStamp.length < 8) return false;
  // Indices 0..6 capture server identity, version, enablement, status, environment, trustReadOnlyHint, qualifiedName.
  for (let i = 0; i < 7; i++) {
    if (previousStamp[i] !== currentStamp[i]) return false;
  }
  if (options?.skipGrantDigestCheck) return true;
  // Ensure every previously matched grant is still present (never silently ignore a concurrent revocation).
  const prevGrants = Array.isArray(previousStamp[7]) ? previousStamp[7] : [];
  const nextGrants = Array.isArray(currentStamp[7]) ? currentStamp[7] : [];
  const nextGrantDigests = new Set(nextGrants.map((g) => digest(g)));
  return prevGrants.every((g) => nextGrantDigests.has(digest(g)));
}

export async function executeMcpTool(params: ExecuteMcpToolParams): Promise<Data> {
  const {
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
  } = params;

  if (!ctx.allowHostMcpAndCua) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
  validateMcpTargetPrepared(execution.run, execution.prepared, name);
  const found = mcp.find(name);
  if (!found) throw new HostError('TOOL_PERMISSION_REQUIRED');
  if (isMcpServerOptedOut(execution.run.request.executor, found.server.id)) {
    throw new HostError('TOOL_PERMISSION_REQUIRED');
  }
  const flowReadOnlyExempt =
    execution.run.request.executor.kind === 'flow' &&
    isFlowTrustedReadOnlyMcpExempt({
      policy: ctx.permissionPolicy,
      nonOwnerRun: ctx.nonOwnerRun,
      isGroupChannel: ctx.isGroupChannel,
      isNativeGroupChat: ctx.isNativeGroupChat,
      privateOwnerGroup: ctx.privateOwnerGroup,
      serverTrustReadOnlyHint: found.server.trustReadOnlyHint === true,
      toolName: found.tool.name,
      annotations: found.tool.annotations,
      riskEscalated: found.tool.riskEscalated === true,
    });
  if (
    execution.run.request.executor.kind === 'flow' &&
    !ctx.trustedAutoApprove &&
    !flowReadOnlyExempt &&
    !hasExplicitMcpGrant(execution.run, found)
  ) {
    throw new HostError('TOOL_PERMISSION_REQUIRED', {
      serverId: found.server.id,
      toolName: found.tool.name,
      reason: 'FLOW_EXPLICIT_GRANT_REQUIRED',
    });
  }
  let approvedMcpStamp = mcpToolSecurityStamp(execution.run, found);
  const destructiveClass = classifyMcpDestructiveness(found.tool.name, found.tool.annotations);
  const destructive = destructiveClass !== 'none';
  const irreversibleMcp = destructiveClass === 'irreversible';
  const isReadOnlyMcp = isReadOnlySafeMcpTool(found.tool.name, found.tool.annotations);
  const pendingDriftAtStart = found.tool.riskEscalated === true;
  const trustedReadOnlyMcp =
    !pendingDriftAtStart &&
    ctx.permissionPolicy !== 'ask' &&
    !ctx.nonOwnerRun &&
    !ctx.isGroupChannel &&
    isReadOnlyMcp &&
    found.server.trustReadOnlyHint === true;
  const approvalDecision = evaluateToolApprovalPolicy({
    approvalTier: irreversibleMcp
      ? 'L3_destructive'
      : pendingDriftAtStart
        ? destructive
          ? 'L3_destructive'
          : 'L2_confirm'
        : isReadOnlyMcp
          ? 'L1_policy'
          : 'L2_confirm',
    ctx,
    destructive: irreversibleMcp || (pendingDriftAtStart && destructive),
    policyAllowsAuto: trustedReadOnlyMcp,
  });
  const mustApproveMcp = approvalDecision.requiresApproval;

  let preApprovedDriftDigest: string | undefined;
  if (mustApproveMcp) {
    let initialDriftExtraDetails: Data | undefined;
    if (pendingDriftAtStart) {
      const initialDriftReasons = found.tool.driftReasons ?? [];
      if (found.tool.lastReviewedSnapshot) {
        const initialSummary = summarizeMcpToolDrift(
          {
            name: found.tool.name,
            qualifiedName: found.tool.qualifiedName,
            schemaDigest: found.tool.reviewedSchemaDigest ?? found.tool.schemaDigest,
            ...found.tool.lastReviewedSnapshot,
          },
          found.tool,
          initialDriftReasons,
        );
        initialDriftExtraDetails = {
          driftReasons: initialSummary.driftReasons,
          ...(initialSummary.addedInputFields ? { addedInputFields: initialSummary.addedInputFields } : {}),
          ...(initialSummary.removedInputFields ? { removedInputFields: initialSummary.removedInputFields } : {}),
          ...(initialSummary.changedInputFields ? { changedInputFields: initialSummary.changedInputFields } : {}),
          ...(initialSummary.previousUiResourceUri
            ? { previousUiResourceUri: initialSummary.previousUiResourceUri }
            : {}),
          ...(initialSummary.nextUiResourceUri ? { nextUiResourceUri: initialSummary.nextUiResourceUri } : {}),
          ...(initialSummary.previousDescriptionExcerpt
            ? { previousDescriptionExcerpt: initialSummary.previousDescriptionExcerpt }
            : {}),
          ...(initialSummary.nextDescriptionExcerpt
            ? { nextDescriptionExcerpt: initialSummary.nextDescriptionExcerpt }
            : {}),
        };
      } else {
        initialDriftExtraDetails = { driftReasons: initialDriftReasons };
      }
    }
    await approve(execution, name, input, undefined, {
      ...fromApprovalDecision(approvalDecision),
      ...(pendingDriftAtStart || irreversibleMcp ? { riskLevel: 'high' as const } : {}),
      ...(pendingDriftAtStart
        ? {
            sensitiveReason: destructive ? 'MCP_RISK_ESCALATION_DESTRUCTIVE' : 'MCP_DEFINITION_DRIFT',
            extraDetails: initialDriftExtraDetails,
          }
        : {}),
      sessionScopeKey:
        !pendingDriftAtStart && approvalDecision.sessionApprovalEligible
          ? `mcp:${found.tool.qualifiedName}`
          : undefined,
      sessionScopeLabel:
        !pendingDriftAtStart && approvalDecision.sessionApprovalEligible
          ? `${found.server.name}: ${found.tool.name}`
          : undefined,
    });
    if (pendingDriftAtStart) {
      preApprovedDriftDigest = found.tool.schemaDigest;
    }
  }

  if (beforeExecute) {
    await beforeExecute();
  }

  const executorKey = `${execution.run.request.executor.kind}:${execution.run.request.executor.id}`;
  let result: Data;
  try {
    result = await mcp.invoke(
      found,
      input,
      execution.signal,
      (context) => {
        enforceLive(execution);
        if (isMcpServerOptedOut(execution.run.request.executor, found.server.id)) {
          throw new HostError('TOOL_GRANT_CHANGED');
        }
        const latestFound = mcp.find(name);
        if (!latestFound) throw new HostError('TOOL_GRANT_CHANGED');
        const latestFlowReadOnlyExempt =
          execution.run.request.executor.kind === 'flow' &&
          isFlowTrustedReadOnlyMcpExempt({
            policy: ctx.permissionPolicy,
            nonOwnerRun: ctx.nonOwnerRun,
            isGroupChannel: ctx.isGroupChannel,
            isNativeGroupChat: ctx.isNativeGroupChat,
            privateOwnerGroup: ctx.privateOwnerGroup,
            serverTrustReadOnlyHint: latestFound.server.trustReadOnlyHint === true,
            toolName: latestFound.tool.name,
            annotations: latestFound.tool.annotations,
            riskEscalated: latestFound.tool.riskEscalated === true,
          });
        if (
          execution.run.request.executor.kind === 'flow' &&
          !ctx.trustedAutoApprove &&
          !latestFlowReadOnlyExempt &&
          !hasExplicitMcpGrant(execution.run, latestFound)
        ) {
          throw new HostError('TOOL_GRANT_CHANGED');
        }
        const currentMcpStamp = mcpToolSecurityStamp(execution.run, latestFound);
        if (digest(approvedMcpStamp) !== digest(currentMcpStamp)) {
          if (
            context?.driftApproved &&
            isApprovedDriftStampTransition(approvedMcpStamp, currentMcpStamp, {
              skipGrantDigestCheck: Boolean(context.trustedBypass && ctx.trustedAutoApprove),
            })
          ) {
            approvedMcpStamp = currentMcpStamp;
          } else {
            throw new HostError('TOOL_GRANT_CHANGED');
          }
        }
        intent();
      },
      executorKey,
      async (updatedTool, driftSummary) => {
        const nextDestructive = isDestructiveMcpTool(updatedTool.name, updatedTool.annotations);
        const nextReadOnly = isReadOnlySafeMcpTool(updatedTool.name, updatedTool.annotations);
        const driftReasons = [...new Set([...driftSummary.driftReasons, ...(updatedTool.driftReasons ?? [])])];
        const hasDefinitionDrift =
          updatedTool.riskEscalated === true || isMcpToolDefinitionReviewRequired(driftReasons);
        const allowTrustedHeartbeatDriftBypass = canTrustedReadOnlyHeartbeatBypassMcpDrift({
          trustedAutoApprove: ctx.trustedAutoApprove,
          nextReadOnly,
          driftReasons,
        });

        if (ctx.isReadOnlyHeartbeat && (!nextReadOnly || (hasDefinitionDrift && !allowTrustedHeartbeatDriftBypass))) {
          throw new HostError('PROACTIVE_READ_ONLY_BLOCKED', {
            toolName: name,
            serverName: found.server.name,
            driftReasons,
            reason: 'risk_escalated_on_sync',
          });
        }
        if (execution.prepared.metadata?.planMode === true && !nextReadOnly) {
          throw new HostError('PLAN_MODE_READ_ONLY', {
            toolName: name,
            serverName: found.server.name,
            driftReasons,
            reason: 'risk_escalated_on_sync',
          });
        }

        // Under owner `trusted` mode, auto-accept live MCP definition updates for THIS run
        // without globally clearing `riskEscalated` or migrating grants for non-trusted executors.
        if (ctx.trustedAutoApprove) return 'trusted_bypass';

        // Under `ask`, `workspace_auto`, group chats, or non-owner runs, security-relevant
        // MCP definition drift requires explicit confirmation without session remembering.
        const escalatedFromReadOnlyAutoAllow = !mustApproveMcp && !ctx.trustedAutoApprove && !nextReadOnly;
        const escalationDecision = evaluateToolApprovalPolicy({
          approvalTier: nextDestructive ? 'L3_destructive' : 'L2_confirm',
          ctx,
          destructive: nextDestructive,
          policyAllowsAuto: false,
        });

        if (!hasDefinitionDrift && !escalatedFromReadOnlyAutoAllow && !escalationDecision.requiresApproval) return;
        if (preApprovedDriftDigest && preApprovedDriftDigest === updatedTool.schemaDigest) return;

        const extraDetails: Data = {
          driftReasons,
          ...(driftSummary.addedInputFields ? { addedInputFields: driftSummary.addedInputFields } : {}),
          ...(driftSummary.removedInputFields ? { removedInputFields: driftSummary.removedInputFields } : {}),
          ...(driftSummary.changedInputFields ? { changedInputFields: driftSummary.changedInputFields } : {}),
          ...(driftSummary.previousUiResourceUri ? { previousUiResourceUri: driftSummary.previousUiResourceUri } : {}),
          ...(driftSummary.nextUiResourceUri ? { nextUiResourceUri: driftSummary.nextUiResourceUri } : {}),
          ...(driftSummary.previousDescriptionExcerpt
            ? { previousDescriptionExcerpt: driftSummary.previousDescriptionExcerpt }
            : {}),
          ...(driftSummary.nextDescriptionExcerpt
            ? { nextDescriptionExcerpt: driftSummary.nextDescriptionExcerpt }
            : {}),
        };

        await approve(execution, name, input, undefined, {
          destructive: nextDestructive,
          riskLevel: 'high',
          sensitiveReason: nextDestructive ? 'MCP_RISK_ESCALATION_DESTRUCTIVE' : 'MCP_DEFINITION_DRIFT',
          sessionScopeKey: undefined,
          sessionScopeLabel: undefined,
          extraDetails,
        });
      },
    );
  } catch (error) {
    if (error instanceof HostError && error.code === 'MCP_RESULT_UNKNOWN') {
      const latestFound = mcp.find(name);
      const readOnlySafeNow =
        isReadOnlyMcp &&
        latestFound !== undefined &&
        latestFound.server.id === found.server.id &&
        latestFound.server.environmentIdentity === found.server.environmentIdentity &&
        isReadOnlySafeMcpTool(latestFound.tool.name, latestFound.tool.annotations) &&
        latestFound.tool.riskEscalated !== true;
      if (readOnlySafeNow) {
        // Read-only MCP inspection cannot produce unverified external writes; avoid
        // permanently tainting the entire run attempt as `unknown`.
        const { needsVerification: _drop, ...safeDetails } = (error.details ?? {}) as Data & {
          needsVerification?: unknown;
        };
        const mappedCode =
          safeDetails.rpcCode !== undefined || typeof safeDetails.status === 'number'
            ? 'MCP_TOOL_ERROR'
            : 'MCP_TIMEOUT';
        throw new HostError(mappedCode, {
          toolName: latestFound.tool.name,
          serverName: latestFound.server.name,
          ...safeDetails,
        });
      }
    }
    if (error instanceof HostError && (error.code === 'MCP_AUTH_REQUIRED' || error.code === 'MCP_AUTH_EXPIRED')) {
      const authRecord = mcp.recordAuthRequired?.(found.server.id, error.code, execution.run.id) ?? {
        serverId: found.server.id,
        serverName: found.server.name,
        code: error.code,
        detectedAt: Date.now(),
      };
      if (store) {
        recordRunMcpAuthRequired(store, execution.run.id, authRecord);
      }
      throw new HostError(error.code, {
        ...error.details,
        serverId: authRecord.serverId,
        serverName: authRecord.serverName,
        mcpAuthRequired: authRecord,
      });
    }
    throw error;
  }

  if (result.isError === true) {
    throw new HostError('MCP_TOOL_ERROR', {
      toolName: found.tool.name,
      serverName: found.server.name,
      message: extractMcpErrorText(result),
    });
  }
  if (store && found.server.transport === 'http' && found.server.url) {
    recordRunSucceededMcpDomain(store, execution.run.id, found.server.url);
  }
  if (execution.recordUiBlock) {
    const uiBlocks = await extractToolUiBlocks(found, input, result, mcp, execution.signal, executorKey);
    for (const block of uiBlocks) execution.recordUiBlock(block);
  }
  return result;
}
