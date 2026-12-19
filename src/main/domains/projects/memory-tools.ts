import { z } from 'zod';
import { HostError, type Data, type Execution, type Run, type Store } from '../../../shared/host';
import { PROJECT_MEMORY_INDEX_FILE, type ProjectRecord } from '../../../shared/projects';
import { STORE_TABLES } from '../../../shared/store-tables';
import { findProjectForExecutor } from '../../policy/project-scope';
import { getProjectGrantMode, isProjectReadable, type PrincipalAclPolicy } from '../../remote/acl';
import type { ToolExecutionContext } from '../../tools/types';
import type { ControlActions } from '../control-actions';
import { defineBuiltinTool, parseToolArguments } from '../tool-registry';
import { isExternalGroupChannel, isNativeGroupChatRun, isNonOwnerRun } from '../trusted-policy';
import { listProjectMemoryFiles, readProjectMemoryFile, writeProjectMemoryFile } from './memory';
import { createProjectMemoryProposal } from './memory-proposals';

export const projectMemoryReadSchema = z.strictObject({
  fileName: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .optional()
    .describe('Memory markdown file to read (defaults to "MEMORY.md").'),
});

export const projectMemoryWriteSchema = z.strictObject({
  fileName: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .optional()
    .describe('Target project memory file (defaults to "MEMORY.md", max 6 KB; topic *.md files max 64 KB).'),
  content: z.string().max(65_536).describe('Full UTF-8 markdown content to write atomically.'),
  expectedSha256: z
    .string()
    .trim()
    .max(128)
    .optional()
    .describe('Optional optimistic concurrency SHA-256 from project_memory_read.'),
  summary: z.string().trim().max(160).optional().describe('Short one-line summary of the memory update.'),
});

export const projectMemoryProposeSchema = z.strictObject({
  targetFileName: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .optional()
    .describe('Target project memory file (defaults to "MEMORY.md").'),
  operation: z
    .enum(['append', 'replace_section', 'upsert_file'])
    .describe('How to merge the proposed update into the target memory file.'),
  sectionHeading: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .optional()
    .describe('Markdown heading to replace when operation is "replace_section".'),
  proposedContent: z.string().trim().min(1).max(65_536).describe('Proposed markdown content.'),
  rationale: z.string().trim().min(1).max(600).describe('Why this project memory update is worth keeping.'),
});

export const PROJECT_MEMORY_READ_SPEC = defineBuiltinTool({
  name: 'project_memory_read',
  domain: 'memory_history',
  description: 'Read shared project memory (.tidehand/memory/MEMORY.md or a topic .md file) and list available files.',
  searchAlias: 'project_memory_read project memory read shared memory',
  schema: projectMemoryReadSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'direct',
});

export const PROJECT_MEMORY_WRITE_SPEC = defineBuiltinTool({
  name: 'project_memory_write',
  domain: 'memory_history',
  description:
    'Directly update shared project memory (.tidehand/memory/*.md). Strictly reserved for the project lead BOT in owner 1:1 or approved scheduled turns.',
  searchAlias: 'project_memory_write project memory update save',
  schema: projectMemoryWriteSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'direct',
});

export const PROJECT_MEMORY_PROPOSE_SPEC = defineBuiltinTool({
  name: 'project_memory_propose',
  domain: 'memory_history',
  description:
    'Propose an update to shared project memory for owner review in Unified Inbox (for specialist BOTs, group chats, and subagents).',
  searchAlias: 'project_memory_propose project memory suggest propose',
  schema: projectMemoryProposeSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'direct',
});

export const PROJECT_MEMORY_TOOL_NAMES = new Set([
  PROJECT_MEMORY_READ_SPEC.name,
  PROJECT_MEMORY_WRITE_SPEC.name,
  PROJECT_MEMORY_PROPOSE_SPEC.name,
]);

export interface ProjectMemoryRunPrivilege {
  project: ProjectRecord;
  canRead: boolean;
  canDirectWrite: boolean;
  canPropose: boolean;
}

