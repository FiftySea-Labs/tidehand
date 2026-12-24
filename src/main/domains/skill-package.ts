/**
 * Safe ZIP archive & local directory skill package inspector/extractor.
 *
 * Enforces strict decompression bounds, path-traversal / sensitive-file / nested-archive
 * rejection, single top-level wrapper folder stripping, optional monorepo subdirectory
 * extraction, POSIX executable-bit preservation, dependency hint detection, and `SKILL.md`
 * UTF-8 + frontmatter validation.
 */

import { createHash } from 'node:crypto';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { extname, join, relative } from 'node:path';
import { HostError } from '../../shared/host';
import { BoundedZipError, extractBoundedZip, isZipMagic } from '../policy/bounded-zip';
import { isSensitiveWorkspacePath } from '../policy/sensitive-paths';
import { parseSkillFrontmatter } from '../skills/frontmatter';
import {
  MAX_SKILL_ARCHIVE_BYTES,
  MAX_SKILL_MANIFEST_BYTES as MAX_SKILL_MD_PACKAGE_BYTES,
  MAX_SKILL_PACKAGE_FILES,
  MAX_SKILL_SINGLE_FILE_BYTES,
} from '../skills/limits';
import { DEFAULT_FS_READ_TIMEOUT_MS, DEFAULT_FS_SCAN_TIMEOUT_MS, withFsTimeout } from './fs-async-guard';

export {
  isZipMagic,
  MAX_SKILL_ARCHIVE_BYTES,
  MAX_SKILL_MD_PACKAGE_BYTES,
  MAX_SKILL_PACKAGE_FILES,
  MAX_SKILL_SINGLE_FILE_BYTES,
  parseSkillFrontmatter,
};

const FINDER_METADATA_FILE = '.DS_Store';
const RUNTIME_CACHE_FOLDERS = new Set([
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.venv',
  'venv',
  'node_modules',
]);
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

export interface SkillPackageExtractOptions {
  /**
   * Optional relative subdirectory inside a repository archive (e.g. `skills/pdf`)
   * to extract after stripping the archive's single top-level wrapper directory.
   */
  subDir?: string;
}

export interface InspectedSkillPackage {
  slug: string;
  name: string;
  description: string;
  skillMd: string;
  fileNames: string[];
  scriptFiles: string[];
  dependencyHints: string[];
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

export function isIgnorableArchiveEntry(rawName: string): boolean {
  const normalized = rawName.replaceAll('\\', '/');
  if (!normalized || normalized.endsWith('/')) return true;
  const parts = normalized.split('/');
  if (IGNORED_WRAPPER_ROOTS.has(parts[0] ?? '')) return true;
  // Skip nested runtime caches / virtualenvs / node_modules / nested `.git` directories inside
  // legitimate archives, while keeping top-level `.git/` wrapper attacks (`parts[0] === '.git'`)
  // strictly rejected with `SKILL_FILE_FORBIDDEN`.
  if (parts.length > 1 && parts.slice(0, -1).some((part) => RUNTIME_CACHE_FOLDERS.has(part))) {
    return true;
  }
  if (parts.length > 2 && parts.slice(1, -1).includes('.git')) {
    return true;
  }
  const base = parts.at(-1) ?? '';
  if (base === FINDER_METADATA_FILE || base.startsWith('._')) return true;
  return false;
}

function normalizeSubDir(rawSubDir: string | undefined): string | undefined {
  if (!rawSubDir) return undefined;
  const normalized = rawSubDir
    .replaceAll('\\', '/')
    .replace(/^\/+|\/+$/gu, '')
    .trim();
  if (!normalized) return undefined;
  const parts = normalized.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..' || part.includes('\0'))) {
    throw new HostError('SKILL_FILE_FORBIDDEN', {
      path: rawSubDir,
      reason: `Unsafe skill subdirectory "${rawSubDir}".`,
    });
  }
  return normalized;
}

