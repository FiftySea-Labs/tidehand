import { existsSync } from 'node:fs';
import { HostError, type AttachmentMeta, type PreparedRun, type Run, type Store } from '../../../shared/host';
import type { SubagentConfigOrigin } from '../../../shared/subagents';
import { evaluateRunCapabilities, type RunCapabilityProbes } from '../../capabilities/evaluate-run';
import { resolveExecutorWorkspace } from '../../policy/workspace-scope';
import { resolveEffectiveRunPolicy, type RemoteAclStore } from '../../remote/acl';
import { ensureDefaultBotWorkspace, isDefaultBotWorkspace } from '../bot-workspace';
import { resolveEffectiveBotSessionSelection } from '../bots/session-model-override';
import { formatRuntimeEnvironmentContext, type Bot } from '../bots/types';
import { isExternalGroupChannel, isNativeGroupChatRun, isNonOwnerRun } from '../trusted-policy';
import { readWorkspaceInstructions } from '../context';
import { assembleSubagentSystemContext } from './context';
import { buildSubagentHardConstraints } from './dispatch-envelope';
import { syncSubagentExecutionOnSettle } from './store';
import { readSubagentRuntimePolicy } from './tool-filter';

export function settleEphemeralSubagentRun(params: {
  readonly store: Store;
  readonly run: Run;
  readonly stagedAttachments: readonly AttachmentMeta[];
  readonly patchRun: (patch: Partial<Run>) => void;
}): void {
  const { store, run, stagedAttachments, patchRun } = params;
  const nextResult: Record<string, unknown> = { ...(run.result ?? {}) };
  let shouldPatchResult = false;
  if (stagedAttachments.length > 0) {
    nextResult.deliverableAttachments = [...stagedAttachments];
    shouldPatchResult = true;
  }
  if (run.result?.subagentStepLimitReached === true) {
    nextResult.subagentStepLimitReached = true;
    shouldPatchResult = true;
  }
  if (shouldPatchResult) {
    patchRun({ result: nextResult });
  }
  syncSubagentExecutionOnSettle(store, run);
}

export interface PrepareEphemeralSubagentInput {
  readonly store: Store;
  readonly run: Run;
  readonly bot: Bot;
  readonly dataRoot?: string;
  readonly aclStore?: RemoteAclStore;
  readonly getCapabilityProbes?: () => RunCapabilityProbes | undefined;
}

export function isEphemeralSubagentRun(run: Pick<Run, 'request'>): boolean {
  return run.request.origin?.ephemeralSubagent === true;
}

/**
 * Prepares an ephemeral dynamic subagent run without creating or reading any
 * persistent `bot_sessions` row. Produces a focused, token-efficient system
 * prompt strictly scoped by `SubagentRuntimePolicy`.
 */
