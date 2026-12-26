import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join } from 'node:path';
import { HostError } from '../../../shared/host';
import { readBoundedFile, within } from '../../platform/safe-fs';
import { listManagedSkillsBaseDirs } from '../../policy/storage-layout';
import { parseSkillFrontmatter, sanitizeSkillMetadataText } from '../../skills/frontmatter';
import { MAX_SKILL_MANIFEST_BYTES as MAX_SKILL_BYTES } from '../../skills/limits';
import { text } from '../common';
import { findSkillManifestPath, isSkillManifestFilename, listSkillCompanionFiles } from '../skill-files';
import { inspectSkillPackage, isZipMagic, MAX_SKILL_ARCHIVE_BYTES, readSkillArchive } from '../skill-package';
import type { Binding, Skill, SkillOptOut } from './types';

export function selectedFile(value: unknown) {
  const requested = text(value, 'path', 4096);
  if (!isAbsolute(requested)) throw new HostError('INVALID_FIELD', { field: 'path' });
  try {
    const base = realpathSync(requested);
    const path = lstatSync(base).isDirectory() ? (findSkillManifestPath(base) ?? join(base, 'SKILL.md')) : base;
    if (!isSkillManifestFilename(basename(path))) throw new HostError('SKILL_MANIFEST_REQUIRED');
    const root = dirname(path);
    const content = readBoundedFile(path, root, MAX_SKILL_BYTES);
    if (!content.trim()) throw new HostError('SKILL_MANIFEST_REQUIRED');
    return { path, root, content };
  } catch (error) {
    if (error instanceof HostError) throw error;
    throw new HostError('RESOURCE_UNREADABLE');
  }
}

export function skillTitle(content: string, root: string) {
  return (
    parseSkillFrontmatter(content, { fallbackName: basename(root), maxNameChars: 120 }).name ??
    sanitizeSkillMetadataText(basename(root)).slice(0, 120)
  );
}

export function skillDescription(content: string) {
  return parseSkillFrontmatter(content, { maxDescriptionChars: 160 }).description;
}

export function resolveSkillOrigin(skill: Skill, dataRoot?: string): 'managed' | 'linked' | 'shared_home' {
  if (skill.origin === 'shared_home') return 'shared_home';
  if (skill.origin === 'managed') return 'managed';
  if (dataRoot) {
    try {
      const realSkillPath = realpathSync(skill.path);
      for (const base of listManagedSkillsBaseDirs(dataRoot)) {
        if (existsSync(base) && within(realpathSync(base), realSkillPath)) {
          return 'managed';
        }
      }
    } catch {
      // Fall through to linked.
    }
  }
  return 'linked';
}

export function formatSkillRow(skill: Skill, bindings: Binding[], optOuts: SkillOptOut[], dataRoot?: string) {
  const origin = resolveSkillOrigin(skill, dataRoot);
  const companionCount = skill.status === 'ready' ? listSkillCompanionFiles(skill.root).length : 0;
  return {
    ...skill,
    origin,
    fileCount: companionCount + 1,
    bindings: bindings.filter((binding) => binding.skillId === skill.id).map((binding) => binding.executor),
    optOuts: optOuts.filter((entry) => entry.skillId === skill.id).map((entry) => entry.executor),
  };
}

export function readZipPackageFromPath(rawPath: string) {
  const requested = text(rawPath, 'path', 4096);
  if (!isAbsolute(requested)) throw new HostError('INVALID_FIELD', { field: 'path' });
  let realZip: string;
  try {
    realZip = realpathSync(requested);
  } catch {
    throw new HostError('RESOURCE_UNREADABLE', { field: 'path' });
  }
  const info = statSync(realZip);
  if (!info.isFile()) throw new HostError('SKILL_ARCHIVE_INVALID', { reason: 'Expected a .zip file.' });
  if (info.size === 0) throw new HostError('SKILL_ARCHIVE_INVALID', { reason: 'Archive file is empty.' });
  if (info.size > MAX_SKILL_ARCHIVE_BYTES) {
    throw new HostError('RESOURCE_TOO_LARGE', {
      limitKind: 'skill_archive',
      maxBytes: MAX_SKILL_ARCHIVE_BYTES,
      actualBytes: info.size,
      reason: `Skill archive exceeds maximum allowed size (${Math.round(MAX_SKILL_ARCHIVE_BYTES / (1024 * 1024))} MB).`,
    });
  }
  const rawBytes = new Uint8Array(readFileSync(realZip));
  if (!isZipMagic(rawBytes)) {
    throw new HostError('SKILL_ARCHIVE_INVALID', { reason: 'File is not a valid ZIP archive.' });
  }
  const pkg = readSkillArchive(rawBytes);
  const fallbackName = basename(realZip, extname(realZip));
  const inspected = inspectSkillPackage(pkg.files, pkg.executable, fallbackName);
  return { pkg, inspected };
}
