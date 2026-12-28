export interface ResolvedProjectFileLink {
  /** Normalized project-relative POSIX path (empty string represents the project root). */
  relPath: string;
  /** True when the link explicitly targeted a directory (trailing slash or project root itself). */
  isExplicitDir: boolean;
  /** Optional 1-based line number extracted from `:line(:col)` or `#L<line>` suffix. */
  lineNumber?: number;
  /** Optional 1-based end line number extracted from `:start-end` or `#L<start>-L<end>`. */
  lineEnd?: number;
}

const WINDOWS_DRIVE_RE = /^[A-Za-z]:\//;
const COLON_LINE_RE = /:(\d+)(?::\d+)?(?:-(\d+)(?::\d+)?)?$/;
const HASH_LINE_RE = /#L(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?$/i;
const BLOCKED_SEGMENTS = new Set(['.tidehand', '.git']);

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function normalizeSlashes(value: string): string {
  return value.normalize('NFC').replace(/\\/g, '/');
}

function stripTrailingSlashes(value: string): string {
  return value.replace(/\/+$/, '');
}

/** Normalizes macOS `/private/var`, `/private/tmp`, `/private/etc` aliases for prefix comparison. */
function normalizeMacPrivateAlias(posixPath: string): string {
  return posixPath.replace(/^\/private(\/(?:var|tmp|etc)(?:\/|$))/i, '$1');
}

function validateAndNormalizeRelPath(rawRel: string): string | null {
  const cleaned = normalizeSlashes(rawRel)
    .replace(/^(\.\/)+/, '')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');
  if (!cleaned) return '';
  const segments = cleaned.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') return null;
    if (BLOCKED_SEGMENTS.has(seg.toLowerCase())) return null;
  }
  return segments.join('/');
}

/**
 * Resolves a local path or `file://` URL clicked inside a Project conversation into a safe
 * project-relative candidate path.
 *
 * - When `projectRootPath` is available (Desktop local / host-known root), absolute paths are
 *   matched strictly against that root prefix; paths outside the project return `null`.
 * - When only `folderLabel` is available (Mobile / remote clients where raw host roots are not
 *   transmitted to preserve non-owner path privacy), absolute paths match the last
 *   `/<folderLabel>/` boundary and rely on the host's `projects.files.read` / `listDir` ACL and
 *   `resolveSafeProjectPath` enforcement to validate existence and access.
 * - Relative paths (not starting with `/`, `~/`, or a Windows drive letter) are normalized
 *   directly against the project root.
 */
