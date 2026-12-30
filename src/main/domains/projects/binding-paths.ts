import { MAX_PROJECT_EXTRA_READ_PATHS } from '../../../shared/projects';
import { collapseGitWorktreeRoot } from '../../policy/project-scope';
import { assertSafeDirectoryRootSync } from '../workspace/path-policy';

export function projectBindingPaths(dataRoot?: string) {
  function validateProjectDir(rawPath: string, field: string): string {
    const safeReal = assertSafeDirectoryRootSync(rawPath, {
      dataRoot,
      rejectRootAndHomeDirs: true,
      field,
    });
    const collapsed = collapseGitWorktreeRoot(safeReal);
    if (collapsed !== safeReal) {
      return assertSafeDirectoryRootSync(collapsed, {
        dataRoot,
        rejectRootAndHomeDirs: true,
        field,
      });
    }
    return collapsed;
  }

  function sanitizeExtraReadPaths(raw: unknown, rootPath: string): string[] {
    if (!Array.isArray(raw)) return [];
    const seen = new Set<string>([rootPath]);
    const out: string[] = [];
    for (const item of raw) {
      if (typeof item !== 'string' || !item.trim()) continue;
      const safe = assertSafeDirectoryRootSync(item, {
        dataRoot,
        rejectRootAndHomeDirs: true,
        field: 'extraReadPaths',
      });
      if (seen.has(safe)) continue;
      seen.add(safe);
      out.push(safe);
      if (out.length >= MAX_PROJECT_EXTRA_READ_PATHS) break;
    }
    return out;
  }

  return { validateProjectDir, sanitizeExtraReadPaths };
}
