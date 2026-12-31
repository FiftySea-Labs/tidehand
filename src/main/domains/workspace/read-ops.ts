import { createHash } from 'node:crypto';
import { constants as fsConstants, type Stats } from 'node:fs';
import { open, readFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, relative, resolve } from 'node:path';
import { HostError, type Data, type Execution, type Store } from '../../../shared/host';
import { isProjectMemoryPath } from '../../tools/project-memory-privacy';
import { checkedProjectFile, snapshotProjectDirectories } from '../projects/guarded-read';
import { assertLiveProjectScope } from '../../policy/workspace-scope';
import { readBoundedUtf8File } from '../../platform/safe-fs';
import { isPathInExcludedSubdir } from '../../policy/project-scope';
import { isWithinWorkspace } from '../../policy/sensitive-paths';
import { collectActiveManagedSkillDirs } from '../../policy/skill-paths';
import type { PrincipalAclPolicy } from '../../remote/acl';
import { DEFAULT_FS_READ_TIMEOUT_MS, readBoundedFileAsync, withFsTimeout } from '../fs-async-guard';
import { extractPdfText } from '../pdf-extract';
import { validateImageBuffer } from '../image-validation';
import { within } from '../skills';
import { parseToolArguments } from '../tool-registry';
import {
  isExternalGroupChannel,
  isInteractiveTrustedOwnerRun,
  isNativeGroupChatRun,
  isNonOwnerRun,
  isPrivateOwnerNativeGroupChat,
  resolveTrustedOwnerBypass,
} from '../trusted-policy';
import { isSensitiveWorkspacePath } from '../turn-changes';
import { recordProjectToolFileReference } from '../projects/lifecycle';
import {
  getRunReadFilePaths,
  getTrustedDefaultDirectoryPaths,
  isProtectedExternalPath,
  resolveAuthorizedReadRoots,
  resolveCodexSystemSkillTarget,
  resolveExecutorWorkspace,
  resolveRunReadFileTarget,
  resolveScopedTarget,
  resolveTrustedExternalReadTarget,
  throwSensitivePathBlocked,
  type ReadGrantRow,
} from './path-policy';
import {
  MAX_IMAGE_DATA_URL_BYTES,
  MAX_IMAGE_FILE_BYTES,
  MAX_READ_BYTES,
  MAX_SEARCH_FILE_BYTES,
  READ_FILE_SPEC,
  READ_IMAGE_SPEC,
  readFileSchema,
  readImageSchema,
} from './specs';

