import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import type { FileDiffPreview } from '@tidehand/remote-protocol';
import { structuredPatch } from 'diff';
import { z } from 'zod';
import { HostError, type Data, type Execution, type Item, type Run, type Store } from '../../shared/host';
import { getBotGrantMode, type PrincipalAclPolicy } from '../remote/acl';
import { isDefaultBotWorkspace } from './bot-workspace';
import { extractPdfText } from './pdf-extract';
import { isSensitiveWorkspacePath, type TurnChanges } from './turn-changes';
import { readBoundedFile, within } from './skills';
import { defineBuiltinTool, parseToolArguments, type BuiltinToolSpec } from './tool-registry';
import { isExternalGroupChannel, isNonOwnerRun, isTrustedOwnerBypass } from './trusted-policy';

const MAX_READ_BYTES = 64_000;
const MAX_CONTROLLED_WRITE_BYTES = 2 * 1024 * 1024;
const MAX_IMAGE_FILE_BYTES = 8 * 1024 * 1024;
const MAX_IMAGE_DATA_URL_BYTES = 2 * 1024 * 1024;
const MAX_SEARCH_FILE_BYTES = 1_024 * 1024;
const MAX_SEARCH_RESPONSE_BYTES = 131_072;
const MAX_LIST_RESPONSE_BYTES = 8_192;
const MAX_LIST_SCANNED = 400;
const MAX_SEARCH_SCANNED_FILES = 250;

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'out',
  '.vite',
  '.next',
  '.worktree',
  '.DS_Store',
  '.turbo',
  'coverage',
]);

