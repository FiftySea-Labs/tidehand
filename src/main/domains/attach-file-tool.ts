import { readFile, stat } from 'node:fs/promises';
import { basename, isAbsolute, relative, resolve } from 'node:path';
import { z } from 'zod';
import {
  HostError,
  type AttachmentMeta,
  type Data,
  type Execution,
  type Item,
  type Run,
  type Store,
} from '../../shared/host';
import type { PrincipalAclPolicy } from '../remote/acl';
import { isPathInExcludedSubdir } from '../policy/project-scope';
import { recordProjectToolFileReference } from './projects/lifecycle';
import { classifyAttachment, MAX_ATTACHMENT_BYTES } from './attachments';
import { validateImageBuffer } from './image-validation';
import { DEFAULT_FS_READ_TIMEOUT_MS, withFsTimeout } from './fs-async-guard';
import { safeRealpath } from './safe-realpath';
import { within } from './skills';
import { defineBuiltinTool, parseToolArguments, type BuiltinToolSpec } from './tool-registry';
import { isExternalGroupChannel, isInteractiveTrustedOwnerRun, isNonOwnerRun } from './trusted-policy';
import { isSensitiveWorkspacePath } from './turn-changes';
import {
  isProtectedExternalPath,
  resolveAuthorizedReadRoots,
  resolveExecutorWorkspace,
  resolveTrustedExternalReadTarget,
  type ReadGrantRow,
} from './workspace-tools';
import { getTrustedDefaultDirectoryPaths } from './workspace/path-policy';
import { formatPreApprovalReadTarget, isAbsolutePathOutsideRoots } from './workspace/read-ops';

export const RUN_ATTACHMENTS_STAGE_TABLE = 'run_attachments_stage';
const MAX_STAGED_DELIVERABLES_PER_RUN = 10;

export const attachFileSchema = z.strictObject({
  path: z
    .string()
    .trim()
    .min(1)
    .max(4096)
    .describe('Workspace-relative or authorized absolute path of the file to deliver to the user.'),
  name: z.string().trim().min(1).max(180).optional().describe('Optional friendly display filename.'),
  caption: z.string().trim().max(240).optional().describe('Optional brief note describing the deliverable.'),
});

export const ATTACH_FILE_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'attach_file',
  domain: 'presentation',
  description: 'Attach a workspace file to this reply.',
  guidance:
    'Use attach_file after generating a file in the workspace (reports, CSV, PDF, charts, exports) so it appears as a downloadable attachment card on desktop and mobile. Never attach credentials or sensitive files.',
  searchAlias: 'attach file deliver report csv pdf image download export artifact',
  schema: attachFileSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'direct',
});

export interface RunAttachmentsStageRecord extends Item {
  runId: string;
  attachments: AttachmentMeta[];
}

/**
 * Appends a staged attachment onto the active run's deliverable queue so
 * `bots.settle` and `flows.settle` automatically attach it to the assistant
 * message or Flow result record.
 */
export function recordRunDeliverableAttachment(store: Store, runId: string, meta: AttachmentMeta): void {
  const existing = store.get<RunAttachmentsStageRecord>(RUN_ATTACHMENTS_STAGE_TABLE, runId);
  const current = existing?.attachments ?? [];
  if (current.some((item) => item.id === meta.id)) return;
  if (current.length >= MAX_STAGED_DELIVERABLES_PER_RUN) return;
  store.put<RunAttachmentsStageRecord>(RUN_ATTACHMENTS_STAGE_TABLE, {
    id: runId,
    runId,
    attachments: [...current, meta],
  });
}

/**
 * Consumes and returns staged deliverable attachments for a settling run.
 */
export function consumeRunDeliverableAttachments(store: Store, runId: string): AttachmentMeta[] {
  const existing = store.get<RunAttachmentsStageRecord>(RUN_ATTACHMENTS_STAGE_TABLE, runId);
  if (!existing) return [];
  store.remove(RUN_ATTACHMENTS_STAGE_TABLE, runId);
  return Array.isArray(existing.attachments) ? existing.attachments : [];
}

/**
 * Resolves and validates a file path against the executor's authorized read roots,
 * blocking path traversal, symlinks outside scope, and sensitive credential files.
 * Shared by `attach_file` and `browser_upload`.
 */
