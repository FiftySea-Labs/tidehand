export interface AttentionDelegationHop {
  kind: 'bot' | 'flow';
  id: string;
  name: string;
  runId: string;
  subagentRole?: string;
}

export interface AttentionLineageScope {
  botId?: string;
  sessionId?: string;
  flowId?: string;
  groupChatId?: string;
  groupSessionId?: string;
}

export interface AttentionExecutorInfo {
  kind: 'bot' | 'flow';
  id: string;
  permissionPolicy?: 'ask' | 'workspace_auto' | 'trusted';
}

export interface AttentionLineageLike {
  runId: string;
  details?: Record<string, unknown>;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function asPolicy(value: unknown): 'ask' | 'workspace_auto' | 'trusted' | undefined {
  return value === 'ask' || value === 'workspace_auto' || value === 'trusted' ? value : undefined;
}

function toRunIdSet(scopedRunIds: ReadonlySet<string> | readonly string[]): ReadonlySet<string> {
  return scopedRunIds instanceof Set ? scopedRunIds : new Set(scopedRunIds);
}

/**
 * Extracts validated delegation hops recorded on an attention item's details.
 */
export function getAttentionDelegationChain(item: AttentionLineageLike): AttentionDelegationHop[] {
  const raw = item.details?.delegationChain;
  if (!Array.isArray(raw)) return [];
  const out: AttentionDelegationHop[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const kind = obj.kind === 'bot' || obj.kind === 'flow' ? obj.kind : undefined;
    const id = asNonEmptyString(obj.id);
    const name = asNonEmptyString(obj.name);
    const runId = asNonEmptyString(obj.runId);
    const subagentRole = asNonEmptyString(obj.subagentRole);
    if (kind && id && name && runId) {
      out.push({ kind, id, name, runId, ...(subagentRole ? { subagentRole } : {}) });
    }
  }
  return out;
}

/**
 * Resolves the actual owning executor (BOT or Flow) that raised an attention item.
 */
export function resolveAttentionExecutor(item: AttentionLineageLike): AttentionExecutorInfo | undefined {
  const details = item.details;
  if (!details) return undefined;
  const permissionPolicy = asPolicy(details.executorPermissionPolicy);
  const rawExec = details.executor;
  if (rawExec && typeof rawExec === 'object') {
    const obj = rawExec as Record<string, unknown>;
    const kind = obj.kind === 'bot' || obj.kind === 'flow' ? obj.kind : undefined;
    const id = asNonEmptyString(obj.id);
    if (kind && id) {
      return { kind, id, ...(permissionPolicy ? { permissionPolicy } : {}) };
    }
  }
  const flowId = asNonEmptyString(details.flowId);
  if (flowId) {
    return { kind: 'flow', id: flowId, ...(permissionPolicy ? { permissionPolicy } : {}) };
  }
  const botId = asNonEmptyString(details.botId);
  if (botId) {
    return { kind: 'bot', id: botId, ...(permissionPolicy ? { permissionPolicy } : {}) };
  }
  return undefined;
}

/**
 * Returns true when an attention item belongs either directly to one of `scopedRunIds`
 * or to a descendant child/grandchild run spawned beneath `scopedRunIds` (or beneath
 * `fallbackScope` when full run history is not yet hydrated on a remote/mobile client).
 */
export function attentionMatchesScopedRuns(
  item: AttentionLineageLike,
  scopedRunIds: ReadonlySet<string> | readonly string[],
  fallbackScope?: AttentionLineageScope,
): boolean {
  const runIds = toRunIdSet(scopedRunIds);
  if (runIds.has(item.runId)) return true;

  const details = item.details;
  if (!details) return false;

  const ancestors = details.ancestorRunIds;
  if (Array.isArray(ancestors)) {
    for (const id of ancestors) {
      if (typeof id === 'string' && runIds.has(id)) return true;
    }
  }
  const rootRunId = asNonEmptyString(details.rootRunId);
  if (rootRunId && runIds.has(rootRunId)) return true;

  if (!fallbackScope) return false;

  if (fallbackScope.groupChatId) {
    const rootGroupChatId = asNonEmptyString(details.rootGroupChatId);
    if (rootGroupChatId && rootGroupChatId === fallbackScope.groupChatId) {
      if (!fallbackScope.groupSessionId) return true;
      const rootGroupSessionId = asNonEmptyString(details.rootGroupSessionId);
      return rootGroupSessionId === fallbackScope.groupSessionId;
    }
  }

  if (fallbackScope.botId) {
    const rootBotId = asNonEmptyString(details.rootBotId);
    if (rootBotId && rootBotId === fallbackScope.botId) {
      if (!fallbackScope.sessionId) return true;
      const rootSessionId = asNonEmptyString(details.rootSessionId);
      return rootSessionId === fallbackScope.sessionId;
    }
  }

  if (fallbackScope.flowId) {
    const rootFlowId = asNonEmptyString(details.rootFlowId);
    if (rootFlowId && rootFlowId === fallbackScope.flowId) return true;
  }

  return false;
}

/**
 * Returns true when the attention item was bubbled up from a descendant run
 * rather than raised directly by one of `scopedRunIds`.
 */
export function isDelegatedAttention(
  item: AttentionLineageLike,
  scopedRunIds: ReadonlySet<string> | readonly string[],
): boolean {
  const runIds = toRunIdSet(scopedRunIds);
  if (runIds.has(item.runId)) return false;
  const details = item.details;
  if (!details) return false;
  if (Array.isArray(details.ancestorRunIds) && details.ancestorRunIds.length > 0) return true;
  return Boolean(asNonEmptyString(details.parentRunId) || asNonEmptyString(details.rootRunId));
}

/**
 * Formats a compact breadcrumb trail (e.g. `Flow A → BOT B`) describing which
 * delegated child/grandchild executor triggered a bubbled attention item.
 */
export function formatDelegationChainLabel(
  item: AttentionLineageLike,
  options?: { omitRoot?: boolean; omitThroughRunIds?: ReadonlySet<string> | readonly string[] },
): string | undefined {
  const chain = getAttentionDelegationChain(item);
  if (chain.length <= 1) return undefined;

  let startIndex = 0;
  if (options?.omitThroughRunIds) {
    const omitSet = toRunIdSet(options.omitThroughRunIds);
    for (let i = 0; i < chain.length - 1; i++) {
      if (omitSet.has(chain[i]!.runId)) {
        startIndex = i + 1;
      }
    }
  } else if (options?.omitRoot) {
    startIndex = 1;
  }

  const visible = chain.slice(startIndex);
  if (visible.length === 0) return undefined;
  return visible.map((hop) => hop.name).join(' → ');
}
