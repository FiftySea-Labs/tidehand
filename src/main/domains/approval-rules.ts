import { randomUUID } from 'node:crypto';
import {
  HostError,
  type ApprovalRuleRecord,
  type Data,
  type ExecutorPermissionPolicy,
  type Handlers,
  type Item,
  type ObjectRef,
  type Store,
} from '../../shared/host';
import {
  bumpExecutorAllTightenEpoch,
  bumpExecutorShellTightenEpoch,
  getExecutorSecurityEpochs,
  hasFlowTightenedSinceVersion,
} from '../policy/approval-epochs';
import { isShellAllowed } from '../policy/shell-policy';
import { permissionPolicyRank } from '../policy/trusted-policy';
import { id, optionalText, text } from './common';
import { checkExecutor, executorRef } from './skills';

export const APPROVAL_RULES_TABLE = 'approval_rules';
export const DEFAULT_APPROVAL_RULE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_RULES_PER_EXECUTOR = 200;

const FORBIDDEN_RULE_SCOPE_KEYS = new Set(['cua:desktop']);
const FORBIDDEN_RULE_SCOPE_PREFIXES = ['workspace_skill:'] as const;
const SHELL_SCOPE_PREFIXES = ['run_shell:', 'native:shell:'] as const;

function isForbiddenRuleScopeKey(scopeKey: string): boolean {
  const normalized = scopeKey.trim().toLowerCase();
  return (
    FORBIDDEN_RULE_SCOPE_KEYS.has(normalized) ||
    FORBIDDEN_RULE_SCOPE_PREFIXES.some((prefix) => normalized.startsWith(prefix))
  );
}

type StoredApprovalRuleRecord = ApprovalRuleRecord & {
  allEpoch?: number;
  shellEpoch?: number;
  epochSessionId?: string;
};

// Random per-Store boot session tag so a post-restart tightening (`allEpoch: 0 -> 1`)
// can never collide with a pre-restart rule stamped with `allEpoch: 1`.
const storeEpochSessionIds = new WeakMap<Store, string>();

function getStoreEpochSessionId(store: Store): string {
  let sessionId = storeEpochSessionIds.get(store);
  if (!sessionId) {
    sessionId = randomUUID();
    storeEpochSessionIds.set(store, sessionId);
  }
  return sessionId;
}

type ExecutorPolicyEntity = Item & {
  version?: number;
  workspacePath?: string;
  permissionPolicy?: ExecutorPermissionPolicy;
  allowShell?: boolean;
};

function effectiveExpiresAt(row: ApprovalRuleRecord): number {
  return typeof row.expiresAt === 'number' && Number.isFinite(row.expiresAt)
    ? row.expiresAt
    : row.createdAt + DEFAULT_APPROVAL_RULE_TTL_MS;
}

function readExecutorEntity(store: Store, executor: ObjectRef): ExecutorPolicyEntity | undefined {
  const table = executor.kind === 'bot' ? 'bots' : executor.kind === 'flow' ? 'flows' : undefined;
  return table ? store.get<ExecutorPolicyEntity>(table, executor.id) : undefined;
}

function normalizedPolicy(kind: 'bot' | 'flow', policy: string | undefined): ExecutorPermissionPolicy {
  if (policy === 'ask' || policy === 'workspace_auto' || policy === 'trusted') return policy;
  return kind === 'bot' ? 'workspace_auto' : 'ask';
}

function isShellScopeKey(scopeKey: string): boolean {
  return SHELL_SCOPE_PREFIXES.some((prefix) => scopeKey.startsWith(prefix));
}

/**
 * Revokes persisted approval rules for an executor, optionally narrowed to scope prefixes
 * (for example, shell scopes when `allowShell` is turned off).
 */
export function revokeApprovalRulesForExecutor(
  store: Store,
  executor: ObjectRef,
  filter?: { scopePrefixes?: readonly string[] },
): number {
  const prefixes = filter?.scopePrefixes;
  let removed = 0;
  for (const row of store.list<ApprovalRuleRecord>(APPROVAL_RULES_TABLE)) {
    if (row.executor.kind !== executor.kind || row.executor.id !== executor.id) continue;
    if (prefixes?.length && !prefixes.some((prefix) => row.scopeKey.startsWith(prefix))) continue;
    store.remove(APPROVAL_RULES_TABLE, row.id);
    removed += 1;
  }
  return removed;
}

/**
 * Automatically revokes persisted approval rules when an executor's permission policy
 * is downgraded, its workspace directory changes, or shell execution is turned off.
 */
