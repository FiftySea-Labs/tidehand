/**
 * Pure, zero-dependency parser for local/workspace file references shared across
 * Desktop, Mobile, and Host file resolvers.
 *
 * Normalizes `file://`, `sandbox:/`, Windows drive paths, full-width CJK tilde (`～/`),
 * and extracts optional `:line(:col)` / `:start-end` / `#L<line>` anchors while rejecting
 * unsafe control characters, remote UNC authorities, and encoded separator injection.
 */

export interface ParsedLocalFileTarget {
  /** Normalized POSIX-style path (Windows drive preserved as `C:/...`), with line suffix stripped. */
  cleanPath: string;
  /** True for POSIX `/...` or Windows drive `C:/...` paths. */
  isAbsolute: boolean;
  /** True for `~` or `~/...` home-relative paths. */
  isHomeRelative: boolean;
  /** True when the original path ended with a directory slash (e.g. `src/components/`). */
  isExplicitDir: boolean;
  /** True when parsed from an explicit `file://` or `sandbox:` scheme. */
  isExplicitScheme: boolean;
  /** Optional 1-based start line extracted from `:line` or `#L<line>`. */
  lineStart?: number;
  /** Optional 1-based end line extracted from `:start-end` or `#L<start>-L<end>`. */
  lineEnd?: number;
  /** Optional 1-based column extracted from `:line:col` or `#L<line>C<col>`. */
  col?: number;
  /** Original trimmed input string. */
  rawInput: string;
}

const WINDOWS_DRIVE_RE = /^[A-Za-z]:\//;
const HASH_LINE_RE = /^#L([1-9]\d*)(?:C([1-9]\d*))?(?:-L?([1-9]\d*)(?:C[1-9]\d*)?)?$/i;
const COLON_LINE_RE = /^(.*?):([1-9]\d*)(?::([1-9]\d*))?(?:-([1-9]\d*)(?::[1-9]\d*)?)?$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const ENCODED_SEP_RE = /%(?:2f|5c|00)/i;
const REMOTE_RELATIVE_SENTINELS = ['/__tidehand_project__', '/__tidehand_workspace__'] as const;

const DANGEROUS_EXECUTABLE_EXTS = new Set([
  'exe',
  'msi',
  'bat',
  'cmd',
  'com',
  'scr',
  'vbs',
  'vbe',
  'jse',
  'wsf',
  'hta',
  'ps1',
  'reg',
  'lnk',
  'sh',
  'command',
  'dmg',
  'pkg',
  'app',
  'apk',
  'aab',
  'ipa',
  'deb',
  'rpm',
  'appimage',
  'jar',
]);

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function parsePositiveInt(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const n = Number.parseInt(raw, 10);
  return Number.isSafeInteger(n) && n >= 1 ? n : undefined;
}

function extractHashAnchor(hash: string): { lineStart?: number; lineEnd?: number; col?: number } | null {
  const m = HASH_LINE_RE.exec(hash);
  if (!m) return null;
  const lineStart = parsePositiveInt(m[1]);
  if (!lineStart) return null;
  const col = parsePositiveInt(m[2]);
  const rawEnd = parsePositiveInt(m[3]);
  const lineEnd = rawEnd && rawEnd >= lineStart ? rawEnd : undefined;
  return {
    lineStart,
    ...(lineEnd !== undefined ? { lineEnd } : {}),
    ...(col !== undefined ? { col } : {}),
  };
}

function extractColonAnchor(pathStr: string): {
  basePath: string;
  lineStart?: number;
  lineEnd?: number;
  col?: number;
} {
  const m = COLON_LINE_RE.exec(pathStr);
  if (!m?.[1] || !m[2]) return { basePath: pathStr };
  // Never misinterpret a bare Windows drive prefix like `C:` as a line suffix.
  if (/^[A-Za-z]$/.test(m[1])) return { basePath: pathStr };
  const lineStart = parsePositiveInt(m[2]);
  if (!lineStart) return { basePath: pathStr };
  const col = parsePositiveInt(m[3]);
  const rawEnd = parsePositiveInt(m[4]);
  const lineEnd = rawEnd && rawEnd >= lineStart ? rawEnd : undefined;
  return {
    basePath: m[1],
    lineStart,
    ...(lineEnd !== undefined ? { lineEnd } : {}),
    ...(col !== undefined ? { col } : {}),
  };
}

/**
 * Formats an optional 1-based line anchor into canonical `:42` or `:42-58` suffix notation.
 */
export function formatLocalFileLineSuffix(lineStart?: number, lineEnd?: number): string | undefined {
  if (!lineStart || !Number.isInteger(lineStart) || lineStart < 1) return undefined;
  if (lineEnd && Number.isInteger(lineEnd) && lineEnd > lineStart) {
    return `:${lineStart}-${lineEnd}`;
  }
  return `:${lineStart}`;
}

/**
 * Parses a local/workspace file reference from a Markdown link, `@file` mention, or user click.
 * Returns `null` when the input is empty, unsafe, a web URL, or an invalid scheme.
 */