export function prepareEphemeralSubagentRun(input: PrepareEphemeralSubagentInput): PreparedRun {
  const { store, run, bot, dataRoot, aclStore, getCapabilityProbes } = input;
  const origin = run.request.origin ?? {};
  const rawConfig = origin.subagentConfig;
  const policy = readSubagentRuntimePolicy(origin);
  if (!rawConfig || typeof rawConfig !== 'object' || !policy) {
    throw new HostError('INVALID_FIELD', { field: 'subagentConfig', reason: 'Missing ephemeral subagent metadata.' });
  }
  const config = rawConfig as unknown as SubagentConfigOrigin;

  if (
    policy.mountWorkspace &&
    bot.workspacePath &&
    dataRoot &&
    !existsSync(bot.workspacePath) &&
    isDefaultBotWorkspace(dataRoot, bot.id, bot.workspacePath)
  ) {
    ensureDefaultBotWorkspace(dataRoot, bot.id);
  }

  const callerPolicy = resolveEffectiveRunPolicy(aclStore, run);
  const nonOwnerRun = isNonOwnerRun(run, callerPolicy);
  const isGroupChannel = isExternalGroupChannel(run);
  const isNativeGroupChat = isNativeGroupChatRun(run);
  const runReadFilePaths = Array.isArray(origin.subagentReadFilePaths)
    ? origin.subagentReadFilePaths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
    : [];
  const handoffFileNames = Array.isArray(origin.subagentReadFileNames)
    ? origin.subagentReadFileNames.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
    : [];

  const effectiveWs = policy.mountWorkspace ? resolveExecutorWorkspace(store, run, callerPolicy, dataRoot) : undefined;
  const workspacePath = policy.mountWorkspace ? (effectiveWs?.workspacePath ?? bot.workspacePath) : undefined;
  const workspaceDoc =
    policy.mountWorkspace && config.includeWorkspaceDocs && !effectiveWs?.projectId
      ? readWorkspaceInstructions(workspacePath)
      : undefined;
  const capSnapshot = evaluateRunCapabilities({
    store,
    run,
    principalPolicy: callerPolicy,
    planMode: false,
    runReadFilePaths,
    probes: getCapabilityProbes?.(),
  });
  const runtimeEnvLines = formatRuntimeEnvironmentContext(run);
  const parentSummary =
    typeof run.request.input?.parentSummary === 'string' && run.request.input.parentSummary.trim()
      ? run.request.input.parentSummary.trim()
      : undefined;
  const verbatimUserPrompt =
    typeof origin.subagentVerbatimUserPrompt === 'string' && origin.subagentVerbatimUserPrompt.trim()
      ? origin.subagentVerbatimUserPrompt.trim()
      : undefined;
  const hardConstraints = buildSubagentHardConstraints({
    readOnlyOnly: policy.readOnlyOnly,
    immutableDirs: effectiveWs?.immutableDirs,
    excludedSubdirs: effectiveWs?.excludedSubdirs,
    expectedDeliverables: config.expectedDeliverables,
    hasParallelWriteSiblings: origin.subagentHasParallelWriteSiblings === true,
  });

  const assembled = assembleSubagentSystemContext({
    config,
    policy,
    parentBotName: bot.name,
    workspacePath,
    workspaceDoc: workspaceDoc ? { fileName: workspaceDoc.fileName, content: workspaceDoc.content } : undefined,
    runtimeEnvLines,
    parentSummary,
    verbatimUserPrompt,
    hardConstraints,
    handoffFileNames,
  });

  const rawText = run.request.input?.text ?? run.request.input?.request ?? run.request.input?.instruction;
  const taskText = typeof rawText === 'string' && rawText.trim() ? rawText.trim() : '';
  const { activeSelection } = resolveEffectiveBotSessionSelection({ store, bot, run });

  const messages = [
    ...assembled.allBlocks.map((content) => ({ role: 'system' as const, content })),
    { role: 'user' as const, content: taskText },
  ];

  const allowWebSearch =
    capSnapshot.byId.web.ready &&
    (policy.toolProfile === 'web_only' ||
      policy.toolProfile === 'research' ||
      policy.toolProfile === 'workspace_write' ||
      policy.toolProfile === 'inherit');
  const allowShell =
    !policy.readOnlyOnly &&
    policy.mountWorkspace &&
    bot.allowShell !== false &&
    (policy.toolProfile === 'workspace_write' || policy.toolProfile === 'inherit');

  return {
    messages,
    systemSegments: assembled.segments,
    selection: activeSelection,
    sessionMode: 'new_ephemeral',
    requiresTools: policy.toolProfile !== 'none',
    metadata: {
      botId: bot.id,
      botVersion: bot.version,
      capabilityFingerprint: capSnapshot.fingerprint,
      ...(workspacePath ? { workspacePath } : {}),
      ...(dataRoot ? { dataRoot } : {}),
      allowWebSearch,
      allowShell,
      computerUseEnabled: false,
      permissionPolicy: capSnapshot.permissionPolicy,
      nonOwner: nonOwnerRun || isGroupChannel || isNativeGroupChat,
      readOnlyOnly: policy.readOnlyOnly,
      ...(runReadFilePaths.length ? { runReadFilePaths } : {}),
    },
  };
}
