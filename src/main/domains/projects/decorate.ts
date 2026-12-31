import type { StructuredContextRef } from '@tidehand/composer-kit';
import type { Item, PreparedRun, PromptSegmentBlock, Run, Store } from '../../../shared/host';
import type { ProjectEntityKind, ProjectRecord } from '../../../shared/projects';
import { STORE_TABLES } from '../../../shared/store-tables';
import { appendSystemBlocks, promptBlock, syncPrimarySystemMessage } from '../../context/segments';
import {
  collapseGitWorktreeRoot,
  findAllProjectsForExecutor,
  findProjectForExecutor,
  isPathInExcludedSubdir,
  readProjectImmutableDirsSync,
} from '../../policy/project-scope';
import { normalizePathForCompare, resolveRealOrParent } from '../../policy/sensitive-paths';
import {
  invalidBotProjectScope,
  resolveActiveProjectForRun,
  type WorkspacePrincipalPolicy,
} from '../../policy/workspace-scope';
import {
  createRemoteAclStore,
  getProjectExcludedSubdirs,
  getProjectGrantMode,
  isProjectReadable,
  resolveRunPrincipalId,
  type RemoteAclStore,
} from '../../remote/acl';
import { assertBoundProjectRoot } from './guarded-read';
import { readWorkspaceInstructions } from '../context';
import { isExternalGroupChannel, isNativeGroupChatRun, isNonOwnerRun } from '../trusted-policy';
import { getProjectPropertiesSummary } from './indexer';
import { recordSessionFileReference } from './lifecycle';
import { readProjectManifest } from './manifest';
import { renderProjectMemoryPromptBlock } from './memory';

export interface ProjectPromptContext {
  project: ProjectRecord;
  rootPath: string;
  extraReadPaths: string[];
  immutableDirs: string[];
  instructionsDoc?: { fileName: string; content: string; realPath: string; digest: string };
  memoryPromptBlock?: string;
}

function isSameDir(a: string, b: string): boolean {
  const ca = normalizePathForCompare(collapseGitWorktreeRoot(resolveRealOrParent(a)));
  const cb = normalizePathForCompare(collapseGitWorktreeRoot(resolveRealOrParent(b)));
  return ca === cb;
}

/**
 * Resolves the unified prompt context for any BOT, Group Chat, or Flow participating in a project.
 */
export function resolveProjectPromptContext(
  store: Store,
  params: {
    executorKind: ProjectEntityKind;
    executorId: string;
    project?: ProjectRecord;
    groupChatId?: string;
    callerBotId?: string;
    isGroupChatRun?: boolean;
    isEphemeralSubagent?: boolean;
    isNonOwner?: boolean;
  },
): ProjectPromptContext | undefined {
  const project =
    params.project ??
    (params.groupChatId ? findProjectForExecutor(store, 'group', params.groupChatId) : undefined) ??
    findProjectForExecutor(store, params.executorKind, params.executorId);
  if (!project) return undefined;

  assertBoundProjectRoot(project.rootPath);
  const manifestRes = readProjectManifest(project.rootPath);
  const immutableDirs = manifestRes.data?.immutableDirs ?? readProjectImmutableDirsSync(project.rootPath);
  const preferredInstructions = manifestRes.data?.instructionsFile;
  const instructionsDoc = params.isNonOwner
    ? undefined
    : readWorkspaceInstructions(project.rootPath, preferredInstructions, { requireCanonicalPath: true });
  const memoryWritable =
    !params.isNonOwner &&
    !params.isEphemeralSubagent &&
    !params.isGroupChatRun &&
    params.callerBotId === project.leadBotId;
  const memoryPromptBlock = params.isNonOwner
    ? undefined
    : renderProjectMemoryPromptBlock(project, { writable: memoryWritable });

  return {
    project,
    rootPath: project.rootPath,
    extraReadPaths: project.extraReadPaths ?? [],
    immutableDirs,
    ...(instructionsDoc ? { instructionsDoc } : {}),
    ...(memoryPromptBlock ? { memoryPromptBlock } : {}),
  };
}

/**
 * Decorates a prepared BOT, Group Chat, or Flow run with session-scoped project context:
 * - In a Project-scoped session: resolves that exact project's rootPath, immutableDirs, PROJECT.md
 *   instructions, shared memory, index summary, and (for Owner 1:1) a concise pointer to the BOT's
 *   secondary own workspace directory.
 * - In an unscoped BOT-list 1:1 Owner session: avoids injecting full project instructions or memory,
 *   and instead attaches a lightweight `<linked_projects>` manifest listing bound project roots.
 * - Preserves prompt-cache stability by placing project context in the `context` tier.
 * - Conceals host filesystem paths on external IM group channels and non-owner turns.
 * - Records referenced project-relative files on the session for File -> Conversations lookup.
 */