export async function resolveAuthorizedFileForExport(
  store: Store,
  execution: Execution,
  activeGrants: readonly ReadGrantRow[],
  requestedPath: string,
  principalPolicy?: PrincipalAclPolicy,
  dataRoot?: string,
): Promise<{ realPath: string; relPath: string; bytes: number }> {
  const runOutputDir =
    typeof execution.prepared.metadata?.runOutputDir === 'string'
      ? execution.prepared.metadata.runOutputDir
      : undefined;
  const ws = resolveExecutorWorkspace(store, execution.run, principalPolicy, dataRoot, runOutputDir);
  const runDirs = Array.isArray(execution.prepared.metadata?.runDirectoryPaths)
    ? (execution.prepared.metadata.runDirectoryPaths as string[])
    : [];
  const nonOwner = isNonOwnerRun(execution.run, principalPolicy);
  const interactiveTrustedOwnerPassthrough = isInteractiveTrustedOwnerRun({
    store,
    run: execution.run,
    policy: ws.policy,
    principalPolicy,
    metadata: execution.prepared.metadata,
    planMode: execution.prepared.metadata?.planMode === true,
    allowWorkspaceWrite: ws.allowWorkspaceWrite,
  });
  const trustedDefaultDirs = getTrustedDefaultDirectoryPaths(execution);
  const roots = await resolveAuthorizedReadRoots(execution.run, ws, activeGrants, runDirs, execution.signal, {
    dataRoot,
    nonOwner,
    trustedDefaultDirs,
  });

  let candidate: string;
  if (isAbsolute(requestedPath)) {
    candidate = resolve(requestedPath);
  } else {
    if (!ws.workspacePath) throw new HostError('RESOURCE_OUT_OF_SCOPE');
    let realWs: string;
    try {
      realWs = await withFsTimeout(() => safeRealpath(ws.workspacePath!), {
        targetPath: ws.workspacePath,
        timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
        signal: execution.signal,
      });
    } catch (err) {
      if (err instanceof HostError && (err.code === 'FS_PERMISSION_TIMEOUT' || err.code === 'EXECUTION_CANCELLED')) {
        throw err;
      }
      throw new HostError('RESOURCE_OUT_OF_SCOPE');
    }
    candidate = resolve(realWs, requestedPath);
    if (!within(realWs, candidate)) throw new HostError('RESOURCE_OUT_OF_SCOPE');
  }

  let realPath: string;
  try {
    realPath = await withFsTimeout(() => safeRealpath(candidate), {
      targetPath: candidate,
      timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
      signal: execution.signal,
    });
  } catch (err) {
    if (err instanceof HostError && (err.code === 'FS_PERMISSION_TIMEOUT' || err.code === 'EXECUTION_CANCELLED')) {
      throw err;
    }
    if (isAbsolute(requestedPath) && (await isAbsolutePathOutsideRoots(requestedPath, roots, execution.signal))) {
      throw new HostError('TOOL_PERMISSION_REQUIRED', {
        reason: 'Attaching a file outside the bound workspace requires Trusted mode or an authorized folder.',
        requiredState: { permissionPolicy: 'trusted', alternative: 'place file inside workspace' },
        next: 'Call open_settings_link({ scope: "executor_inspector", section: "permissions" }) to guide the user.',
        suggestedLink: {
          scope: 'executor_inspector',
          section: 'permissions',
          reason: 'Adjust permission policy in the inspector.',
        },
      });
    }
    throw new HostError('RESOURCE_UNREADABLE');
  }

  let matchedRoot = roots.find((entry) => within(entry.root, realPath));
  if (!matchedRoot && isAbsolute(requestedPath) && interactiveTrustedOwnerPassthrough) {
    const trustedTarget = await resolveTrustedExternalReadTarget(
      requestedPath,
      ws,
      execution.run,
      principalPolicy,
      dataRoot,
      [],
      execution.signal,
      { store, interactiveTrustedOwnerPassthrough },
    );
    if (trustedTarget) {
      realPath = trustedTarget.realPath;
      matchedRoot = trustedTarget.matchedRoot;
    }
  }
  if (!matchedRoot) {
    if (!isAbsolute(requestedPath)) throw new HostError('RESOURCE_OUT_OF_SCOPE');
    throw new HostError('TOOL_PERMISSION_REQUIRED', {
      reason: 'Attaching a file outside the bound workspace requires Trusted mode or an authorized folder.',
      requiredState: { permissionPolicy: 'trusted', alternative: 'place file inside workspace' },
      next: 'Call open_settings_link({ scope: "executor_inspector", section: "permissions" }) to guide the user.',
      suggestedLink: {
        scope: 'executor_inspector',
        section: 'permissions',
        reason: 'Adjust permission policy in the inspector.',
      },
    });
  }

  const relPath = relative(matchedRoot.root, realPath).replace(/\\/g, '/');
  if (
    ws.excludedSubdirs &&
    ws.excludedSubdirs.length > 0 &&
    (ws.projectRootPath || ws.workspacePath) &&
    isPathInExcludedSubdir(ws.projectRootPath ?? ws.workspacePath!, realPath, ws.excludedSubdirs)
  ) {
    throw new HostError('FILE_NOT_FOUND', { path: relPath || requestedPath });
  }
  if (
    !relPath ||
    relPath.startsWith('..') ||
    (!interactiveTrustedOwnerPassthrough && isSensitiveWorkspacePath(relPath)) ||
    (await isProtectedExternalPath(realPath, dataRoot, ws.workspacePath, [], execution.signal, {
      interactiveTrustedOwnerPassthrough,
      ...(ws.ownBotSandboxPath ? { allowedDataRootDirs: [ws.ownBotSandboxPath] } : {}),
    }))
  ) {
    throw new HostError('SENSITIVE_PATH_BLOCKED');
  }

  let info;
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
  if (info.size === 0) throw new HostError('ATTACHMENT_EMPTY');
  if (info.size > MAX_ATTACHMENT_BYTES) {
    throw new HostError('ATTACHMENT_TOO_LARGE', { maxBytes: MAX_ATTACHMENT_BYTES });
  }

  return { realPath, relPath, bytes: info.size };
}