/**
 * Resolves project shared-memory tool eligibility for any BOT, Group Chat, or subagent run.
 * - Stripped in external IM group channels and non-owner sessions lacking project read / full memory access.
 * - Direct writes are strictly Single-Writer: Owner 1:1 or approved-schedule runs on `project.leadBotId`.
 * - Specialist BOTs, Group Chats, and subagents receive `project_memory_propose` instead of direct write.
 */
export function resolveProjectMemoryRunPrivilege(
  store: Store,
  run: Run,
  preparedProjectId: string | undefined,
  policy?: PrincipalAclPolicy,
): ProjectMemoryRunPrivilege | undefined {
  if (run.request.executor.kind !== 'bot') return undefined;
  const botId = run.request.executor.id;
  const isExternalGroup = isExternalGroupChannel(run);
  if (isExternalGroup) return undefined;

  const isNonOwner = isNonOwnerRun(run, policy);
  const groupChatId =
    typeof run.request.origin?.groupChatId === 'string' && run.request.origin.groupChatId.trim()
      ? run.request.origin.groupChatId.trim()
      : undefined;

  const project =
    (preparedProjectId ? store.get<ProjectRecord>(STORE_TABLES.projects, preparedProjectId) : undefined) ??
    (groupChatId ? findProjectForExecutor(store, 'group', groupChatId) : undefined) ??
    findProjectForExecutor(store, 'bot', botId);
  if (!project || project.archived) return undefined;

  if (isNonOwner) {
    if (!policy) return undefined;
    if (!isProjectReadable(getProjectGrantMode(policy, project.id))) return undefined;
    if (policy.capabilities.memoryAccess !== 'full') return undefined;
    // Non-owners with full memory read access can still only read; never write or propose owner memory.
    return { project, canRead: true, canDirectWrite: false, canPropose: false };
  }

  const isGroupChatRun = isNativeGroupChatRun(run) || run.request.trigger === 'group_message';
  const isEphemeralSubagent = run.request.origin?.ephemeralSubagent === true;
  const isReadOnly = run.request.origin?.readOnlyOnly === true;
  const isLeadBot = botId === project.leadBotId;
  const isAllowedLeadTrigger =
    run.request.trigger === 'bot_message' ||
    run.request.trigger === 'schedule' ||
    run.request.trigger === 'schedule_trial';

  const canDirectWrite = !isReadOnly && !isGroupChatRun && !isEphemeralSubagent && isLeadBot && isAllowedLeadTrigger;
  const canPropose = !isReadOnly && !canDirectWrite;

  return {
    project,
    canRead: true,
    canDirectWrite,
    canPropose,
  };
}

export interface ExecuteProjectMemoryToolParams {
  store: Store;
  execution: Execution;
  ctx: ToolExecutionContext;
  name: string;
  input: Data;
  intent: () => void;
  controlActions?: ControlActions;
  markProjectInternalWrite?: (projectId: string, relPath: string) => void;
}

