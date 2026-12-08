/**
 * Safe ZIP archive & local directory skill package inspector/extractor.
 *
 * Enforces strict decompression bounds, path-traversal / sensitive-file / nested-archive
 * rejection, single top-level wrapper folder stripping, POSIX executable-bit preservation,
 * and `SKILL.md` UTF-8 + frontmatter validation.
 */

import { createHash } from 'node:crypto';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { extname, join, relative } from 'node:path';
import { HostError } from '../../shared/host';
import { BoundedZipError, extractBoundedZip, isZipMagic } from '../policy/bounded-zip';
import { DEFAULT_FS_READ_TIMEOUT_MS, DEFAULT_FS_SCAN_TIMEOUT_MS, withFsTimeout } from './fs-async-guard';
import { isSensitiveWorkspacePath } from '../policy/sensitive-paths';
import { parseSkillFrontmatter } from '../skills/frontmatter';
import {
  MAX_SKILL_ARCHIVE_BYTES,
  MAX_SKILL_MANIFEST_BYTES as MAX_SKILL_MD_PACKAGE_BYTES,
  MAX_SKILL_PACKAGE_FILES,
} from '../skills/limits';

export {
  isZipMagic,
  MAX_SKILL_ARCHIVE_BYTES,
  MAX_SKILL_MD_PACKAGE_BYTES,
  MAX_SKILL_PACKAGE_FILES,
  parseSkillFrontmatter,
};

const FINDER_METADATA_FILE = '.DS_Store';
const RUNTIME_CACHE_FOLDERS = new Set(['__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache']);
const IGNORED_WRAPPER_ROOTS = new Set(['__MACOSX']);
const SCRIPT_EXTENSIONS = new Set([
  '.sh',
  '.bash',
  '.zsh',
  '.py',
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.rb',
  '.pl',
  '.ps1',
  '.bat',
  '.cmd',
]);

export interface SkillPackageContent {
  files: Record<string, Uint8Array>;
  executable: Set<string>;
}

export interface InspectedSkillPackage {
  slug: string;
  name: string;
  description: string;
  skillMd: string;
  fileNames: string[];
  scriptFiles: string[];
  totalBytes: number;
}

export function isUnsafeSkillArchivePath(rawName: string): boolean {
  const name = rawName.replaceAll('\\', '/');
  const parts = name.split('/');
  const file = parts.at(-1)?.toLowerCase() ?? '';
  return (
    !name ||
    name.startsWith('/') ||
    name.includes('\0') ||
    parts.some((part) => !part || part === '.' || part === '..') ||
    parts.includes('.git') ||
    parts.includes('node_modules') ||
    parts.some((part) => RUNTIME_CACHE_FOLDERS.has(part)) ||
    file === '.ds_store' ||
    file.startsWith('.env') ||
    /private.*key/iu.test(file) ||
    /\.(?:zip|tar|tgz|gz|7z|rar)$/iu.test(file) ||
    isSensitiveWorkspacePath(name)
  );
}

function isSafeWrapperRoot(segment: string): boolean {
  if (!segment || segment === '.' || segment === '..' || segment.startsWith('.') || segment.includes('\0')) {
    return false;
  }
  if (segment === 'node_modules' || IGNORED_WRAPPER_ROOTS.has(segment) || RUNTIME_CACHE_FOLDERS.has(segment)) {
    return false;
  }
  return !isSensitiveWorkspacePath(segment);
}

function isIgnorableArchiveEntry(rawName: string): boolean {
  const normalized = rawName.replaceAll('\\', '/');
  if (!normalized || normalized.endsWith('/')) return true;
  const parts = normalized.split('/');
  if (IGNORED_WRAPPER_ROOTS.has(parts[0] ?? '')) return true;
  const base = parts.at(-1) ?? '';
  if (base === FINDER_METADATA_FILE || base.startsWith('._')) return true;
  return false;
}

/**
 * Safely unpacks and validates a ZIP skill package buffer using the shared bounded ZIP reader
 * with Central Directory bounds, symlink/path-traversal rejection, and bounded inflate.
 */