const SECRET_TOKEN_PATTERN =
  /\b(?:sk-[a-zA-Z0-9_-]{16,}|gh[pousr]_[a-zA-Z0-9]{20,}|xox[baprs]-[a-zA-Z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|Bearer\s+[a-zA-Z0-9._-]{16,})\b/g;

function redactLine(line: string): string {
  return line.replace(SECRET_TOKEN_PATTERN, '[REDACTED]');
}

export type WorkspacePolicyInfo = {
  workspacePath?: string;
  readWorkspacePath?: string;
  policy: 'ask' | 'workspace_auto' | 'trusted';
  allowWorkspaceWrite: boolean;
  isEphemeralOutput?: boolean;
};

export type ReadGrantRow = {
  toolName: string;
  access: 'read' | 'write';
  resourcePath?: string;
  resourceIdentity?: string;
};

export function directoryIdentity(path: string): string {
  const info = statSync(path, { bigint: true });
  if (!info.isDirectory()) throw new HostError('INVALID_DIRECTORY');
  return `${String(info.dev)}:${String(info.ino)}`;
}

export function resolveExecutorWorkspace(
  store: Store,
  run: Run,
  principalPolicy?: PrincipalAclPolicy,
  dataRoot?: string,
  runOutputDir?: string,
): WorkspacePolicyInfo {
  const isBot = run.request.executor.kind === 'bot';
  const table = isBot ? 'bots' : 'flows';
  const entity = store.get<
    Item & {
      workspacePath?: string;
      permissionPolicy?: 'ask' | 'workspace_auto' | 'trusted';
      allowWorkspaceWrite?: boolean;
    }
  >(table, run.request.executor.id);
  let policy: WorkspacePolicyInfo['policy'] =
    entity?.permissionPolicy === 'workspace_auto' || entity?.permissionPolicy === 'trusted'
      ? entity.permissionPolicy
      : 'ask';
  const workspacePath =
    typeof entity?.workspacePath === 'string' && entity.workspacePath.trim() ? entity.workspacePath : undefined;
  const isNonOwner = isNonOwnerRun(run, principalPolicy);

  // SEC-03: Non-owner runs (remote members or non-owner IM DMs) may NEVER inherit `trusted` or `workspace_auto`
  // on shared BOTs/Flows. Only a dedicated remote BOT using its isolated default workspace with explicit owner
  // permission keeps `workspace_auto`.
  if (isNonOwner) {
    const dedicatedDefaultSandbox =
      Boolean(principalPolicy) &&
      isBot &&
      getBotGrantMode(principalPolicy!, run.request.executor.id) === 'dedicated' &&
      Boolean(workspacePath && dataRoot && isDefaultBotWorkspace(dataRoot, run.request.executor.id, workspacePath)) &&
      principalPolicy!.capabilities.workspaceApplyUndo === true;
    policy = dedicatedDefaultSandbox && policy !== 'ask' ? 'workspace_auto' : 'ask';
  }

  const allowWorkspaceWrite = isBot
    ? Boolean(workspacePath)
    : Boolean(workspacePath && entity?.allowWorkspaceWrite === true);
  // P1: Flows without an explicit writable workspace receive an isolated run-scoped output directory
  // so they can write generated deliverables (reports, CSV, JSON, ZIP) and attach them via attach_file.
  if (!isBot && !allowWorkspaceWrite && runOutputDir && !isNonOwner) {
    return {
      workspacePath: runOutputDir,
      ...(workspacePath && policy !== 'ask' ? { readWorkspacePath: workspacePath } : {}),
      policy: 'workspace_auto',
      allowWorkspaceWrite: true,
      isEphemeralOutput: true,
    };
  }
  return { workspacePath, policy, allowWorkspaceWrite };
}

/**
 * Determines whether the current run is allowed to read files from its workspace
 * or authorized folders. Both BOTs and Flows gain bounded L0 read access to their
 * explicitly bound `workspacePath` (while writes remain strictly gated by
 * `allowWorkspaceWrite` and `permissionPolicy`), plus explicit folder grants and
 * run-scoped directory inputs.
 */
export function getRunReadFilePaths(execution: Execution): string[] {
  return Array.isArray(execution.prepared.metadata?.runReadFilePaths)
    ? (execution.prepared.metadata.runReadFilePaths as string[]).filter((p): p is string => typeof p === 'string')
    : [];
}

/**
 * Blocks hard-protected OS credential stores and TideHand's internal dataRoot
 * (SQLite DB, Vault, sibling BOT workspaces, other BOTs' attachments) while
 * permitting the executor's own workspace and explicitly authorized run attachments.
 */
export function isProtectedExternalPath(
  realPath: string,
  dataRoot?: string,
  ownWorkspacePath?: string,
  allowedReadFilePaths: readonly string[] = [],
): boolean {
  for (const allowed of allowedReadFilePaths) {
    try {
      if (realpathSync(resolve(allowed)) === realPath) return false;
    } catch {
      // Ignore stale attachment path.
    }
  }
  if (dataRoot) {
    try {
      const realDataRoot = realpathSync(dataRoot);
      if (within(realDataRoot, realPath)) {
        if (ownWorkspacePath) {
          try {
            if (within(realpathSync(ownWorkspacePath), realPath)) return false;
          } catch {
            // Fall through to block.
          }
        }
        return true;
      }
    } catch {
      // Ignore unavailable dataRoot.
    }
  }
  const normalized = realPath.replace(/\\/g, '/');
  const lowerSegments = normalized.toLowerCase().split('/').filter(Boolean);
  for (let i = 0; i < lowerSegments.length - 1; i++) {
    if (lowerSegments[i] === 'library' && lowerSegments[i + 1] === 'keychains') return true;
  }
  return isSensitiveWorkspacePath(normalized);
}

export function resolveRunReadFileTarget(
  requested: string,
  runReadFilePaths: readonly string[],
): { realPath: string; matchedRoot: { root: string; label: string } } | undefined {
  if (!runReadFilePaths.length || !isAbsolute(requested)) return undefined;
  let candidateReal: string;
  try {
    candidateReal = realpathSync(resolve(requested));
  } catch {
    return undefined;
  }
  for (const allowed of runReadFilePaths) {
    try {
      if (realpathSync(resolve(allowed)) === candidateReal) {
        return { realPath: candidateReal, matchedRoot: { root: dirname(candidateReal), label: 'attachments' } };
      }
    } catch {
      // Ignore missing/stale blob path.
    }
  }
  return undefined;
}

export function resolveTrustedExternalReadTarget(
  requested: string,
  ws: WorkspacePolicyInfo,
  run: Run,
  principalPolicy: PrincipalAclPolicy | undefined,
  dataRoot: string | undefined,
  runReadFilePaths: readonly string[] = [],
): { realPath: string; matchedRoot: { root: string; label: string } } | undefined {
  if (!isAbsolute(requested)) return undefined;
  const nonOwner = isNonOwnerRun(run, principalPolicy);
  const isGroupChannel = isExternalGroupChannel(run);
  if (!isTrustedOwnerBypass(ws.policy, { isGroupChannel, nonOwnerRun: nonOwner })) return undefined;
  let realPath: string;
  try {
    realPath = realpathSync(resolve(requested));
  } catch {
    throw new HostError('RESOURCE_UNREADABLE');
  }
  if (isProtectedExternalPath(realPath, dataRoot, ws.workspacePath, runReadFilePaths)) {
    throw new HostError('SENSITIVE_PATH_BLOCKED');
  }
  const info = statSync(realPath);
  const root = info.isDirectory() ? realPath : dirname(realPath);
  return { realPath, matchedRoot: { root, label: basename(root) || root } };
}

export function hasWorkspaceReadAccess(
  run: Run,
  ws: WorkspacePolicyInfo,
  hasReadGrant: boolean,
  runDirs: readonly string[],
  runReadFilePaths: readonly string[] = [],
  principalPolicy?: PrincipalAclPolicy,
): boolean {
  if (hasReadGrant || runDirs.length > 0 || runReadFilePaths.length > 0) return true;
  if (
    isTrustedOwnerBypass(ws.policy, {
      isGroupChannel: isExternalGroupChannel(run),
      nonOwnerRun: isNonOwnerRun(run, principalPolicy),
    })
  ) {
    return true;
  }
  if (ws.isEphemeralOutput) return Boolean(ws.readWorkspacePath);
  if (!ws.workspacePath) return false;
  return run.request.executor.kind === 'bot' || ws.policy !== 'ask';
}

export function resolveAuthorizedReadRoots(
  run: Run,
  ws: WorkspacePolicyInfo,
  activeGrants: readonly ReadGrantRow[],
  runDirs: readonly string[],
): Array<{ root: string; label: string }> {
  const seen = new Set<string>();
  const roots: Array<{ root: string; label: string }> = [];

  const pushRoot = (candidate: string | undefined, expectedIdentity?: string) => {
    if (!candidate) return;
    try {
      const real = realpathSync(candidate);
      if (expectedIdentity && directoryIdentity(real) !== expectedIdentity) return;
      if (!statSync(real).isDirectory()) return;
      if (seen.has(real)) return;
      seen.add(real);
      roots.push({ root: real, label: basename(real) || real });
    } catch {
      // Ignore unavailable directories.
    }
  };

  if (ws.workspacePath && (run.request.executor.kind === 'bot' || ws.policy !== 'ask')) {
    pushRoot(ws.workspacePath);
  }
  if (ws.readWorkspacePath) {
    pushRoot(ws.readWorkspacePath);
  }
  for (const grant of activeGrants) {
    if (grant.toolName === 'read_file' && grant.access === 'read' && grant.resourcePath) {
      pushRoot(grant.resourcePath, grant.resourceIdentity);
    }
  }
  for (const dir of runDirs) {
    pushRoot(dir);
  }
  return roots;
}

// ---------------------------------------------------------------------------
// Zod Tool Specifications
// ---------------------------------------------------------------------------

export const readFileSchema = z.strictObject({
  path: z.string().trim().min(1).max(4096),
  startLine: z.number().int().min(1).max(1_000_000).optional(),
  endLine: z.number().int().min(1).max(1_000_000).optional(),
});

export const readImageSchema = z.strictObject({
  path: z.string().trim().min(1).max(4096),
  includeDataUrl: z.boolean().optional(),
});

export const listFilesSchema = z.strictObject({
  directory: z.string().trim().min(1).max(4096).optional(),
  query: z.string().trim().min(1).max(160).optional(),
  maxDepth: z.number().int().min(1).max(4).optional(),
  limit: z.number().int().min(1).max(100).optional(),
});

export const searchFilesSchema = z.strictObject({
  query: z.string().trim().min(1).max(200),
  path: z.string().trim().min(1).max(4096).optional(),
  regex: z.boolean().optional(),
  limit: z.number().int().min(1).max(50).optional(),
});

export const writeFileSchema = z.strictObject({
  path: z.string().trim().min(1).max(4096),
  content: z.string(),
});

export const editFileSchema = z.strictObject({
  path: z.string().trim().min(1).max(4096),
  oldText: z.string().min(1),
  newText: z.string(),
  replaceAll: z.boolean().optional(),
});

export const READ_FILE_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'read_file',
  domain: 'workspace',
  description: 'Read text or PDF in workspace/authorized folder.',
  schema: readFileSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'direct',
});

export const READ_IMAGE_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'read_image',
  domain: 'workspace',
  description: 'Inspect local image in workspace/authorized folder.',
  schema: readImageSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'direct',
});

export const LIST_FILES_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'list_files',
  domain: 'workspace',
  description: 'List files in workspace or authorized folders.',
  schema: listFilesSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'direct',
});

