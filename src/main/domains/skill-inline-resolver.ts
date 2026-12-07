import type { Item, ObjectRef, Run, Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { isOwnerPolicy, resolveRunPrincipalId, type RemoteAclStore } from '../remote/acl';

type BindingRow = Item & { skillId: string; executor: ObjectRef; required?: boolean };
type OptOutRow = Item & { skillId: string; executor: ObjectRef };
type SkillRow = Item & { enabled?: boolean; status?: string };

/**
 * Pure read-only resolver for explicitly required, enabled, non-opted-out inline Skill IDs
 * so `@skill` mention expansion can run prior to `bots.prepare` / `groupChats.prepare`
 * without duplicating inline-pinned skills or skipping catalog-only skills.
 */
export function resolveInlineSkillIdsForRun(store: Store, run: Run, aclStore?: RemoteAclStore): ReadonlySet<string> {
  const executor = run.request.executor;
  const principalPolicy = aclStore?.resolvePolicy(resolveRunPrincipalId(run));
  const isNonOwnerChannelDm =
    run.request.origin?.kind === 'channel' &&
    run.request.origin?.chatType !== 'group' &&
    run.request.origin?.isOwner !== true;
  const nonOwner = Boolean((principalPolicy && !isOwnerPolicy(principalPolicy)) || isNonOwnerChannelDm);
  if (nonOwner) return new Set();

  const optOutIds = new Set(
    store
      .list<OptOutRow>(STORE_TABLES.skill_optouts)
      .filter((row) => row.executor.kind === executor.kind && row.executor.id === executor.id)
      .map((row) => row.skillId),
  );
  const ids = new Set<string>();
  for (const row of store.list<BindingRow>(STORE_TABLES.capability_refs)) {
    if (row.required !== true || row.executor.kind !== executor.kind || row.executor.id !== executor.id) continue;
    if (optOutIds.has(row.skillId)) continue;
    const skill = store.get<SkillRow>(STORE_TABLES.skills, row.skillId);
    if (skill && skill.enabled && skill.status !== 'removed') {
      ids.add(skill.id);
    }
  }
  return ids;
}