export function readSkillArchive(bytes: Uint8Array): SkillPackageContent {
  if (!bytes.byteLength) {
    throw new HostError('SKILL_ARCHIVE_INVALID', { reason: 'Archive file is empty.' });
  }
  if (bytes.byteLength > MAX_SKILL_ARCHIVE_BYTES) {
    throw new HostError('RESOURCE_TOO_LARGE', {
      maxBytes: MAX_SKILL_ARCHIVE_BYTES,
      reason: 'Skill archive exceeds maximum allowed size (10 MB).',
    });
  }
  if (!isZipMagic(bytes)) {
    throw new HostError('SKILL_ARCHIVE_INVALID', { reason: 'File is not a valid ZIP archive.' });
  }

  let extracted: ReturnType<typeof extractBoundedZip>;
  try {
    extracted = extractBoundedZip(bytes, {
      maxEntries: MAX_SKILL_PACKAGE_FILES,
      maxTotalCdEntries: MAX_SKILL_PACKAGE_FILES * 8,
      maxEntryBytes: MAX_SKILL_ARCHIVE_BYTES,
      maxTotalBytes: MAX_SKILL_ARCHIVE_BYTES,
      maxCompressionRatio: 100,
      selectEntry: (name) => !isIgnorableArchiveEntry(name),
      checkUnselectedLimits: false,
      rejectUnsafePaths: true,
      rejectSymlinks: true,
    });
  } catch (err) {
    if (err instanceof BoundedZipError) {
      if (err.reason === 'symlink_entry') {
        throw new HostError('SKILL_FILE_FORBIDDEN', {
          path: err.entryName?.replaceAll('\\', '/'),
          reason: 'Symbolic link entries are not permitted in skill archives.',
        });
      }
      if (err.reason === 'unsafe_path') {
        const normalized = err.entryName?.replaceAll('\\', '/') || err.entryName || '';
        throw new HostError('SKILL_FILE_FORBIDDEN', {
          path: normalized,
          reason: `Unsafe file path "${normalized}" inside skill archive.`,
        });
      }
      if (
        err.reason === 'too_many_entries' ||
        err.reason === 'entry_too_large' ||
        err.reason === 'expanded_size_exceeded' ||
        err.reason === 'compression_ratio_exceeded' ||
        err.reason === 'size_mismatch'
      ) {
        throw new HostError('RESOURCE_TOO_LARGE', {
          maxBytes: MAX_SKILL_ARCHIVE_BYTES,
          reason: `Skill archive exceeds limits (max ${MAX_SKILL_PACKAGE_FILES} files or ${MAX_SKILL_ARCHIVE_BYTES} bytes expanded): ${err.message}`,
          zipReason: err.reason,
        });
      }
      throw new HostError('SKILL_ARCHIVE_INVALID', { reason: err.message, zipReason: err.reason });
    }
    throw new HostError('SKILL_ARCHIVE_INVALID', { reason: 'Failed to decode ZIP archive.' });
  }

  const raw = extracted.files;
  const executableEntries = extracted.executable;
  const symlinkEntries = extracted.symlinks;
  const entries = Object.entries(raw).filter(([name]) => !isIgnorableArchiveEntry(name));
  if (!entries.length || entries.length > MAX_SKILL_PACKAGE_FILES) {
    throw new HostError('SKILL_ARCHIVE_INVALID', {
      reason: `Skill archive must contain between 1 and ${MAX_SKILL_PACKAGE_FILES} files.`,
    });
  }

  // Validate raw entry names before wrapper detection so `../` or `.git/` prefixes are never stripped.
  const normalizedNames = entries.map(([name]) => name.replaceAll('\\', '/'));
  for (const [rawName] of entries) {
    const normalized = rawName.replaceAll('\\', '/');
    if (symlinkEntries.has(rawName) || symlinkEntries.has(normalized)) {
      throw new HostError('SKILL_FILE_FORBIDDEN', {
        path: normalized,
        reason: 'Symbolic link entries are not permitted in skill archives.',
      });
    }
    const rawParts = normalized.split('/');
    if (
      !normalized ||
      normalized.startsWith('/') ||
      normalized.includes('\0') ||
      rawParts.some((part) => !part || part === '.' || part === '..')
    ) {
      throw new HostError('SKILL_FILE_FORBIDDEN', {
        path: normalized || rawName,
        reason: `Unsafe file path "${normalized || rawName}" inside skill archive.`,
      });
    }
  }

  const roots = new Set(normalizedNames.map((name) => name.split('/')[0]!));
  const singleRoot = roots.size === 1 && normalizedNames.every((name) => name.includes('/')) ? [...roots][0]! : null;
  const wrapper = singleRoot && isSafeWrapperRoot(singleRoot) ? singleRoot : null;

  const files: Record<string, Uint8Array> = {};
  const seenLower = new Set<string>();
  const executable = new Set<string>();
  let totalBytes = 0;
  for (const [rawName, data] of entries) {
    const normalized = rawName.replaceAll('\\', '/');
    const relName = wrapper ? normalized.slice(wrapper.length + 1) : normalized;
    if (isUnsafeSkillArchivePath(relName)) {
      throw new HostError('SKILL_FILE_FORBIDDEN', {
        path: relName || rawName,
        reason: `Unsafe or disallowed file path "${relName || rawName}" inside skill archive.`,
      });
    }
    const lowerKey = relName.toLowerCase();
    if (seenLower.has(lowerKey)) {
      throw new HostError('SKILL_FILE_FORBIDDEN', {
        path: relName,
        reason: `Duplicate case-colliding file path "${relName}" in skill package.`,
      });
    }
    seenLower.add(lowerKey);
    totalBytes += data.byteLength;
    if (totalBytes > MAX_SKILL_ARCHIVE_BYTES) {
      throw new HostError('RESOURCE_TOO_LARGE', {
        maxBytes: MAX_SKILL_ARCHIVE_BYTES,
        reason: 'Expanded skill archive exceeds 10 MB limit.',
      });
    }
    files[relName] = data;
    if (executableEntries.has(rawName) || executableEntries.has(normalized)) {
      executable.add(relName);
    }
  }

  return { files, executable };
}