export const SEARCH_FILES_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'search_files',
  domain: 'workspace',
  description: 'Search text files in workspace or authorized folders.',
  schema: searchFilesSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'direct',
});

export const WRITE_FILE_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'write_file',
  domain: 'workspace',
  description: 'Write UTF-8 file in workspace.',
  schema: writeFileSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L1_policy',
  exposure: 'direct',
});

export const EDIT_FILE_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'edit_file',
  domain: 'workspace',
  description: 'Replace snippet in workspace UTF-8 file.',
  schema: editFileSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  approvalTier: 'L1_policy',
  exposure: 'direct',
});

export const WORKSPACE_READ_SPECS: readonly BuiltinToolSpec[] = [
  READ_FILE_SPEC,
  READ_IMAGE_SPEC,
  LIST_FILES_SPEC,
  SEARCH_FILES_SPEC,
];

export const WORKSPACE_WRITE_SPECS: readonly BuiltinToolSpec[] = [WRITE_FILE_SPEC, EDIT_FILE_SPEC];

// ---------------------------------------------------------------------------
// Execution Handlers
// ---------------------------------------------------------------------------

function resolveScopedTarget(
  requested: string,
  ws: WorkspacePolicyInfo,
  roots: ReadonlyArray<{ root: string; label: string }>,
): { realPath: string; matchedRoot: { root: string; label: string } } {
  let candidatePath: string;
  if (isAbsolute(requested)) {
    candidatePath = resolve(requested);
  } else {
    if (!ws.workspacePath) throw new HostError('RESOURCE_OUT_OF_SCOPE');
    let realWorkspace: string;
    try {
      realWorkspace = realpathSync(ws.workspacePath);
    } catch {
      throw new HostError('RESOURCE_OUT_OF_SCOPE');
    }
    candidatePath = resolve(realWorkspace, requested);
    if (!within(realWorkspace, candidatePath)) throw new HostError('RESOURCE_OUT_OF_SCOPE');
  }

  let realPath: string;
  try {
    realPath = realpathSync(candidatePath);
  } catch {
    throw new HostError('RESOURCE_UNREADABLE');
  }

  const matchedRoot = roots.find((entry) => within(entry.root, realPath));
  if (!matchedRoot) {
    if (!isAbsolute(requested)) throw new HostError('RESOURCE_OUT_OF_SCOPE');
    throw new HostError('TOOL_PERMISSION_REQUIRED');
  }
  return { realPath, matchedRoot };
}

function isPdfTarget(realPath: string): boolean {
  if (extname(realPath).toLowerCase() === '.pdf') return true;
  try {
    const sample = readFileSync(realPath).subarray(0, 5).toString('latin1');
    return sample === '%PDF-';
  } catch {
    return false;
  }
}

function sliceBoundedText(
  fullText: string,
  startLine: number | undefined,
  endLine: number | undefined,
): { text: string; startLine?: number; endLine?: number; totalLines?: number; truncated: boolean } {
  const hasLineSlice = startLine !== undefined || endLine !== undefined;
  if (!hasLineSlice) {
    const truncated = Buffer.byteLength(fullText, 'utf8') > MAX_READ_BYTES;
    const text = truncated ? Buffer.from(fullText, 'utf8').subarray(0, MAX_READ_BYTES).toString('utf8') : fullText;
    return { text, truncated };
  }
  const lines = fullText.split(/\r?\n/);
  const start = Math.max(1, Math.min(lines.length || 1, startLine ?? 1));
  const end = Math.max(start, Math.min(lines.length, endLine ?? Math.min(lines.length, start + 249)));
  let slice = lines.slice(start - 1, end).join('\n');
  let truncated = end < lines.length;
  if (Buffer.byteLength(slice, 'utf8') > MAX_READ_BYTES) {
    slice = Buffer.from(slice, 'utf8').subarray(0, MAX_READ_BYTES).toString('utf8');
    truncated = true;
  }
  return {
    text: slice,
    startLine: start,
    endLine: end,
    totalLines: lines.length,
    truncated,
  };
}

const CODEX_PROFILE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODEX_SYSTEM_SKILL_READ_EXTS = new Set(['.md', '.txt']);

/**
 * Allows bounded read-only access to Codex bundled system skill docs inside
 * `<dataRoot>/model-runtimes/codex/<uuid>/skills/.system/` (e.g. `imagegen/SKILL.md`)
 * without exposing auth credentials, sessions, or SQLite state.
 */
function resolveCodexSystemSkillTarget(
  requested: string,
  dataRoot: string | undefined,
): { realPath: string; matchedRoot: { root: string; label: string } } | undefined {
  if (!dataRoot || !isAbsolute(requested)) return undefined;
  const ext = extname(requested).toLowerCase();
  if (!CODEX_SYSTEM_SKILL_READ_EXTS.has(ext)) return undefined;
  let codexBase: string;
  let realPath: string;
  try {
    codexBase = realpathSync(join(dataRoot, 'model-runtimes', 'codex'));
    realPath = realpathSync(resolve(requested));
  } catch {
    return undefined;
  }
  if (!within(codexBase, realPath)) return undefined;
  const relFromCodex = relative(codexBase, realPath).replace(/\\/g, '/');
  const parts = relFromCodex.split('/');
  if (parts.length < 4 || !CODEX_PROFILE_UUID_RE.test(parts[0]!) || parts[1] !== 'skills' || parts[2] !== '.system') {
    return undefined;
  }
  const systemRoot = join(codexBase, parts[0]!, 'skills', '.system');
  try {
    const realSystemRoot = realpathSync(systemRoot);
    if (!within(realSystemRoot, realPath)) return undefined;
    return { realPath, matchedRoot: { root: realSystemRoot, label: 'codex-system-skills' } };
  } catch {
    return undefined;
  }
}

