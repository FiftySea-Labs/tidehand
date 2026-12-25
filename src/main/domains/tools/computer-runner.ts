import { HostError, type Data, type Execution, type Store } from '../../../shared/host';
import { COMPUTER_USE_GRANT_NAME, type createComputerUse } from '../../integrations/computer-use';
import { evaluateToolApprovalPolicy } from '../../tools/approval-middleware';
import { isComputerUseOptedOut, listRunGrants } from './grant-handlers';
import type { ApproveToolFn, ToolExecutionContext } from '../../tools/types';

export async function executeComputerUseTool(params: {
  store: Store;
  computer?: ReturnType<typeof createComputerUse>;
  execution: Execution;
  ctx: ToolExecutionContext;
  name: string;
  input: Data;
  intent: () => void;
  approve: ApproveToolFn;
}): Promise<unknown> {
  const { store, computer, execution, ctx, name, input, intent, approve } = params;
  if (!ctx.allowHostMcpAndCua) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
  if (!computer?.isEnabled()) {
    throw new HostError('COMPUTER_DISABLED', {
      currentState: { computerUseEnabled: false },
      requiredState: { computerUseEnabled: true },
      reason: 'Computer Use is disabled in TideHand Settings.',
      next: 'Call open_settings_link({ scope: "settings", page: "browser", target: "local.computerUse" }) so the user can enable Computer Use.',
      suggestedLink: {
        scope: 'settings',
        page: 'browser',
        target: 'local.computerUse',
        reason: 'Enable Computer Use in Settings → Local Capabilities.',
      },
    });
  }
  const defaultOptOutComputerUse =
    (execution.run.request.executor.kind === 'bot' || ctx.trustedAutoApprove) &&
    !isComputerUseOptedOut(store, execution.run.request.executor);
  const hasGrant =
    defaultOptOutComputerUse ||
    listRunGrants(store, execution.run).some(
      (grant) => grant.toolName === COMPUTER_USE_GRANT_NAME || grant.toolName === name,
    );
  if (!hasGrant) {
    throw new HostError('TOOL_PERMISSION_REQUIRED', {
      toolName: name,
      currentState: { computerUseForExecutor: 'disabled' },
      requiredState: { computerUseForExecutor: 'enabled' },
      reason: 'Computer Use is turned off for this executor.',
      next: 'Call open_settings_link({ scope: "executor_inspector", section: "capabilities" }) so the user can re-enable Computer Use for this executor.',
      suggestedLink: {
        scope: 'executor_inspector',
        section: 'capabilities',
        reason: 'Enable Computer Use in the inspector.',
      },
    });
  }
  const inspection =
    typeof computer.inspectToolCallAsync === 'function'
      ? await computer.inspectToolCallAsync(name, input)
      : computer.inspectToolCall(name, input);
  const highRiskCua = inspection.sensitive || inspection.frontmostUnverified === true;
  // Native multi-BOT group chats never auto-approve Computer Use (`cua_*`) even
  // when a member BOT inherits Full access in a private owner group, preventing
  // concurrent or sequential group turns from silently hijacking desktop focus.
  const cuaCtx: ToolExecutionContext = ctx.isNativeGroupChat ? { ...ctx, trustedAutoApprove: false } : ctx;
  const cuaDecision = evaluateToolApprovalPolicy({
    approvalTier: highRiskCua ? 'L3_destructive' : inspection.readOnly ? 'L1_policy' : 'L2_confirm',
    ctx: cuaCtx,
    destructive: highRiskCua,
    policyAllowsAuto: inspection.readOnly && !inspection.frontmostUnverified && ctx.permissionPolicy !== 'ask',
  });
  const requiresApproval =
    cuaDecision.requiresApproval || (!cuaCtx.trustedAutoApprove && inspection.frontmostUnverified === true);
  if (requiresApproval) {
    const canRememberCuaApp =
      !highRiskCua && typeof inspection.targetApp === 'string' && inspection.targetApp.trim().length > 0;
    const cuaScopeKey = canRememberCuaApp ? `cua:app:${inspection.targetApp!.trim().toLowerCase()}` : undefined;
    await approve(execution, name, input, undefined, {
      sensitiveReason: inspection.reason ?? (inspection.frontmostUnverified ? 'FRONTMOST_APP_UNVERIFIED' : undefined),
      redactText: highRiskCua,
      destructive: highRiskCua,
      riskLevel: highRiskCua ? 'high' : 'medium',
      destinationOverride: inspection.frontmostUnverified
        ? 'cua-driver (Unverified frontmost app)'
        : inspection.targetApp
          ? `cua-driver (${inspection.targetApp})`
          : 'cua-driver (macOS Desktop)',
      sessionScopeKey: cuaScopeKey,
      sessionScopeLabel: canRememberCuaApp ? `Desktop control (${inspection.targetApp})` : undefined,
    });
  }
  intent();
  return computer.executeTool(name, input, {
    allowSensitiveOnce: inspection.sensitive || inspection.frontmostUnverified === true,
  });
}
