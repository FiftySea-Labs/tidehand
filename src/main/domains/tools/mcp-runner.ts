import { HostError, type Data, type Execution, type ObjectRef, type Run } from '../../../shared/host';
import { redactOutboundText } from '../../diagnostics/redact';
import { digest } from '../common';
import type { createMcp } from '../mcp';
import { evaluateToolApprovalPolicy } from '../../tools/approval-middleware';
import { extractToolUiBlocks } from '../mcp-apps';
import { destructiveToolPattern, isDestructiveMcpTool } from '../../policy/tool-risk';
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
  mcpToolSecurityStamp: (run: Run, item: NonNullable<ReturnType<ReturnType<typeof createMcp>['find']>>) => unknown;
}

export async function executeMcpTool(params: ExecuteMcpToolParams): Promise<Data> {
  const {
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
  } = params;

  if (!ctx.allowHostMcpAndCua) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
  validateMcpTargetPrepared(execution.run, execution.prepared, name);
  const found = mcp.find(name);
  if (!found) throw new HostError('TOOL_PERMISSION_REQUIRED');
  if (isMcpServerOptedOut(execution.run.request.executor, found.server.id)) {
    throw new HostError('TOOL_PERMISSION_REQUIRED');
  }
  const approvedMcpStamp = mcpToolSecurityStamp(execution.run, found);
  const destructive = isDestructiveMcpTool(found.tool.name, found.tool.annotations);
  const isReadOnlyMcp = found.tool.annotations?.readOnlyHint === true && !destructive;
  const trustedReadOnlyMcp =
    ctx.permissionPolicy !== 'ask' &&
    !ctx.nonOwnerRun &&
    !ctx.isGroupChannel &&
    isReadOnlyMcp &&
    found.server.trustReadOnlyHint === true;
  const approvalDecision = evaluateToolApprovalPolicy({
    approvalTier: destructive ? 'L3_destructive' : isReadOnlyMcp ? 'L1_policy' : 'L2_confirm',
    ctx,
    destructive,
    policyAllowsAuto: trustedReadOnlyMcp,
    ...(destructive ? { safetyFloorCategory: 'destructive_mcp' as const } : {}),
  });
  const mustApproveMcp = approvalDecision.requiresApproval;

  if (mustApproveMcp) {
    await approve(execution, name, input, undefined, {
      destructive: approvalDecision.destructive,
      riskLevel: approvalDecision.riskLevel,
      sessionScopeKey: approvalDecision.sessionApprovalEligible ? `mcp:${found.tool.qualifiedName}` : undefined,
      sessionScopeLabel: approvalDecision.sessionApprovalEligible
        ? `${found.server.name}: ${found.tool.name}`
        : undefined,
    });
  }

  const executorKey = `${execution.run.request.executor.kind}:${execution.run.request.executor.id}`;
  const result = await mcp.invoke(
    found,
    input,
    execution.signal,
    () => {
      enforceLive(execution);
      if (isMcpServerOptedOut(execution.run.request.executor, found.server.id)) {
        throw new HostError('TOOL_GRANT_CHANGED');
      }
      const latestFound = mcp.find(name);
      if (!latestFound) throw new HostError('TOOL_GRANT_CHANGED');
      const currentMcpStamp = mcpToolSecurityStamp(execution.run, latestFound);
      if (digest(approvedMcpStamp) !== digest(currentMcpStamp)) throw new HostError('TOOL_GRANT_CHANGED');
      intent();
    },
    executorKey,
    async (updatedTool) => {
      const nextDestructive = isDestructiveMcpTool(updatedTool.name, updatedTool.annotations);
      const nextReadOnly = updatedTool.annotations?.readOnlyHint === true && !nextDestructive;
      if (ctx.isReadOnlyHeartbeat && !nextReadOnly) {
        throw new HostError('PROACTIVE_READ_ONLY_BLOCKED', {
          toolName: name,
          serverName: found.server.name,
          reason: 'risk_escalated_on_sync',
        });
      }
      const escalatedFromReadOnlyAutoAllow = !mustApproveMcp && !ctx.trustedAutoApprove && !nextReadOnly;
      // Mid-session schema rug-pull escalation to destructive ALWAYS requires confirmation,
      // even under owner `trusted` mode, as part of the narrow safety floor. When a prior
      // attempt was denied or a sibling tool synced the escalation first, `riskEscalated`
      // remains set until explicitly approved (or manually refreshed via `tools.testConnection`).
      const alreadyApprovedDestructive = mustApproveMcp && destructive;
      const escalationDecision = evaluateToolApprovalPolicy({
        approvalTier: nextDestructive ? 'L3_destructive' : nextReadOnly ? 'L1_policy' : 'L2_confirm',
        ctx,
        destructive: nextDestructive,
        policyAllowsAuto: nextReadOnly,
        ...(nextDestructive ? { safetyFloorCategory: 'mcp_risk_escalation_destructive' as const } : {}),
      });
      const escalatedToDestructive =
        !alreadyApprovedDestructive &&
        (!destructive || updatedTool.riskEscalated === true) &&
        nextDestructive &&
        escalationDecision.requiresApproval;
      if (!escalatedFromReadOnlyAutoAllow && !escalatedToDestructive) return;
      await approve(execution, name, input, undefined, {
        destructive: nextDestructive,
        riskLevel: nextDestructive ? 'high' : 'medium',
        sessionScopeKey: nextDestructive ? undefined : `mcp:${updatedTool.qualifiedName}`,
        sessionScopeLabel: nextDestructive ? undefined : `${found.server.name}: ${updatedTool.name}`,
      });
    },
  );

  if (result.isError === true) {
    throw new HostError('MCP_TOOL_ERROR', {
      toolName: found.tool.name,
      serverName: found.server.name,
      message: extractMcpErrorText(result),
    });
  }
  if (execution.recordUiBlock) {
    const uiBlocks = await extractToolUiBlocks(found, input, result, mcp, execution.signal, executorKey);
    for (const block of uiBlocks) execution.recordUiBlock(block);
  }
  return result;
}