/**
 * Asynchronously collects and validates all files in a local skill directory,
 * rejecting symbolic links, unsafe paths, and oversized payloads.
 */
export async function collectSkillDirectory(rootDir: string, signal?: AbortSignal): Promise<SkillPackageContent> {
  const files: Record<string, Uint8Array> = {};
  const seenLower = new Set<string>();
  const executable = new Set<string>();
  let totalBytes = 0;
  let fileCount = 0;
  const deadline = Date.now() + DEFAULT_FS_SCAN_TIMEOUT_MS;
  const remainingMs = () => Math.max(1, deadline - Date.now());

  const visit = async (dir: string): Promise<void> => {
    if (signal?.aborted) throw new HostError('EXECUTION_CANCELLED');
    const entries = await withFsTimeout(() => readdir(dir, { withFileTypes: true }), {
      targetPath: dir,
      timeoutMs: remainingMs(),
      signal,
    });
    for (const entry of entries) {
      if (signal?.aborted) throw new HostError('EXECUTION_CANCELLED');
      if (
        entry.name === '.git' ||
        entry.name === 'node_modules' ||
        entry.name === FINDER_METADATA_FILE ||
        IGNORED_WRAPPER_ROOTS.has(entry.name) ||
        RUNTIME_CACHE_FOLDERS.has(entry.name)
      ) {
        continue;
      }
      const fullPath = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        throw new HostError('SKILL_FILE_FORBIDDEN', {
          path: relative(rootDir, fullPath).replaceAll('\\', '/'),
          reason: 'Symbolic links are not permitted in skill packages.',
        });
      }
      if (entry.isDirectory()) {
        await visit(fullPath);
        continue;
      }
      if (!entry.isFile()) {
        throw new HostError('SKILL_FILE_FORBIDDEN', {
          path: relative(rootDir, fullPath).replaceAll('\\', '/'),
          reason: 'Only regular files and directories are permitted in skill packages.',
        });
      }
      const relName = relative(rootDir, fullPath).replaceAll('\\', '/');
      if (isUnsafeSkillArchivePath(relName)) {
        throw new HostError('SKILL_FILE_FORBIDDEN', {
          path: relName,
          reason: `Unsafe or disallowed file path "${relName}" in skill folder.`,
        });
      }
      const lowerKey = relName.toLowerCase();
      if (seenLower.has(lowerKey)) {
        throw new HostError('SKILL_FILE_FORBIDDEN', {
          path: relName,
          reason: `Duplicate case-colliding file path "${relName}" in skill folder.`,
        });
      }
      seenLower.add(lowerKey);
      fileCount += 1;
      if (fileCount > MAX_SKILL_PACKAGE_FILES) {
        throw new HostError('RESOURCE_TOO_LARGE', {
          reason: `Skill folder exceeds maximum file limit (${MAX_SKILL_PACKAGE_FILES}).`,
        });
      }
      const stats = await withFsTimeout(() => lstat(fullPath), {
        targetPath: fullPath,
        timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
        signal,
      });
      if (stats.isSymbolicLink()) {
        throw new HostError('SKILL_FILE_FORBIDDEN', {
          path: relName,
          reason: 'Symbolic links are not permitted in skill packages.',
        });
      }
      totalBytes += stats.size;
      if (totalBytes > MAX_SKILL_ARCHIVE_BYTES) {
        throw new HostError('RESOURCE_TOO_LARGE', {
          maxBytes: MAX_SKILL_ARCHIVE_BYTES,
          reason: 'Skill folder exceeds 10 MB size limit.',
        });
      }
      const data = await withFsTimeout(() => readFile(fullPath), {
        targetPath: fullPath,
        timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
        signal,
      });
      files[relName] = new Uint8Array(data);
      if (stats.mode & 0o111) executable.add(relName);
    }
  };

  await visit(rootDir);
  if (fileCount === 0) {
    throw new HostError('SKILL_ARCHIVE_INVALID', { reason: 'Skill folder is empty.' });
  }
  return { files, executable };
}

