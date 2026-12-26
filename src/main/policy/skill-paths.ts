import { existsSync } from 'node:fs';
import { isAbsolute, relative } from 'node:path';
import type { Item, ObjectRef, Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { normalizePathForCompare, resolveRealOrParent } from './sensitive-paths';
import { listManagedSkillsBaseDirs } from './storage-layout';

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
 * residing strictly beneath the managed skills root (`<userAssetsRoot>/skills/<slug>`,
 * plus legacy `<dataRoot>/skills/<slug>` if still present) for an authorized Owner executor.
 * Never returns the skills base dir or `dataRoot` itself so host databases, Vault secrets,
 * and other BOT workspaces remain strictly isolated.
 */
export function collectActiveManagedSkillDirs(store: Store, executor: ObjectRef, dataRoot?: string): string[] {
  if (!dataRoot?.trim()) return [];
  const compareBases = listManagedSkillsBaseDirs(dataRoot.trim())
    .filter((baseDir) => existsSync(baseDir))
    .map((baseDir) => normalizePathForCompare(resolveRealOrParent(baseDir)));
  if (compareBases.length === 0) return [];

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
    const isStrictChild = compareBases.some((compareBase) => {
      const rel = relative(compareBase, compareRoot);
      return Boolean(rel && rel !== '.' && !rel.startsWith('..') && !isAbsolute(rel));
    });
    if (!isStrictChild) continue;
    if (seen.has(compareRoot)) continue;
    seen.add(compareRoot);
    dirs.push(realRoot);
  }
  return dirs;
}