export function executeReadFile(
  store: Store,
  execution: Execution,
  activeGrants: readonly ReadGrantRow[],
  rawInput: Data,
  principalPolicy?: PrincipalAclPolicy,
  dataRoot?: string,
): Data {
  const input = parseToolArguments(READ_FILE_SPEC.name, readFileSchema, rawInput, READ_FILE_SPEC.inputSchema);
  if (input.startLine !== undefined && input.endLine !== undefined && input.endLine < input.startLine) {
    throw new HostError('INVALID_TOOL_ARGUMENTS', {
      toolName: READ_FILE_SPEC.name,
      field: 'endLine',
      reason: 'endLine must be greater than or equal to startLine',
    });
  }

  const runOutputDir =
    typeof execution.prepared.metadata?.runOutputDir === 'string'
      ? execution.prepared.metadata.runOutputDir
      : undefined;
  const ws = resolveExecutorWorkspace(store, execution.run, principalPolicy, dataRoot, runOutputDir);
  const runDirs = Array.isArray(execution.prepared.metadata?.runDirectoryPaths)
    ? (execution.prepared.metadata.runDirectoryPaths as string[])
    : [];
  const runReadFilePaths = getRunReadFilePaths(execution);
  const roots = resolveAuthorizedReadRoots(execution.run, ws, activeGrants, runDirs);
  let target: { realPath: string; matchedRoot: { root: string; label: string } };
  let isAttachmentRead = false;
  try {
    target = resolveScopedTarget(input.path, ws, roots);
  } catch (error) {
    if (error instanceof HostError && error.code === 'TOOL_PERMISSION_REQUIRED') {
      const attachmentTarget = resolveRunReadFileTarget(input.path, runReadFilePaths);
      if (attachmentTarget) {
        target = attachmentTarget;
        isAttachmentRead = true;
      } else {
        const trustedTarget = resolveTrustedExternalReadTarget(
          input.path,
          ws,
          execution.run,
          principalPolicy,
          dataRoot,
          runReadFilePaths,
        );
        if (trustedTarget) {
          target = trustedTarget;
        } else {
          const codexSkillTarget = resolveCodexSystemSkillTarget(input.path, dataRoot);
          if (!codexSkillTarget) throw error;
          target = codexSkillTarget;
        }
      }
    } else {
      throw error;
    }
  }
  const { realPath, matchedRoot } = target;
  const rel = relative(matchedRoot.root, realPath).replace(/\\/g, '/');
  if (!rel || rel.startsWith('..') || (!isAttachmentRead && isSensitiveWorkspacePath(rel))) {
    throw new HostError('SENSITIVE_PATH_BLOCKED');
  }

  if (isPdfTarget(realPath)) {
    const extracted = extractPdfText(realPath);
    const sliced = sliceBoundedText(extracted.text, input.startLine, input.endLine);
    return {
      ...sliced,
      format: 'pdf',
      pageCount: extracted.pageCount,
      engine: extracted.engine,
      truncated: extracted.truncated || sliced.truncated,
    };
  }

  const hasLineSlice = input.startLine !== undefined || input.endLine !== undefined;
  if (!hasLineSlice) {
    return { text: readBoundedFile(realPath, matchedRoot.root, MAX_READ_BYTES) };
  }

  // For sliced reading, allow up to 1 MB source file and return a bounded slice (<= 64 KB).
  const fullText = readBoundedFile(realPath, matchedRoot.root, MAX_SEARCH_FILE_BYTES);
  return sliceBoundedText(fullText, input.startLine, input.endLine);
}

