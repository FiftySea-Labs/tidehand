import {
  HostError,
  type ApprovalRuleRecord,
  type Data,
  type Handlers,
  type ObjectRef,
  type Store,
} from '../../shared/host';
import { digest, id, optionalText, text } from './common';
import { checkExecutor, executorRef } from './skills';

export const APPROVAL_RULES_TABLE = 'approval_rules';
const MAX_RULES_PER_EXECUTOR = 200;

/**
 * Persistent fine-grained desktop approval rules (DEC-04 Option A).
 * Only low/medium-risk, non-destructive scopes may be stored here; L3 destructive
 * actions, non-owner runs, and group chats never read or write these rules.
 */
export function createApprovalRules(store: Store) {
  function listForExecutor(executor?: ObjectRef): ApprovalRuleRecord[] {
    const rows = store.list<ApprovalRuleRecord>(APPROVAL_RULES_TABLE);
    const filtered = executor
      ? rows.filter((row) => row.executor.kind === executor.kind && row.executor.id === executor.id)
      : rows;
    return filtered.sort((a, b) => b.createdAt - a.createdAt);
  }

  function matches(executor: ObjectRef, scopeKey: string): boolean {
    if (!scopeKey) return false;
    return store
      .list<ApprovalRuleRecord>(APPROVAL_RULES_TABLE)
      .some(
        (row) => row.executor.kind === executor.kind && row.executor.id === executor.id && row.scopeKey === scopeKey,
      );
  }

  function save(params: {
    executor: ObjectRef;
    scopeKey: string;
    scopeLabel: string;
    toolName: string;
  }): ApprovalRuleRecord {
    return store.transaction(() => {
      checkExecutor(store, params.executor);
      const scopeKey = text(params.scopeKey, 'scopeKey', 240);
      const scopeLabel = text(params.scopeLabel, 'scopeLabel', 240);
      const toolName = text(params.toolName, 'toolName', 200);
      const existing = store
        .list<ApprovalRuleRecord>(APPROVAL_RULES_TABLE)
        .find(
          (row) =>
            row.executor.kind === params.executor.kind &&
            row.executor.id === params.executor.id &&
            row.scopeKey === scopeKey,
        );
      if (existing) {
        return store.put<ApprovalRuleRecord>(APPROVAL_RULES_TABLE, {
          ...existing,
          scopeLabel,
          toolName,
          version: existing.version + 1,
        });
      }
      const current = listForExecutor(params.executor);
      if (current.length >= MAX_RULES_PER_EXECUTOR) {
        const oldest = current.at(-1);
        if (oldest) store.remove(APPROVAL_RULES_TABLE, oldest.id);
      }
      return store.put<ApprovalRuleRecord>(APPROVAL_RULES_TABLE, {
        id: id(),
        version: 1,
        executor: params.executor,
        scopeKey,
        scopeLabel,
        toolName,
        createdAt: Date.now(),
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

  function stamp(executor: ObjectRef): string {
    return digest(
      listForExecutor(executor)
        .map((row) => [row.id, row.version, row.scopeKey])
        .sort(),
    );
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

  return { handlers, listForExecutor, matches, save, remove, stamp };
}

export type ApprovalRules = ReturnType<typeof createApprovalRules>;
