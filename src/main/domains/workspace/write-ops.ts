import { lstat, mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import type { FileDiffPreview } from '@tidehand/remote-protocol';
import { structuredPatch } from 'diff';
import type { z } from 'zod';
import { HostError, type Data, type Execution, type Store } from '../../../shared/host';
import type { ProjectRecord } from '../../../shared/projects';
import { STORE_TABLES } from '../../../shared/store-tables';
import type { PrincipalAclPolicy } from '../../remote/acl';
import { DEFAULT_FS_READ_TIMEOUT_MS, withFsTimeout } from '../fs-async-guard';
import { isWorkspaceSkillConfigPath } from '../skill-files';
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
import {
  isForcedStrictExecutionRun,
  isInternalMetaExecutionRun,
  shouldFailClosedOnApproval,
} from '../../policy/run-origin';
import { collectActiveManagedSkillDirs } from '../../policy/skill-paths';
import { isSensitiveWorkspacePath, type TurnChanges } from '../turn-changes';
import {
  isPathInExcludedSubdir,
  isPathInImmutableDir,
  isProjectMetadataRelPath,
  readProjectImmutableDirsSync,
} from '../../policy/project-scope';
import { recordProjectToolFileReference } from '../projects/lifecycle';
import { isProtectedExternalPath, pathExists, resolveExecutorWorkspace } from './path-policy';
import {
  EDIT_FILE_SPEC,
  editFileSchema,
  MAX_CONTROLLED_WRITE_BYTES,
  MAX_READ_BYTES,
  WRITE_FILE_SPEC,
  writeFileSchema,
} from './specs';

export interface WorkspaceWriteApprovalPreview {
  operation: 'create' | 'edit';
  fileExists: boolean;
  fileBytes: number;
  diffPreview?: FileDiffPreview;
  external?: boolean;
}

const MAX_DIFF_PREVIEW_LINES = 8;
const MAX_DIFF_PREVIEW_CHARS = 1200;

export function buildWorkspaceDiffPreview(relPath: string, before: string, after: string): FileDiffPreview {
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
  const isGroupChannel = isExternalGroupChannel(execution.run);
  const isNativeGroupChat = isNativeGroupChatRun(execution.run);
  const privateOwnerGroup = isPrivateOwnerNativeGroupChat(store, execution.run, principalPolicy);
  const canWriteOwnerManagedSkillDirs =
    !nonOwner &&
    !isGroupChannel &&
    (!isNativeGroupChat || privateOwnerGroup) &&
    execution.prepared.metadata?.planMode !== true &&
    !shouldFailClosedOnApproval(execution.run) &&
    !isInternalMetaExecutionRun(execution.run) &&
    !isForcedStrictExecutionRun(execution.run, execution.prepared.metadata);
  const ownerWritableSkillDirs = canWriteOwnerManagedSkillDirs
    ? collectActiveManagedSkillDirs(store, execution.run.request.executor, dataRoot)
    : [];
  const ownerAllowedDataRootDirs = [...(ws.ownBotSandboxPath ? [ws.ownBotSandboxPath] : []), ...ownerWritableSkillDirs];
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
  const lexicallyInsideWorkspace = within(realWorkspace, candidate);

  if (!lexicallyInsideWorkspace) {
    // Only the local owner specifying an explicit absolute path may edit a file outside the bound
    // workspace. Relative traversal, non-owner runs, external IM group channels, and non-trusted
    // ephemeral Flow outputs stay hard-blocked before any filesystem probe.
    if (!isAbsolute(parsed.path) || nonOwner || isGroupChannel || (ws.isEphemeralOutput && !trustedOwnerBypass)) {
      throw new HostError('RESOURCE_OUT_OF_SCOPE');
    }
  }

  const caseFold = process.platform === 'darwin' || process.platform === 'win32';
  const isWithinFolded = (root: string, target: string) =>
    within(root, target) || (caseFold && within(root.toLowerCase(), target.toLowerCase()));

  // Enforce `.tidehand/` metadata and `immutableDirs` across ALL active projects in the store
  // (covers primary projects, secondary linked projects, custom BOT workspaces that are projects,
  // and external absolute writes under `trusted` mode).
  const assertNotInProtectedProjectPath = async (targetAbsPath: string) => {
    const activeProjects = store.list<ProjectRecord>(STORE_TABLES.projects).filter((p) => !p.archived && p.rootPath);
    for (const prj of activeProjects) {
      let realPrjRoot: string;
      try {
        realPrjRoot = await withFsTimeout(() => realpath(prj.rootPath), {
          targetPath: prj.rootPath,
          timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
          signal: execution.signal,
        });
      } catch {
        realPrjRoot = resolve(prj.rootPath);
      }
      if (!isWithinFolded(realPrjRoot, targetAbsPath)) continue;
      const prjRel = relative(realPrjRoot, targetAbsPath).replace(/\\/g, '/');
      if (isProjectMetadataRelPath(prjRel)) {
        throw new HostError('SENSITIVE_PATH_BLOCKED');
      }
      const prjImmutable = readProjectImmutableDirsSync(realPrjRoot);
      if (prjImmutable.length > 0) {
        const immutable = isPathInImmutableDir(realPrjRoot, targetAbsPath, prjImmutable);
        if (immutable.blocked) {
          throw new HostError('IMMUTABLE_SOURCE_DIR', {
            path: prjRel,
            dir: immutable.matchedDir,
            reason: `Directory "${immutable.matchedDir}" is protected as AI read-only source material.`,
            hint: 'Do not overwrite original source files here; create or update a companion *.notes.md file instead.',
          });
        }
      }
    }
  };

  const resolveWriteTarget = async () => {
    // Reject dangling symlinks at candidate (prevents writing through an unresolved symlink into `.tidehand` or outside).
    try {
      const lst = await withFsTimeout(() => lstat(candidate), {
        targetPath: candidate,
        timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
        signal: execution.signal,
      });
      if (lst.isSymbolicLink() && !(await pathExists(candidate, execution.signal))) {
        throw new HostError('SENSITIVE_PATH_BLOCKED', { reason: 'Dangling symbolic link targets cannot be written.' });
      }
    } catch (err) {
      if (err instanceof HostError) throw err;
      // ENOENT is expected for brand-new files.
    }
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
    const isInsideWorkspace =
      isWithinFolded(realWorkspace, resolvedCandidate) && isWithinFolded(realWorkspace, realProbe);

    const allowedDataRootDirs = ownerAllowedDataRootDirs.length > 0 ? ownerAllowedDataRootDirs : undefined;
    if (!isInsideWorkspace) {
      if (!isAbsolute(parsed.path) || nonOwner || isGroupChannel || (ws.isEphemeralOutput && !trustedOwnerBypass)) {
        throw new HostError('RESOURCE_OUT_OF_SCOPE');
      }
      if (
        await isProtectedExternalPath(resolvedCandidate, dataRoot, realWorkspace, [], execution.signal, {
          trustedOwnerBypass,
          interactiveTrustedOwnerPassthrough,
          ...(allowedDataRootDirs ? { allowedDataRootDirs } : {}),
        })
      ) {
        throw new HostError('SENSITIVE_PATH_BLOCKED');
      }
      await assertNotInProtectedProjectPath(resolvedCandidate);
    }

    const displayPath = isInsideWorkspace
      ? relative(realWorkspace, resolvedCandidate).replace(/\\/g, '/')
      : resolvedCandidate;
    const resolvedRelPath = isInsideWorkspace ? relative(realWorkspace, resolvedCandidate).replace(/\\/g, '/') : '';
    if (
      ws.excludedSubdirs &&
      ws.excludedSubdirs.length > 0 &&
      (isPathInExcludedSubdir(ws.projectRootPath ?? realWorkspace, candidate, ws.excludedSubdirs) ||
        isPathInExcludedSubdir(ws.projectRootPath ?? realWorkspace, resolvedCandidate, ws.excludedSubdirs))
    ) {
      throw new HostError('FILE_NOT_FOUND', { path: displayPath });
    }
    if (isInsideWorkspace && (isProjectMetadataRelPath(displayPath) || isProjectMetadataRelPath(resolvedRelPath))) {
      throw new HostError('SENSITIVE_PATH_BLOCKED');
    }
    if (isInsideWorkspace && ws.immutableDirs && ws.immutableDirs.length > 0) {
      const immutable = isPathInImmutableDir(realWorkspace, resolvedCandidate, ws.immutableDirs);
      if (immutable.blocked) {
        throw new HostError('IMMUTABLE_SOURCE_DIR', {
          path: displayPath,
          dir: immutable.matchedDir,
          reason: `Directory "${immutable.matchedDir}" is protected as AI read-only source material.`,
          hint: 'Do not overwrite original source files here; create or update a companion *.notes.md file instead.',
        });
      }
    }
    if (
      !displayPath ||
      (isInsideWorkspace &&
        ((await isProtectedExternalPath(resolvedCandidate, dataRoot, realWorkspace, [], execution.signal, {
          trustedOwnerBypass: true,
          interactiveTrustedOwnerPassthrough,
        })) ||
          (!trustedOwnerBypass &&
            (isSensitiveWorkspacePath(displayPath) || isSensitiveWorkspacePath(resolvedRelPath)))))
    ) {
      throw new HostError('SENSITIVE_PATH_BLOCKED');
    }
    return { isInsideWorkspace, displayPath, resolvedRelPath };
  };

  // For external IM group chats and unapproved external-workspace paths, require approval
  // BEFORE probing file existence, stat, contents, or oldText substrings so unapproved
  // callers cannot use distinct error codes as a filesystem existence/content oracle.
  const deferPreApprovalProbe = isGroupChannel || (!lexicallyInsideWorkspace && !trustedOwnerBypass);
  if (deferPreApprovalProbe) {
    if (
      ws.excludedSubdirs &&
      ws.excludedSubdirs.length > 0 &&
      isPathInExcludedSubdir(ws.projectRootPath ?? realWorkspace, candidate, ws.excludedSubdirs)
    ) {
      throw new HostError('FILE_NOT_FOUND');
    }
    const previewDisplayPath = lexicallyInsideWorkspace
      ? relative(realWorkspace, candidate).replace(/\\/g, '/')
      : candidate;
    if (!previewDisplayPath) {
      throw new HostError('SENSITIVE_PATH_BLOCKED');
    }
    if (!lexicallyInsideWorkspace) {
      // Check ancestor-based external path protection without probing the leaf candidate itself.
      let ancestorProbe = dirname(candidate);
      while (!(await pathExists(ancestorProbe, execution.signal))) {
        const parent = dirname(ancestorProbe);
        if (parent === ancestorProbe) break;
        ancestorProbe = parent;
      }
      let realAncestor = ancestorProbe;
      try {
        realAncestor = await withFsTimeout(() => realpath(ancestorProbe), {
          targetPath: ancestorProbe,
          timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
          signal: execution.signal,
        });
      } catch (err) {
        if (err instanceof HostError && (err.code === 'FS_PERMISSION_TIMEOUT' || err.code === 'EXECUTION_CANCELLED')) {
          throw err;
        }
      }
      const ancestorTail = relative(ancestorProbe, candidate);
      const lexicalResolved = ancestorTail ? resolve(realAncestor, ancestorTail) : realAncestor;
      if (
        await isProtectedExternalPath(lexicalResolved, dataRoot, realWorkspace, [], execution.signal, {
          ...(ownerAllowedDataRootDirs.length > 0 ? { allowedDataRootDirs: ownerAllowedDataRootDirs } : {}),
        })
      ) {
        throw new HostError('SENSITIVE_PATH_BLOCKED');
      }
      await assertNotInProtectedProjectPath(lexicalResolved);
    }

    if (name === 'write_file') {
      const writeInput = parsed as z.infer<typeof writeFileSchema>;
      const bytes = Buffer.byteLength(writeInput.content, 'utf8');
      if (bytes > MAX_CONTROLLED_WRITE_BYTES) {
        throw new HostError('FILE_TOO_LARGE', { maxBytes: MAX_CONTROLLED_WRITE_BYTES });
      }
      await approveWrite(previewDisplayPath, {
        operation: 'create',
        fileExists: false,
        fileBytes: bytes,
        ...(!lexicallyInsideWorkspace ? { external: true } : {}),
      });
      const { isInsideWorkspace, displayPath } = await resolveWriteTarget();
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
      recordProjectToolFileReference(store, execution.run, ws.projectId, candidate);
      return { ok: true, path: displayPath, bytes, ...(!isInsideWorkspace ? { external: true } : {}) };
    }

    const editInput = parsed as z.infer<typeof editFileSchema>;
    await approveWrite(previewDisplayPath, {
      operation: 'edit',
      fileExists: true,
      fileBytes: Buffer.byteLength(editInput.newText, 'utf8'),
      ...(!lexicallyInsideWorkspace ? { external: true } : {}),
    });
    const { isInsideWorkspace, displayPath } = await resolveWriteTarget();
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
    intent();
    if (isInsideWorkspace && !ws.isEphemeralOutput) turnChanges?.capturePreimage(execution.run.id, candidate);
    await withFsTimeout(() => writeFile(candidate, next, 'utf8'), {
      targetPath: candidate,
      timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
      signal: execution.signal,
    });
    recordProjectToolFileReference(store, execution.run, ws.projectId, candidate);
    return { ok: true, path: displayPath, bytes, ...(!isInsideWorkspace ? { external: true } : {}) };
  }

  const { isInsideWorkspace, displayPath, resolvedRelPath } = await resolveWriteTarget();
  const isSkillConfigWrite =
    isInsideWorkspace &&
    (isWorkspaceSkillConfigPath(displayPath) || isWorkspaceSkillConfigPath(resolvedRelPath)) &&
    !trustedOwnerBypass;
  const requiresApproval =
    (!isInsideWorkspace && !trustedOwnerBypass) ||
    (ws.policy === 'ask' && !ws.isEphemeralOutput) ||
    isGroupChannel ||
    isSkillConfigWrite;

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
    if (isInsideWorkspace) {
      recordProjectToolFileReference(store, execution.run, ws.projectId, candidate);
    }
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
  if (isInsideWorkspace) {
    recordProjectToolFileReference(store, execution.run, ws.projectId, candidate);
  }
  return { ok: true, path: displayPath, bytes, ...(!isInsideWorkspace ? { external: true } : {}) };
}
