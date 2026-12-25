import type { Execution, Run, Store } from '../../../shared/host';
import { resolveExecutorWorkspace } from '../../policy/workspace-scope';
import type { PrincipalAclPolicy } from '../../remote/acl';
import { canDirectApplyControlAction } from '../../tools/approval-service';
import type { ToolExecutionContext } from '../../tools/types';
import {
  isExternalGroupChannel,
  isNativeGroupChatRun,
  isNonOwnerRun,
  isPrivateOwnerNativeGroupChat,
  isTrustedOwnerBypass,
} from '../trusted-policy';

/**
 * Resolves the per-call tool execution context once at tool invocation entry,
 * including live private-owner native group eligibility and trusted bypass state.
 */
export function buildToolExecutionContext(params: {
  store: Store;
  execution: Execution;
  resolveRunPolicy: (run: Run) => PrincipalAclPolicy | undefined;
  dataRoot?: string;
}): ToolExecutionContext {
  const { store, execution, resolveRunPolicy, dataRoot } = params;
  const run = execution.run;
  const principalPolicy = resolveRunPolicy(run);
  const nonOwnerRun = isNonOwnerRun(run, principalPolicy);
  const isGroupChannel = isExternalGroupChannel(run);
  const isNativeGroupChat = isNativeGroupChatRun(run);
  const privateOwnerGroup = isNativeGroupChat ? isPrivateOwnerNativeGroupChat(store, run, principalPolicy) : false;
  const isReadOnlyHeartbeat = run.request.origin?.readOnlyOnly === true;
  const allowBrowser = !nonOwnerRun || principalPolicy?.capabilities.allowHostMcpAndCua === true;
  const allowHostMcpAndCua = !isGroupChannel && allowBrowser;
  const workspace = resolveExecutorWorkspace(store, run, principalPolicy, dataRoot);
  const permissionPolicy = workspace.policy;
  const trustedAutoApprove = isTrustedOwnerBypass(permissionPolicy, {
    isGroupChannel,
    nonOwnerRun,
    isNativeGroupChat,
    privateOwnerGroup,
    allowNonOwnerTrusted: principalPolicy?.capabilities.allowTrustedMode === true,
  });
  const directApplyAllowed = canDirectApplyControlAction(run, permissionPolicy, nonOwnerRun);
  return {
    run,
    principalPolicy,
    nonOwnerRun,
    isGroupChannel,
    isNativeGroupChat,
    privateOwnerGroup,
    isReadOnlyHeartbeat,
    allowHostMcpAndCua,
    workspace,
    permissionPolicy,
    trustedAutoApprove,
    directApplyAllowed,
  };
}
