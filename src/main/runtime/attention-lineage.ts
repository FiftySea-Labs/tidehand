import type { AttentionDelegationHop } from '@tidehand/remote-protocol';
import type { ExecutorPermissionPolicy, Item, ObjectRef, Run, Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { resolveEffectiveExecutorPolicy } from '../policy/trusted-policy';

const MAX_LINEAGE_DEPTH = 8;

export interface AttentionRunLineageDetails {
  parentRunId?: string;
  rootRunId?: string;
  ancestorRunIds?: string[];
  rootExecutor?: ObjectRef;
  rootBotId?: string;
  rootFlowId?: string;
  rootSessionId?: string;
  rootGroupChatId?: string;
  rootGroupSessionId?: string;
  delegationChain?: AttentionDelegationHop[];
  executorPermissionPolicy?: ExecutorPermissionPolicy;
}

type ExecutorEntityRow = Item & {
  name?: string;
  permissionPolicy?: string;
  definition?: { name?: string };
};

function readExecutorEntity(store: Store, executor: ObjectRef): ExecutorEntityRow | undefined {
  if (executor.kind === 'bot') return store.get<ExecutorEntityRow>(STORE_TABLES.bots, executor.id);
  if (executor.kind === 'flow') return store.get<ExecutorEntityRow>(STORE_TABLES.flows, executor.id);
  return undefined;
}

function resolveExecutorName(store: Store, executor: ObjectRef): string {
  const row = readExecutorEntity(store, executor);
  if (executor.kind === 'flow' && typeof row?.definition?.name === 'string' && row.definition.name.trim()) {
    return row.definition.name.trim();
  }
  if (typeof row?.name === 'string' && row.name.trim()) {
    return row.name.trim();
  }
  return executor.id;
}

function resolveExecutorPolicy(
  store: Store,
  executor: ObjectRef,
  origin?: Run['request']['origin'],
): ExecutorPermissionPolicy | undefined {
  if (executor.kind !== 'bot' && executor.kind !== 'flow') return undefined;
  const row = readExecutorEntity(store, executor);
  return resolveEffectiveExecutorPolicy(executor.kind, row?.permissionPolicy, origin);
}

/**
 * Resolves the ancestor run chain and current executor permission policy for an
 * attention request so parent conversation/Flow views (Desktop, Mobile, and Remote)
 * can bubble descendant approvals and target the right owning executor.
 */
export function resolveAttentionRunLineage(
  store: Store,
  run: Run,
  getRun: (id: string) => Run | undefined,
): AttentionRunLineageDetails {
  const executorPermissionPolicy = resolveExecutorPolicy(store, run.request.executor, run.request.origin);
  const directParentId =
    typeof run.request.parentRunId === 'string' && run.request.parentRunId.trim().length > 0
      ? run.request.parentRunId.trim()
      : undefined;

  if (!directParentId) {
    return executorPermissionPolicy ? { executorPermissionPolicy } : {};
  }

  const seen = new Set<string>([run.id]);
  const ancestorRunIds: string[] = [];
  const ancestorRuns: Run[] = [];
  let cursorId: string | undefined = directParentId;
  let depth = 0;

  while (cursorId && depth < MAX_LINEAGE_DEPTH && !seen.has(cursorId)) {
    seen.add(cursorId);
    ancestorRunIds.push(cursorId);
    const parentRun = getRun(cursorId);
    if (!parentRun) break;
    ancestorRuns.push(parentRun);
    cursorId =
      typeof parentRun.request.parentRunId === 'string' && parentRun.request.parentRunId.trim().length > 0
        ? parentRun.request.parentRunId.trim()
        : undefined;
    depth += 1;
  }

  const rootRun = ancestorRuns[ancestorRuns.length - 1];
  const rootRunId = rootRun?.id ?? ancestorRunIds[ancestorRunIds.length - 1];
  const orderedRuns = [...ancestorRuns].reverse();
  orderedRuns.push(run);

  const delegationChain: AttentionDelegationHop[] = [];
  for (const hopRun of orderedRuns) {
    const exec = hopRun.request.executor;
    if (exec.kind !== 'bot' && exec.kind !== 'flow') continue;
    const subagentRole =
      hopRun.request.origin?.ephemeralSubagent === true &&
      typeof hopRun.request.origin?.subagentRole === 'string' &&
      hopRun.request.origin.subagentRole.trim().length > 0
        ? hopRun.request.origin.subagentRole.trim()
        : undefined;
    delegationChain.push({
      kind: exec.kind,
      id: exec.id,
      name: subagentRole ?? resolveExecutorName(store, exec),
      runId: hopRun.id,
      ...(subagentRole ? { subagentRole } : {}),
    });
  }

  const rootExec = rootRun?.request.executor;
  const rootSessionId =
    typeof rootRun?.request.target.sessionId === 'string' && rootRun.request.target.sessionId.trim().length > 0
      ? rootRun.request.target.sessionId.trim()
      : undefined;
  const rootGroupChatId =
    typeof rootRun?.request.target.groupChatId === 'string' && rootRun.request.target.groupChatId.trim().length > 0
      ? rootRun.request.target.groupChatId.trim()
      : undefined;
  const rootGroupSessionId =
    typeof rootRun?.request.target.groupSessionId === 'string' &&
    rootRun.request.target.groupSessionId.trim().length > 0
      ? rootRun.request.target.groupSessionId.trim()
      : undefined;

  return {
    parentRunId: directParentId,
    ...(rootRunId ? { rootRunId } : {}),
    ...(ancestorRunIds.length > 0 ? { ancestorRunIds } : {}),
    ...(rootExec && (rootExec.kind === 'bot' || rootExec.kind === 'flow') ? { rootExecutor: rootExec } : {}),
    ...(rootExec?.kind === 'bot' ? { rootBotId: rootExec.id } : {}),
    ...(rootExec?.kind === 'flow' ? { rootFlowId: rootExec.id } : {}),
    ...(rootSessionId ? { rootSessionId } : {}),
    ...(rootGroupChatId ? { rootGroupChatId } : {}),
    ...(rootGroupSessionId ? { rootGroupSessionId } : {}),
    ...(delegationChain.length > 1 ? { delegationChain } : {}),
    ...(executorPermissionPolicy ? { executorPermissionPolicy } : {}),
  };
}
