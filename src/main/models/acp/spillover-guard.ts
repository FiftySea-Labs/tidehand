import { lstatSync, realpathSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, relative } from 'node:path';
import type { Data } from '../../../shared/host';
import { isSensitiveCredentialPath, resolveTargetPathFailClosed } from '../acp-sandbox';
import { record } from '../types';
import { ACP_PATH_INPUT_KEYS, extractAcpToolPaths, nonEmptyStr } from './protocol';

export type SpilloverReadOnlyRoot = {
  /** Trusted base directory whose canonical realpath anchors `relativeDir`. */
  baseDir: string;
  /** Expected relative subdirectory under `baseDir`; every intermediate segment must be symlink-free. */
  relativeDir: string;
};

const SPILLOVER_READ_TOOL_RE = /^(?:read_file|view_file|read)$/iu;
const TITLE_FILE_PREFIX_RE = /^File\s+(.+)$/u;
const ALLOWED_READ_META_KEYS = new Set([
  'startline',
  'start_line',
  'endline',
  'end_line',
  'byteoffset',
  'byte_offset',
  'offset',
  'limit',
  'maxchars',
  'max_chars',
  'maxbytes',
  'max_bytes',
  'pages',
  'line',
  'lines',
  'encoding',
  'toolsummary',
  'waitforprevioustools',
]);
const SPILLOVER_DENIED_BASENAMES = new Set([
  'antigravity-oauth-token',
  'acp_token.json',
  'settings.json',
  'mcp_config.json',
]);

function isPlainRecord(value: unknown): value is Data {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function collectExplicitToolNames(params: Data): string[] {
  const toolCall = record(params.toolCall);
  const meta = record(toolCall._meta);
  const dshMeta = record(meta.deepseekHarness);
  return [dshMeta.toolName, toolCall.name, params.toolName, params.name]
    .map(nonEmptyStr)
    .filter((value): value is string => Boolean(value));
}

function validateReadOnlyInputRecord(input: Data): boolean {
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    const isAllowedPath = ACP_PATH_INPUT_KEYS.has(lower) && typeof value === 'string' && value.trim().length > 0;
    const isAllowedMeta =
      ALLOWED_READ_META_KEYS.has(lower) &&
      (typeof value === 'number' || typeof value === 'string' || typeof value === 'boolean');
    if (!isAllowedPath && !isAllowedMeta) {
      return false;
    }
  }
  return true;
}

function hasAnyDefinedKey(input: Data): boolean {
  return Object.values(input).some((value) => value !== undefined);
}

function hasPathTraversalSegment(relativeDir: string): boolean {
  const normalized = relativeDir.replace(/\\/gu, '/');
  return normalized.split('/').some((seg) => seg === '' || seg === '.' || seg === '..');
}

function resolveAnchoredSpilloverRoot(spec: SpilloverReadOnlyRoot): string | null {
  const baseDir = spec.baseDir.trim();
  const relativeDir = spec.relativeDir.trim();
  if (!baseDir || !relativeDir || baseDir.includes('\0') || relativeDir.includes('\0')) {
    return null;
  }
  if (isAbsolute(relativeDir) || hasPathTraversalSegment(relativeDir)) {
    return null;
  }

  let realBase: string;
  try {
    realBase = realpathSync(baseDir);
  } catch {
    return null;
  }

  const expectedDir = join(realBase, relativeDir);
  try {
    const lst = lstatSync(expectedDir);
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      return null;
    }
    const realDir = realpathSync(expectedDir);
    const compareExpected = process.platform === 'win32' ? expectedDir.toLowerCase() : expectedDir;
    const compareReal = process.platform === 'win32' ? realDir.toLowerCase() : realDir;
    if (relative(compareExpected, compareReal) !== '') {
      return null;
    }
    return realDir;
  } catch {
    return null;
  }
}