export function slugifySkillName(raw: string): string {
  const normalized = raw
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 64);
  if (normalized && /^[a-z0-9]/.test(normalized)) return normalized;
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new HostError('INVALID_FIELD', { field: 'slug', reason: 'Could not derive a valid skill slug.' });
  }
  return `skill-${createHash('sha256').update(trimmed).digest('hex').slice(0, 12)}`;
}

/**
 * Validates that a collected/unpacked skill package contains a valid UTF-8
 * `SKILL.md` within size bounds and computes normalized metadata and script inventory.
 */
export function inspectSkillPackage(
  files: Record<string, Uint8Array>,
  executable: ReadonlySet<string>,
  fallbackName?: string,
): InspectedSkillPackage {
  const skillBytes = files['SKILL.md'];
  if (!skillBytes) {
    throw new HostError('SKILL_ARCHIVE_INVALID', {
      reason: 'Skill package is missing a top-level SKILL.md manifest.',
    });
  }
  if (skillBytes.byteLength === 0 || skillBytes.byteLength > MAX_SKILL_MD_PACKAGE_BYTES) {
    throw new HostError('RESOURCE_TOO_LARGE', {
      maxBytes: MAX_SKILL_MD_PACKAGE_BYTES,
      reason: `SKILL.md must be non-empty and at most ${MAX_SKILL_MD_PACKAGE_BYTES} bytes.`,
    });
  }
  let skillMd: string;
  try {
    skillMd = new TextDecoder('utf-8', { fatal: true }).decode(skillBytes);
  } catch {
    throw new HostError('SKILL_ARCHIVE_INVALID', { reason: 'SKILL.md must be valid UTF-8 text.' });
  }
  if (!skillMd.trim()) {
    throw new HostError('SKILL_ARCHIVE_INVALID', { reason: 'SKILL.md cannot be empty.' });
  }

  const meta = parseSkillFrontmatter(skillMd);
  const name = (meta.name || fallbackName || 'untitled-skill').slice(0, 120);
  const description = (meta.description || '').slice(0, 500);
  const slug = slugifySkillName(meta.name || fallbackName || 'skill');
  const fileNames = Object.keys(files).sort();
  const scriptFiles = fileNames.filter((file) => {
    if (executable.has(file) || SCRIPT_EXTENSIONS.has(extname(file).toLowerCase())) return true;
    const data = files[file];
    return Boolean(data && data.byteLength >= 2 && data[0] === 0x23 && data[1] === 0x21);
  });
  const totalBytes = Object.values(files).reduce((sum, buf) => sum + buf.byteLength, 0);

  return { slug, name, description, skillMd, fileNames, scriptFiles, totalBytes };
}
