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
import { strFromU8, unzipSync } from 'fflate';
import { HostError } from '../../shared/host';
import { DEFAULT_FS_READ_TIMEOUT_MS, DEFAULT_FS_SCAN_TIMEOUT_MS, withFsTimeout } from './fs-async-guard';
import { isSensitiveWorkspacePath } from './turn-changes';

export const MAX_SKILL_ARCHIVE_BYTES = 10 * 1024 * 1024;
export const MAX_SKILL_PACKAGE_FILES = 200;
export const MAX_SKILL_MD_PACKAGE_BYTES = 24_000;

const SKILL_FRONTMATTER_RE = /^---\s*\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u;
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

export function isZipMagic(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    ((bytes[2] === 0x03 && bytes[3] === 0x04) ||
      (bytes[2] === 0x05 && bytes[3] === 0x06) ||
      (bytes[2] === 0x07 && bytes[3] === 0x08))
  );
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

function inspectZipCentralDirectory(bytes: Uint8Array): { executable: Set<string>; symlinks: Set<string> } {
  const u16 = (at: number) => (bytes[at] ?? 0) | ((bytes[at + 1] ?? 0) << 8);
  const u32 = (at: number) => (u16(at) | (u16(at + 2) << 16)) >>> 0;
  const executable = new Set<string>();
  const symlinks = new Set<string>();
  let end = bytes.byteLength - 22;
  while (end > 0 && u32(end) !== 0x06054b50) end -= 1;
  if (end < 0 || u32(end) !== 0x06054b50) return { executable, symlinks };
  let count = u16(end + 8);
  let offset = u32(end + 16);
  if (end >= 20 && u32(end - 20) === 0x07064b50) {
    const zip64End = u32(end - 12);
    if (zip64End + 56 <= bytes.byteLength && u32(zip64End) === 0x06064b50) {
      count = u32(zip64End + 32);
      offset = u32(zip64End + 48);
    }
  }
  for (let index = 0; index < count && offset + 46 <= bytes.byteLength && u32(offset) === 0x02014b50; index += 1) {
    const os = bytes[offset + 5];
    const nameLength = u16(offset + 28);
    const extraLength = u16(offset + 30);
    const commentLength = u16(offset + 32);
    if (offset + 46 + nameLength > bytes.byteLength) break;
    const name = strFromU8(bytes.subarray(offset + 46, offset + 46 + nameLength), !(u16(offset + 8) & 0x800));
    if (os === 3 || os === 19) {
      const mode = u32(offset + 38) >>> 16;
      const fileType = mode & 0o170000;
      if (fileType === 0o120000) {
        symlinks.add(name);
      } else if (mode & 0o111) {
        executable.add(name);
      }
    }
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return { executable, symlinks };
}

/**
 * Safely unpacks and validates a ZIP skill package buffer using pre-decompression
 * entry count and expanded size bounds.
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

  let raw: Record<string, Uint8Array>;
  try {
    let expandedSize = 0;
    let fileCount = 0;
    raw = unzipSync(bytes, {
      filter: (file) => {
        if (isIgnorableArchiveEntry(file.name)) return false;
        fileCount += 1;
        expandedSize += file.originalSize;
        if (fileCount > MAX_SKILL_PACKAGE_FILES || expandedSize > MAX_SKILL_ARCHIVE_BYTES) {
          throw new Error('ARCHIVE_LIMITS_EXCEEDED');
        }
        return true;
      },
    });
  } catch (err) {
    if (err instanceof Error && err.message === 'ARCHIVE_LIMITS_EXCEEDED') {
      throw new HostError('RESOURCE_TOO_LARGE', {
        maxBytes: MAX_SKILL_ARCHIVE_BYTES,
        reason: `Skill archive exceeds limits (max ${MAX_SKILL_PACKAGE_FILES} files or ${MAX_SKILL_ARCHIVE_BYTES} bytes expanded).`,
      });
    }
    throw new HostError('SKILL_ARCHIVE_INVALID', { reason: 'Failed to decode ZIP archive.' });
  }

  const { executable: executableEntries, symlinks: symlinkEntries } = inspectZipCentralDirectory(bytes);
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

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function parseSkillFrontmatter(markdown: string): { name?: string; description?: string } {
  const match = markdown.match(SKILL_FRONTMATTER_RE);
  let name: string | undefined;
  let description: string | undefined;
  if (match) {
    const lines = (match[1] ?? '').split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const kv = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(line);
      if (!kv) continue;
      const key = kv[1]!.toLowerCase();
      let value = kv[2]!.trim();
      if (value === '|' || value === '>' || value === '|-' || value === '>-') {
        const blockLines: string[] = [];
        while (i + 1 < lines.length && /^\s+/.test(lines[i + 1]!)) {
          i += 1;
          blockLines.push(lines[i]!.trim());
        }
        value = blockLines.join(value.startsWith('>') ? ' ' : '\n').trim();
      } else {
        value = unquoteYamlScalar(value);
      }
      if (key === 'name' && value) name = value;
      if (key === 'description' && value) description = value;
    }
  }
  if (!name) {
    const heading = markdown.match(/^#\s+(.+)$/m);
    if (heading?.[1]) name = heading[1].trim();
  }
  return { name, description };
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