function entryMatchesSubDir(rawName: string, subDir: string): boolean {
  const normalized = rawName.replaceAll('\\', '/');
  if (normalized.startsWith(`${subDir}/`)) return true;
  const slashIdx = normalized.indexOf('/');
  if (slashIdx <= 0) return false;
  const root = normalized.slice(0, slashIdx);
  if (!isSafeWrapperRoot(root)) return false;
  const rest = normalized.slice(slashIdx + 1);
  return rest.startsWith(`${subDir}/`);
}

/**
 * Computes a deterministic SHA-256 bundle digest covering every relative file path,
 * POSIX executable flag, and file payload so preview-to-install TOCTOU is eliminated.
 */
export function computeSkillBundleDigest(
  files: Readonly<Record<string, Uint8Array>>,
  executable: ReadonlySet<string>,
): string {
  const hash = createHash('sha256');
  const sortedPaths = Object.keys(files).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const relPath of sortedPaths) {
    const contentHash = createHash('sha256').update(files[relPath]!).digest('hex');
    hash.update(`${relPath}\0${executable.has(relPath) ? '1' : '0'}\0${contentHash}\n`);
  }
  return hash.digest('hex');
}

/**
 * Extracts concise, user-facing runtime dependency hints from companion manifests
 * (`requirements.txt`, `pyproject.toml`, `package.json`, etc.) and `SKILL.md` frontmatter.
 */