export function revokeExecutorRulesOnTightening(
  store: Store,
  executor: ObjectRef,
  previous: { permissionPolicy?: string; workspacePath?: string; allowShell?: boolean } | undefined,
  next: { permissionPolicy?: string; workspacePath?: string; allowShell?: boolean },
): number {
  if (!previous) return 0;
  const kind = executor.kind === 'flow' ? 'flow' : 'bot';
  const policyDowngraded =
    permissionPolicyRank(next.permissionPolicy, kind) < permissionPolicyRank(previous.permissionPolicy, kind);
  const workspaceChanged = (previous.workspacePath ?? '') !== (next.workspacePath ?? '');
  if (policyDowngraded || workspaceChanged) {
    bumpExecutorAllTightenEpoch(store, executor);
    return revokeApprovalRulesForExecutor(store, executor);
  }
  if (isShellAllowed(kind, previous) && !isShellAllowed(kind, next)) {
    bumpExecutorShellTightenEpoch(store, executor);
    return revokeApprovalRulesForExecutor(store, executor, { scopePrefixes: SHELL_SCOPE_PREFIXES });
  }
  return 0;
}

/**
 * Persistent fine-grained desktop approval rules (DEC-04 Option A).
 * Only low/medium-risk, non-destructive scopes may be stored here; L3 destructive
 * actions, non-owner runs, unattended runs, and group chats never read or write these rules.
 * Rules expire after 30 days by default and are bound to executor workspace and policy snapshots.
 */
