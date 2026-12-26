import { existsSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import type { Item, ObjectRef, Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { normalizePathForCompare, resolveRealOrParent } from './sensitive-paths';

/**
 * Returns true when a workspace-relative path targets project skill config folders
 * (`.agents/skills/...` or `.claude/skills/...`) so non-trusted runs require approval before writing.
 */
export function isWorkspaceSkillConfigPath(rawRelativePath: string): boolean {
  const normalized = rawRelativePath.replace(/\\/g, '/').replace(/^\/+/u, '').toLowerCase();
  return (
    normalized === '.agents/skills' ||
    normalized.startsWith('.agents/skills/') ||
    normalized === '.claude/skills' ||
    normalized.startsWith('.claude/skills/')
  );
}

/**
 * Collects canonical realpaths of enabled, non-opted-out managed Skill directories
 * residing strictly beneath `<dataRoot>/skills/<slug>` for an authorized Owner executor.
 * Never returns `dataRoot` itself or `<dataRoot>/skills` directly so sibling databases,
 * Vault secrets, and other BOT workspaces remain strictly isolated.
 */
export function collectActiveManagedSkillDirs(store: Store, executor: ObjectRef, dataRoot?: string): string[] {
  if (!dataRoot?.trim()) return [];
  const skillsBaseRaw = join(dataRoot.trim(), 'skills');
  if (!existsSync(skillsBaseRaw)) return [];
  const realSkillsBase = resolveRealOrParent(skillsBaseRaw);
  const compareSkillsBase = normalizePathForCompare(realSkillsBase);

  const optedOutIds = new Set(
    store
      .list<Item & { executor?: ObjectRef; skillId?: string }>(STORE_TABLES.skill_optouts)
      .filter((row) => row.executor?.kind === executor.kind && row.executor?.id === executor.id && row.skillId)
      .map((row) => row.skillId!),
  );

  const seen = new Set<string>();
  const dirs: string[] = [];
  for (const row of store.list<Item & { enabled?: boolean; status?: string; root?: string }>(STORE_TABLES.skills)) {
    if (!row.enabled || row.status === 'removed' || optedOutIds.has(row.id)) continue;
    const rawRoot = typeof row.root === 'string' ? row.root.trim() : '';
    if (!rawRoot || !existsSync(rawRoot)) continue;
    const realRoot = resolveRealOrParent(rawRoot);
    const compareRoot = normalizePathForCompare(realRoot);
    const rel = relative(compareSkillsBase, compareRoot);
    // Require strict child directory beneath `<dataRoot>/skills/` (never the base dir or an escape).
    if (!rel || rel === '.' || rel.startsWith('..') || isAbsolute(rel)) continue;
    if (seen.has(compareRoot)) continue;
    seen.add(compareRoot);
    dirs.push(realRoot);
  }
  return dirs;
}
