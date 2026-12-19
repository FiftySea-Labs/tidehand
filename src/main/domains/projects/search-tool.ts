import { z } from 'zod';
import { HostError, type Data, type Execution, type Run, type Store } from '../../../shared/host';
import type { ProjectRecord, ProjectSearchKind } from '../../../shared/projects';
import { STORE_TABLES } from '../../../shared/store-tables';
import { findProjectForExecutor } from '../../policy/project-scope';
import {
  getProjectExcludedSubdirs,
  getProjectGrantMode,
  isProjectReadable,
  type PrincipalAclPolicy,
} from '../../remote/acl';
import type { ToolExecutionContext } from '../../tools/types';
import { defineBuiltinTool, parseToolArguments } from '../tool-registry';
import { isExternalGroupChannel, isNonOwnerRun } from '../trusted-policy';
import type { ProjectIndexer } from './indexer';

export const projectSearchToolSchema = z.strictObject({
  query: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .describe('Full-text search query (supports English, code identifiers, and 1-2+ char CJK phrases).'),
  kinds: z
    .array(z.enum(['all', 'md', 'pdf', 'media', 'sheet', 'code']))
    .max(6)
    .optional()
    .describe('Optional file kind filter (defaults to all indexed project files).'),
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
    'Search across indexed files in the active Project (Markdown, text, CSV, code, companion notes, OCR/audio transcripts, and parsed PDF pages) using host-local FTS5 full-text search.',
  searchAlias: 'project_search project search fulltext find documents pdf notes',
  schema: projectSearchToolSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'direct',
});

export interface ProjectSearchRunAccess {
  project: ProjectRecord;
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
  const groupChatId =
    typeof run.request.origin?.groupChatId === 'string' && run.request.origin.groupChatId.trim()
      ? run.request.origin.groupChatId.trim()
      : undefined;

  const project =
    (preparedProjectId ? store.get<ProjectRecord>(STORE_TABLES.projects, preparedProjectId) : undefined) ??
    (groupChatId ? findProjectForExecutor(store, 'group', groupChatId) : undefined) ??
    findProjectForExecutor(store, 'bot', botId);
  if (!project || project.archived) return undefined;

  if (isNonOwnerRun(run, policy)) {
    if (!policy) return undefined;
    if (!isProjectReadable(getProjectGrantMode(policy, project.id))) return undefined;
    return {
      project,
      excludedSubdirs: getProjectExcludedSubdirs(policy, project.id),
    };
  }

  return { project, excludedSubdirs: [] };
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
  intent();
  const res = await indexer.search({
    project: access.project,
    query: parsed.query,
    kinds: parsed.kinds as ProjectSearchKind[] | undefined,
    limit: parsed.limit ?? 20,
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
