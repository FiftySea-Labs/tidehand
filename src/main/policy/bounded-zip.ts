import { inflateRawSync } from 'node:zlib';
import { strFromU8 } from 'fflate';

export type BoundedZipErrorReason =
  | 'invalid_zip'
  | 'too_many_entries'
  | 'duplicate_entry'
  | 'entry_too_large'
  | 'expanded_size_exceeded'
  | 'compression_ratio_exceeded'
  | 'size_mismatch'
  | 'unsafe_path'
  | 'symlink_entry';

export class BoundedZipError extends Error {
  readonly reason: BoundedZipErrorReason;
  readonly entryName?: string;

  constructor(reason: BoundedZipErrorReason, message: string, entryName?: string) {
    super(message);
    this.name = 'BoundedZipError';
    this.reason = reason;
    this.entryName = entryName;
  }
}

export interface BoundedZipOptions {
  /** Maximum number of entries allowed (applies to all entries when `checkUnselectedLimits` is true, or selected entries otherwise). */
  maxEntries: number;
  /** Hard upper bound on total Central Directory entries scanned even when entries are filtered out. */
  maxTotalCdEntries?: number;
  /** Maximum uncompressed byte length of any single entry. */
  maxEntryBytes: number;
  /** Maximum cumulative uncompressed byte length across extracted entries. */
  maxTotalBytes: number;
  /** Maximum allowed `uncompressed / compressed` ratio for entries larger than `minRatioCheckBytes` (default 100). */
  maxCompressionRatio?: number;
  /** Minimum uncompressed byte threshold before enforcing `maxCompressionRatio` (default 64 KiB). */
  minRatioCheckBytes?: number;
  /** Optional predicate selecting which archive entries to extract. Defaults to all entries. */
  selectEntry?: (entryName: string) => boolean;
  /** When true, also enforce `maxEntries`, `maxEntryBytes`, `maxTotalBytes`, and ratio bounds on unselected entries. */
  checkUnselectedLimits?: boolean;
  /** When true (default), reject selected entries with path traversal (`..`, `.`), NUL bytes, or absolute/drive paths. */
  rejectUnsafePaths?: boolean;
  /** When true, immediately reject selected POSIX symbolic link entries before decompression. */
  rejectSymlinks?: boolean;
}

export interface BoundedZipResult {
  files: Record<string, Uint8Array>;
  executable: Set<string>;
  symlinks: Set<string>;
  totalBytes: number;
}

interface ZipCdEntry {
  name: string;
  flags: number;
  compression: number;
  compressedSize: number;
  originalSize: number;
  localHeaderOffset: number;
  isExecutable: boolean;
  isSymlink: boolean;
}

const DEFAULT_MAX_COMPRESSION_RATIO = 100;
const DEFAULT_MIN_RATIO_CHECK_BYTES = 64 * 1024;

function readU16LE(bytes: Uint8Array, at: number): number {
  return (bytes[at] ?? 0) | ((bytes[at + 1] ?? 0) << 8);
}

function readU32LE(bytes: Uint8Array, at: number): number {
  return (readU16LE(bytes, at) | (readU16LE(bytes, at + 2) << 16)) >>> 0;
}

function isBufferTooLargeError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && err.code === 'ERR_BUFFER_TOO_LARGE';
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

export function isUnsafeZipEntryPath(rawName: string): boolean {
  if (!rawName || rawName.includes('\0')) return true;
  const normalized = rawName.replaceAll('\\', '/');
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) return true;
  const parts = normalized.split('/');
  return parts.some((part) => !part || part === '.' || part === '..');
}

function checkDeclaredBounds(
  entryName: string,
  compression: number,
  compressedSize: number,
  originalSize: number,
  declaredTotalAfter: number,
  limits: {
    maxEntryBytes: number;
    maxTotalBytes: number;
    maxCompressionRatio: number;
    minRatioCheckBytes: number;
  },
): void {
  if (originalSize > limits.maxEntryBytes) {
    throw new BoundedZipError('entry_too_large', `ZIP entry "${entryName}" exceeds maximum entry size.`, entryName);
  }
  if (declaredTotalAfter > limits.maxTotalBytes) {
    throw new BoundedZipError('expanded_size_exceeded', 'ZIP archive exceeds maximum uncompressed size.', entryName);
  }
  if (compression === 0) {
    if (compressedSize !== originalSize) {
      throw new BoundedZipError('invalid_zip', `Stored ZIP entry "${entryName}" has mismatched sizes.`, entryName);
    }
  } else {
    if (compressedSize === 0 && originalSize > 0) {
      throw new BoundedZipError(
        'compression_ratio_exceeded',
        `ZIP entry "${entryName}" exceeds compression ratio limit.`,
        entryName,
      );
    }
    if (originalSize > limits.minRatioCheckBytes && originalSize / compressedSize > limits.maxCompressionRatio) {
      throw new BoundedZipError(
        'compression_ratio_exceeded',
        `ZIP entry "${entryName}" exceeds compression ratio limit.`,
        entryName,
      );
    }
  }
}