function isStrictDescendant(root: string, target: string): boolean {
  const compareRoot = process.platform === 'win32' ? root.toLowerCase() : root;
  const compareTarget = process.platform === 'win32' ? target.toLowerCase() : target;
  const rel = relative(compareRoot, compareTarget);
  return rel !== '' && rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\') && !isAbsolute(rel);
}

function isDeniedSpilloverBasename(filePath: string): boolean {
  const base = basename(filePath).toLowerCase();
  return SPILLOVER_DENIED_BASENAMES.has(base);
}

/**
 * Verifies whether an ACP `session/request_permission` payload is a strictly scoped,
 * read-only regular-file read inside one of the current ACP session's anchored
 * tool-output spillover directories.
 *
 * Fails closed on:
 * - missing/non-read `kind` or conflicting non-read explicit tool names;
 * - non-object `rawInput`/`args` or any key outside the strict read-only allowlist;
 * - symlink hops anywhere between `baseDir` and `relativeDir`, or escaping target symlinks;
 * - directories, non-existent files, sensitive credential paths, and OAuth token basenames.
 */
export function isAuthorizedSpilloverReadPermission(
  params: Data,
  spilloverRoots: readonly SpilloverReadOnlyRoot[],
  cwd: string,
): boolean {
  if (!spilloverRoots.length) return false;

  const toolCall = record(params.toolCall);
  const kind = nonEmptyStr(toolCall.kind)?.toLowerCase();
  if (kind !== 'read') return false;

  const explicitNames = collectExplicitToolNames(params);
  if (explicitNames.length > 0) {
    if (explicitNames.some((name) => !SPILLOVER_READ_TOOL_RE.test(name))) return false;
  } else {
    const title = nonEmptyStr(toolCall.title);
    if (!title || (!SPILLOVER_READ_TOOL_RE.test(title) && !TITLE_FILE_PREFIX_RE.test(title))) {
      return false;
    }
  }

  if (toolCall.rawInput !== undefined && !isPlainRecord(toolCall.rawInput)) return false;
  if (toolCall.args !== undefined && !isPlainRecord(toolCall.args)) return false;

  const rawInput = isPlainRecord(toolCall.rawInput) ? toolCall.rawInput : {};
  const argsInput = isPlainRecord(toolCall.args) ? toolCall.args : {};
  if (!validateReadOnlyInputRecord(rawInput) || !validateReadOnlyInputRecord(argsInput)) {
    return false;
  }

  let paths = extractAcpToolPaths(params);
  if (paths.length === 0) {
    if (hasAnyDefinedKey(rawInput) || hasAnyDefinedKey(argsInput)) return false;
    const title = nonEmptyStr(toolCall.title);
    const match = title ? TITLE_FILE_PREFIX_RE.exec(title) : null;
    const candidate = match?.[1]?.trim();
    if (candidate) {
      paths = [candidate];
    }
  }
  if (paths.length === 0) return false;

  const anchoredRoots: string[] = [];
  for (const spec of spilloverRoots) {
    const resolvedRoot = resolveAnchoredSpilloverRoot(spec);
    if (resolvedRoot) anchoredRoots.push(resolvedRoot);
  }
  if (anchoredRoots.length === 0) return false;

  for (const rawTarget of paths) {
    if (
      !rawTarget ||
      rawTarget.includes('\0') ||
      isSensitiveCredentialPath(rawTarget) ||
      isDeniedSpilloverBasename(rawTarget)
    ) {
      return false;
    }
    const resolved = resolveTargetPathFailClosed(rawTarget, cwd);
    if (!resolved || isSensitiveCredentialPath(resolved) || isDeniedSpilloverBasename(resolved)) {
      return false;
    }
    if (!anchoredRoots.some((root) => isStrictDescendant(root, resolved))) {
      return false;
    }
    try {
      const st = statSync(resolved);
      if (!st.isFile()) return false;
    } catch {
      return false;
    }
  }

  return true;
}