export function executeProjectMemoryTool(params: ExecuteProjectMemoryToolParams): unknown {
  const { store, execution, ctx, name, input, intent, controlActions, markProjectInternalWrite } = params;
  const preparedProjectId =
    typeof execution.prepared.metadata?.projectId === 'string' ? execution.prepared.metadata.projectId : undefined;
  const priv = resolveProjectMemoryRunPrivilege(store, execution.run, preparedProjectId, ctx.principalPolicy);
  if (!priv || !priv.canRead) {
    throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
  }

  const { project } = priv;
  const botId = execution.run.request.executor.id;
  const sessionId =
    typeof execution.run.request.target.sessionId === 'string' ? execution.run.request.target.sessionId : undefined;

  if (name === PROJECT_MEMORY_READ_SPEC.name) {
    const parsed = parseToolArguments(name, projectMemoryReadSchema, input, PROJECT_MEMORY_READ_SPEC.inputSchema);
    intent();
    const target = readProjectMemoryFile(project.rootPath, parsed.fileName);
    const files = listProjectMemoryFiles(project.rootPath).map((entry) => ({
      fileName: entry.fileName,
      bytes: entry.bytes,
      updatedAt: entry.updatedAt,
      isIndex: entry.isIndex,
    }));
    return {
      projectId: project.id,
      projectName: project.name,
      fileName: target.fileName,
      exists: target.exists,
      content: target.content,
      sha256: target.sha256,
      bytes: target.bytes,
      writable: priv.canDirectWrite,
      files,
    };
  }

  if (name === PROJECT_MEMORY_WRITE_SPEC.name) {
    const parsed = parseToolArguments(name, projectMemoryWriteSchema, input, PROJECT_MEMORY_WRITE_SPEC.inputSchema);
    const isGroupChatRun = isNativeGroupChatRun(execution.run) || execution.run.request.trigger === 'group_message';
    const isEphemeralSubagent = execution.run.request.origin?.ephemeralSubagent === true;
    const fileName = parsed.fileName ?? PROJECT_MEMORY_INDEX_FILE;
    const before = readProjectMemoryFile(project.rootPath, fileName);
    intent();
    markProjectInternalWrite?.(project.id, `.tidehand/memory/${before.fileName}`);
    const written = writeProjectMemoryFile(project, {
      fileName,
      content: parsed.content,
      expectedSha256: parsed.expectedSha256,
      auth: {
        callerBotId: botId,
        isGroupChatRun,
        isEphemeralSubagent,
        isNonOwner: ctx.nonOwnerRun,
      },
    });
    const controlAction = controlActions?.record({
      runId: execution.run.id,
      botId,
      ...(sessionId ? { sessionId } : {}),
      kind: 'project_memory_write',
      targetId: `${project.id}:${written.fileName}`,
      targetName: written.fileName,
      summary: parsed.summary || `Updated project memory "${written.fileName}"`,
      summaryMeta: {
        op: before.exists ? 'updated' : 'created',
        secondaryName: project.name,
      },
      targetRoute: `projects/${encodeURIComponent(project.id)}`,
      beforeSnapshot: {
        projectId: project.id,
        fileName: written.fileName,
        existed: before.exists,
        content: before.content,
        sha256: before.sha256,
      },
      afterSnapshot: {
        projectId: project.id,
        fileName: written.fileName,
        sha256: written.sha256,
        bytes: written.bytes,
      },
      afterVersion: 1,
    });
    return {
      written: true,
      projectId: project.id,
      fileName: written.fileName,
      sha256: written.sha256,
      bytes: written.bytes,
      ...(controlAction ? { controlActionId: controlAction.id } : {}),
    };
  }

  if (name === PROJECT_MEMORY_PROPOSE_SPEC.name) {
    if (!priv.canPropose && !priv.canDirectWrite) {
      throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
    }
    const parsed = parseToolArguments(name, projectMemoryProposeSchema, input, PROJECT_MEMORY_PROPOSE_SPEC.inputSchema);
    intent();
    const proposal = createProjectMemoryProposal(store, project, {
      targetFileName: parsed.targetFileName,
      operation: parsed.operation,
      sectionHeading: parsed.sectionHeading,
      proposedContent: parsed.proposedContent,
      rationale: parsed.rationale,
      proposerBotId: botId,
      sourceSessionId: sessionId,
      sourceRunId: execution.run.id,
    });
    const controlAction = controlActions?.record({
      runId: execution.run.id,
      botId,
      ...(sessionId ? { sessionId } : {}),
      kind: 'project_memory_propose',
      targetId: proposal.id,
      targetName: proposal.targetFileName,
      summary: `Proposed project memory update for "${proposal.targetFileName}"`,
      summaryMeta: {
        op: proposal.operation,
        secondaryName: project.name,
      },
      targetRoute: 'inbox',
      afterSnapshot: {
        projectId: project.id,
        proposalId: proposal.id,
        targetFileName: proposal.targetFileName,
      },
      afterVersion: proposal.version,
    });
    return {
      proposed: true,
      proposalId: proposal.id,
      projectId: project.id,
      targetFileName: proposal.targetFileName,
      operation: proposal.operation,
      status: proposal.status,
      ...(controlAction ? { controlActionId: controlAction.id } : {}),
    };
  }

  throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
}