/**
 * Parses a ZIP archive directly via its Central Directory and inflates selected entries using
 * Node's bounded `zlib.inflateRawSync({ maxOutputLength })`, enforcing entry-count, per-entry,
 * total-size, compression-ratio, duplicate-entry, path-traversal, symlink, and header-vs-actual
 * size invariants before and during decompression.
 */
export function extractBoundedZip(input: Uint8Array | Buffer, options: BoundedZipOptions): BoundedZipResult {
  const bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  if (bytes.byteLength < 22 || !isZipMagic(bytes)) {
    throw new BoundedZipError('invalid_zip', 'Buffer is not a valid ZIP archive.');
  }

  const maxCompressionRatio = options.maxCompressionRatio ?? DEFAULT_MAX_COMPRESSION_RATIO;
  const minRatioCheckBytes = options.minRatioCheckBytes ?? DEFAULT_MIN_RATIO_CHECK_BYTES;
  const checkUnselectedLimits = options.checkUnselectedLimits === true;
  const rejectUnsafePaths = options.rejectUnsafePaths !== false;
  const rejectSymlinks = options.rejectSymlinks === true;
  const maxTotalCdEntries = options.maxTotalCdEntries ?? Math.max(options.maxEntries, 2_000);

  // Locate End of Central Directory (EOCD) record (max comment length = 65535 bytes).
  const minEocdOffset = Math.max(0, bytes.byteLength - 22 - 0xffff);
  let eocdOffset = -1;
  for (let pos = bytes.byteLength - 22; pos >= minEocdOffset; pos -= 1) {
    if (readU32LE(bytes, pos) === 0x06054b50) {
      const commentLen = readU16LE(bytes, pos + 20);
      if (pos + 22 + commentLen === bytes.byteLength) {
        eocdOffset = pos;
        break;
      }
    }
  }
  if (eocdOffset < 0) {
    throw new BoundedZipError('invalid_zip', 'ZIP End of Central Directory record not found.');
  }

  const diskNumber = readU16LE(bytes, eocdOffset + 4);
  const cdStartDisk = readU16LE(bytes, eocdOffset + 6);
  const diskEntryCount = readU16LE(bytes, eocdOffset + 8);
  const entryCount = readU16LE(bytes, eocdOffset + 10);
  const cdSize = readU32LE(bytes, eocdOffset + 12);
  const cdOffset = readU32LE(bytes, eocdOffset + 16);

  if (
    diskNumber !== 0 ||
    cdStartDisk !== 0 ||
    diskEntryCount !== entryCount ||
    entryCount === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff
  ) {
    throw new BoundedZipError('invalid_zip', 'Unsupported multi-disk or Zip64 archive.');
  }
  if ((checkUnselectedLimits && entryCount > options.maxEntries) || entryCount > maxTotalCdEntries) {
    throw new BoundedZipError('too_many_entries', 'ZIP archive exceeds maximum entry limit.');
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new BoundedZipError('invalid_zip', 'ZIP Central Directory bounds are invalid.');
  }

  let cursor = cdOffset;
  const cdEnd = cdOffset + cdSize;
  let declaredExpandedBytes = 0;
  let selectedCount = 0;
  const selectedEntries = new Map<string, ZipCdEntry>();
  const seenNormalizedNames = new Set<string>();
  const executable = new Set<string>();
  const symlinks = new Set<string>();

  const limits = {
    maxEntryBytes: options.maxEntryBytes,
    maxTotalBytes: options.maxTotalBytes,
    maxCompressionRatio,
    minRatioCheckBytes,
  };

  for (let i = 0; i < entryCount; i += 1) {
    if (cursor + 46 > cdEnd || readU32LE(bytes, cursor) !== 0x02014b50) {
      throw new BoundedZipError('invalid_zip', 'Invalid ZIP Central Directory entry header.');
    }
    const versionMadeByOs = bytes[cursor + 5] ?? 0;
    const flags = readU16LE(bytes, cursor + 8);
    const compression = readU16LE(bytes, cursor + 10);
    const compressedSize = readU32LE(bytes, cursor + 20);
    const originalSize = readU32LE(bytes, cursor + 24);
    const nameLen = readU16LE(bytes, cursor + 28);
    const extraLen = readU16LE(bytes, cursor + 30);
    const commentLen = readU16LE(bytes, cursor + 32);
    const externalAttr = readU32LE(bytes, cursor + 38);
    const localHeaderOffset = readU32LE(bytes, cursor + 42);
    const nextCursor = cursor + 46 + nameLen + extraLen + commentLen;
    if (nextCursor > cdEnd || (flags & 0x01) !== 0) {
      throw new BoundedZipError('invalid_zip', 'ZIP entry is truncated or encrypted.');
    }
    const name = strFromU8(bytes.subarray(cursor + 46, cursor + 46 + nameLen), !(flags & 0x800));
    cursor = nextCursor;

    if (compressedSize > bytes.byteLength || localHeaderOffset + 30 > cdOffset) {
      throw new BoundedZipError('invalid_zip', 'ZIP entry offsets or compressed sizes are invalid.', name);
    }

    let isSymlink = false;
    let isExecutable = false;
    if (versionMadeByOs === 3 || versionMadeByOs === 19) {
      const mode = externalAttr >>> 16;
      const fileType = mode & 0o170000;
      if (fileType === 0o120000) {
        isSymlink = true;
        symlinks.add(name);
      } else if ((mode & 0o111) !== 0) {
        isExecutable = true;
      }
    }

    const normalizedName = name.replaceAll('\\', '/');
    const isDirectoryEntry = normalizedName.endsWith('/');
    const selected = options.selectEntry ? options.selectEntry(name) : !isDirectoryEntry;
    if (checkUnselectedLimits || selected || (isDirectoryEntry && !options.selectEntry)) {
      declaredExpandedBytes += originalSize;
      checkDeclaredBounds(name, compression, compressedSize, originalSize, declaredExpandedBytes, limits);
    }

    if (isDirectoryEntry && !options.selectEntry) {
      if (rejectSymlinks && isSymlink) {
        throw new BoundedZipError('symlink_entry', `Symbolic link entry "${name}" is not permitted.`, name);
      }
      if (rejectUnsafePaths && isUnsafeZipEntryPath(normalizedName.slice(0, -1))) {
        throw new BoundedZipError('unsafe_path', `Unsafe ZIP entry path "${name}".`, name);
      }
      if (originalSize > 0) {
        throw new BoundedZipError('invalid_zip', `ZIP directory entry "${name}" must not contain payload data.`, name);
      }
      if (seenNormalizedNames.has(normalizedName)) {
        throw new BoundedZipError('duplicate_entry', `Duplicate ZIP entry "${name}".`, name);
      }
      seenNormalizedNames.add(normalizedName);
      continue;
    }

    if (!selected) continue;

    selectedCount += 1;
    if (selectedCount > options.maxEntries) {
      throw new BoundedZipError('too_many_entries', 'ZIP archive exceeds maximum entry limit.', name);
    }
    if (rejectSymlinks && isSymlink) {
      throw new BoundedZipError('symlink_entry', `Symbolic link entry "${name}" is not permitted.`, name);
    }
    if (rejectUnsafePaths) {
      const pathToCheck = isDirectoryEntry ? normalizedName.slice(0, -1) : normalizedName;
      if (isUnsafeZipEntryPath(pathToCheck)) {
        throw new BoundedZipError('unsafe_path', `Unsafe ZIP entry path "${name}".`, name);
      }
    }
    if (seenNormalizedNames.has(normalizedName)) {
      throw new BoundedZipError('duplicate_entry', `Duplicate ZIP entry "${name}".`, name);
    }
    seenNormalizedNames.add(normalizedName);
    if (compression !== 0 && compression !== 8) {
      throw new BoundedZipError('invalid_zip', `Unsupported ZIP compression method ${compression}.`, name);
    }

    selectedEntries.set(normalizedName, {
      name,
      flags,
      compression,
      compressedSize,
      originalSize,
      localHeaderOffset,
      isExecutable,
      isSymlink,
    });
  }

  const files: Record<string, Uint8Array> = {};
  let actualExpandedBytes = 0;

  for (const entry of selectedEntries.values()) {
    const lh = entry.localHeaderOffset;
    if (lh + 30 > cdOffset || readU32LE(bytes, lh) !== 0x04034b50) {
      throw new BoundedZipError('invalid_zip', 'Invalid ZIP local file header.', entry.name);
    }
    const lfNameLen = readU16LE(bytes, lh + 26);
    const lfExtraLen = readU16LE(bytes, lh + 28);
    const dataStart = lh + 30 + lfNameLen + lfExtraLen;
    const dataEnd = dataStart + entry.compressedSize;
    if (dataStart > cdOffset || dataEnd > cdOffset) {
      throw new BoundedZipError('invalid_zip', 'ZIP entry payload exceeds archive bounds.', entry.name);
    }
    const localName = strFromU8(bytes.subarray(lh + 30, lh + 30 + lfNameLen), !(entry.flags & 0x800));
    if (localName !== entry.name) {
      throw new BoundedZipError('invalid_zip', 'ZIP local header name does not match Central Directory.', entry.name);
    }

    const compressedSlice = bytes.subarray(dataStart, dataEnd);
    let inflated: Uint8Array;
    if (entry.compression === 0) {
      inflated = compressedSlice;
    } else {
      const remainingBudget = options.maxTotalBytes - actualExpandedBytes;
      if (remainingBudget < 0) {
        throw new BoundedZipError(
          'expanded_size_exceeded',
          'ZIP archive exceeds maximum uncompressed size.',
          entry.name,
        );
      }
      const declaredCap = entry.originalSize + 1;
      const maxOutputLength = Math.max(1, Math.min(declaredCap, options.maxEntryBytes, remainingBudget));
      try {
        const out = inflateRawSync(compressedSlice, { maxOutputLength });
        inflated = new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
      } catch (err) {
        if (isBufferTooLargeError(err)) {
          if (declaredCap <= options.maxEntryBytes && declaredCap <= remainingBudget) {
            throw new BoundedZipError(
              'size_mismatch',
              `ZIP entry "${entry.name}" inflated size does not match header.`,
              entry.name,
            );
          }
          if (remainingBudget < options.maxEntryBytes) {
            throw new BoundedZipError(
              'expanded_size_exceeded',
              'ZIP archive exceeds maximum uncompressed size.',
              entry.name,
            );
          }
          throw new BoundedZipError(
            'entry_too_large',
            `ZIP entry "${entry.name}" exceeds maximum entry size.`,
            entry.name,
          );
        }
        throw new BoundedZipError('invalid_zip', `Failed to inflate ZIP entry "${entry.name}".`, entry.name);
      }
    }

    // Reject any header-vs-actual size mismatch (prevents spoofed-small originalSize ZIP bombs).
    if (inflated.byteLength !== entry.originalSize) {
      throw new BoundedZipError(
        'size_mismatch',
        `ZIP entry "${entry.name}" inflated size does not match header.`,
        entry.name,
      );
    }
    if (inflated.byteLength > options.maxEntryBytes) {
      throw new BoundedZipError('entry_too_large', `ZIP entry "${entry.name}" exceeds maximum entry size.`, entry.name);
    }
    actualExpandedBytes += inflated.byteLength;
    if (actualExpandedBytes > options.maxTotalBytes) {
      throw new BoundedZipError('expanded_size_exceeded', 'ZIP archive exceeds maximum uncompressed size.', entry.name);
    }
    if (entry.compression !== 0 && inflated.byteLength > minRatioCheckBytes) {
      if (entry.compressedSize === 0 || inflated.byteLength / entry.compressedSize > maxCompressionRatio) {
        throw new BoundedZipError(
          'compression_ratio_exceeded',
          `ZIP entry "${entry.name}" exceeds compression ratio limit.`,
          entry.name,
        );
      }
    }

    files[entry.name] = inflated;
    if (entry.isExecutable) {
      executable.add(entry.name);
    }
  }

  return { files, executable, symlinks, totalBytes: actualExpandedBytes };
}
