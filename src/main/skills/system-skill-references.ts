import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';

/**
 * Resolves the packaged or workspace `resources/system-skills` source directory.
 */
export function resolveSystemSkillsSourceDir(explicitDir?: string): string | undefined {
  if (explicitDir && existsSync(explicitDir)) return realpathSync(explicitDir);

  const candidates: string[] = [];
  const resPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (typeof resPath === 'string' && resPath.trim()) {
    candidates.push(join(resPath, 'system-skills'));
  }
  if (typeof __dirname === 'string' && __dirname) {
    candidates.push(resolve(__dirname, '../../../resources/system-skills'));
    candidates.push(resolve(__dirname, '../../resources/system-skills'));
  }
  candidates.push(resolve(process.cwd(), 'resources/system-skills'));

  for (const candidate of candidates) {
    try {
      if (existsSync(candidate) && statSync(candidate).isDirectory()) {
        return realpathSync(candidate);
      }
    } catch {
      // Try next candidate.
    }
  }
  return undefined;
}

/**
 * Reads a bounded reference document inside a built-in System Skill folder.
 */
export function readSystemSkillReference(slug: string, relPath: string, sourceDir?: string): string | undefined {
  const resolvedSource = resolveSystemSkillsSourceDir(sourceDir);
  if (!resolvedSource) return undefined;
  const cleanRel = relPath.replace(/^\/+/, '');
  if (cleanRel.includes('..')) return undefined;
  const baseDir = resolve(resolvedSource, slug);
  const full = resolve(baseDir, cleanRel);
  if (!full.startsWith(baseDir + sep)) return undefined;
  if (!existsSync(full)) return undefined;
  try {
    return readFileSync(full, 'utf8');
  } catch {
    return undefined;
  }
}