export function createApprovalRules(store: Store) {
  function listForExecutor(
    executor?: ObjectRef,
    options?: { includeExpired?: boolean; now?: number },
  ): ApprovalRuleRecord[] {
    const now = options?.now ?? Date.now();
    const rows = store.list<ApprovalRuleRecord>(APPROVAL_RULES_TABLE);
    const filtered = rows.filter((row) => {
      if (executor && (row.executor.kind !== executor.kind || row.executor.id !== executor.id)) return false;
      if (!options?.includeExpired && effectiveExpiresAt(row) <= now) return false;
      return true;
    });
    return filtered.sort((a, b) => b.createdAt - a.createdAt);
  }

  function matches(
    executor: ObjectRef,
    scopeKey: string,
    context?: { workspacePath?: string; now?: number; allEpoch?: number; shellEpoch?: number },
  ): boolean {
    if (!scopeKey) return false;
    if (isForbiddenRuleScopeKey(scopeKey)) return false;
    const now = context?.now ?? Date.now();
    const row = store
      .list<StoredApprovalRuleRecord>(APPROVAL_RULES_TABLE)
      .find(
        (item) =>
          item.executor.kind === executor.kind && item.executor.id === executor.id && item.scopeKey === scopeKey,
      );
    if (!row) return false;
    if (effectiveExpiresAt(row) <= now) {
      try {
        store.remove(APPROVAL_RULES_TABLE, row.id);
      } catch {
        // Ignore cleanup races during read-only evaluation.
      }
      return false;
    }
    const entity = readExecutorEntity(store, executor);
    const currentWorkspace = context?.workspacePath ?? entity?.workspacePath ?? '';
    const removeStaleRule = () => {
      try {
        store.remove(APPROVAL_RULES_TABLE, row.id);
      } catch {
        // Ignore cleanup races during evaluation.
      }
    };
    const storeEpochs = getExecutorSecurityEpochs(store, executor);
    const currentEpochSessionId = getStoreEpochSessionId(store);
    const currentAllEpoch =
      typeof context?.allEpoch === 'number' && Number.isFinite(context.allEpoch)
        ? Math.max(storeEpochs.allEpoch, context.allEpoch)
        : storeEpochs.allEpoch;
    const currentShellEpoch =
      typeof context?.shellEpoch === 'number' && Number.isFinite(context.shellEpoch)
        ? Math.max(storeEpochs.shellEpoch, context.shellEpoch)
        : storeEpochs.shellEpoch;
    const sessionMismatch = row.epochSessionId !== currentEpochSessionId;
    if (currentAllEpoch > 0 && (sessionMismatch || row.allEpoch !== currentAllEpoch)) {
      removeStaleRule();
      return false;
    }
    if (
      isShellScopeKey(scopeKey) &&
      currentShellEpoch > 0 &&
      (sessionMismatch || row.shellEpoch !== currentShellEpoch)
    ) {
      removeStaleRule();
      return false;
    }
    if (row.workspacePath !== undefined && row.workspacePath !== currentWorkspace) {
      removeStaleRule();
      return false;
    }
    if (entity && (executor.kind === 'bot' || executor.kind === 'flow')) {
      const baselineRank = row.policySnapshot
        ? permissionPolicyRank(row.policySnapshot, executor.kind)
        : permissionPolicyRank(entity.permissionPolicy, executor.kind);
      if (row.policySnapshot && permissionPolicyRank(entity.permissionPolicy, executor.kind) < baselineRank) {
        removeStaleRule();
        return false;
      }
      if (isShellScopeKey(scopeKey) && !isShellAllowed(executor.kind, entity)) {
        removeStaleRule();
        return false;
      }
      if (
        executor.kind === 'flow' &&
        hasFlowTightenedSinceVersion(store, executor.id, row.executorVersion, {
          workspacePath: row.workspacePath,
          policyRank: baselineRank,
          isShellScope: isShellScopeKey(scopeKey),
        })
      ) {
        removeStaleRule();
        return false;
      }
    }
    try {
      store.put<ApprovalRuleRecord>(APPROVAL_RULES_TABLE, {
        ...row,
        lastUsedAt: now,
      });
    } catch {
      // Observability stamp is best-effort and never extends `expiresAt`.
    }
    return true;
  }

  function save(params: {
    executor: ObjectRef;
    scopeKey: string;
    scopeLabel: string;
    toolName: string;
    workspacePath?: string;
    policySnapshot?: ExecutorPermissionPolicy;
    expiresAt?: number;
  }): ApprovalRuleRecord {
    return store.transaction(() => {
      checkExecutor(store, params.executor);
      const scopeKey = text(params.scopeKey, 'scopeKey', 240);
      if (isForbiddenRuleScopeKey(scopeKey)) {
        throw new HostError('INVALID_FIELD', { field: 'scopeKey' });
      }
      const scopeLabel = text(params.scopeLabel, 'scopeLabel', 240);
      const toolName = text(params.toolName, 'toolName', 200);
      const now = Date.now();
      const entity = readExecutorEntity(store, params.executor);
      const workspacePath = params.workspacePath ?? entity?.workspacePath ?? '';
      const policySnapshot =
        params.policySnapshot ??
        (params.executor.kind === 'bot' || params.executor.kind === 'flow'
          ? normalizedPolicy(params.executor.kind, entity?.permissionPolicy)
          : undefined);
      const expiresAt = params.expiresAt ?? now + DEFAULT_APPROVAL_RULE_TTL_MS;
      const existing = store
        .list<ApprovalRuleRecord>(APPROVAL_RULES_TABLE)
        .find(
          (row) =>
            row.executor.kind === params.executor.kind &&
            row.executor.id === params.executor.id &&
            row.scopeKey === scopeKey,
        );
      const executorVersion = typeof entity?.version === 'number' ? entity.version : undefined;
      const { allEpoch, shellEpoch } = getExecutorSecurityEpochs(store, params.executor);
      const epochSessionId = getStoreEpochSessionId(store);
      if (existing) {
        return store.put<StoredApprovalRuleRecord>(APPROVAL_RULES_TABLE, {
          ...existing,
          scopeLabel,
          toolName,
          expiresAt,
          workspacePath,
          allEpoch,
          shellEpoch,
          epochSessionId,
          ...(policySnapshot ? { policySnapshot } : {}),
          ...(executorVersion !== undefined ? { executorVersion } : {}),
          version: existing.version + 1,
        });
      }
      const current = listForExecutor(params.executor, { includeExpired: true });
      if (current.length >= MAX_RULES_PER_EXECUTOR) {
        const oldest = current.at(-1);
        if (oldest) store.remove(APPROVAL_RULES_TABLE, oldest.id);
      }
      return store.put<StoredApprovalRuleRecord>(APPROVAL_RULES_TABLE, {
        id: id(),
        version: 1,
        executor: params.executor,
        scopeKey,
        scopeLabel,
        toolName,
        createdAt: now,
        expiresAt,
        workspacePath,
        allEpoch,
        shellEpoch,
        epochSessionId,
        ...(policySnapshot ? { policySnapshot } : {}),
        ...(executorVersion !== undefined ? { executorVersion } : {}),
      });
    });
  }

  function remove(ruleId: string): { id: string; deleted: true } {
    const key = text(ruleId, 'ruleId', 200);
    const existing = store.get<ApprovalRuleRecord>(APPROVAL_RULES_TABLE, key);
    if (!existing) throw new HostError('APPROVAL_RULE_NOT_FOUND');
    store.remove(APPROVAL_RULES_TABLE, existing.id);
    return { id: existing.id, deleted: true };
  }

  function revokeForExecutor(executor: ObjectRef, filter?: { scopePrefixes?: readonly string[] }): number {
    return revokeApprovalRulesForExecutor(store, executor, filter);
  }

  const handlers: Handlers = {
    'approvalRules.list': (input: Data) => {
      const executor = input.executor ? executorRef(input.executor) : undefined;
      return listForExecutor(executor);
    },
    'approvalRules.delete': (input: Data) => {
      const ruleId = optionalText(input.id ?? input.ruleId, 'ruleId', 200);
      if (!ruleId) throw new HostError('INVALID_FIELD', { field: 'ruleId' });
      return remove(ruleId);
    },
  };

  return { handlers, listForExecutor, matches, save, remove, revokeForExecutor };
}

export type ApprovalRules = ReturnType<typeof createApprovalRules>;
