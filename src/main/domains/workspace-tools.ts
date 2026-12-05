import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { type Dirent, type Stats, statSync } from 'node:fs';
import { access, mkdir, open, readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { FileDiffPreview } from '@tidehand/remote-protocol';
import { structuredPatch } from 'diff';
import { z } from 'zod';
import { HostError, type Data, type Execution, type Item, type Run, type Store } from '../../shared/host';
import { getBotGrantMode, type PrincipalAclPolicy } from '../remote/acl';
import { isDefaultBotWorkspace } from './bot-workspace';
import {
  DEFAULT_FS_READ_TIMEOUT_MS,
  DEFAULT_FS_SCAN_TIMEOUT_MS,
  detectMacosTccRoot,
  isTccRootBlocked,
  readBoundedFileAsync,
  withFsTimeout,
  yieldEventLoop,
} from './fs-async-guard';
import { extractPdfText } from './pdf-extract';
import { isSafeSshConfigOrPublicKeyPath, isSensitiveWorkspacePath, type TurnChanges } from './turn-changes';
import { isWorkspaceSkillConfigPath } from './skill-files';
import { within } from './skills';
import { defineBuiltinTool, parseToolArguments, type BuiltinToolSpec } from './tool-registry';
import { isExternalGroupChannel, isNonOwnerRun, isTrustedOwnerBypass } from './trusted-policy';

const execFileAsync = promisify(execFile);

async function pathExists(target: string, signal?: AbortSignal): Promise<boolean> {
  try {
    await withFsTimeout(() => access(target), {
      targetPath: target,
      timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
      signal,
    });
    return true;
  } catch (err) {
    if (err instanceof HostError && (err.code === 'FS_PERMISSION_TIMEOUT' || err.code === 'EXECUTION_CANCELLED')) {
      throw err;
    }
    return false;
  }
}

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

export async function directoryIdentityAsync(path: string, signal?: AbortSignal): Promise<string> {
  const info = await withFsTimeout(() => stat(path, { bigint: true }), {
    targetPath: path,
    timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
    signal,
  });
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

const SSH_DIR_HINT_RE = /(?:^|[\\/])\.ssh(?:[\\/]|$)/i;

function throwSensitivePathBlocked(targetPath: string): never {
  if (SSH_DIR_HINT_RE.test(targetPath)) {
    throw new HostError('SENSITIVE_PATH_BLOCKED', {
      hint: 'Private SSH keys cannot be read directly into chat. Use ssh_list_hosts / ssh_exec (via tool_call) for ~/.ssh/config aliases and remote commands, or run ssh directly via run_shell in Trusted mode.',
    });
  }
  throw new HostError('SENSITIVE_PATH_BLOCKED');
}

/**
 * Blocks hard-protected OS credential stores and TideHand's internal dataRoot
 * (SQLite DB, Vault, sibling BOT workspaces, other BOTs' attachments) while
 * permitting the executor's own workspace and explicitly authorized run attachments.
 */
export async function isProtectedExternalPath(
  realPath: string,
  dataRoot?: string,
  ownWorkspacePath?: string,
  allowedReadFilePaths: readonly string[] = [],
  signal?: AbortSignal,
  options?: { allowSafeSshConfig?: boolean },
): Promise<boolean> {
  for (const allowed of allowedReadFilePaths) {
    try {
      const allowedReal = await withFsTimeout(() => realpath(resolve(allowed)), {
        targetPath: allowed,
        timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
        signal,
      });
      if (allowedReal === realPath) return false;
    } catch {
      // Ignore stale attachment path.
    }
  }
  if (dataRoot) {
    try {
      const realDataRoot = await realpath(dataRoot);
      if (within(realDataRoot, realPath)) {
        if (ownWorkspacePath) {
          try {
            if (within(await realpath(ownWorkspacePath), realPath)) return false;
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
  if (options?.allowSafeSshConfig && isSafeSshConfigOrPublicKeyPath(normalized)) {
    return false;
  }
  return isSensitiveWorkspacePath(normalized);
}

export async function resolveRunReadFileTarget(
  requested: string,
  runReadFilePaths: readonly string[],
  signal?: AbortSignal,
): Promise<{ realPath: string; matchedRoot: { root: string; label: string } } | undefined> {
  if (!runReadFilePaths.length || !isAbsolute(requested)) return undefined;
  let candidateReal: string;
  try {
    candidateReal = await withFsTimeout(() => realpath(resolve(requested)), {
      targetPath: requested,
      timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
      signal,
    });
  } catch (err) {
    if (err instanceof HostError && (err.code === 'FS_PERMISSION_TIMEOUT' || err.code === 'EXECUTION_CANCELLED')) {
      throw err;
    }
    return undefined;
  }
  for (const allowed of runReadFilePaths) {
    try {
      const allowedReal = await withFsTimeout(() => realpath(resolve(allowed)), {
        targetPath: allowed,
        timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
        signal,
      });
      if (allowedReal === candidateReal) {
        return { realPath: candidateReal, matchedRoot: { root: dirname(candidateReal), label: 'attachments' } };
      }
    } catch {
      // Ignore missing/stale blob path.
    }
  }
  return undefined;
}

export async function resolveTrustedExternalReadTarget(
  requested: string,
  ws: WorkspacePolicyInfo,
  run: Run,
  principalPolicy: PrincipalAclPolicy | undefined,
  dataRoot: string | undefined,
  runReadFilePaths: readonly string[] = [],
  signal?: AbortSignal,
  options?: { allowSafeSshConfig?: boolean },
): Promise<{ realPath: string; matchedRoot: { root: string; label: string } } | undefined> {
  if (!isAbsolute(requested)) return undefined;
  const nonOwner = isNonOwnerRun(run, principalPolicy);
  const isGroupChannel = isExternalGroupChannel(run);
  if (!isTrustedOwnerBypass(ws.policy, { isGroupChannel, nonOwnerRun: nonOwner })) return undefined;
  let realPath: string;
  try {
    realPath = await withFsTimeout(() => realpath(resolve(requested)), {
      targetPath: requested,
      timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
      signal,
    });
  } catch (err) {
    if (err instanceof HostError && (err.code === 'FS_PERMISSION_TIMEOUT' || err.code === 'EXECUTION_CANCELLED')) {
      throw err;
    }
    throw new HostError('RESOURCE_UNREADABLE');
  }
  if (await isProtectedExternalPath(realPath, dataRoot, ws.workspacePath, runReadFilePaths, signal, options)) {
    throwSensitivePathBlocked(realPath);
  }
  const info = await withFsTimeout(() => stat(realPath), {
    targetPath: realPath,
    timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
    signal,
  });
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

export async function resolveAuthorizedReadRoots(
  run: Run,
  ws: WorkspacePolicyInfo,
  activeGrants: readonly ReadGrantRow[],
  runDirs: readonly string[],
  signal?: AbortSignal,
): Promise<Array<{ root: string; label: string }>> {
  const seen = new Set<string>();
  const roots: Array<{ root: string; label: string }> = [];

  const pushRoot = async (candidate: string | undefined, expectedIdentity?: string) => {
    if (!candidate) return;
    try {
      const real = await withFsTimeout(() => realpath(candidate), {
        targetPath: candidate,
        timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
        signal,
      });
      if (expectedIdentity && (await directoryIdentityAsync(real, signal)) !== expectedIdentity) return;
      const info = await withFsTimeout(() => stat(real), {
        targetPath: real,
        timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
        signal,
      });
      if (!info.isDirectory()) return;
      if (seen.has(real)) return;
      seen.add(real);
      roots.push({ root: real, label: basename(real) || real });
    } catch {
      // Ignore unavailable directories.
    }
  };

  if (ws.workspacePath && (run.request.executor.kind === 'bot' || ws.policy !== 'ask')) {
    await pushRoot(ws.workspacePath);
  }
  if (ws.readWorkspacePath) {
    await pushRoot(ws.readWorkspacePath);
  }
  for (const grant of activeGrants) {
    if (grant.toolName === 'read_file' && grant.access === 'read' && grant.resourcePath) {
      await pushRoot(grant.resourcePath, grant.resourceIdentity);
    }
  }
  for (const dir of runDirs) {
    await pushRoot(dir);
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

async function resolveScopedTarget(
  requested: string,
  ws: WorkspacePolicyInfo,
  roots: ReadonlyArray<{ root: string; label: string }>,
  signal?: AbortSignal,
): Promise<{ realPath: string; matchedRoot: { root: string; label: string } }> {
  let candidatePath: string;
  if (isAbsolute(requested)) {
    candidatePath = resolve(requested);
  } else {
    if (!ws.workspacePath) throw new HostError('RESOURCE_OUT_OF_SCOPE');
    let realWorkspace: string;
    try {
      realWorkspace = await withFsTimeout(() => realpath(ws.workspacePath!), {
        targetPath: ws.workspacePath,
        timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
        signal,
      });
    } catch (err) {
      if (err instanceof HostError && (err.code === 'FS_PERMISSION_TIMEOUT' || err.code === 'EXECUTION_CANCELLED')) {
        throw err;
      }
      throw new HostError('RESOURCE_OUT_OF_SCOPE');
    }
    candidatePath = resolve(realWorkspace, requested);
    if (!within(realWorkspace, candidatePath)) throw new HostError('RESOURCE_OUT_OF_SCOPE');
  }

  let realPath: string;
  try {
    realPath = await withFsTimeout(() => realpath(candidatePath), {
      targetPath: candidatePath,
      timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
      signal,
    });
  } catch (err) {
    if (err instanceof HostError && (err.code === 'FS_PERMISSION_TIMEOUT' || err.code === 'EXECUTION_CANCELLED')) {
      throw err;
    }
    throw new HostError('RESOURCE_UNREADABLE');
  }

  const matchedRoot = roots.find((entry) => within(entry.root, realPath));
  if (!matchedRoot) {
    if (!isAbsolute(requested)) throw new HostError('RESOURCE_OUT_OF_SCOPE');
    throw new HostError('TOOL_PERMISSION_REQUIRED', {
      reason:
        'Reading an absolute path outside the bound workspace requires Trusted mode or an authorized read-only folder.',
      requiredState: { permissionPolicy: 'trusted', alternative: 'authorize read-only folder or copy into workspace' },
      next: 'Call open_settings_link({ scope: "executor_inspector", section: "permissions" }) to guide the user to Permissions or Workspace & Folders.',
      suggestedLink: {
        scope: 'executor_inspector',
        section: 'permissions',
        reason: 'Adjust permission policy or authorized folders in the inspector.',
      },
    });
  }
  return { realPath, matchedRoot };
}

async function readMagicHeader(realPath: string, length: number, signal?: AbortSignal): Promise<Buffer> {
  return withFsTimeout(
    async () => {
      const handle = await open(realPath, 'r');
      try {
        const buf = Buffer.alloc(length);
        const { bytesRead } = await handle.read(buf, 0, length, 0);
        return buf.subarray(0, bytesRead);
      } finally {
        await handle.close();
      }
    },
    { targetPath: realPath, timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS, signal },
  );
}

async function isPdfTarget(realPath: string, signal?: AbortSignal): Promise<boolean> {
  if (extname(realPath).toLowerCase() === '.pdf') return true;
  try {
    const sample = await readMagicHeader(realPath, 5, signal);
    return sample.toString('latin1') === '%PDF-';
  } catch {
    return false;
  }
}

async function isZipArchiveTarget(realPath: string, signal?: AbortSignal): Promise<boolean> {
  if (extname(realPath).toLowerCase() === '.zip') return true;
  try {
    const sample = await readMagicHeader(realPath, 4, signal);
    return (
      sample.length >= 4 &&
      sample[0] === 0x50 &&
      sample[1] === 0x4b &&
      ((sample[2] === 0x03 && sample[3] === 0x04) ||
        (sample[2] === 0x05 && sample[3] === 0x06) ||
        (sample[2] === 0x07 && sample[3] === 0x08))
    );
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
async function resolveCodexSystemSkillTarget(
  requested: string,
  dataRoot: string | undefined,
  signal?: AbortSignal,
): Promise<{ realPath: string; matchedRoot: { root: string; label: string } } | undefined> {
  if (!dataRoot || !isAbsolute(requested)) return undefined;
  const ext = extname(requested).toLowerCase();
  if (!CODEX_SYSTEM_SKILL_READ_EXTS.has(ext)) return undefined;
  let codexBase: string;
  let realPath: string;
  try {
    codexBase = await withFsTimeout(() => realpath(join(dataRoot, 'model-runtimes', 'codex')), {
      targetPath: dataRoot,
      timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
      signal,
    });
    realPath = await withFsTimeout(() => realpath(resolve(requested)), {
      targetPath: requested,
      timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
      signal,
    });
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
    const realSystemRoot = await realpath(systemRoot);
    if (!within(realSystemRoot, realPath)) return undefined;
    return { realPath, matchedRoot: { root: realSystemRoot, label: 'codex-system-skills' } };
  } catch {
    return undefined;
  }
}

export async function executeReadFile(
  store: Store,
  execution: Execution,
  activeGrants: readonly ReadGrantRow[],
  rawInput: Data,
  principalPolicy?: PrincipalAclPolicy,
  dataRoot?: string,
): Promise<Data> {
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
  const roots = await resolveAuthorizedReadRoots(execution.run, ws, activeGrants, runDirs, execution.signal);
  let target: { realPath: string; matchedRoot: { root: string; label: string } };
  let isAttachmentRead = false;
  const trustedOwnerBypass = isTrustedOwnerBypass(ws.policy, {
    isGroupChannel: isExternalGroupChannel(execution.run),
    nonOwnerRun: isNonOwnerRun(execution.run, principalPolicy),
  });
  try {
    target = await resolveScopedTarget(input.path, ws, roots, execution.signal);
  } catch (error) {
    if (error instanceof HostError && error.code === 'TOOL_PERMISSION_REQUIRED') {
      const attachmentTarget = await resolveRunReadFileTarget(input.path, runReadFilePaths, execution.signal);
      if (attachmentTarget) {
        target = attachmentTarget;
        isAttachmentRead = true;
      } else {
        const trustedTarget = await resolveTrustedExternalReadTarget(
          input.path,
          ws,
          execution.run,
          principalPolicy,
          dataRoot,
          runReadFilePaths,
          execution.signal,
          { allowSafeSshConfig: true },
        );
        if (trustedTarget) {
          target = trustedTarget;
        } else {
          const codexSkillTarget = await resolveCodexSystemSkillTarget(input.path, dataRoot, execution.signal);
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
  const isTrustedSafeSshConfigRead =
    trustedOwnerBypass &&
    isSafeSshConfigOrPublicKeyPath(realPath) &&
    !(await isProtectedExternalPath(realPath, dataRoot, ws.workspacePath, runReadFilePaths, execution.signal, {
      allowSafeSshConfig: true,
    }));
  if (
    !rel ||
    rel.startsWith('..') ||
    (!isAttachmentRead && !isTrustedSafeSshConfigRead && isSensitiveWorkspacePath(rel))
  ) {
    throwSensitivePathBlocked(realPath);
  }

  if (await isPdfTarget(realPath, execution.signal)) {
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

  if (await isZipArchiveTarget(realPath, execution.signal)) {
    throw new HostError('RESOURCE_UNREADABLE', {
      reason: 'Binary ZIP archive cannot be read as UTF-8 text.',
      hint: 'Use run_shell (e.g. unzip -l or unzip into the workspace) to inspect archive contents, or pass this path directly to create_skill({ sourcePath }) if installing a skill package.',
    });
  }

  const hasLineSlice = input.startLine !== undefined || input.endLine !== undefined;
  if (!hasLineSlice) {
    return {
      text: await readBoundedFileAsync(realPath, matchedRoot.root, MAX_READ_BYTES, {
        signal: execution.signal,
      }),
    };
  }

  // For sliced reading, allow up to 1 MB source file and return a bounded slice (<= 64 KB).
  const fullText = await readBoundedFileAsync(realPath, matchedRoot.root, MAX_SEARCH_FILE_BYTES, {
    signal: execution.signal,
  });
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

export async function executeReadImage(
  store: Store,
  execution: Execution,
  activeGrants: readonly ReadGrantRow[],
  rawInput: Data,
  principalPolicy?: PrincipalAclPolicy,
  dataRoot?: string,
  allowedScreenshotPaths: readonly string[] = [],
): Promise<Data> {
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
      const candidateReal = await withFsTimeout(() => realpath(resolve(input.path)), {
        targetPath: input.path,
        timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
        signal: execution.signal,
      });
      for (const allowedPath of directAllowedFiles) {
        try {
          if ((await realpath(resolve(allowedPath))) === candidateReal) {
            matchedDirectFileRealPath = candidateReal;
            break;
          }
        } catch {
          // Ignore stale/deleted paths.
        }
      }
    } catch (err) {
      if (err instanceof HostError && (err.code === 'FS_PERMISSION_TIMEOUT' || err.code === 'EXECUTION_CANCELLED')) {
        throw err;
      }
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
    const roots = await resolveAuthorizedReadRoots(execution.run, ws, activeGrants, runDirs, execution.signal);
    let scoped: { realPath: string; matchedRoot: { root: string; label: string } };
    try {
      scoped = await resolveScopedTarget(input.path, ws, roots, execution.signal);
    } catch (error) {
      const trustedTarget =
        error instanceof HostError && error.code === 'TOOL_PERMISSION_REQUIRED'
          ? await resolveTrustedExternalReadTarget(
              input.path,
              ws,
              execution.run,
              principalPolicy,
              dataRoot,
              runReadFilePaths,
              execution.signal,
            )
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

  let info: Stats;
  try {
    info = await withFsTimeout(() => stat(realPath), {
      targetPath: realPath,
      timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
      signal: execution.signal,
    });
  } catch (err) {
    if (err instanceof HostError && (err.code === 'FS_PERMISSION_TIMEOUT' || err.code === 'EXECUTION_CANCELLED')) {
      throw err;
    }
    throw new HostError('RESOURCE_UNREADABLE');
  }
  if (!info.isFile()) throw new HostError('RESOURCE_UNREADABLE');
  if (info.size > MAX_IMAGE_FILE_BYTES) {
    throw new HostError('FILE_TOO_LARGE', { maxBytes: MAX_IMAGE_FILE_BYTES });
  }

  const buf = await withFsTimeout(() => readFile(realPath), {
    targetPath: realPath,
    timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
    signal: execution.signal,
  });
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

export async function executeListFiles(
  store: Store,
  execution: Execution,
  activeGrants: readonly ReadGrantRow[],
  rawInput: Data,
  principalPolicy?: PrincipalAclPolicy,
  dataRoot?: string,
): Promise<Data> {
  const input = parseToolArguments(LIST_FILES_SPEC.name, listFilesSchema, rawInput, LIST_FILES_SPEC.inputSchema);
  const runOutputDir =
    typeof execution.prepared.metadata?.runOutputDir === 'string'
      ? execution.prepared.metadata.runOutputDir
      : undefined;
  const ws = resolveExecutorWorkspace(store, execution.run, principalPolicy, dataRoot, runOutputDir);
  const runDirs = Array.isArray(execution.prepared.metadata?.runDirectoryPaths)
    ? (execution.prepared.metadata.runDirectoryPaths as string[])
    : [];
  const allRoots = await resolveAuthorizedReadRoots(execution.run, ws, activeGrants, runDirs, execution.signal);
  const runReadFilePaths = getRunReadFilePaths(execution);
  if (allRoots.length === 0 && !input.directory) {
    return { roots: [], entries: [], truncated: false };
  }

  let scanRoots = allRoots;
  if (input.directory) {
    let resolvedDir: { realPath: string; matchedRoot: { root: string; label: string } };
    try {
      resolvedDir = await resolveScopedTarget(input.directory, ws, allRoots, execution.signal);
    } catch (error) {
      const trustedTarget =
        error instanceof HostError && error.code === 'TOOL_PERMISSION_REQUIRED'
          ? await resolveTrustedExternalReadTarget(
              input.directory,
              ws,
              execution.run,
              principalPolicy,
              dataRoot,
              runReadFilePaths,
              execution.signal,
            )
          : undefined;
      if (!trustedTarget) throw error;
      resolvedDir = trustedTarget;
    }
    const { realPath, matchedRoot } = resolvedDir;
    const dirInfo = await withFsTimeout(() => stat(realPath), {
      targetPath: realPath,
      timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
      signal: execution.signal,
    });
    if (!dirInfo.isDirectory()) {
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
  const deadline = Date.now() + DEFAULT_FS_SCAN_TIMEOUT_MS;

  const remainingMs = () => Math.max(1, deadline - Date.now());

  const walk = async (root: string, rootLabel: string, currentDir: string, depth: number): Promise<void> => {
    if (execution.signal.aborted) throw new HostError('EXECUTION_CANCELLED');
    if (Date.now() >= deadline) {
      truncated = true;
      return;
    }
    if (depth > maxDepth || scanned >= MAX_LIST_SCANNED) {
      truncated = true;
      return;
    }
    let dirEntries: Dirent[];
    try {
      dirEntries = await withFsTimeout(() => readdir(currentDir, { withFileTypes: true }), {
        targetPath: currentDir,
        timeoutMs: remainingMs(),
        signal: execution.signal,
      });
    } catch (err) {
      if (err instanceof HostError && (err.code === 'FS_PERMISSION_TIMEOUT' || err.code === 'EXECUTION_CANCELLED')) {
        throw err;
      }
      return;
    }
    dirEntries.sort((a, b) => a.name.localeCompare(b.name));
    for (const dirent of dirEntries) {
      if (execution.signal.aborted) throw new HostError('EXECUTION_CANCELLED');
      if (Date.now() >= deadline || scanned >= MAX_LIST_SCANNED) {
        truncated = true;
        break;
      }
      if (IGNORED_DIRS.has(dirent.name) || dirent.name.startsWith('.')) continue;
      const candidate = join(currentDir, dirent.name);
      let real: string;
      let info: Stats;
      try {
        real = await withFsTimeout(() => realpath(candidate), {
          targetPath: candidate,
          timeoutMs: remainingMs(),
          signal: execution.signal,
        });
        if (!within(root, real)) continue;
        info = await withFsTimeout(() => stat(real), {
          targetPath: real,
          timeoutMs: remainingMs(),
          signal: execution.signal,
        });
      } catch (err) {
        if (err instanceof HostError && (err.code === 'FS_PERMISSION_TIMEOUT' || err.code === 'EXECUTION_CANCELLED')) {
          throw err;
        }
        continue;
      }
      const rel = relative(root, real).replace(/\\/g, '/');
      if (!rel || rel.startsWith('..') || isSensitiveWorkspacePath(rel)) continue;
      scanned++;
      if (scanned % 25 === 0) await yieldEventLoop();
      const displayPath = scanRoots.length > 1 ? `${rootLabel}/${rel}` : rel;
      const matches =
        !needle || displayPath.toLowerCase().includes(needle) || dirent.name.toLowerCase().includes(needle);
      if (info.isDirectory()) {
        if (matches && entries.length < limit) {
          entries.push({ path: `${displayPath}/`, kind: 'directory' });
        }
        if (depth < maxDepth) await walk(root, rootLabel, real, depth + 1);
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
    await walk(entry.root, entry.label, entry.root, 0);
  }

  return {
    roots: scanRoots.map((r) => r.label),
    entries,
    truncated,
  };
}

async function resolveRipgrepBinary(dataRoot?: string, signal?: AbortSignal): Promise<string | null> {
  if (process.env.TIDEHAND_DISABLE_RG === '1') return null;
  const override = process.env.TIDEHAND_RG_PATH?.trim();
  if (override && (await pathExists(override))) return override;

  // Prefer TideHand's managed Codex runtime ripgrep binary if installed.
  if (dataRoot) {
    const codexRoot = join(dataRoot, 'model-runtimes', 'codex');
    if (await pathExists(codexRoot)) {
      try {
        const versions = (await readdir(codexRoot, { withFileTypes: true }))
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name)
          .sort()
          .reverse();
        for (const ver of versions) {
          const candidate = join(codexRoot, ver, 'codex-path', process.platform === 'win32' ? 'rg.exe' : 'rg');
          if (await pathExists(candidate)) return candidate;
        }
      } catch {
        // Ignore unreadable runtime dir.
      }
    }
  }

  for (const candidate of ['/opt/homebrew/bin/rg', '/usr/local/bin/rg', '/usr/bin/rg']) {
    if (await pathExists(candidate)) return candidate;
  }
  try {
    const { stdout } = await execFileAsync(process.platform === 'win32' ? 'where' : 'which', ['rg'], {
      encoding: 'utf8',
      timeout: 2000,
      signal,
    });
    const found = stdout.trim().split(/\r?\n/)[0];
    if (found && (await pathExists(found))) return found;
  } catch {
    // rg not found on PATH
  }
  return null;
}

async function loadGitignoreMatcher(
  root: string,
  signal?: AbortSignal,
): Promise<(relPath: string, isDir: boolean) => boolean> {
  const ignorePath = join(root, '.gitignore');
  if (!(await pathExists(ignorePath, signal))) return () => false;
  let content: string;
  try {
    content = await withFsTimeout(() => readFile(ignorePath, 'utf8'), {
      targetPath: ignorePath,
      timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
      signal,
    });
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

export async function executeSearchFiles(
  store: Store,
  execution: Execution,
  activeGrants: readonly ReadGrantRow[],
  rawInput: Data,
  dataRoot?: string,
  principalPolicy?: PrincipalAclPolicy,
): Promise<Data> {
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
  const allRoots = await resolveAuthorizedReadRoots(execution.run, ws, activeGrants, runDirs, execution.signal);
  const runReadFilePaths = getRunReadFilePaths(execution);
  if (allRoots.length === 0 && !input.path) {
    return { matches: [], truncated: false, engine: 'node' };
  }

  const targets: Array<{ root: string; label: string; startPath: string }> = [];
  if (input.path) {
    let resolvedTarget: { realPath: string; matchedRoot: { root: string; label: string } };
    try {
      resolvedTarget = await resolveScopedTarget(input.path, ws, allRoots, execution.signal);
    } catch (error) {
      const trustedTarget =
        error instanceof HostError && error.code === 'TOOL_PERMISSION_REQUIRED'
          ? await resolveTrustedExternalReadTarget(
              input.path,
              ws,
              execution.run,
              principalPolicy,
              dataRoot,
              runReadFilePaths,
              execution.signal,
            )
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

  const rgBinary = await resolveRipgrepBinary(dataRoot, execution.signal);
  if (rgBinary) {
    let rgSucceeded = true;
    for (const target of targets) {
      if (execution.signal.aborted) throw new HostError('EXECUTION_CANCELLED');
      const targetTccRoot = detectMacosTccRoot(target.startPath);
      if (targetTccRoot && isTccRootBlocked(targetTccRoot)) {
        throw new HostError('FS_PERMISSION_TIMEOUT', {
          reason: `macOS folder permission for ${targetTccRoot} is still pending or blocked`,
          hint: 'Do not retry probing this macOS protected folder. Work inside the bound workspace or ask the user to grant access or provide the file.',
        });
      }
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
        const res = await execFileAsync(rgBinary, rgArgs, {
          cwd: target.root,
          encoding: 'utf8',
          maxBuffer: 2 * 1024 * 1024,
          timeout: 10_000,
          signal: execution.signal,
        });
        output = res.stdout;
      } catch (err) {
        if (execution.signal.aborted) throw new HostError('EXECUTION_CANCELLED');
        const execErr = err as { code?: number | string; status?: number; stdout?: string; killed?: boolean };
        const exitCode = typeof execErr?.code === 'number' ? execErr.code : execErr?.status;
        if (exitCode === 1) {
          // ripgrep exits with 1 when zero matches are found.
          output = '';
        } else if (typeof execErr?.stdout === 'string' && exitCode === 2) {
          // Partial permission errors: consume available stdout if valid.
          output = execErr.stdout;
        } else if (execErr?.killed === true && targetTccRoot) {
          // Do not fall back to an in-process Node walk when ripgrep timed out on a macOS TCC root.
          throw new HostError('FS_PERMISSION_TIMEOUT', {
            reason: `Search timed out waiting for macOS folder access (${targetTccRoot})`,
            hint: 'macOS may be waiting for a Files & Folders permission prompt. Do not retry probing this folder; work inside the workspace or ask the user.',
          });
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
          realHit = await withFsTimeout(() => realpath(absHit), {
            targetPath: absHit,
            timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
            signal: execution.signal,
          });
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
  const deadline = Date.now() + DEFAULT_FS_SCAN_TIMEOUT_MS;
  const remainingMs = () => Math.max(1, deadline - Date.now());

  const inspectFile = async (root: string, label: string, realFile: string): Promise<void> => {
    if (execution.signal.aborted) throw new HostError('EXECUTION_CANCELLED');
    if (Date.now() >= deadline || scannedFiles >= MAX_SEARCH_SCANNED_FILES || matches.length >= limit) {
      truncated = true;
      return;
    }
    const rel = relative(root, realFile).replace(/\\/g, '/');
    if (!rel || rel.startsWith('..') || isSensitiveWorkspacePath(rel)) return;
    let info: Stats;
    try {
      info = await withFsTimeout(() => stat(realFile), {
        targetPath: realFile,
        timeoutMs: remainingMs(),
        signal: execution.signal,
      });
    } catch (err) {
      if (err instanceof HostError && (err.code === 'FS_PERMISSION_TIMEOUT' || err.code === 'EXECUTION_CANCELLED')) {
        throw err;
      }
      return;
    }
    if (!info.isFile() || info.size > MAX_SEARCH_FILE_BYTES) return;
    scannedFiles++;
    if (scannedFiles % 20 === 0) await yieldEventLoop();
    let content: string;
    try {
      const buf = await withFsTimeout(() => readFile(realFile), {
        targetPath: realFile,
        timeoutMs: remainingMs(),
        signal: execution.signal,
      });
      if (buf.subarray(0, Math.min(buf.length, 512)).includes(0)) return; // Skip binary files.
      content = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    } catch (err) {
      if (err instanceof HostError && (err.code === 'FS_PERMISSION_TIMEOUT' || err.code === 'EXECUTION_CANCELLED')) {
        throw err;
      }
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

  const walk = async (
    root: string,
    label: string,
    current: string,
    depth: number,
    isGitignored: (relPath: string, isDir: boolean) => boolean,
  ): Promise<void> => {
    if (execution.signal.aborted) throw new HostError('EXECUTION_CANCELLED');
    if (Date.now() >= deadline || depth > 4 || scannedFiles >= MAX_SEARCH_SCANNED_FILES || matches.length >= limit) {
      if (Date.now() >= deadline || scannedFiles >= MAX_SEARCH_SCANNED_FILES || matches.length >= limit) {
        truncated = true;
      }
      return;
    }
    let info: Stats;
    try {
      info = await withFsTimeout(() => stat(current), {
        targetPath: current,
        timeoutMs: remainingMs(),
        signal: execution.signal,
      });
    } catch (err) {
      if (err instanceof HostError && (err.code === 'FS_PERMISSION_TIMEOUT' || err.code === 'EXECUTION_CANCELLED')) {
        throw err;
      }
      return;
    }
    if (info.isFile()) {
      await inspectFile(root, label, current);
      return;
    }
    if (!info.isDirectory()) return;
    let dirEntries: Dirent[];
    try {
      dirEntries = await withFsTimeout(() => readdir(current, { withFileTypes: true }), {
        targetPath: current,
        timeoutMs: remainingMs(),
        signal: execution.signal,
      });
    } catch (err) {
      if (err instanceof HostError && (err.code === 'FS_PERMISSION_TIMEOUT' || err.code === 'EXECUTION_CANCELLED')) {
        throw err;
      }
      return;
    }
    dirEntries.sort((a, b) => a.name.localeCompare(b.name));
    for (const dirent of dirEntries) {
      if (execution.signal.aborted) throw new HostError('EXECUTION_CANCELLED');
      if (Date.now() >= deadline || scannedFiles >= MAX_SEARCH_SCANNED_FILES || matches.length >= limit) {
        truncated = true;
        break;
      }
      if (IGNORED_DIRS.has(dirent.name) || dirent.name.startsWith('.')) continue;
      const candidate = join(current, dirent.name);
      let real: string;
      try {
        real = await withFsTimeout(() => realpath(candidate), {
          targetPath: candidate,
          timeoutMs: remainingMs(),
          signal: execution.signal,
        });
        if (!within(root, real)) continue;
      } catch (err) {
        if (err instanceof HostError && (err.code === 'FS_PERMISSION_TIMEOUT' || err.code === 'EXECUTION_CANCELLED')) {
          throw err;
        }
        continue;
      }
      const rel = relative(root, real).replace(/\\/g, '/');
      if (rel && isGitignored(rel, dirent.isDirectory())) continue;
      await walk(root, label, real, depth + 1, isGitignored);
    }
  };

  for (const target of targets) {
    const isGitignored = await loadGitignoreMatcher(target.root, execution.signal);
    await walk(target.root, target.label, target.startPath, 0, isGitignored);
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
  if (!ws.workspacePath) {
    throw new HostError('WORKSPACE_NOT_BOUND', {
      currentState: { workspaceBound: false },
      requiredState: { workspaceBound: true },
      reason: 'No workspace directory is bound to this executor.',
      next: 'Call open_settings_link({ scope: "executor_inspector", section: "workspace" }) so the user can bind a workspace folder.',
      suggestedLink: {
        scope: 'executor_inspector',
        section: 'workspace',
        reason: 'Bind a workspace directory in the inspector.',
      },
    });
  }

  const spec = name === 'write_file' ? WRITE_FILE_SPEC : EDIT_FILE_SPEC;
  const parsed =
    name === 'write_file'
      ? parseToolArguments(name, writeFileSchema, rawInput, spec.inputSchema)
      : parseToolArguments(name, editFileSchema, rawInput, spec.inputSchema);

  let realWorkspace: string;
  try {
    realWorkspace = await withFsTimeout(() => realpath(ws.workspacePath!), {
      targetPath: ws.workspacePath,
      timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
      signal: execution.signal,
    });
  } catch (err) {
    if (err instanceof HostError && (err.code === 'FS_PERMISSION_TIMEOUT' || err.code === 'EXECUTION_CANCELLED')) {
      throw err;
    }
    throw new HostError('INVALID_DIRECTORY');
  }

  const candidate = isAbsolute(parsed.path) ? resolve(parsed.path) : resolve(realWorkspace, parsed.path);
  const nonOwner = isNonOwnerRun(execution.run, principalPolicy);

  // Verify nearest existing ancestor realpath (blocks symlink escape for new files too).
  let probe = (await pathExists(candidate, execution.signal)) ? candidate : dirname(candidate);
  while (!(await pathExists(probe, execution.signal))) {
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  let realProbe: string;
  try {
    realProbe = await withFsTimeout(() => realpath(probe), {
      targetPath: probe,
      timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
      signal: execution.signal,
    });
  } catch (err) {
    if (err instanceof HostError && (err.code === 'FS_PERMISSION_TIMEOUT' || err.code === 'EXECUTION_CANCELLED')) {
      throw err;
    }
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
    if (await isProtectedExternalPath(resolvedCandidate, dataRoot, realWorkspace, [], execution.signal)) {
      throw new HostError('SENSITIVE_PATH_BLOCKED');
    }
  }

  const displayPath = isInsideWorkspace ? relative(realWorkspace, candidate).replace(/\\/g, '/') : resolvedCandidate;
  const resolvedRelPath = isInsideWorkspace ? relative(realWorkspace, resolvedCandidate).replace(/\\/g, '/') : '';
  if (
    !displayPath ||
    (isInsideWorkspace && (isSensitiveWorkspacePath(displayPath) || isSensitiveWorkspacePath(resolvedRelPath)))
  ) {
    throw new HostError('SENSITIVE_PATH_BLOCKED');
  }

  const isGroupChannel = isExternalGroupChannel(execution.run);
  const isSkillConfigWrite =
    isInsideWorkspace &&
    (isWorkspaceSkillConfigPath(displayPath) || isWorkspaceSkillConfigPath(resolvedRelPath)) &&
    ws.policy !== 'trusted';
  const requiresApproval = !isInsideWorkspace || ws.policy === 'ask' || isGroupChannel || isSkillConfigWrite;

  if (name === 'write_file') {
    const writeInput = parsed as z.infer<typeof writeFileSchema>;
    const bytes = Buffer.byteLength(writeInput.content, 'utf8');
    if (bytes > MAX_CONTROLLED_WRITE_BYTES) {
      throw new HostError('FILE_TOO_LARGE', { maxBytes: MAX_CONTROLLED_WRITE_BYTES });
    }
    const fileExists = await pathExists(candidate, execution.signal);
    let before = '';
    let beforeLoaded = !fileExists;
    if (fileExists) {
      try {
        const info = await withFsTimeout(() => stat(candidate), {
          targetPath: candidate,
          timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
          signal: execution.signal,
        });
        if (info.size <= MAX_READ_BYTES) {
          before = await withFsTimeout(() => readFile(candidate, 'utf8'), {
            targetPath: candidate,
            timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
            signal: execution.signal,
          });
          beforeLoaded = true;
        }
      } catch (err) {
        if (err instanceof HostError && (err.code === 'FS_PERMISSION_TIMEOUT' || err.code === 'EXECUTION_CANCELLED')) {
          throw err;
        }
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
    await withFsTimeout(() => mkdir(dirname(candidate), { recursive: true }), {
      targetPath: dirname(candidate),
      timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
      signal: execution.signal,
    });
    await withFsTimeout(() => writeFile(candidate, writeInput.content, 'utf8'), {
      targetPath: candidate,
      timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
      signal: execution.signal,
    });
    return { ok: true, path: displayPath, bytes, ...(!isInsideWorkspace ? { external: true } : {}) };
  }

  const editInput = parsed as z.infer<typeof editFileSchema>;
  if (!(await pathExists(candidate, execution.signal))) throw new HostError('RESOURCE_UNREADABLE');
  const current = await withFsTimeout(() => readFile(candidate, 'utf8'), {
    targetPath: candidate,
    timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
    signal: execution.signal,
  });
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
  await withFsTimeout(() => writeFile(candidate, next, 'utf8'), {
    targetPath: candidate,
    timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
    signal: execution.signal,
  });
  return { ok: true, path: displayPath, bytes, ...(!isInsideWorkspace ? { external: true } : {}) };
}