export function parseLocalFileTarget(raw: string | null | undefined): ParsedLocalFileTarget | null {
  const rawInput = (raw ?? '').trim();
  if (!rawInput || CONTROL_CHAR_RE.test(rawInput)) return null;

  let working = rawInput;
  let isExplicitScheme = false;
  let lineStart: number | undefined;
  let lineEnd: number | undefined;
  let col: number | undefined;

  // 1. Handle `sandbox:/...` links emitted by sandboxed code-execution runtimes.
  if (/^sandbox:/i.test(working)) {
    isExplicitScheme = true;
    working = working.slice('sandbox:'.length);
    if (working.startsWith('//')) {
      working = working.replace(/^\/+/, '/');
    }
    if (ENCODED_SEP_RE.test(working)) return null;
    const hashIdx = working.indexOf('#');
    if (hashIdx >= 0) {
      const anchor = extractHashAnchor(working.slice(hashIdx));
      if (anchor) {
        lineStart = anchor.lineStart;
        lineEnd = anchor.lineEnd;
        col = anchor.col;
      }
      working = working.slice(0, hashIdx);
    }
    const queryIdx = working.indexOf('?');
    if (queryIdx >= 0) working = working.slice(0, queryIdx);
    working = safeDecodeURIComponent(working);
    if (/^\/[A-Za-z]:[\\/]/.test(working)) working = working.slice(1);
  } else if (/^file:\/\//i.test(working)) {
    // 2. Handle `file://` URLs (reject non-local remote/UNC host authorities).
    isExplicitScheme = true;
    try {
      const parsed = new URL(working);
      const host = parsed.hostname.toLowerCase();
      if (host && host !== 'localhost') return null;
      if (ENCODED_SEP_RE.test(parsed.pathname)) return null;
      if (parsed.hash) {
        const anchor = extractHashAnchor(parsed.hash);
        if (anchor) {
          lineStart = anchor.lineStart;
          lineEnd = anchor.lineEnd;
          col = anchor.col;
        }
      }
      working = safeDecodeURIComponent(parsed.pathname);
      if (/^\/[A-Za-z]:\//.test(working)) working = working.slice(1);
    } catch {
      return null;
    }
  }

  if (CONTROL_CHAR_RE.test(working)) return null;

  // Normalize full-width IME tilde (`～/` -> `~/`) and backslashes.
  if (working === '～' || working.startsWith('～/') || working.startsWith('～\\')) {
    working = `~${working.slice(1)}`;
  }
  working = working.normalize('NFC').replace(/\\/g, '/');

  // Strip extended Windows namespace prefix `//?/` if present.
  if (working.startsWith('//?/')) {
    working = working.slice(4);
  }

  if (!isExplicitScheme) {
    if (working.startsWith('//') || working.startsWith('#')) return null;

    const hashIdx = working.indexOf('#');
    if (hashIdx >= 0) {
      const anchor = extractHashAnchor(working.slice(hashIdx));
      if (!anchor) return null;
      lineStart = anchor.lineStart;
      lineEnd = anchor.lineEnd;
      col = anchor.col;
      working = working.slice(0, hashIdx);
    }
  }

  if (lineStart === undefined) {
    const colon = extractColonAnchor(working);
    working = colon.basePath;
    lineStart = colon.lineStart;
    lineEnd = colon.lineEnd;
    col = colon.col;
  }

  // Reject non-file URI schemes (e.g. `https:`, `mailto:`, `javascript:`) while keeping Windows drives (`C:/...`).
  if (!WINDOWS_DRIVE_RE.test(working) && /^[a-z][a-z0-9+.-]*:/i.test(working)) {
    return null;
  }

  let isExplicitDir = working.endsWith('/') && working.length > 1;
  let cleanPath = isExplicitDir ? working.replace(/\/+$/, '') : working;
  if (!cleanPath || CONTROL_CHAR_RE.test(cleanPath)) return null;

  // Strip remote-projected relative sentinels (`file:///__tidehand_project__/...` or
  // `file:///__tidehand_workspace__/...`, including post-`classifyInlineLink` decoded forms)
  // back into safe relative workspace/project paths.
  let strippedRemoteSentinel = false;
  for (const sentinel of REMOTE_RELATIVE_SENTINELS) {
    if (cleanPath === sentinel) {
      cleanPath = '.';
      isExplicitDir = true;
      strippedRemoteSentinel = true;
      break;
    }
    if (cleanPath.startsWith(`${sentinel}/`)) {
      const tail = cleanPath.slice(sentinel.length + 1).replace(/^\/+/, '');
      if (!tail) {
        cleanPath = '.';
        isExplicitDir = true;
      } else {
        cleanPath = tail;
      }
      strippedRemoteSentinel = true;
      break;
    }
  }

  const isHomeRelative = cleanPath === '~' || cleanPath.startsWith('~/');
  const isAbsolute = cleanPath.startsWith('/') || WINDOWS_DRIVE_RE.test(cleanPath);

  // Remote relative sentinels must NEVER elevate into absolute or home-relative host paths.
  if (strippedRemoteSentinel && (isAbsolute || isHomeRelative)) {
    return null;
  }

  // Reject `..` traversal in relative paths (absolute paths are validated via realpath containment on the host).
  if (!isAbsolute && !isHomeRelative) {
    const segments = cleanPath.split('/');
    if (segments.some((seg) => seg === '..')) return null;
  }

  return {
    cleanPath,
    isAbsolute,
    isHomeRelative,
    isExplicitDir,
    isExplicitScheme,
    ...(lineStart !== undefined ? { lineStart } : {}),
    ...(lineEnd !== undefined ? { lineEnd } : {}),
    ...(col !== undefined ? { col } : {}),
    rawInput,
  };
}

/**
 * Returns true when a filename or path refers to an executable, script, installer, or
 * macOS `.app` bundle that must NEVER be launched via `shell.openPath` on click
 * (always downgrade to `shell.showItemInFolder` instead).
 */
export function isDangerousExecutableFileName(nameOrPath: string): boolean {
  const normalized = nameOrPath.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalized) return false;
  const leaf = normalized.slice(normalized.lastIndexOf('/') + 1).toLowerCase();
  const dot = leaf.lastIndexOf('.');
  if (dot <= 0 || dot === leaf.length - 1) return false;
  const ext = leaf.slice(dot + 1);
  return DANGEROUS_EXECUTABLE_EXTS.has(ext);
}
