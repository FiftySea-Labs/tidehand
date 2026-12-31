import { z } from 'zod';
import { HostError, type Data, type Execution, type Run, type Store } from '../../../shared/host';
import type { ProjectRecord, ProjectSearchKind } from '../../../shared/projects';
import { STORE_TABLES } from '../../../shared/store-tables';
import { findAllProjectsForExecutor } from '../../policy/project-scope';
import { invalidBotProjectScope, resolveActiveProjectForRun } from '../../policy/workspace-scope';
import {
  getProjectExcludedSubdirs,
  getProjectGrantMode,
  isProjectReadable,
  type PrincipalAclPolicy,
} from '../../remote/acl';
import type { ToolExecutionContext } from '../../tools/types';
import { defineBuiltinTool, parseToolArguments } from '../tool-registry';
import { isExternalGroupChannel, isNativeGroupChatRun, isNonOwnerRun } from '../trusted-policy';
import type { ProjectIndexer } from './indexer';

export const projectSearchToolSchema = z.strictObject({
  query: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .describe(
      'Full-text search query (whitespace-separated terms match with AND across the document; use quotes for exact phrases; supports #tag, in:dir, ext:pdf, date:2026-01..2026-03, year:>=2024).',
    ),
  projectId: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe('Optional target project ID when searching a specific linked project from an unscoped BOT conversation.'),
  kinds: z
    .array(z.enum(['all', 'md', 'pdf', 'media', 'sheet', 'code']))
    .max(6)
    .optional()
    .describe('Optional file kind filter (defaults to all indexed project files).'),
  dateFrom: z
    .string()
    .trim()
    .min(4)
    .max(20)
    .optional()
    .describe('Optional inclusive start date filter (YYYY, YYYY-MM, or YYYY-MM-DD).'),
  dateTo: z
    .string()
    .trim()
    .min(4)
    .max(20)
    .optional()
    .describe('Optional inclusive end date filter (YYYY, YYYY-MM, or YYYY-MM-DD).'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .optional()
    .describe('Maximum number of matching files to return (default 20).'),
});

export const PROJECT_SEARCH_SPEC = defineBuiltinTool({
  name: 'project_search',
  domain: 'workspace',
  description:
    'Search across indexed files in the active Project (or linked Projects in an owner 1:1 BOT conversation) using host-local hybrid FTS5 + optional local semantic vector search (multi-term AND, cross-language/synonym recall, date/numeric range filters, Markdown up to 4 MiB with exact line numbers, DOCX/PPTX, CSV, code, companion notes, OCR/audio transcripts, and parsed PDF pages).',
  searchAlias: 'project_search project search fulltext semantic find documents pdf notes',
  schema: projectSearchToolSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'direct',
});

export interface ProjectSearchRunAccess {
  project: ProjectRecord;
  boundProjects: ProjectRecord[];
  isUnscopedBotSession?: boolean;
  excludedSubdirs: string[];
}

export function resolveProjectSearchRunAccess(
  store: Store,
  run: Run,
  preparedProjectId: string | undefined,
  policy?: PrincipalAclPolicy,
): ProjectSearchRunAccess | undefined {
  if (run.request.executor.kind !== 'bot') return undefined;
  if (isExternalGroupChannel(run)) return undefined;

  const botId = run.request.executor.id;
  const isNonOwner = isNonOwnerRun(run, policy);
  const isGroupChatRun = isNativeGroupChatRun(run) || run.request.trigger === 'group_message';
  const isEphemeralSubagent = run.request.origin?.ephemeralSubagent === true;

  const explicitPrepared = preparedProjectId
    ? store.get<ProjectRecord>(STORE_TABLES.projects, preparedProjectId)
    : undefined;
  const live = resolveActiveProjectForRun(store, run);
  if (
    invalidBotProjectScope(store, run, live, preparedProjectId) ||
    (preparedProjectId && (!explicitPrepared || explicitPrepared.archived))
  )
    return undefined;
  const activeProject = explicitPrepared ?? live;

  if (activeProject && !activeProject.archived) {
    if (isNonOwner) {
      if (!policy) return undefined;
      if (!isProjectReadable(getProjectGrantMode(policy, activeProject.id))) return undefined;
      return {
        project: activeProject,
        boundProjects: [activeProject],
        excludedSubdirs: getProjectExcludedSubdirs(policy, activeProject.id),
      };
    }
    return { project: activeProject, boundProjects: [activeProject], excludedSubdirs: [] };
  }

  // Unscoped Owner 1:1 BOT conversation: allow on-demand FTS5 search across bound active non-isolated projects.
  if (!isNonOwner && !isGroupChatRun && !isEphemeralSubagent) {
    const boundProjects = findAllProjectsForExecutor(store, 'bot', botId, { excludePrivacyIsolated: true });
    if (boundProjects.length > 0) {
      return {
        project: boundProjects[0]!,
        boundProjects,
        isUnscopedBotSession: true,
        excludedSubdirs: [],
      };
    }
  }

  return undefined;
}

export async function executeProjectSearchTool(params: {
  store: Store;
  execution: Execution;
  ctx: ToolExecutionContext;
  input: Data;
  intent: () => void;
  indexer: ProjectIndexer;
}): Promise<unknown> {
  const { store, execution, ctx, input, intent, indexer } = params;
  const preparedProjectId =
    typeof execution.prepared.metadata?.projectId === 'string' ? execution.prepared.metadata.projectId : undefined;
  const access = resolveProjectSearchRunAccess(store, execution.run, preparedProjectId, ctx.principalPolicy);
  if (!access) {
    throw new HostError('TOOL_NOT_AVAILABLE', { toolName: PROJECT_SEARCH_SPEC.name });
  }
  const parsed = parseToolArguments(
    PROJECT_SEARCH_SPEC.name,
    projectSearchToolSchema,
    input,
    PROJECT_SEARCH_SPEC.inputSchema,
  );
  const limit = parsed.limit ?? 20;

  const runSearch = (args: Parameters<ProjectIndexer['search']>[0]) =>
    typeof indexer.searchHybrid === 'function' ? indexer.searchHybrid(args) : Promise.resolve(indexer.search(args));

  if (parsed.projectId) {
    const targetProject = access.boundProjects.find((p) => p.id === parsed.projectId);
    if (!targetProject) {
      throw new HostError('PROJECT_NOT_FOUND', { projectId: parsed.projectId });
    }
    intent();
    const res = await runSearch({
      project: targetProject,
      query: parsed.query,
      kinds: parsed.kinds as ProjectSearchKind[] | undefined,
      dateFrom: parsed.dateFrom,
      dateTo: parsed.dateTo,
      limit,
      excludedSubdirs: access.excludedSubdirs,
    });
    return {
      projectId: targetProject.id,
      projectName: targetProject.name,
      query: parsed.query,
      indexedCount: res.indexedCount,
      hits: res.hits,
    };
  }

  if (!access.isUnscopedBotSession || access.boundProjects.length === 1) {
    intent();
    const res = await runSearch({
      project: access.project,
      query: parsed.query,
      kinds: parsed.kinds as ProjectSearchKind[] | undefined,
      dateFrom: parsed.dateFrom,
      dateTo: parsed.dateTo,
      limit,
      excludedSubdirs: access.excludedSubdirs,
    });
    return {
      projectId: access.project.id,
      projectName: access.project.name,
      query: parsed.query,
      indexedCount: res.indexedCount,
      hits: res.hits,
    };
  }

  // Unscoped Owner 1:1 BOT bound to multiple projects without explicit `projectId`: search across all bound projects.
  intent();
  let totalIndexed = 0;
  const mergedHits: Array<Record<string, unknown> & { score?: number }> = [];
  for (const prj of access.boundProjects) {
    const res = await runSearch({
      project: prj,
      query: parsed.query,
      kinds: parsed.kinds as ProjectSearchKind[] | undefined,
      dateFrom: parsed.dateFrom,
      dateTo: parsed.dateTo,
      limit,
      excludedSubdirs: [],
    });
    totalIndexed += res.indexedCount;
    for (const hit of res.hits) {
      mergedHits.push({
        ...(hit as unknown as Record<string, unknown>),
        projectId: prj.id,
        projectName: prj.name,
      });
    }
  }
  mergedHits.sort((a, b) => (typeof b.score === 'number' ? b.score : 0) - (typeof a.score === 'number' ? a.score : 0));
  return {
    projects: access.boundProjects.map((p) => ({ projectId: p.id, projectName: p.name })),
    query: parsed.query,
    indexedCount: totalIndexed,
    hits: mergedHits.slice(0, limit),
  };
}

/**
 * Outbound MCP helper for searching indexed project files under a single project.
 */
export function searchProjectForMcp(
  store: Store,
  indexer: ProjectIndexer,
  params: {
    projectId: string;
    query: string;
    kinds?: string[];
    limit: number;
    excludedSubdirs?: string[];
  },
) {
  const project = store.get<ProjectRecord>(STORE_TABLES.projects, params.projectId);
  if (!project || project.archived) return [];
  const validKinds = params.kinds?.filter(
    (k): k is ProjectSearchKind =>
      k === 'all' || k === 'md' || k === 'pdf' || k === 'media' || k === 'sheet' || k === 'code',
  );
  const result = indexer.search({
    project,
    query: params.query,
    ...(validKinds && validKinds.length > 0 ? { kinds: validKinds } : {}),
    limit: params.limit,
    excludedSubdirs: params.excludedSubdirs,
  });
  return result.files.map((f) => {
    const kind =
      f.ext === '.md' || f.ext === '.markdown' || f.ext === '.txt'
        ? 'md'
        : f.ext === '.pdf'
          ? 'pdf'
          : f.ext === '.csv' || f.ext === '.tsv' || f.ext === '.xlsx' || f.ext === '.xls'
            ? 'sheet'
            : 'code';
    return { relPath: f.relPath, title: f.title, snippet: f.snippet, kind };
  });
}