export function detectSkillDependencyHints(files: Readonly<Record<string, Uint8Array>>, skillMd: string): string[] {
  const hints: string[] = [];
  const seen = new Set<string>();
  const push = (label: string) => {
    const clean = label.trim();
    if (!clean || seen.has(clean.toLowerCase()) || hints.length >= 6) return;
    seen.add(clean.toLowerCase());
    hints.push(clean);
  };

  const lowerFiles = new Set(Object.keys(files).map((f) => f.toLowerCase()));
  if (lowerFiles.has('requirements.txt')) push('Python (requirements.txt)');
  else if (lowerFiles.has('pyproject.toml')) push('Python (pyproject.toml)');
  if (lowerFiles.has('package.json')) push('Node.js (package.json)');
  if (lowerFiles.has('cargo.toml')) push('Rust (Cargo.toml)');
  if (lowerFiles.has('go.mod')) push('Go (go.mod)');

  // Scan YAML frontmatter for common `bins: [...]` declarations (OpenClaw / ClawHub metadata).
  const fmMatch = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/u.exec(
    skillMd.startsWith('\uFEFF') ? skillMd.slice(1) : skillMd,
  );
  if (fmMatch?.[1]) {
    const binsMatch = /^\s*bins\s*:\s*\[([^\]]+)\]/mu.exec(fmMatch[1]);
    if (binsMatch?.[1]) {
      const bins = binsMatch[1]
        .split(',')
        .map((item) => item.trim().replace(/^["']|["']$/gu, ''))
        .filter((item) => /^[A-Za-z0-9._+-]{1,32}$/u.test(item));
      for (const bin of bins) {
        if ((bin === 'python3' || bin === 'pip3') && seen.has('python (requirements.txt)')) continue;
        push(bin);
      }
    }
  }

  return hints;
}

/**
 * Safely unpacks and validates a ZIP skill package buffer using the shared bounded ZIP reader
 * with Central Directory bounds, symlink/path-traversal rejection, optional monorepo
 * subdirectory cropping, and bounded inflate.
 */
export function readSkillArchive(bytes: Uint8Array, options?: SkillPackageExtractOptions): SkillPackageContent {
  if (!bytes.byteLength) {
    throw new HostError('SKILL_ARCHIVE_INVALID', { reason: 'Archive file is empty.' });
  }
  if (bytes.byteLength > MAX_SKILL_ARCHIVE_BYTES) {
    throw new HostError('RESOURCE_TOO_LARGE', {
      limitKind: 'skill_archive',
      maxBytes: MAX_SKILL_ARCHIVE_BYTES,
      actualBytes: bytes.byteLength,
      reason: `Skill archive exceeds maximum allowed size (${Math.round(MAX_SKILL_ARCHIVE_BYTES / (1024 * 1024))} MB).`,
    });
  }
  if (!isZipMagic(bytes)) {
    throw new HostError('SKILL_ARCHIVE_INVALID', { reason: 'File is not a valid ZIP archive.' });
  }

  const subDir = normalizeSubDir(options?.subDir);
  let extracted: ReturnType<typeof extractBoundedZip>;
  try {
    extracted = extractBoundedZip(bytes, {
      maxEntries: MAX_SKILL_PACKAGE_FILES,
      maxTotalCdEntries: subDir ? Math.max(MAX_SKILL_PACKAGE_FILES * 8, 20_000) : MAX_SKILL_PACKAGE_FILES * 8,
      maxEntryBytes: MAX_SKILL_SINGLE_FILE_BYTES,
      maxTotalBytes: MAX_SKILL_ARCHIVE_BYTES,
      maxCompressionRatio: 100,
      selectEntry: (name) => {
        if (isIgnorableArchiveEntry(name)) return false;
        if (subDir && !entryMatchesSubDir(name, subDir)) return false;
        return true;
      },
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
      if (err.reason === 'too_many_entries') {
        throw new HostError('RESOURCE_TOO_LARGE', {
          limitKind: 'skill_files',
          maxFiles: MAX_SKILL_PACKAGE_FILES,
          reason: `Skill archive exceeds maximum file limit (${MAX_SKILL_PACKAGE_FILES} files): ${err.message}`,
          zipReason: err.reason,
        });
      }
      if (err.reason === 'entry_too_large') {
        throw new HostError('RESOURCE_TOO_LARGE', {
          limitKind: 'skill_single_file',
          maxBytes: MAX_SKILL_SINGLE_FILE_BYTES,
          path: err.entryName?.replaceAll('\\', '/'),
          reason: `File inside skill archive exceeds single-file limit (${Math.round(MAX_SKILL_SINGLE_FILE_BYTES / (1024 * 1024))} MB): ${err.message}`,
          zipReason: err.reason,
        });
      }
      if (
        err.reason === 'expanded_size_exceeded' ||
        err.reason === 'compression_ratio_exceeded' ||
        err.reason === 'size_mismatch'
      ) {
        throw new HostError('RESOURCE_TOO_LARGE', {
          limitKind: 'skill_archive',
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
  if (!entries.length) {
    throw new HostError('SKILL_ARCHIVE_INVALID', {
      reason: subDir
        ? `Skill archive does not contain any files under "${subDir}".`
        : `Skill archive must contain between 1 and ${MAX_SKILL_PACKAGE_FILES} files.`,
    });
  }
  if (entries.length > MAX_SKILL_PACKAGE_FILES) {
    throw new HostError('RESOURCE_TOO_LARGE', {
      limitKind: 'skill_files',
      maxFiles: MAX_SKILL_PACKAGE_FILES,
      actualFiles: entries.length,
      reason: `Skill archive contains ${entries.length} files (limit ${MAX_SKILL_PACKAGE_FILES}).`,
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
  // When extracting a `subDir`, only treat `singleRoot` as an outer archive wrapper when
  // entries are NOT already rooted directly at `${subDir}/` (prevents double-stripping when
  // an unwrapped archive contains `<subDir>/<subDir>/file`!).
  const alreadyRootedAtSubDir = Boolean(subDir && normalizedNames.every((name) => name.startsWith(`${subDir}/`)));
  const wrapper =
    singleRoot &&
    isSafeWrapperRoot(singleRoot) &&
    (!alreadyRootedAtSubDir || normalizedNames.every((name) => name.startsWith(`${singleRoot}/${subDir}/`)))
      ? singleRoot
      : null;

  const files: Record<string, Uint8Array> = {};
  const seenLower = new Set<string>();
  const executable = new Set<string>();
  let totalBytes = 0;
  for (const [rawName, data] of entries) {
    const normalized = rawName.replaceAll('\\', '/');
    let relName = wrapper ? normalized.slice(wrapper.length + 1) : normalized;
    if (subDir) {
      if (relName.startsWith(`${subDir}/`)) {
        relName = relName.slice(subDir.length + 1);
      } else if (normalized.startsWith(`${subDir}/`)) {
        relName = normalized.slice(subDir.length + 1);
      } else {
        continue;
      }
    }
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
    if (data.byteLength > MAX_SKILL_SINGLE_FILE_BYTES) {
      throw new HostError('RESOURCE_TOO_LARGE', {
        limitKind: 'skill_single_file',
        maxBytes: MAX_SKILL_SINGLE_FILE_BYTES,
        actualBytes: data.byteLength,
        path: relName,
        reason: `File "${relName}" exceeds single-file limit.`,
      });
    }
    totalBytes += data.byteLength;
    if (totalBytes > MAX_SKILL_ARCHIVE_BYTES) {
      throw new HostError('RESOURCE_TOO_LARGE', {
        limitKind: 'skill_archive',
        maxBytes: MAX_SKILL_ARCHIVE_BYTES,
        actualBytes: totalBytes,
        reason: `Expanded skill archive exceeds ${Math.round(MAX_SKILL_ARCHIVE_BYTES / (1024 * 1024))} MB limit.`,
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
          limitKind: 'skill_files',
          maxFiles: MAX_SKILL_PACKAGE_FILES,
          actualFiles: fileCount,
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
      if (stats.size > MAX_SKILL_SINGLE_FILE_BYTES) {
        throw new HostError('RESOURCE_TOO_LARGE', {
          limitKind: 'skill_single_file',
          maxBytes: MAX_SKILL_SINGLE_FILE_BYTES,
          actualBytes: stats.size,
          path: relName,
          reason: `File "${relName}" exceeds single-file limit.`,
        });
      }
      totalBytes += stats.size;
      if (totalBytes > MAX_SKILL_ARCHIVE_BYTES) {
        throw new HostError('RESOURCE_TOO_LARGE', {
          limitKind: 'skill_archive',
          maxBytes: MAX_SKILL_ARCHIVE_BYTES,
          actualBytes: totalBytes,
          reason: `Skill folder exceeds ${Math.round(MAX_SKILL_ARCHIVE_BYTES / (1024 * 1024))} MB size limit.`,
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
 * `SKILL.md` within size bounds and computes normalized metadata, dependency hints,
 * and script inventory.
 */
export function inspectSkillPackage(
  files: Record<string, Uint8Array>,
  executable: ReadonlySet<string>,
  fallbackName?: string,
): InspectedSkillPackage {
  let skillBytes = files['SKILL.md'];
  if (!skillBytes && files['skill.md']) {
    skillBytes = files['skill.md'];
    files['SKILL.md'] = skillBytes;
    delete files['skill.md'];
  }
  if (!skillBytes) {
    throw new HostError('SKILL_ARCHIVE_INVALID', {
      reason: 'Skill package is missing a top-level SKILL.md manifest.',
    });
  }
  if (skillBytes.byteLength === 0) {
    throw new HostError('SKILL_ARCHIVE_INVALID', { reason: 'SKILL.md cannot be empty.' });
  }
  if (skillBytes.byteLength > MAX_SKILL_MD_PACKAGE_BYTES) {
    throw new HostError('RESOURCE_TOO_LARGE', {
      limitKind: 'skill_manifest',
      maxBytes: MAX_SKILL_MD_PACKAGE_BYTES,
      actualBytes: skillBytes.byteLength,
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
  const dependencyHints = detectSkillDependencyHints(files, skillMd);
  const totalBytes = Object.values(files).reduce((sum, buf) => sum + buf.byteLength, 0);

  return { slug, name, description, skillMd, fileNames, scriptFiles, dependencyHints, totalBytes };
}