function inspectImageHeader(buf: Buffer): { mimeType: string; width?: number; height?: number } | null {
  // PNG: 89 50 4E 47 0D 0A 1A 0A, IHDR at bytes 16..24
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return { mimeType: 'image/png', width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  // GIF: GIF87a / GIF89a
  if (buf.length >= 10 && buf.subarray(0, 3).toString('ascii') === 'GIF') {
    const ver = buf.subarray(3, 6).toString('ascii');
    if (ver === '87a' || ver === '89a') {
      return { mimeType: 'image/gif', width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
    }
  }
  // WebP: RIFF....WEBP
  if (
    buf.length >= 30 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    const chunk = buf.subarray(12, 16).toString('ascii');
    if (chunk === 'VP8X' && buf.length >= 30) {
      const width = 1 + buf[24]! + (buf[25]! << 8) + (buf[26]! << 16);
      const height = 1 + buf[27]! + (buf[28]! << 8) + (buf[29]! << 16);
      return { mimeType: 'image/webp', width, height };
    }
    if (chunk === 'VP8 ' && buf.length >= 30) {
      return { mimeType: 'image/webp', width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    }
    if (chunk === 'VP8L' && buf.length >= 25) {
      const bits = buf.readUInt32LE(21);
      return { mimeType: 'image/webp', width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
    return { mimeType: 'image/webp' };
  }
  // JPEG: FF D8 FF
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    let offset = 2;
    while (offset + 8 < buf.length) {
      if (buf[offset] !== 0xff) break;
      const marker = buf[offset + 1]!;
      offset += 2;
      if (marker === 0xd8 || marker === 0x01) continue;
      if (marker === 0xd9 || marker === 0xda) break;
      const segLen = buf.readUInt16BE(offset);
      if (segLen < 2 || offset + segLen > buf.length) break;
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        const height = buf.readUInt16BE(offset + 3);
        const width = buf.readUInt16BE(offset + 5);
        return { mimeType: 'image/jpeg', width, height };
      }
      offset += segLen;
    }
    return { mimeType: 'image/jpeg' };
  }
  return null;
}

export function executeReadImage(
  store: Store,
  execution: Execution,
  activeGrants: readonly ReadGrantRow[],
  rawInput: Data,
  principalPolicy?: PrincipalAclPolicy,
  dataRoot?: string,
  allowedScreenshotPaths: readonly string[] = [],
): Data {
  const input = parseToolArguments(READ_IMAGE_SPEC.name, readImageSchema, rawInput, READ_IMAGE_SPEC.inputSchema);
  const runOutputDir =
    typeof execution.prepared.metadata?.runOutputDir === 'string'
      ? execution.prepared.metadata.runOutputDir
      : undefined;
  const ws = resolveExecutorWorkspace(store, execution.run, principalPolicy, dataRoot, runOutputDir);
  const runDirs = Array.isArray(execution.prepared.metadata?.runDirectoryPaths)
    ? [...(execution.prepared.metadata.runDirectoryPaths as string[])]
    : [];
  // Allow image inspection inside the run's isolated output directory even when the Flow/BOT
  // has no bound workspace folder.
  if (runOutputDir) runDirs.push(runOutputDir);

  const runReadFilePaths = getRunReadFilePaths(execution);
  const directAllowedFiles = [...allowedScreenshotPaths, ...runReadFilePaths];

  // Also allow inspecting exact managed browser screenshots captured during THIS run
  // and user-uploaded attachments bound to THIS run/session only.
  let matchedDirectFileRealPath: string | undefined;
  if (directAllowedFiles.length > 0 && isAbsolute(input.path)) {
    try {
      const candidateReal = realpathSync(resolve(input.path));
      for (const allowedPath of directAllowedFiles) {
        try {
          if (realpathSync(resolve(allowedPath)) === candidateReal) {
            matchedDirectFileRealPath = candidateReal;
            break;
          }
        } catch {
          // Ignore stale/deleted paths.
        }
      }
    } catch {
      // Fall through to standard scoped root resolution / RESOURCE_OUT_OF_SCOPE.
    }
  }

  let realPath: string;
  let rel: string;
  if (matchedDirectFileRealPath) {
    realPath = matchedDirectFileRealPath;
    rel = basename(realPath);
    if (!rel || isSensitiveWorkspacePath(rel)) {
      throw new HostError('SENSITIVE_PATH_BLOCKED');
    }
  } else {
    const roots = resolveAuthorizedReadRoots(execution.run, ws, activeGrants, runDirs);
    let scoped: { realPath: string; matchedRoot: { root: string; label: string } };
    try {
      scoped = resolveScopedTarget(input.path, ws, roots);
    } catch (error) {
      const trustedTarget =
        error instanceof HostError && error.code === 'TOOL_PERMISSION_REQUIRED'
          ? resolveTrustedExternalReadTarget(input.path, ws, execution.run, principalPolicy, dataRoot, runReadFilePaths)
          : undefined;
      if (!trustedTarget) throw error;
      scoped = trustedTarget;
    }
    realPath = scoped.realPath;
    rel = relative(scoped.matchedRoot.root, realPath).replace(/\\/g, '/');
    if (!rel || rel.startsWith('..') || isSensitiveWorkspacePath(rel)) {
      throw new HostError('SENSITIVE_PATH_BLOCKED');
    }
  }

  let info;
  try {
    info = statSync(realPath);
  } catch {
    throw new HostError('RESOURCE_UNREADABLE');
  }
  if (!info.isFile()) throw new HostError('RESOURCE_UNREADABLE');
  if (info.size > MAX_IMAGE_FILE_BYTES) {
    throw new HostError('FILE_TOO_LARGE', { maxBytes: MAX_IMAGE_FILE_BYTES });
  }

  const buf = readFileSync(realPath);
  const header = inspectImageHeader(buf);
  if (!header) {
    throw new HostError('UNSUPPORTED_IMAGE_FORMAT');
  }

  const sha256 = createHash('sha256').update(buf).digest('hex');
  const wantDataUrl = input.includeDataUrl !== false;
  const includeData = wantDataUrl && buf.length <= MAX_IMAGE_DATA_URL_BYTES;

  return {
    path: rel,
    mimeType: header.mimeType,
    ...(header.width !== undefined ? { width: header.width } : {}),
    ...(header.height !== undefined ? { height: header.height } : {}),
    bytes: buf.length,
    sha256,
    ...(includeData
      ? { dataUrl: `data:${header.mimeType};base64,${buf.toString('base64')}` }
      : { dataUrlOmitted: wantDataUrl && buf.length > MAX_IMAGE_DATA_URL_BYTES }),
  };
}

export function executeListFiles(
  store: Store,
  execution: Execution,
  activeGrants: readonly ReadGrantRow[],
  rawInput: Data,
  principalPolicy?: PrincipalAclPolicy,
  dataRoot?: string,
): Data {
  const input = parseToolArguments(LIST_FILES_SPEC.name, listFilesSchema, rawInput, LIST_FILES_SPEC.inputSchema);
  const runOutputDir =
    typeof execution.prepared.metadata?.runOutputDir === 'string'
      ? execution.prepared.metadata.runOutputDir
      : undefined;
  const ws = resolveExecutorWorkspace(store, execution.run, principalPolicy, dataRoot, runOutputDir);
  const runDirs = Array.isArray(execution.prepared.metadata?.runDirectoryPaths)
    ? (execution.prepared.metadata.runDirectoryPaths as string[])
    : [];
  const allRoots = resolveAuthorizedReadRoots(execution.run, ws, activeGrants, runDirs);
  const runReadFilePaths = getRunReadFilePaths(execution);
  if (allRoots.length === 0 && !input.directory) {
    return { roots: [], entries: [], truncated: false };
  }

  let scanRoots = allRoots;
  if (input.directory) {
    let resolvedDir: { realPath: string; matchedRoot: { root: string; label: string } };
    try {
      resolvedDir = resolveScopedTarget(input.directory, ws, allRoots);
    } catch (error) {
      const trustedTarget =
        error instanceof HostError && error.code === 'TOOL_PERMISSION_REQUIRED'
          ? resolveTrustedExternalReadTarget(
              input.directory,
              ws,
              execution.run,
              principalPolicy,
              dataRoot,
              runReadFilePaths,
            )
          : undefined;
      if (!trustedTarget) throw error;
      resolvedDir = trustedTarget;
    }
    const { realPath, matchedRoot } = resolvedDir;
    if (!statSync(realPath).isDirectory()) {
      throw new HostError('INVALID_DIRECTORY', { field: 'directory' });
    }
    scanRoots = [{ root: realPath, label: matchedRoot.label }];
  }

  const maxDepth = input.maxDepth ?? 3;
  const limit = input.limit ?? 50;
  const needle = input.query?.toLowerCase();
  const entries: Array<{ path: string; kind: 'file' | 'directory'; size?: number }> = [];
  let scanned = 0;
  let truncated = false;

  const walk = (root: string, rootLabel: string, currentDir: string, depth: number) => {
    if (depth > maxDepth || scanned >= MAX_LIST_SCANNED) {
      truncated = true;
      return;
    }
    let dirEntries;
    try {
      dirEntries = readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    dirEntries.sort((a, b) => a.name.localeCompare(b.name));
    for (const dirent of dirEntries) {
      if (scanned >= MAX_LIST_SCANNED) {
        truncated = true;
        break;
      }
      if (IGNORED_DIRS.has(dirent.name) || dirent.name.startsWith('.')) continue;
      const candidate = join(currentDir, dirent.name);
      let real: string;
      let info;
      try {
        real = realpathSync(candidate);
        if (!within(root, real)) continue;
        info = statSync(real);
      } catch {
        continue;
      }
      const rel = relative(root, real).replace(/\\/g, '/');
      if (!rel || rel.startsWith('..') || isSensitiveWorkspacePath(rel)) continue;
      scanned++;
      const displayPath = scanRoots.length > 1 ? `${rootLabel}/${rel}` : rel;
      const matches =
        !needle || displayPath.toLowerCase().includes(needle) || dirent.name.toLowerCase().includes(needle);
      if (info.isDirectory()) {
        if (matches && entries.length < limit) {
          entries.push({ path: `${displayPath}/`, kind: 'directory' });
        }
        if (depth < maxDepth) walk(root, rootLabel, real, depth + 1);
        continue;
      }
      if (!info.isFile()) continue;
      if (matches) {
        if (entries.length >= limit) {
          truncated = true;
          continue;
        }
        const nextEntry = { path: displayPath, kind: 'file' as const, size: info.size };
        if (Buffer.byteLength(JSON.stringify({ entries: [...entries, nextEntry] }), 'utf8') > MAX_LIST_RESPONSE_BYTES) {
          truncated = true;
          break;
        }
        entries.push(nextEntry);
      }
    }
  };

  for (const entry of scanRoots) {
    walk(entry.root, entry.label, entry.root, 0);
  }

  return {
    roots: scanRoots.map((r) => r.label),
    entries,
    truncated,
  };
}

function resolveRipgrepBinary(dataRoot?: string): string | null {
  if (process.env.TIDEHAND_DISABLE_RG === '1') return null;
  const override = process.env.TIDEHAND_RG_PATH?.trim();
  if (override && existsSync(override)) return override;

  // Prefer TideHand's managed Codex runtime ripgrep binary if installed.
  if (dataRoot) {
    const codexRoot = join(dataRoot, 'model-runtimes', 'codex');
    if (existsSync(codexRoot)) {
      try {
        const versions = readdirSync(codexRoot, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name)
          .sort()
          .reverse();
        for (const ver of versions) {
          const candidate = join(codexRoot, ver, 'codex-path', process.platform === 'win32' ? 'rg.exe' : 'rg');
          if (existsSync(candidate)) return candidate;
        }
      } catch {
        // Ignore unreadable runtime dir.
      }
    }
  }

  for (const candidate of ['/opt/homebrew/bin/rg', '/usr/local/bin/rg', '/usr/bin/rg']) {
    if (existsSync(candidate)) return candidate;
  }
  try {
    const found = execFileSync(process.platform === 'win32' ? 'where' : 'which', ['rg'], {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .trim()
      .split(/\r?\n/)[0];
    if (found && existsSync(found)) return found;
  } catch {
    // rg not found on PATH
  }
  return null;
}

function loadGitignoreMatcher(root: string): (relPath: string, isDir: boolean) => boolean {
  const ignorePath = join(root, '.gitignore');
  if (!existsSync(ignorePath)) return () => false;
  let content: string;
  try {
    content = readFileSync(ignorePath, 'utf8');
  } catch {
    return () => false;
  }
  const rules: Array<{ negated: boolean; dirOnly: boolean; regex: RegExp }> = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const negated = line.startsWith('!');
    let pattern = negated ? line.slice(1) : line;
    const dirOnly = pattern.endsWith('/');
    if (dirOnly) pattern = pattern.slice(0, -1);
    if (!pattern) continue;
    const anchored = pattern.startsWith('/');
    if (anchored) pattern = pattern.slice(1);
    const hasSlash = pattern.includes('/');
    const escaped = pattern
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*/g, '__GLOBSTAR__')
      .replace(/\*/g, '[^/]*')
      .replace(/\?/g, '[^/]')
      .replace(/__GLOBSTAR__/g, '.*');
    const expr = anchored || hasSlash ? `^${escaped}(?:/.*)?$` : `(?:^|/)${escaped}(?:/.*)?$`;
    try {
      rules.push({ negated, dirOnly, regex: new RegExp(expr) });
    } catch {
      // Ignore malformed gitignore patterns.
    }
  }
  if (rules.length === 0) return () => false;
  return (relPath: string, isDir: boolean) => {
    const clean = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
    let ignored = false;
    for (const rule of rules) {
      if (rule.dirOnly && !isDir && !rule.regex.test(`${clean}/`)) continue;
      if (rule.regex.test(clean)) {
        ignored = !rule.negated;
      }
    }
    return ignored;
  };
}

export function executeSearchFiles(
  store: Store,
  execution: Execution,
  activeGrants: readonly ReadGrantRow[],
  rawInput: Data,
  dataRoot?: string,
  principalPolicy?: PrincipalAclPolicy,
): Data {
  const input = parseToolArguments(SEARCH_FILES_SPEC.name, searchFilesSchema, rawInput, SEARCH_FILES_SPEC.inputSchema);
  let matcher: (line: string) => boolean;
  if (input.regex === true) {
    let compiled: RegExp;
    try {
      compiled = new RegExp(input.query, 'iu');
    } catch {
      throw new HostError('INVALID_TOOL_ARGUMENTS', {
        toolName: SEARCH_FILES_SPEC.name,
        field: 'query',
        reason: 'Invalid regular expression pattern',
      });
    }
    matcher = (line) => compiled.test(line);
  } else {
    const lower = input.query.toLowerCase();
    matcher = (line) => line.toLowerCase().includes(lower);
  }

  const runOutputDir =
    typeof execution.prepared.metadata?.runOutputDir === 'string'
      ? execution.prepared.metadata.runOutputDir
      : undefined;
  const ws = resolveExecutorWorkspace(store, execution.run, principalPolicy, dataRoot, runOutputDir);
  const runDirs = Array.isArray(execution.prepared.metadata?.runDirectoryPaths)
    ? (execution.prepared.metadata.runDirectoryPaths as string[])
    : [];
  const allRoots = resolveAuthorizedReadRoots(execution.run, ws, activeGrants, runDirs);
  const runReadFilePaths = getRunReadFilePaths(execution);
  if (allRoots.length === 0 && !input.path) {
    return { matches: [], truncated: false, engine: 'node' };
  }

  const targets: Array<{ root: string; label: string; startPath: string }> = [];
  if (input.path) {
    let resolvedTarget: { realPath: string; matchedRoot: { root: string; label: string } };
    try {
      resolvedTarget = resolveScopedTarget(input.path, ws, allRoots);
    } catch (error) {
      const trustedTarget =
        error instanceof HostError && error.code === 'TOOL_PERMISSION_REQUIRED'
          ? resolveTrustedExternalReadTarget(input.path, ws, execution.run, principalPolicy, dataRoot, runReadFilePaths)
          : undefined;
      if (!trustedTarget) throw error;
      resolvedTarget = trustedTarget;
    }
    const { realPath, matchedRoot } = resolvedTarget;
    targets.push({ root: matchedRoot.root, label: matchedRoot.label, startPath: realPath });
  } else {
    for (const root of allRoots) {
      targets.push({ root: root.root, label: root.label, startPath: root.root });
    }
  }

  const limit = input.limit ?? 20;
  const matches: Array<{ path: string; line: number; text: string }> = [];
  let truncated = false;

  const rgBinary = resolveRipgrepBinary(dataRoot);
  if (rgBinary) {
    let rgSucceeded = true;
    for (const target of targets) {
      if (matches.length >= limit) {
        truncated = true;
        break;
      }
      const rgArgs = [
        '--json',
        '--no-heading',
        '--max-filesize',
        '1M',
        '--ignore-case',
        '--max-count',
        String(Math.min(limit + 5, 60)),
        ...(input.regex === true ? [] : ['--fixed-strings']),
        '--',
        input.query,
        target.startPath,
      ];
      let output = '';
      try {
        output = execFileSync(rgBinary, rgArgs, {
          cwd: target.root,
          encoding: 'utf8',
          maxBuffer: 2 * 1024 * 1024,
          timeout: 10_000,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (err) {
        const status = (err as { status?: number; stdout?: string })?.status;
        if (status === 1) {
          // ripgrep exits with 1 when zero matches are found.
          output = '';
        } else if (typeof (err as { stdout?: string })?.stdout === 'string' && status === 2) {
          // Partial permission errors: consume available stdout if valid.
          output = (err as { stdout: string }).stdout;
        } else {
          rgSucceeded = false;
          break;
        }
      }
      for (const rawLine of output.split(/\r?\n/)) {
        if (!rawLine) continue;
        let parsedEvent: {
          type?: string;
          data?: { path?: { text?: string }; line_number?: number; lines?: { text?: string } };
        };
        try {
          parsedEvent = JSON.parse(rawLine) as typeof parsedEvent;
        } catch {
          continue;
        }
        if (parsedEvent.type !== 'match') continue;
        const hitPath = parsedEvent.data?.path?.text;
        const lineNum = parsedEvent.data?.line_number;
        const lineText = parsedEvent.data?.lines?.text ?? '';
        if (!hitPath || typeof lineNum !== 'number') continue;
        const absHit = isAbsolute(hitPath) ? hitPath : resolve(target.root, hitPath);
        let realHit: string;
        try {
          realHit = realpathSync(absHit);
        } catch {
          continue;
        }
        if (!within(target.root, realHit)) continue;
        const rel = relative(target.root, realHit).replace(/\\/g, '/');
        if (!rel || rel.startsWith('..') || isSensitiveWorkspacePath(rel)) continue;
        if (matches.length >= limit) {
          truncated = true;
          break;
        }
        const displayPath = targets.length > 1 ? `${target.label}/${rel}` : rel;
        const entry = {
          path: displayPath,
          line: lineNum,
          text: redactLine(lineText.trim()).slice(0, 260),
        };
        if (Buffer.byteLength(JSON.stringify({ matches: [...matches, entry] }), 'utf8') > MAX_SEARCH_RESPONSE_BYTES) {
          truncated = true;
          break;
        }
        matches.push(entry);
      }
    }
    if (rgSucceeded) {
      return { matches, truncated, engine: 'rg' };
    }
    matches.length = 0;
    truncated = false;
  }

  let scannedFiles = 0;

  const inspectFile = (root: string, label: string, realFile: string) => {
    if (scannedFiles >= MAX_SEARCH_SCANNED_FILES || matches.length >= limit) {
      truncated = true;
      return;
    }
    const rel = relative(root, realFile).replace(/\\/g, '/');
    if (!rel || rel.startsWith('..') || isSensitiveWorkspacePath(rel)) return;
    let info;
    try {
      info = statSync(realFile);
    } catch {
      return;
    }
    if (!info.isFile() || info.size > MAX_SEARCH_FILE_BYTES) return;
    scannedFiles++;
    let content: string;
    try {
      const buf = readFileSync(realFile);
      if (buf.subarray(0, Math.min(buf.length, 512)).includes(0)) return; // Skip binary files.
      content = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    } catch {
      return;
    }

    const displayPath = targets.length > 1 ? `${label}/${rel}` : rel;
    const lines = content.split(/\r?\n/);
    for (let idx = 0; idx < lines.length; idx++) {
      const lineText = lines[idx]!;
      if (!matcher(lineText)) continue;
      if (matches.length >= limit) {
        truncated = true;
        return;
      }
      const entry = {
        path: displayPath,
        line: idx + 1,
        text: redactLine(lineText.trim()).slice(0, 260),
      };
      if (Buffer.byteLength(JSON.stringify({ matches: [...matches, entry] }), 'utf8') > MAX_SEARCH_RESPONSE_BYTES) {
        truncated = true;
        return;
      }
      matches.push(entry);
    }
  };

  const walk = (
    root: string,
    label: string,
    current: string,
    depth: number,
    isGitignored: (relPath: string, isDir: boolean) => boolean,
  ) => {
    if (depth > 4 || scannedFiles >= MAX_SEARCH_SCANNED_FILES || matches.length >= limit) {
      if (scannedFiles >= MAX_SEARCH_SCANNED_FILES || matches.length >= limit) truncated = true;
      return;
    }
    let info;
    try {
      info = statSync(current);
    } catch {
      return;
    }
    if (info.isFile()) {
      inspectFile(root, label, current);
      return;
    }
    if (!info.isDirectory()) return;
    let dirEntries;
    try {
      dirEntries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    dirEntries.sort((a, b) => a.name.localeCompare(b.name));
    for (const dirent of dirEntries) {
      if (scannedFiles >= MAX_SEARCH_SCANNED_FILES || matches.length >= limit) {
        truncated = true;
        break;
      }
      if (IGNORED_DIRS.has(dirent.name) || dirent.name.startsWith('.')) continue;
      const candidate = join(current, dirent.name);
      let real: string;
      try {
        real = realpathSync(candidate);
        if (!within(root, real)) continue;
      } catch {
        continue;
      }
      const rel = relative(root, real).replace(/\\/g, '/');
      if (rel && isGitignored(rel, dirent.isDirectory())) continue;
      walk(root, label, real, depth + 1, isGitignored);
    }
  };

  for (const target of targets) {
    const isGitignored = loadGitignoreMatcher(target.root);
    walk(target.root, target.label, target.startPath, 0, isGitignored);
  }

  return { matches, truncated, engine: 'node' };
}

export interface WorkspaceWriteApprovalPreview {
  operation: 'create' | 'edit';
  fileExists: boolean;
  fileBytes: number;
  diffPreview?: FileDiffPreview;
  external?: boolean;
}

const MAX_DIFF_PREVIEW_LINES = 8;
const MAX_DIFF_PREVIEW_CHARS = 1200;

function buildWorkspaceDiffPreview(relPath: string, before: string, after: string): FileDiffPreview {
  const patch = structuredPatch(relPath, relPath, before, after, '', '', { context: 1 });
  let addedLines = 0;
  let removedLines = 0;
  const previewLines: string[] = [];
  for (const hunk of patch.hunks) {
    for (const line of hunk.lines) {
      if (line.startsWith('+')) addedLines++;
      else if (line.startsWith('-')) removedLines++;
      if (previewLines.length < MAX_DIFF_PREVIEW_LINES && !line.startsWith('\\')) {
        previewLines.push(line.length > 160 ? `${line.slice(0, 160)}…` : line);
      }
    }
  }
  const joined = previewLines.join('\n');
  const hunks = joined.length > MAX_DIFF_PREVIEW_CHARS ? `${joined.slice(0, MAX_DIFF_PREVIEW_CHARS)}…` : joined;
  return { addedLines, removedLines, hunks };
}

export async function executeWorkspaceWrite(
  store: Store,
  execution: Execution,
  name: 'write_file' | 'edit_file',
  rawInput: Data,
  intent: () => void,
  approveWrite: (relPath: string, preview?: WorkspaceWriteApprovalPreview) => Promise<void>,
  turnChanges?: TurnChanges,
  principalPolicy?: PrincipalAclPolicy,
  dataRoot?: string,
): Promise<Data> {
  const runOutputDir =
    typeof execution.prepared.metadata?.runOutputDir === 'string'
      ? execution.prepared.metadata.runOutputDir
      : undefined;
  const ws = resolveExecutorWorkspace(store, execution.run, principalPolicy, dataRoot, runOutputDir);
  if (!ws.allowWorkspaceWrite) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
  if (!ws.workspacePath) throw new HostError('WORKSPACE_NOT_BOUND');

  const spec = name === 'write_file' ? WRITE_FILE_SPEC : EDIT_FILE_SPEC;
  const parsed =
    name === 'write_file'
      ? parseToolArguments(name, writeFileSchema, rawInput, spec.inputSchema)
      : parseToolArguments(name, editFileSchema, rawInput, spec.inputSchema);

  let realWorkspace: string;
  try {
    realWorkspace = realpathSync(ws.workspacePath);
  } catch {
    throw new HostError('INVALID_DIRECTORY');
  }

  const candidate = isAbsolute(parsed.path) ? resolve(parsed.path) : resolve(realWorkspace, parsed.path);
  const nonOwner = isNonOwnerRun(execution.run, principalPolicy);

  // Verify nearest existing ancestor realpath (blocks symlink escape for new files too).
  let probe = existsSync(candidate) ? candidate : dirname(candidate);
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  let realProbe: string;
  try {
    realProbe = realpathSync(probe);
  } catch {
    throw new HostError('RESOURCE_OUT_OF_SCOPE');
  }
  const resolvedTail = relative(probe, candidate);
  const resolvedCandidate = resolvedTail ? resolve(realProbe, resolvedTail) : realProbe;
  const isInsideWorkspace = within(realWorkspace, candidate) && within(realWorkspace, realProbe);

  if (!isInsideWorkspace) {
    // Only the local owner specifying an explicit absolute path may request approval to edit a file
    // outside the bound workspace. Relative traversal, non-owner runs, and ephemeral Flow outputs stay hard-blocked.
    if (!isAbsolute(parsed.path) || nonOwner || ws.isEphemeralOutput) {
      throw new HostError('RESOURCE_OUT_OF_SCOPE');
    }
    if (isProtectedExternalPath(resolvedCandidate, dataRoot, realWorkspace)) {
      throw new HostError('SENSITIVE_PATH_BLOCKED');
    }
  }

  const displayPath = isInsideWorkspace ? relative(realWorkspace, candidate).replace(/\\/g, '/') : resolvedCandidate;
  if (!displayPath || (isInsideWorkspace && isSensitiveWorkspacePath(displayPath))) {
    throw new HostError('SENSITIVE_PATH_BLOCKED');
  }

  const isGroupChannel = isExternalGroupChannel(execution.run);
  const requiresApproval = !isInsideWorkspace || ws.policy === 'ask' || isGroupChannel;

  if (name === 'write_file') {
    const writeInput = parsed as z.infer<typeof writeFileSchema>;
    const bytes = Buffer.byteLength(writeInput.content, 'utf8');
    if (bytes > MAX_CONTROLLED_WRITE_BYTES) {
      throw new HostError('FILE_TOO_LARGE', { maxBytes: MAX_CONTROLLED_WRITE_BYTES });
    }
    const fileExists = existsSync(candidate);
    let before = '';
    let beforeLoaded = !fileExists;
    if (fileExists) {
      try {
        const stat = statSync(candidate);
        if (stat.size <= MAX_READ_BYTES) {
          before = readFileSync(candidate, 'utf8');
          beforeLoaded = true;
        }
      } catch {
        before = '';
        beforeLoaded = false;
      }
    }
    if (requiresApproval) {
      // Never compute a misleading pure-add diff when overwriting an existing file larger than MAX_READ_BYTES.
      const diffPreview =
        beforeLoaded && bytes <= MAX_READ_BYTES
          ? buildWorkspaceDiffPreview(displayPath, before, writeInput.content)
          : undefined;
      await approveWrite(displayPath, {
        operation: fileExists ? 'edit' : 'create',
        fileExists,
        fileBytes: bytes,
        diffPreview,
        ...(!isInsideWorkspace ? { external: true } : {}),
      });
    }
    intent();
    if (isInsideWorkspace && !ws.isEphemeralOutput) turnChanges?.capturePreimage(execution.run.id, candidate);
    mkdirSync(dirname(candidate), { recursive: true });
    writeFileSync(candidate, writeInput.content, 'utf8');
    return { ok: true, path: displayPath, bytes, ...(!isInsideWorkspace ? { external: true } : {}) };
  }

  const editInput = parsed as z.infer<typeof editFileSchema>;
  if (!existsSync(candidate)) throw new HostError('RESOURCE_UNREADABLE');
  const current = readFileSync(candidate, 'utf8');
  if (!current.includes(editInput.oldText)) throw new HostError('EDIT_TARGET_NOT_FOUND');
  const next =
    editInput.replaceAll === true
      ? current.split(editInput.oldText).join(editInput.newText)
      : current.replace(editInput.oldText, () => editInput.newText);
  const bytes = Buffer.byteLength(next, 'utf8');
  if (bytes > MAX_CONTROLLED_WRITE_BYTES) {
    throw new HostError('FILE_TOO_LARGE', { maxBytes: MAX_CONTROLLED_WRITE_BYTES });
  }
  if (requiresApproval) {
    const currentBytes = Buffer.byteLength(current, 'utf8');
    const diffPreview =
      currentBytes <= MAX_READ_BYTES && bytes <= MAX_READ_BYTES
        ? buildWorkspaceDiffPreview(displayPath, current, next)
        : undefined;
    await approveWrite(displayPath, {
      operation: 'edit',
      fileExists: true,
      fileBytes: bytes,
      diffPreview,
      ...(!isInsideWorkspace ? { external: true } : {}),
    });
  }
  intent();
  if (isInsideWorkspace && !ws.isEphemeralOutput) turnChanges?.capturePreimage(execution.run.id, candidate);
  writeFileSync(candidate, next, 'utf8');
  return { ok: true, path: displayPath, bytes, ...(!isInsideWorkspace ? { external: true } : {}) };
}