async function readMagicHeader(realPath: string, length: number, signal?: AbortSignal): Promise<Buffer> {
  return withFsTimeout(
    async () => {
      const noFollow = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
      const nonBlock = typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0;
      const handle = await open(realPath, fsConstants.O_RDONLY | noFollow | nonBlock);
      try {
        const info = await handle.stat();
        if (!info.isFile()) {
          throw new HostError('RESOURCE_UNREADABLE');
        }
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
  try {
    const sample = await readMagicHeader(realPath, 5, signal);
    return extname(realPath).toLowerCase() === '.pdf' || sample.toString('latin1') === '%PDF-';
  } catch (err) {
    if (err instanceof HostError) throw err;
    return false;
  }
}

async function isZipArchiveTarget(realPath: string, signal?: AbortSignal): Promise<boolean> {
  try {
    const sample = await readMagicHeader(realPath, 4, signal);
    if (extname(realPath).toLowerCase() === '.zip') return true;
    return (
      sample.length >= 4 &&
      sample[0] === 0x50 &&
      sample[1] === 0x4b &&
      ((sample[2] === 0x03 && sample[3] === 0x04) ||
        (sample[2] === 0x05 && sample[3] === 0x06) ||
        (sample[2] === 0x07 && sample[3] === 0x08))
    );
  } catch (err) {
    if (err instanceof HostError) throw err;
    return false;
  }
}

export function sliceBoundedText(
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

export function inspectImageHeader(buf: Buffer): { mimeType: string; width?: number; height?: number } | null {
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

export interface WorkspaceReadOpsOptions {
  approveRead?: (details: { toolName: string; target: string; previewInput: Data }) => Promise<void>;
  onIntent?: () => void;
}

/**
 * Derives a human-readable approval target purely lexically (zero filesystem probes)
 * so unapproved callers cannot use pre-approval errors as an existence oracle.
 */
export function formatPreApprovalReadTarget(requestedPath: string, workspacePath?: string): string {
  if (!isAbsolute(requestedPath)) {
    return requestedPath.replace(/\\/g, '/').replace(/^\.\//, '') || requestedPath;
  }
  const normalizedTarget = resolve(requestedPath);
  if (workspacePath) {
    const normalizedWs = resolve(workspacePath);
    if (within(normalizedWs, normalizedTarget)) {
      const rel = relative(normalizedWs, normalizedTarget).replace(/\\/g, '/');
      if (rel && !rel.startsWith('..')) return rel;
    }
  }
  return basename(normalizedTarget) || requestedPath;
}

/**
 * Checks whether an unresolvable absolute path's nearest existing ancestor lies outside
 * all authorized read roots without probing the leaf target itself.
 */
export async function isAbsolutePathOutsideRoots(
  requestedPath: string,
  roots: ReadonlyArray<{ root: string }>,
  signal?: AbortSignal,
): Promise<boolean> {
  if (!isAbsolute(requestedPath)) return false;
  let probe = dirname(resolve(requestedPath));
  while (true) {
    try {
      const realProbe = await withFsTimeout(() => realpath(probe), {
        targetPath: probe,
        timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
        signal,
      });
      return !roots.some((entry) => within(entry.root, realProbe));
    } catch (err) {
      if (err instanceof HostError && (err.code === 'FS_PERMISSION_TIMEOUT' || err.code === 'EXECUTION_CANCELLED')) {
        throw err;
      }
      const parent = dirname(probe);
      if (parent === probe) return true;
      probe = parent;
    }
  }
}

export function throwExternalReadPermissionRequired(): never {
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

/**
 * Lexically checks whether an untrusted absolute `requestedPath` matches any trusted
 * pre-authorized file path (resolving `realpath` ONLY on trusted allowlist entries, never
 * on untrusted `requestedPath`) so unapproved paths in external IM group chats never
 * trigger `realpath` / macOS TCC probes prior to `approveRead`.
 */
async function matchesTrustedFilePathWithoutProbingInput(
  requestedPath: string,
  allowedPaths: readonly string[],
  signal?: AbortSignal,
): Promise<boolean> {
  if (!allowedPaths.length || !isAbsolute(requestedPath)) return false;
  const resolvedInput = resolve(requestedPath);
  const inputVariants = new Set<string>([resolvedInput]);
  if (
    process.platform === 'darwin' &&
    (resolvedInput.startsWith('/var/') || resolvedInput.startsWith('/tmp/') || resolvedInput.startsWith('/etc/'))
  ) {
    inputVariants.add(`/private${resolvedInput}`);
  }
  for (const allowed of allowedPaths) {
    const resolvedAllowed = resolve(allowed);
    if (inputVariants.has(resolvedAllowed)) return true;
    try {
      const realAllowed = await withFsTimeout(() => realpath(resolvedAllowed), {
        targetPath: resolvedAllowed,
        timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
        signal,
      });
      if (inputVariants.has(realAllowed)) return true;
    } catch (err) {
      if (err instanceof HostError && (err.code === 'FS_PERMISSION_TIMEOUT' || err.code === 'EXECUTION_CANCELLED')) {
        throw err;
      }
      // Ignore stale/missing allowlist entries.
    }
  }
  return false;
}

export async function executeReadFile(
  store: Store,
  execution: Execution,
  activeGrants: readonly ReadGrantRow[],
  rawInput: Data,
  principalPolicy?: PrincipalAclPolicy,
  dataRoot?: string,
  options?: WorkspaceReadOpsOptions,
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
  assertLiveProjectScope(store, execution.run, execution.prepared);
  const requested = resolve(ws.workspacePath ?? '.', input.path);
  const projectRoots = [
    ...(ws.projectRootPath ? [ws.projectRootPath] : []),
    ...(ws.secondaryWorkspaces ?? []).filter((entry) => entry.kind === 'project').map((entry) => entry.rootPath),
  ];
  const projectRoot = projectRoots.find((root) => within(root, requested));
  const currentRoot = ws.projectRootPath ?? projectRoot;
  const recheck = currentRoot ? snapshotProjectDirectories(currentRoot) : undefined;
  const checkScope = () => {
    assertLiveProjectScope(store, execution.run, execution.prepared);
    recheck?.();
  };
  const runDirs = Array.isArray(execution.prepared.metadata?.runDirectoryPaths)
    ? (execution.prepared.metadata.runDirectoryPaths as string[])
    : [];
  const runReadFilePaths = getRunReadFilePaths(execution);
  const trustedDefaultDirs = getTrustedDefaultDirectoryPaths(execution);
  const nonOwner = isNonOwnerRun(execution.run, principalPolicy);
  const roots = await resolveAuthorizedReadRoots(execution.run, ws, activeGrants, runDirs, execution.signal, {
    dataRoot,
    nonOwner,
    trustedDefaultDirs,
  });
  let target: { realPath: string; matchedRoot: { root: string; label: string } };
  let isAttachmentRead = false;
  let isCodexSystemSkillRead = false;
  const isGroupChannel = isExternalGroupChannel(execution.run);
  const trustedOwnerBypass = resolveTrustedOwnerBypass({
    store,
    run: execution.run,
    policy: ws.policy,
    principalPolicy,
  });
  const interactiveTrustedOwnerPassthrough = isInteractiveTrustedOwnerRun({
    store,
    run: execution.run,
    policy: ws.policy,
    principalPolicy,
    metadata: execution.prepared.metadata,
    planMode: execution.prepared.metadata?.planMode === true,
    allowWorkspaceWrite: ws.allowWorkspaceWrite,
  });
  const isNativeGroupChat = isNativeGroupChatRun(execution.run);
  const privateOwnerGroup = isNativeGroupChat
    ? isPrivateOwnerNativeGroupChat(store, execution.run, principalPolicy)
    : false;
  const ownerSkillEligible = !nonOwner && !isGroupChannel && (!isNativeGroupChat || privateOwnerGroup);
  const allowedSkillDirs = ownerSkillEligible
    ? collectActiveManagedSkillDirs(store, execution.run.request.executor, dataRoot)
    : [];
  const allowedDataRootReadDirs = [...(ws.ownBotSandboxPath ? [ws.ownBotSandboxPath] : []), ...allowedSkillDirs];
  const preMatchedAttachment =
    isGroupChannel && (await matchesTrustedFilePathWithoutProbingInput(input.path, runReadFilePaths, execution.signal))
      ? await resolveRunReadFileTarget(input.path, runReadFilePaths, execution.signal)
      : undefined;
  if (isGroupChannel && !preMatchedAttachment) {
    if (!options?.approveRead) {
      throw new HostError('TOOL_APPROVAL_REQUIRED', {
        toolName: READ_FILE_SPEC.name,
        reason: 'EXTERNAL_GROUP_WORKSPACE_READ',
      });
    }
    const previewTarget = formatPreApprovalReadTarget(input.path, ws.workspacePath);
    await options.approveRead({
      toolName: READ_FILE_SPEC.name,
      target: previewTarget,
      previewInput: {
        path: previewTarget,
        ...(input.startLine !== undefined ? { startLine: input.startLine } : {}),
        ...(input.endLine !== undefined ? { endLine: input.endLine } : {}),
      },
    });
  }
  if (preMatchedAttachment) {
    target = preMatchedAttachment;
    isAttachmentRead = true;
  } else {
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
            {
              allowSafeSshConfig: true,
              trustedOwnerBypass,
              interactiveTrustedOwnerPassthrough,
              store,
              ...(allowedDataRootReadDirs.length ? { allowedDataRootDirs: allowedDataRootReadDirs } : {}),
            },
          );
          if (trustedTarget) {
            target = trustedTarget;
          } else {
            // SEC-03: Allow Owner non-group (or private-owner-only group) runs to read companion files inside enabled managed Skill directories.
            const matchedSkillDir =
              ownerSkillEligible && isAbsolute(input.path) && allowedSkillDirs.length > 0
                ? allowedSkillDirs.find((dir) => isWithinWorkspace(input.path, dir))
                : undefined;
            if (matchedSkillDir) {
              const realSkillFile = await withFsTimeout(() => realpath(resolve(input.path)), {
                targetPath: input.path,
                timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
                signal: execution.signal,
              });
              if (!isWithinWorkspace(realSkillFile, matchedSkillDir)) {
                throwSensitivePathBlocked(realSkillFile);
              }
              target = { realPath: realSkillFile, matchedRoot: { root: matchedSkillDir, label: 'managed_skill' } };
            } else {
              // SEC-03: Non-owner runs and external IM group channels must never read host system skill files.
              const codexSkillTarget =
                !nonOwner && !isGroupChannel
                  ? await resolveCodexSystemSkillTarget(input.path, dataRoot, execution.signal)
                  : undefined;
              if (!codexSkillTarget) throw error;
              target = codexSkillTarget;
              isCodexSystemSkillRead = true;
            }
          }
        }
      } else if (
        error instanceof HostError &&
        error.code === 'RESOURCE_UNREADABLE' &&
        isAbsolute(input.path) &&
        !trustedOwnerBypass
      ) {
        if (await isAbsolutePathOutsideRoots(input.path, roots, execution.signal)) {
          throwExternalReadPermissionRequired();
        }
        throw error;
      } else {
        throw error;
      }
    }
  }
  const { realPath, matchedRoot } = target;
  const rel = relative(matchedRoot.root, realPath).replace(/\\/g, '/');
  if (
    ws.excludedSubdirs &&
    ws.excludedSubdirs.length > 0 &&
    (ws.projectRootPath || ws.workspacePath) &&
    isPathInExcludedSubdir(ws.projectRootPath ?? ws.workspacePath!, realPath, ws.excludedSubdirs)
  ) {
    throw new HostError('FILE_NOT_FOUND', { path: rel || input.path });
  }
  if (
    !rel ||
    rel.startsWith('..') ||
    (!isAttachmentRead && !trustedOwnerBypass && isSensitiveWorkspacePath(rel)) ||
    (!isAttachmentRead &&
      !isCodexSystemSkillRead &&
      (await isProtectedExternalPath(realPath, dataRoot, ws.workspacePath, runReadFilePaths, execution.signal, {
        trustedOwnerBypass,
        interactiveTrustedOwnerPassthrough,
        ...(allowedDataRootReadDirs.length ? { allowedDataRootDirs: allowedDataRootReadDirs } : {}),
      })))
  ) {
    throwSensitivePathBlocked(realPath);
  }
  checkScope();
  options?.onIntent?.();

  const memoryFile = isProjectMemoryPath(requested) || isProjectMemoryPath(realPath);
  // Resolve authorization first, then open project instructions through the same
  // canonical, single-link path used for prompt injection, including line slices.
  const isInstructions = (path: string) => /^(?:PROJECT|AGENTS|CLAUDE)\.md$/iu.test(basename(path));
  const instructionRoot = projectRoot ?? projectRoots.find((root) => within(root, realPath));
  if (memoryFile || (instructionRoot && (isInstructions(requested) || isInstructions(realPath)))) {
    if (requested !== realPath || !checkedProjectFile(requested)) throwSensitivePathBlocked(requested);
    const sliced = input.startLine !== undefined || input.endLine !== undefined;
    const { text } = readBoundedUtf8File(
      requested,
      instructionRoot ?? matchedRoot.root,
      sliced ? MAX_SEARCH_FILE_BYTES : MAX_READ_BYTES,
      {
        requireCanonicalPath: true,
      },
    );
    checkScope();
    const result = sliced ? sliceBoundedText(text, input.startLine, input.endLine) : { text };
    if (memoryFile) return { ...result, source: 'project_memory_read' };
    recordProjectToolFileReference(store, execution.run, ws.projectId, realPath);
    return result;
  }
  if (await isPdfTarget(realPath, execution.signal)) {
    checkScope();
    const extracted = extractPdfText(realPath);
    const sliced = sliceBoundedText(extracted.text, input.startLine, input.endLine);
    recordProjectToolFileReference(store, execution.run, ws.projectId, realPath);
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
    const content = await readBoundedFileAsync(realPath, matchedRoot.root, MAX_READ_BYTES, {
      signal: execution.signal,
    });
    checkScope();
    recordProjectToolFileReference(store, execution.run, ws.projectId, realPath);
    return {
      text: content,
    };
  }

  // For sliced reading, allow up to 1 MB source file and return a bounded slice (<= 64 KB).
  const fullText = await readBoundedFileAsync(realPath, matchedRoot.root, MAX_SEARCH_FILE_BYTES, {
    signal: execution.signal,
  });
  checkScope();
  recordProjectToolFileReference(store, execution.run, ws.projectId, realPath);
  return sliceBoundedText(fullText, input.startLine, input.endLine);
}

export async function executeReadImage(
  store: Store,
  execution: Execution,
  activeGrants: readonly ReadGrantRow[],
  rawInput: Data,
  principalPolicy?: PrincipalAclPolicy,
  dataRoot?: string,
  allowedScreenshotPaths: readonly string[] = [],
  options?: WorkspaceReadOpsOptions,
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

  const isGroupChannel = isExternalGroupChannel(execution.run);

  // Also allow inspecting exact managed browser screenshots captured during THIS run
  // and user-uploaded attachments bound to THIS run/session only.
  // For external IM group chats, verify lexical match against trusted allowlist entries
  // BEFORE calling `realpath` on untrusted `input.path` to avoid pre-approval fs/TCC probes.
  let matchedDirectFileRealPath: string | undefined;
  const shouldProbeDirectFile =
    directAllowedFiles.length > 0 &&
    isAbsolute(input.path) &&
    (!isGroupChannel ||
      (await matchesTrustedFilePathWithoutProbingInput(input.path, directAllowedFiles, execution.signal)));
  if (shouldProbeDirectFile) {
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

  if (isGroupChannel && !matchedDirectFileRealPath) {
    if (!options?.approveRead) {
      throw new HostError('TOOL_APPROVAL_REQUIRED', {
        toolName: READ_IMAGE_SPEC.name,
        reason: 'EXTERNAL_GROUP_WORKSPACE_READ',
      });
    }
    const previewTarget = formatPreApprovalReadTarget(input.path, ws.workspacePath);
    await options.approveRead({
      toolName: READ_IMAGE_SPEC.name,
      target: previewTarget,
      previewInput: { path: previewTarget },
    });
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
    const nonOwner = isNonOwnerRun(execution.run, principalPolicy);
    const trustedOwnerBypass = resolveTrustedOwnerBypass({
      store,
      run: execution.run,
      policy: ws.policy,
      principalPolicy,
    });
    const interactiveTrustedOwnerPassthrough = isInteractiveTrustedOwnerRun({
      store,
      run: execution.run,
      policy: ws.policy,
      principalPolicy,
      metadata: execution.prepared.metadata,
      planMode: execution.prepared.metadata?.planMode === true,
      allowWorkspaceWrite: ws.allowWorkspaceWrite,
    });
    const isNativeGroupChat = isNativeGroupChatRun(execution.run);
    const privateOwnerGroup = isNativeGroupChat
      ? isPrivateOwnerNativeGroupChat(store, execution.run, principalPolicy)
      : false;
    const ownerSkillEligible = !nonOwner && !isGroupChannel && (!isNativeGroupChat || privateOwnerGroup);
    const allowedSkillDirs = ownerSkillEligible
      ? collectActiveManagedSkillDirs(store, execution.run.request.executor, dataRoot)
      : [];
    const allowedDataRootReadDirs = [...(ws.ownBotSandboxPath ? [ws.ownBotSandboxPath] : []), ...allowedSkillDirs];
    const trustedDefaultDirs = getTrustedDefaultDirectoryPaths(execution);
    const roots = await resolveAuthorizedReadRoots(execution.run, ws, activeGrants, runDirs, execution.signal, {
      dataRoot,
      nonOwner,
      trustedDefaultDirs,
    });
    let scoped: { realPath: string; matchedRoot: { root: string; label: string } };
    try {
      scoped = await resolveScopedTarget(input.path, ws, roots, execution.signal);
    } catch (error) {
      if (error instanceof HostError && error.code === 'TOOL_PERMISSION_REQUIRED') {
        const trustedTarget = await resolveTrustedExternalReadTarget(
          input.path,
          ws,
          execution.run,
          principalPolicy,
          dataRoot,
          runReadFilePaths,
          execution.signal,
          {
            trustedOwnerBypass,
            interactiveTrustedOwnerPassthrough,
            store,
            ...(allowedDataRootReadDirs.length ? { allowedDataRootDirs: allowedDataRootReadDirs } : {}),
          },
        );
        if (trustedTarget) {
          scoped = trustedTarget;
        } else {
          const matchedSkillDir =
            ownerSkillEligible && isAbsolute(input.path) && allowedSkillDirs.length > 0
              ? allowedSkillDirs.find((dir) => isWithinWorkspace(input.path, dir))
              : undefined;
          if (!matchedSkillDir) throw error;
          const realSkillImage = await withFsTimeout(() => realpath(resolve(input.path)), {
            targetPath: input.path,
            timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
            signal: execution.signal,
          });
          if (!isWithinWorkspace(realSkillImage, matchedSkillDir)) {
            throwSensitivePathBlocked(realSkillImage);
          }
          scoped = { realPath: realSkillImage, matchedRoot: { root: matchedSkillDir, label: 'managed_skill' } };
        }
      } else if (
        error instanceof HostError &&
        error.code === 'RESOURCE_UNREADABLE' &&
        isAbsolute(input.path) &&
        !trustedOwnerBypass
      ) {
        if (await isAbsolutePathOutsideRoots(input.path, roots, execution.signal)) {
          throwExternalReadPermissionRequired();
        }
        throw error;
      } else {
        throw error;
      }
    }
    realPath = scoped.realPath;
    rel = relative(scoped.matchedRoot.root, realPath).replace(/\\/g, '/');
    if (
      ws.excludedSubdirs &&
      ws.excludedSubdirs.length > 0 &&
      (ws.projectRootPath || ws.workspacePath) &&
      isPathInExcludedSubdir(ws.projectRootPath ?? ws.workspacePath!, realPath, ws.excludedSubdirs)
    ) {
      throw new HostError('FILE_NOT_FOUND', { path: rel || input.path });
    }
    if (
      !rel ||
      rel.startsWith('..') ||
      (!trustedOwnerBypass && isSensitiveWorkspacePath(rel)) ||
      (await isProtectedExternalPath(realPath, dataRoot, ws.workspacePath, directAllowedFiles, execution.signal, {
        trustedOwnerBypass,
        interactiveTrustedOwnerPassthrough,
        ...(allowedDataRootReadDirs.length ? { allowedDataRootDirs: allowedDataRootReadDirs } : {}),
      }))
    ) {
      throwSensitivePathBlocked(realPath);
    }
  }
  if (
    ws.excludedSubdirs &&
    ws.excludedSubdirs.length > 0 &&
    (ws.projectRootPath || ws.workspacePath) &&
    isPathInExcludedSubdir(ws.projectRootPath ?? ws.workspacePath!, realPath, ws.excludedSubdirs)
  ) {
    throw new HostError('FILE_NOT_FOUND', { path: rel || input.path });
  }
  options?.onIntent?.();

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
  const extHint = extname(realPath).toLowerCase() === '.svg' ? 'image/svg+xml' : undefined;
  const validation = validateImageBuffer(buf, extHint);
  if (!validation.ok) {
    throw new HostError(validation.code, { reason: validation.reason, path: rel });
  }

  const sha256 = createHash('sha256').update(buf).digest('hex');
  const wantDataUrl = input.includeDataUrl !== false;
  const includeData = wantDataUrl && buf.length <= MAX_IMAGE_DATA_URL_BYTES;
  recordProjectToolFileReference(store, execution.run, ws.projectId, realPath);

  return {
    path: rel,
    mimeType: validation.mimeType,
    valid: true,
    ...(validation.width !== undefined ? { width: validation.width } : {}),
    ...(validation.height !== undefined ? { height: validation.height } : {}),
    bytes: buf.length,
    sha256,
    ...(includeData
      ? { dataUrl: `data:${validation.mimeType};base64,${buf.toString('base64')}` }
      : { dataUrlOmitted: wantDataUrl && buf.length > MAX_IMAGE_DATA_URL_BYTES }),
  };
}
