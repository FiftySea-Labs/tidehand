import { existsSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import type { Data } from '../../../shared/host';
import { isSensitiveCredentialPath, resolveTargetPathFailClosed } from '../acp-sandbox';
import { record } from '../types';
import {
  ACP_PATH_COLLECTION_KEYS,
  ACP_PATH_INPUT_KEYS,
  extractAcpToolName,
  extractAcpToolPaths,
  nonEmptyStr,
} from './protocol';

const SPILLOVER_READ_TOOL_RE = /^(?:read_file|view_file|read)$/iu;
const TITLE_FILE_PREFIX_RE = /^File\s+(.+)$/u;
const COMMAND_ALIAS_KEYS = new Set(['commandline', 'command', 'cmd']);
const MUTATING_INPUT_KEYS = new Set(['content', 'edits', 'patch']);

function extractExplicitToolName(params: Data): string | undefined {
  const toolCall = record(params.toolCall);
  const meta = record(toolCall._meta);
  const dshMeta = record(meta.deepseekHarness);
  return (
    nonEmptyStr(dshMeta.toolName) ??
    nonEmptyStr(toolCall.name) ??
    nonEmptyStr(params.toolName) ??
    nonEmptyStr(params.name)
  );
}

function hasAnyKey(input: Data, keys: ReadonlySet<string>): boolean {
  return Object.entries(input).some(([k, v]) => v !== undefined && keys.has(k.toLowerCase()));
}

function hasServerNameKey(input: Data): boolean {
  return Object.entries(input).some(([k, v]) => k.toLowerCase() === 'servername' && Boolean(nonEmptyStr(v)));
}

function normalizeSpilloverRoot(dir: string): string | null {
  const trimmed = dir.trim();
  if (!trimmed || trimmed.includes('\0')) return null;
  if (existsSync(trimmed)) {
    try {
      return realpathSync(trimmed);
    } catch {
      return null;
    }
  }
  return resolveTargetPathFailClosed(trimmed, '/') ?? resolve(trimmed);
}

function isStrictDescendant(root: string, target: string): boolean {
  const compareRoot = process.platform === 'win32' ? root.toLowerCase() : root;
  const compareTarget = process.platform === 'win32' ? target.toLowerCase() : target;
  const rel = relative(compareRoot, compareTarget);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

/**
 * Verifies whether an ACP `session/request_permission` payload is a strictly scoped,
 * read-only regular-file read inside one of the current ACP session's tool-output
 * spillover directories (e.g., runtime-managed oversized tool result files).
 *
 * Fails closed on missing/non-read kinds, mutating or shell arguments, directories,
 * dangling or escaping symlinks, sensitive credential paths, and sibling directories.
 */
export function isAuthorizedSpilloverReadPermission(
  params: Data,
  spilloverDirs: readonly string[],
  cwd: string,
): boolean {
  if (!spilloverDirs.length) return false;

  const toolCall = record(params.toolCall);
  const kind = nonEmptyStr(toolCall.kind)?.toLowerCase();
  if (kind !== 'read') return false;

  const explicitName = extractExplicitToolName(params);
  const requestedName = extractAcpToolName(params);
  if (explicitName && !SPILLOVER_READ_TOOL_RE.test(explicitName)) return false;
  if (!requestedName || !SPILLOVER_READ_TOOL_RE.test(requestedName)) return false;

  const rawInput = record(toolCall.rawInput);
  const argsInput = record(toolCall.args);
  if (
    hasAnyKey(rawInput, COMMAND_ALIAS_KEYS) ||
    hasAnyKey(argsInput, COMMAND_ALIAS_KEYS) ||
    hasAnyKey(rawInput, MUTATING_INPUT_KEYS) ||
    hasAnyKey(argsInput, MUTATING_INPUT_KEYS) ||
    hasServerNameKey(rawInput) ||
    hasServerNameKey(argsInput)
  ) {
    return false;
  }

  let paths = extractAcpToolPaths(params);
  if (paths.length === 0) {
    // Only fall back to a `File <path>` title when neither `rawInput` nor `args` carried path/collection keys.
    const hasPathKeys =
      hasAnyKey(rawInput, ACP_PATH_INPUT_KEYS) ||
      hasAnyKey(rawInput, ACP_PATH_COLLECTION_KEYS) ||
      hasAnyKey(argsInput, ACP_PATH_INPUT_KEYS) ||
      hasAnyKey(argsInput, ACP_PATH_COLLECTION_KEYS);
    if (hasPathKeys) return false;
    const title = nonEmptyStr(toolCall.title);
    const match = title ? TITLE_FILE_PREFIX_RE.exec(title) : null;
    const candidate = match?.[1]?.trim();
    if (candidate) {
      paths = [candidate];
    }
  }
  if (paths.length === 0) return false;

  const normalizedRoots: string[] = [];
  for (const dir of spilloverDirs) {
    const normalized = normalizeSpilloverRoot(dir);
    if (normalized) normalizedRoots.push(normalized);
  }
  if (normalizedRoots.length === 0) return false;

  for (const rawTarget of paths) {
    if (!rawTarget || rawTarget.includes('\0') || isSensitiveCredentialPath(rawTarget)) {
      return false;
    }
    const resolved = resolveTargetPathFailClosed(rawTarget, cwd);
    if (!resolved || isSensitiveCredentialPath(resolved)) {
      return false;
    }
    if (!normalizedRoots.some((root) => isStrictDescendant(root, resolved))) {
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