export function resolveProjectFileLinkCandidate(params: {
  rawPath: string;
  projectRootPath?: string;
  folderLabel?: string;
}): ResolvedProjectFileLink | null {
  let raw = params.rawPath.trim();
  if (!raw) return null;

  let lineNumber: number | undefined;
  let lineEnd: number | undefined;

  if (/^sandbox:/i.test(raw)) {
    raw = raw.slice('sandbox:'.length);
    if (raw.startsWith('//')) raw = raw.replace(/^\/+/, '/');
    const hashMatch = HASH_LINE_RE.exec(raw);
    if (hashMatch) {
      const n = Number.parseInt(hashMatch[1]!, 10);
      if (Number.isInteger(n) && n >= 1) lineNumber = n;
      const e = hashMatch[2] ? Number.parseInt(hashMatch[2], 10) : undefined;
      if (e && lineNumber && e >= lineNumber) lineEnd = e;
      raw = raw.slice(0, hashMatch.index);
    }
    raw = safeDecode(raw);
    if (/^\/[A-Za-z]:\//.test(raw)) raw = raw.slice(1);
  } else if (/^file:\/\//i.test(raw)) {
    try {
      const parsed = new URL(raw);
      const hashMatch = HASH_LINE_RE.exec(parsed.hash);
      if (hashMatch) {
        const n = Number.parseInt(hashMatch[1]!, 10);
        if (Number.isInteger(n) && n >= 1) lineNumber = n;
        const e = hashMatch[2] ? Number.parseInt(hashMatch[2], 10) : undefined;
        if (e && lineNumber && e >= lineNumber) lineEnd = e;
      }
      raw = safeDecode(parsed.pathname);
      if (/^\/[A-Za-z]:\//.test(raw)) raw = raw.slice(1);
    } catch {
      return null;
    }
  } else {
    const hashMatch = HASH_LINE_RE.exec(raw);
    if (hashMatch) {
      const n = Number.parseInt(hashMatch[1]!, 10);
      if (Number.isInteger(n) && n >= 1) lineNumber = n;
      const e = hashMatch[2] ? Number.parseInt(hashMatch[2], 10) : undefined;
      if (e && lineNumber && e >= lineNumber) lineEnd = e;
      raw = raw.slice(0, hashMatch.index);
    }
  }

  if (raw === '～' || raw.startsWith('～/') || raw.startsWith('～\\')) {
    raw = `~${raw.slice(1)}`;
  }
  raw = normalizeSlashes(raw);

  if (lineNumber === undefined) {
    const colonMatch = COLON_LINE_RE.exec(raw);
    if (colonMatch) {
      const beforeColon = raw.slice(0, colonMatch.index);
      // Avoid misinterpreting a bare Windows drive prefix like `C:` as a line suffix.
      if (beforeColon && !/^[A-Za-z]$/.test(beforeColon)) {
        const n = Number.parseInt(colonMatch[1]!, 10);
        if (Number.isInteger(n) && n >= 1) {
          lineNumber = n;
          const e = colonMatch[2] ? Number.parseInt(colonMatch[2], 10) : undefined;
          if (e && e >= n) lineEnd = e;
          raw = beforeColon;
        }
      }
    }
  }

  const isExplicitDir = raw.endsWith('/');
  const trimmed = stripTrailingSlashes(raw);
  if (!trimmed) return null;

  // Explicit project-relative sentinel (`file:///__tidehand_project__/...`) emitted by the
  // remote projector for spaced/special-character project paths without leaking host root paths.
  const REMOTE_PROJECT_SENTINEL = '/__tidehand_project__';
  if (trimmed === REMOTE_PROJECT_SENTINEL || trimmed.startsWith(`${REMOTE_PROJECT_SENTINEL}/`)) {
    const tail = trimmed === REMOTE_PROJECT_SENTINEL ? '' : trimmed.slice(REMOTE_PROJECT_SENTINEL.length + 1);
    const relPath = validateAndNormalizeRelPath(tail);
    if (relPath === null) return null;
    return {
      relPath,
      isExplicitDir: isExplicitDir || relPath === '',
      ...(lineNumber !== undefined ? { lineNumber } : {}),
      ...(lineEnd !== undefined ? { lineEnd } : {}),
    };
  }

  const isAbsoluteOrHome = trimmed.startsWith('/') || trimmed.startsWith('~/') || WINDOWS_DRIVE_RE.test(trimmed);

  // 1. Relative path: normalize directly against project root.
  if (!isAbsoluteOrHome) {
    const relPath = validateAndNormalizeRelPath(trimmed);
    if (relPath === null) return null;
    return {
      relPath,
      isExplicitDir: isExplicitDir || relPath === '',
      ...(lineNumber !== undefined ? { lineNumber } : {}),
      ...(lineEnd !== undefined ? { lineEnd } : {}),
    };
  }

  // 2. Absolute path with known `projectRootPath`: strict prefix match.
  const rootRaw = params.projectRootPath?.trim();
  if (rootRaw) {
    const normRoot = stripTrailingSlashes(normalizeSlashes(rootRaw));
    if (normRoot) {
      const cmpTrimmed = normalizeMacPrivateAlias(trimmed);
      const cmpRoot = normalizeMacPrivateAlias(normRoot);
      const lowerTrimmed = cmpTrimmed.toLowerCase();
      const lowerRoot = cmpRoot.toLowerCase();
      if (lowerTrimmed === lowerRoot) {
        return {
          relPath: '',
          isExplicitDir: true,
          ...(lineNumber !== undefined ? { lineNumber } : {}),
          ...(lineEnd !== undefined ? { lineEnd } : {}),
        };
      }
      if (lowerTrimmed.startsWith(`${lowerRoot}/`)) {
        const tail = cmpTrimmed.slice(cmpRoot.length + 1);
        const relPath = validateAndNormalizeRelPath(tail);
        if (relPath === null) return null;
        return {
          relPath,
          isExplicitDir: isExplicitDir || relPath === '',
          ...(lineNumber !== undefined ? { lineNumber } : {}),
          ...(lineEnd !== undefined ? { lineEnd } : {}),
        };
      }
      // Strictly outside known projectRootPath -> do not fall through to folderLabel heuristics.
      return null;
    }
  }

  // 3. Remote client fallback using sanitized `folderLabel` segment boundary.
  const folderLabel = params.folderLabel?.trim()
    ? stripTrailingSlashes(normalizeSlashes(params.folderLabel.trim()))
    : '';
  if (!folderLabel || folderLabel.includes('/')) return null;

  const segments = trimmed.split('/');
  const lowerLabel = folderLabel.toLowerCase();
  let matchedIndex = -1;
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    if (segments[i]!.toLowerCase() === lowerLabel) {
      matchedIndex = i;
      break;
    }
  }
  if (matchedIndex < 0) return null;

  const tailSegments = segments.slice(matchedIndex + 1);
  if (tailSegments.length === 0) {
    return {
      relPath: '',
      isExplicitDir: true,
      ...(lineNumber !== undefined ? { lineNumber } : {}),
      ...(lineEnd !== undefined ? { lineEnd } : {}),
    };
  }
  const relPath = validateAndNormalizeRelPath(tailSegments.join('/'));
  if (relPath === null) return null;
  return {
    relPath,
    isExplicitDir: isExplicitDir || relPath === '',
    ...(lineNumber !== undefined ? { lineNumber } : {}),
  };
}
