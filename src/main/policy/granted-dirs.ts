import { realpathSync, statSync } from 'node:fs';
import type { Item, Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { isWithinWorkspace } from './sensitive-paths';

/**
 * Projects active non-rule directory grants for an executor into read-only and
 * writable directory lists after verifying realpath and `dev:ino` `resourceIdentity`.
 * Any read-only directory already covered by a writable grant or `workspacePath` is excluded.
 */
export function collectVerifiedGrantedDirs(
  store: Store,
  executor: { kind: string; id: string },
  nowMs = Date.now(),
  workspacePath?: string,
): { readOnlyDirs: string[]; writableDirs: string[] } {
  const rawReadOnlyDirs = new Set<string>();
  const writableDirsSet = new Set<string>();
  for (const grant of store.list<
    Item & {
      executor?: { kind?: string; id?: string };
      toolName?: string;
      resourcePath?: string;
      resourceIdentity?: string;
      access?: string;
      ruleId?: string;
      purpose?: string;
      revoked?: boolean;
      expiresAt?: number;
    }
  >(STORE_TABLES.grants)) {
    if (grant.revoked === true) continue;
    if (typeof grant.expiresAt === 'number' && grant.expiresAt <= nowMs) continue;
    if (grant.ruleId || grant.purpose) continue;
    if (grant.executor?.kind !== executor.kind || grant.executor?.id !== executor.id) continue;
    const dir = typeof grant.resourcePath === 'string' ? grant.resourcePath.trim() : '';
    if (!dir) continue;
    let realDir: string;
    try {
      realDir = realpathSync(dir);
      const st = statSync(realDir, { bigint: true });
      if (!st.isDirectory()) continue;
      if (typeof grant.resourceIdentity === 'string' && grant.resourceIdentity.trim()) {
        if (`${String(st.dev)}:${String(st.ino)}` !== grant.resourceIdentity.trim()) continue;
      }
    } catch {
      continue;
    }
    if (grant.toolName === 'write_file' && grant.access === 'write') {
      writableDirsSet.add(realDir);
    } else if (grant.toolName === 'read_file' || grant.access === 'read') {
      rawReadOnlyDirs.add(realDir);
    }
  }
  const writableDirs = [...writableDirsSet];
  const readOnlyDirs = [...rawReadOnlyDirs].filter(
    (ro) =>
      (!workspacePath || !isWithinWorkspace(ro, workspacePath)) && !writableDirs.some((w) => isWithinWorkspace(ro, w)),
  );
  return { readOnlyDirs, writableDirs };
}