export function decorateProjectRun(
  store: Store,
  run: Run,
  prepared: PreparedRun,
  options?: {
    contextRefs?: readonly StructuredContextRef[];
    principalPolicy?: WorkspacePrincipalPolicy;
    aclStore?: Pick<RemoteAclStore, 'resolvePolicy'>;
  },
): void {
  const isBot = run.request.executor.kind === 'bot';
  const isGroupChatRun = isNativeGroupChatRun(run) || run.request.trigger === 'group_message';
  const groupChatId =
    typeof run.request.origin?.groupChatId === 'string' && run.request.origin.groupChatId.trim()
      ? run.request.origin.groupChatId.trim()
      : undefined;
  const isNonOwner = prepared.metadata?.nonOwner === true || isNonOwnerRun(run, options?.principalPolicy);
  const isExternalGroup = isExternalGroupChannel(run);
  const isEphemeralSubagent = run.request.origin?.ephemeralSubagent === true;

  const activeProject = resolveActiveProjectForRun(store, run);
  if (invalidBotProjectScope(store, run, activeProject)) return;
  if (!activeProject) {
    // Unscoped BOT-list Owner 1:1 session: inject only a lightweight manifest of bound projects
    // (no full PROJECT.md, no shared memory dump, no index bloat) so the BOT knows which secondary
    // project directories are directly readable and searchable on demand.
    if (isBot && !isNonOwner && !isExternalGroup && !isGroupChatRun && !isEphemeralSubagent) {
      const boundProjects = findAllProjectsForExecutor(store, 'bot', run.request.executor.id, {
        excludePrivacyIsolated: true,
      });
      if (boundProjects.length > 0 && prepared.systemSegments) {
        const lines = [
          'Linked projects (secondary read-accessible directories; use absolute paths or project_search / project_memory_read to inspect; writes require explicit absolute paths and follow permission policy):',
          ...boundProjects.map((prj) => {
            const imm = readProjectImmutableDirsSync(prj.rootPath);
            const immNote = imm.length > 0 ? ` | AI read-only dirs: ${imm.join(', ')}` : '';
            return `- ${prj.name} (projectId: ${prj.id}, root: ${prj.rootPath}${immNote})`;
          }),
        ];
        prepared.systemSegments = appendSystemBlocks(prepared.systemSegments, 'context', [
          promptBlock(
            'project:linked_manifest',
            'workspace',
            `<linked_projects>\n${lines.join('\n')}\n</linked_projects>`,
          ),
        ]);
        syncPrimarySystemMessage(prepared);
      }
    }
    return;
  }

  const ctx = resolveProjectPromptContext(store, {
    executorKind: isBot ? 'bot' : 'flow',
    executorId: run.request.executor.id,
    project: activeProject,
    groupChatId,
    callerBotId: isBot ? run.request.executor.id : undefined,
    isGroupChatRun,
    isEphemeralSubagent,
    isNonOwner: isNonOwner || isExternalGroup,
  });
  if (!ctx) return;

  // Confused-deputy defense: when a non-owner talks to a shared BOT/Group/Flow that happens to
  // be bound to a Project, verify the caller holds a readable grant on that Project before
  // injecting any project name, immutableDirs, or metadata into the prompt.
  let excludedSubdirs: string[] = [];
  if (isNonOwner) {
    const resolvedPolicy =
      options?.principalPolicy ??
      (options?.aclStore ?? createRemoteAclStore(store)).resolvePolicy(resolveRunPrincipalId(run));
    const aclPolicy = resolvedPolicy as Parameters<typeof getProjectGrantMode>[0];
    const grantMode = getProjectGrantMode(aclPolicy, ctx.project.id);
    if (!isProjectReadable(grantMode)) {
      return;
    }
    excludedSubdirs = getProjectExcludedSubdirs(aclPolicy, ctx.project.id);
  }

  const meta = prepared.metadata ?? {};
  meta.projectId = ctx.project.id;
  if (!isNonOwner && !isExternalGroup) {
    meta.workspacePath = ctx.rootPath;
  }
  if (ctx.immutableDirs.length > 0) {
    meta.immutableDirs = ctx.immutableDirs;
  }
  if (excludedSubdirs.length > 0) {
    meta.excludedSubdirs = excludedSubdirs;
  }
  prepared.metadata = meta;

  const blocks: Array<PromptSegmentBlock | undefined> = [];
  const concealPaths = isNonOwner || isExternalGroup;
  const scopeLines: string[] = [`Active project: ${ctx.project.name}`];
  if (!concealPaths) {
    scopeLines.push(
      `Project folder (primary workspace for this project — save project deliverables and notes here, and refer to it as the project folder rather than the BOT's own workspace): ${ctx.rootPath}`,
    );
    if (isBot) {
      scopeLines.push(
        'Reuse the project instructions and shared memory supplied here. For missing or changed information, use read_file for PROJECT.md and project_memory_read for memory (listOnly: true for file names). Never use the shell to refresh project context.',
      );
    }
    if (ctx.extraReadPaths.length > 0) {
      scopeLines.push(`Additional read-only project directories: ${ctx.extraReadPaths.join(', ')}`);
    }
    if (isBot && !isGroupChatRun && !isEphemeralSubagent) {
      const bot = store.get<Item & { workspacePath?: string }>(STORE_TABLES.bots, run.request.executor.id);
      const botWs =
        typeof bot?.workspacePath === 'string' && bot.workspacePath.trim() ? bot.workspacePath.trim() : undefined;
      if (botWs && !isSameDir(botWs, ctx.rootPath)) {
        scopeLines.push(
          `Secondary workspace (BOT's own directory; readable directly by absolute path, writes require explicit absolute path and follow permission policy): ${botWs}`,
        );
      }
    }
  }
  if (ctx.immutableDirs.length > 0) {
    scopeLines.push(
      `AI read-only source directories: ${ctx.immutableDirs.join(', ')}. Never overwrite, rename, or delete original files inside these directories; write companion *.notes.md files instead.`,
    );
  }
  blocks.push(promptBlock(`project:scope:${ctx.project.id}`, 'workspace', scopeLines.join('\n')));

  if (ctx.instructionsDoc && !concealPaths) {
    const existingText = prepared.systemSegments
      ? [...prepared.systemSegments.stable, ...prepared.systemSegments.context, ...prepared.systemSegments.volatile]
          .map((b) => b.content)
          .join('\n')
      : '';
    if (!existingText.includes(ctx.instructionsDoc.content)) {
      blocks.push(
        promptBlock(
          `project:instructions:${ctx.project.id}`,
          'workspace_instructions',
          `<project_instructions file="${ctx.instructionsDoc.fileName}">\n${ctx.instructionsDoc.content}\n</project_instructions>`,
        ),
      );
    }
  }

  if (ctx.memoryPromptBlock && !isNonOwner && !isExternalGroup) {
    blocks.push(promptBlock(`project:memory:${ctx.project.id}`, 'memory', ctx.memoryPromptBlock));
  }

  if (!isNonOwner && !isExternalGroup) {
    try {
      const summary = getProjectPropertiesSummary(store, ctx.project);
      if (summary.properties.length > 0 || summary.tags.length > 0) {
        const propKeys = summary.properties
          .slice(0, 12)
          .map((p) => `${p.key}(${p.inferredType})`)
          .join(', ');
        const topTags = summary.tags
          .slice(0, 12)
          .map((t) => `#${t.tag}(${t.count})`)
          .join(' ');
        const lines = [
          `Indexed project files: ${summary.totalIndexedFiles}`,
          ...(propKeys ? [`Frontmatter properties: ${propKeys}`] : []),
          ...(topTags ? [`Common tags: ${topTags}`] : []),
        ];
        blocks.push(promptBlock(`project:index:${ctx.project.id}`, 'workspace', lines.join('\n')));
      }
    } catch {
      // Non-fatal index summary failure.
    }
  }

  if (prepared.systemSegments) {
    prepared.systemSegments = appendSystemBlocks(prepared.systemSegments, 'context', blocks);
    syncPrimarySystemMessage(prepared);
  }

  const sessionId = run.request.target.sessionId;
  if (sessionId && options?.contextRefs && options.contextRefs.length > 0) {
    const kind = isGroupChatRun ? 'group' : 'bot';
    for (const ref of options.contextRefs) {
      if ((ref.kind === 'file' || ref.kind === 'dir') && typeof ref.id === 'string' && ref.id.trim()) {
        if (excludedSubdirs.length > 0 && isPathInExcludedSubdir(ctx.rootPath, ref.id, excludedSubdirs)) {
          continue;
        }
        recordSessionFileReference(store, kind, sessionId, ref.id, ctx.project.id);
      }
    }
  }
}