export async function executeAttachFile(deps: {
  store: Store;
  execution: Execution;
  activeGrants: readonly ReadGrantRow[];
  rawInput: Data;
  principalPolicy?: PrincipalAclPolicy;
  dataRoot?: string;
  stageRunAttachment?: (
    run: Run,
    params: { name: string; mimeType?: string; bytes: Buffer; caption?: string; origin?: 'deliverable' | 'generated' },
  ) => AttachmentMeta;
  approveRead?: (details: { toolName: string; target: string; previewInput: Data }) => Promise<void>;
  onIntent?: () => void;
}): Promise<Data> {
  const {
    store,
    execution,
    activeGrants,
    rawInput,
    principalPolicy,
    dataRoot,
    stageRunAttachment,
    approveRead,
    onIntent,
  } = deps;
  if (!stageRunAttachment) {
    throw new HostError('TOOL_NOT_AVAILABLE', { toolName: ATTACH_FILE_SPEC.name });
  }
  const input = parseToolArguments(ATTACH_FILE_SPEC.name, attachFileSchema, rawInput, ATTACH_FILE_SPEC.inputSchema);
  const existingCount =
    store.get<RunAttachmentsStageRecord>(RUN_ATTACHMENTS_STAGE_TABLE, execution.run.id)?.attachments.length ?? 0;
  if (existingCount >= MAX_STAGED_DELIVERABLES_PER_RUN) {
    throw new HostError('TOO_MANY_ATTACHMENTS', { max: MAX_STAGED_DELIVERABLES_PER_RUN });
  }

  if (isExternalGroupChannel(execution.run)) {
    if (!approveRead) {
      throw new HostError('TOOL_APPROVAL_REQUIRED', {
        toolName: ATTACH_FILE_SPEC.name,
        reason: 'EXTERNAL_GROUP_WORKSPACE_READ',
      });
    }
    const runOutputDir =
      typeof execution.prepared.metadata?.runOutputDir === 'string'
        ? execution.prepared.metadata.runOutputDir
        : undefined;
    const ws = resolveExecutorWorkspace(store, execution.run, principalPolicy, dataRoot, runOutputDir);
    const previewTarget = formatPreApprovalReadTarget(input.path, ws.workspacePath);
    await approveRead({
      toolName: ATTACH_FILE_SPEC.name,
      target: previewTarget,
      previewInput: {
        path: previewTarget,
        ...(input.name ? { name: input.name } : {}),
        ...(input.caption ? { caption: input.caption } : {}),
      },
    });
  }
  const { realPath } = await resolveAuthorizedFileForExport(
    store,
    execution,
    activeGrants,
    input.path,
    principalPolicy,
    dataRoot,
  );
  onIntent?.();
  const bytes = await withFsTimeout(() => readFile(realPath), {
    targetPath: realPath,
    timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
    signal: execution.signal,
  });
  const displayName = input.name?.trim() || basename(realPath);
  const displayClass = classifyAttachment(displayName);
  const sourceClass = classifyAttachment(basename(realPath));
  const imageClass = displayClass.kind === 'image' ? displayClass : sourceClass.kind === 'image' ? sourceClass : null;
  if (imageClass && imageClass.mimeType !== 'image/avif') {
    const validation = validateImageBuffer(bytes, imageClass.mimeType);
    if (!validation.ok) {
      throw new HostError(validation.code, {
        path: displayName,
        reason: validation.reason,
      });
    }
  }
  const meta = stageRunAttachment(execution.run, {
    name: displayName,
    bytes,
    ...(input.caption ? { caption: input.caption } : {}),
    origin: 'deliverable',
  });
  recordRunDeliverableAttachment(store, execution.run.id, meta);

  const runOutputDir =
    typeof execution.prepared.metadata?.runOutputDir === 'string'
      ? execution.prepared.metadata.runOutputDir
      : undefined;
  const ws = resolveExecutorWorkspace(store, execution.run, principalPolicy, dataRoot, runOutputDir);
  if (ws.projectId) {
    recordProjectToolFileReference(store, execution.run, ws.projectId, realPath);
  }

  return {
    attached: true,
    attachmentId: meta.id,
    name: meta.name,
    kind: meta.kind,
    mimeType: meta.mimeType,
    bytes: meta.bytes,
    ...(input.caption ? { caption: input.caption } : {}),
  };
}
