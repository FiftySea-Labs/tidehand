import { randomUUID } from 'node:crypto';
import { makeInboxItemId, type ResolvedInboxItem, type UnifiedInboxItem } from '@tidehand/remote-protocol';
import { HostError, type Data, type Handlers, type Item, type Store } from '../../../shared/host';
import {
  PROJECT_MEMORY_HARD_BYTES,
  PROJECT_MEMORY_INDEX_FILE,
  type ProjectMemoryProposalOperation,
  type ProjectMemoryProposalRecord,
  type ProjectMemoryProposalStatus,
  type ProjectRecord,
} from '../../../shared/projects';
import { STORE_TABLES } from '../../../shared/store-tables';
import { optionalText, text } from '../common';
import { clipInboxText, type InboxSourceContext, type InboxSourceProvider } from '../inbox-types';
import { normalizeMemoryFileName, readProjectMemoryFile, writeProjectMemoryFile } from './memory';

export const MAX_PENDING_PROPOSALS_PER_PROJECT = 30;
export const MAX_PROPOSAL_CONTENT_BYTES = 64 * 1024;
export const MAX_PROPOSAL_RATIONALE_CHARS = 600;
const MAX_TOPIC_MEMORY_BYTES = 64 * 1024;
const PROPOSAL_UNDO_TTL_MS = 5 * 60_000;

export interface CreateProjectMemoryProposalInput {
  targetFileName?: string;
  operation: ProjectMemoryProposalOperation;
  sectionHeading?: string;
  proposedContent: string;
  rationale: string;
  proposerBotId: string;
  sourceSessionId?: string;
  sourceRunId?: string;
  nowMs?: number;
}

/**
 * Applies a structured memory proposal operation (`append`, `replace_section`, or `upsert_file`)
 * deterministically to the current target file content.
 */
export function applyMemoryProposalOperation(
  currentContent: string,
  proposal: Pick<ProjectMemoryProposalRecord, 'operation' | 'sectionHeading' | 'proposedContent'>,
): string {
  const normalizedCurrent = currentContent.replace(/\r\n/g, '\n');
  const normalizedProposed = proposal.proposedContent.replace(/\r\n/g, '\n').trim();

  if (proposal.operation === 'upsert_file') {
    return normalizedProposed ? `${normalizedProposed}\n` : '';
  }

  if (proposal.operation === 'append') {
    const trimmedCurrent = normalizedCurrent.trimEnd();
    if (!trimmedCurrent) return normalizedProposed ? `${normalizedProposed}\n` : '';
    if (!normalizedProposed) return normalizedCurrent;
    return `${trimmedCurrent}\n\n${normalizedProposed}\n`;
  }

  // replace_section
  const rawHeading = (proposal.sectionHeading ?? '').trim();
  const cleanHeadingTitle = rawHeading.replace(/^#+\s*/, '').trim();
  if (!cleanHeadingTitle) {
    const trimmedCurrent = normalizedCurrent.trimEnd();
    return trimmedCurrent ? `${trimmedCurrent}\n\n${normalizedProposed}\n` : `${normalizedProposed}\n`;
  }

  const lines = normalizedCurrent ? normalizedCurrent.split('\n') : [];
  const headingMatchRe = /^(#{1,6})\s+(.*)$/;
  let startIdx = -1;
  let startLevel = 2;
  let endIdx = lines.length;

  for (let i = 0; i < lines.length; i++) {
    const m = headingMatchRe.exec(lines[i]!.trim());
    if (!m) continue;
    const level = m[1]!.length;
    const title = m[2]!.trim();
    if (startIdx < 0) {
      if (title.toLowerCase() === cleanHeadingTitle.toLowerCase()) {
        startIdx = i;
        startLevel = level;
      }
    } else if (level <= startLevel) {
      endIdx = i;
      break;
    }
  }

  if (startIdx < 0) {
    const headingLine = /^#{1,6}\s+/.test(rawHeading) ? rawHeading : `## ${cleanHeadingTitle}`;
    const trimmedCurrent = normalizedCurrent.trimEnd();
    const block = normalizedProposed ? `${headingLine}\n\n${normalizedProposed}` : headingLine;
    return trimmedCurrent ? `${trimmedCurrent}\n\n${block}\n` : `${block}\n`;
  }

  const headingLine = lines[startIdx]!;
  const before = lines.slice(0, startIdx);
  const after = lines.slice(endIdx);
  const replacementLines = normalizedProposed ? [headingLine, '', ...normalizedProposed.split('\n')] : [headingLine];
  if (after.length > 0 && replacementLines.at(-1) !== '') {
    replacementLines.push('');
  }
  const combined = [...before, ...replacementLines, ...after].join('\n').replace(/\n{3,}/g, '\n\n');
  return `${combined.trimEnd()}\n`;
}

export function listProjectMemoryProposals(
  store: Store,
  projectId: string,
  options?: { status?: ProjectMemoryProposalStatus | 'all'; limit?: number },
): ProjectMemoryProposalRecord[] {
  const statusFilter = options?.status ?? 'pending';
  const limit = Math.max(1, Math.min(200, options?.limit ?? 100));
  return store
    .list<ProjectMemoryProposalRecord>(STORE_TABLES.project_memory_proposals)
    .filter((row) => {
      if (row.projectId !== projectId) return false;
      if (statusFilter !== 'all' && row.status !== statusFilter) return false;
      return true;
    })
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id.localeCompare(a.id))
    .slice(0, limit);
}

export function createProjectMemoryProposal(
  store: Store,
  project: ProjectRecord,
  input: CreateProjectMemoryProposalInput,
): ProjectMemoryProposalRecord {
  const targetFileName = normalizeMemoryFileName(input.targetFileName);
  const operation = input.operation;
  if (operation !== 'append' && operation !== 'replace_section' && operation !== 'upsert_file') {
    throw new HostError('INVALID_FIELD', { field: 'operation' });
  }
  const proposedContent = input.proposedContent.replace(/\r\n/g, '\n').trim();
  if (!proposedContent) {
    throw new HostError('INVALID_FIELD', { field: 'proposedContent', reason: 'Proposed content cannot be empty.' });
  }
  const rationale = input.rationale.trim().slice(0, MAX_PROPOSAL_RATIONALE_CHARS);
  if (!rationale) {
    throw new HostError('INVALID_FIELD', { field: 'rationale', reason: 'Rationale is required.' });
  }
  const sectionHeading = input.sectionHeading?.trim() || undefined;
  if (operation === 'replace_section' && !sectionHeading) {
    throw new HostError('INVALID_FIELD', {
      field: 'sectionHeading',
      reason: 'sectionHeading is required for replace_section operations.',
    });
  }

  const pendingCount = listProjectMemoryProposals(store, project.id, { status: 'pending', limit: 200 }).length;
  if (pendingCount >= MAX_PENDING_PROPOSALS_PER_PROJECT) {
    throw new HostError('LIMIT_EXCEEDED', {
      resource: 'project_memory_proposals',
      limit: MAX_PENDING_PROPOSALS_PER_PROJECT,
    });
  }

  const current = readProjectMemoryFile(project.rootPath, targetFileName);
  const simulated = applyMemoryProposalOperation(current.content, {
    operation,
    sectionHeading,
    proposedContent,
  });
  const limit = targetFileName === PROJECT_MEMORY_INDEX_FILE ? PROJECT_MEMORY_HARD_BYTES : MAX_TOPIC_MEMORY_BYTES;
  const simulatedBytes = Buffer.byteLength(simulated, 'utf8');
  if (simulatedBytes > limit) {
    throw new HostError('PROJECT_MEMORY_BUDGET_EXCEEDED', {
      fileName: targetFileName,
      bytes: simulatedBytes,
      limitBytes: limit,
      reason: `Applying this proposal would exceed the ${limit} byte budget for ${targetFileName}.`,
    });
  }

  const nowMs = input.nowMs ?? Date.now();
  const record: ProjectMemoryProposalRecord = {
    id: `pmp_${randomUUID()}`,
    version: 1,
    projectId: project.id,
    targetFileName,
    operation,
    ...(sectionHeading ? { sectionHeading } : {}),
    proposedContent,
    rationale,
    proposerBotId: input.proposerBotId,
    ...(input.sourceSessionId ? { sourceSessionId: input.sourceSessionId } : {}),
    ...(input.sourceRunId ? { sourceRunId: input.sourceRunId } : {}),
    baseSha256: current.sha256,
    status: 'pending',
    createdAt: new Date(nowMs).toISOString(),
  };

  return store.put<ProjectMemoryProposalRecord>(STORE_TABLES.project_memory_proposals, record);
}

export function applyProjectMemoryProposal(
  store: Store,
  project: ProjectRecord,
  proposalId: string,
  options?: {
    editedContent?: string;
    forceOverwrite?: boolean;
    nowMs?: number;
  },
): {
  proposal: ProjectMemoryProposalRecord;
  written: { fileName: string; sha256: string; bytes: number; savedRecently: string[] };
} {
  const proposal = store.get<ProjectMemoryProposalRecord>(STORE_TABLES.project_memory_proposals, proposalId);
  if (!proposal || proposal.projectId !== project.id) {
    throw new HostError('PROPOSAL_NOT_FOUND', { projectId: project.id, proposalId });
  }
  if (proposal.status !== 'pending') {
    throw new HostError('PROPOSAL_ALREADY_RESOLVED', { proposalId, status: proposal.status });
  }

  const current = readProjectMemoryFile(project.rootPath, proposal.targetFileName);
  if (!options?.forceOverwrite && current.sha256 !== proposal.baseSha256) {
    throw new HostError('FILE_CONFLICT', {
      fileName: proposal.targetFileName,
      expectedSha256: proposal.baseSha256,
      actualSha256: current.sha256,
      currentContent: current.content,
      reason: `${proposal.targetFileName} changed since this proposal was created; review before applying.`,
    });
  }

  const nextContent =
    typeof options?.editedContent === 'string'
      ? options.editedContent
      : applyMemoryProposalOperation(current.content, proposal);

  const nowMs = options?.nowMs ?? Date.now();
  const written = writeProjectMemoryFile(project, {
    fileName: proposal.targetFileName,
    content: nextContent,
    expectedSha256: current.sha256,
    auth: { isOwnerUiEdit: true },
    nowMs,
  });

  const updated: ProjectMemoryProposalRecord = {
    ...proposal,
    version: proposal.version + 1,
    status: 'applied',
    resolvedAt: new Date(nowMs).toISOString(),
  };
  store.put<ProjectMemoryProposalRecord>(STORE_TABLES.project_memory_proposals, updated);
  return { proposal: updated, written };
}

export function rejectProjectMemoryProposal(
  store: Store,
  project: ProjectRecord,
  proposalId: string,
  options?: { nowMs?: number },
): { proposal: ProjectMemoryProposalRecord; undoExpiresAt: number } {
  const proposal = store.get<ProjectMemoryProposalRecord>(STORE_TABLES.project_memory_proposals, proposalId);
  if (!proposal || proposal.projectId !== project.id) {
    throw new HostError('PROPOSAL_NOT_FOUND', { projectId: project.id, proposalId });
  }
  if (proposal.status !== 'pending') {
    throw new HostError('PROPOSAL_ALREADY_RESOLVED', { proposalId, status: proposal.status });
  }
  const nowMs = options?.nowMs ?? Date.now();
  const updated: ProjectMemoryProposalRecord = {
    ...proposal,
    version: proposal.version + 1,
    status: 'rejected',
    resolvedAt: new Date(nowMs).toISOString(),
  };
  store.put<ProjectMemoryProposalRecord>(STORE_TABLES.project_memory_proposals, updated);
  return { proposal: updated, undoExpiresAt: nowMs + PROPOSAL_UNDO_TTL_MS };
}

export function restoreRejectedProjectMemoryProposal(store: Store, proposalId: string): boolean {
  const proposal = store.get<ProjectMemoryProposalRecord>(STORE_TABLES.project_memory_proposals, proposalId);
  if (!proposal || proposal.status !== 'rejected') return false;
  store.put<ProjectMemoryProposalRecord>(STORE_TABLES.project_memory_proposals, {
    ...proposal,
    version: proposal.version + 1,
    status: 'pending',
    resolvedAt: undefined,
  });
  return true;
}

/**
 * Unified Inbox source provider exposing pending project shared-memory proposals
 * (`group: 'suggest'`, strictly Owner-only via Inbox ACL authorizer).
 */
export function createProjectMemoryProposalInboxSource(): InboxSourceProvider {
  return {
    name: 'project_memory_proposals',
    kinds: ['project_memory_proposal'],
    collect(ctx: InboxSourceContext): UnifiedInboxItem[] {
      const items: UnifiedInboxItem[] = [];
      const projectsById = new Map<string, ProjectRecord>();
      for (const p of ctx.store.list<ProjectRecord>(STORE_TABLES.projects)) {
        if (!p.archived) projectsById.set(p.id, p);
      }

      for (const prop of ctx.store.list<ProjectMemoryProposalRecord>(STORE_TABLES.project_memory_proposals)) {
        if (prop.status !== 'pending') continue;
        const project = projectsById.get(prop.projectId);
        if (!project) continue;
        const botName = ctx.botNames.get(prop.proposerBotId) ?? prop.proposerBotId;
        const createdAt = Date.parse(prop.createdAt) || ctx.nowMs;
        const currentFile = readProjectMemoryFile(project.rootPath, prop.targetFileName);
        items.push({
          id: makeInboxItemId('project_memory_proposal', prop.id),
          kind: 'project_memory_proposal',
          group: 'suggest',
          ref: prop.id,
          version: prop.version,
          createdAt,
          updatedAt: createdAt,
          fingerprint: `pmp:${prop.id}:${prop.version}:${currentFile.sha256}`,
          availability: 'all',
          blocking: false,
          batchActions: ['apply_memory', 'reject_memory'],
          entity: {
            kind: 'bot',
            id: prop.proposerBotId,
            name: botName,
            ...(prop.sourceSessionId ? { sessionId: prop.sourceSessionId } : {}),
            ...(prop.sourceRunId ? { runId: prop.sourceRunId } : {}),
          },
          title: `${project.name} · ${prop.targetFileName}`,
          summary: clipInboxText(prop.rationale || prop.proposedContent, 260),
          payload: {
            proposalId: prop.id,
            projectId: project.id,
            projectName: project.name,
            targetFileName: prop.targetFileName,
            operation: prop.operation,
            ...(prop.sectionHeading ? { sectionHeading: prop.sectionHeading } : {}),
            proposedContent: prop.proposedContent,
            rationale: prop.rationale,
            proposerBotId: prop.proposerBotId,
            proposerBotName: botName,
            baseSha256: prop.baseSha256,
            currentSha256: currentFile.sha256,
            hasConflict: currentFile.sha256 !== prop.baseSha256,
            version: prop.version,
          },
        });
      }
      return items;
    },
  };
}

/** Collects recently applied/rejected project memory proposals for Unified Inbox Handled history. */
export function collectResolvedProjectMemoryProposals(ctx: InboxSourceContext): ResolvedInboxItem[] {
  const out: ResolvedInboxItem[] = [];
  const projectsById = new Map<string, ProjectRecord>();
  for (const p of ctx.store.list<ProjectRecord>(STORE_TABLES.projects)) {
    projectsById.set(p.id, p);
  }
  for (const prop of ctx.store.list<ProjectMemoryProposalRecord>(STORE_TABLES.project_memory_proposals)) {
    if (prop.status === 'pending') continue;
    const project = projectsById.get(prop.projectId);
    const botName = ctx.botNames.get(prop.proposerBotId) ?? prop.proposerBotId;
    const resolvedAt = (prop.resolvedAt ? Date.parse(prop.resolvedAt) : 0) || Date.parse(prop.createdAt) || ctx.nowMs;
    out.push({
      id: makeInboxItemId('project_memory_proposal', prop.id),
      kind: 'project_memory_proposal',
      ref: prop.id,
      status: prop.status === 'applied' ? 'accepted' : 'rejected',
      title: `${project?.name ?? prop.projectId} · ${prop.targetFileName}`,
      summary: clipInboxText(prop.rationale || prop.proposedContent, 200),
      entity: { kind: 'bot', id: prop.proposerBotId, name: botName },
      resolvedAt,
      restorable: false,
    });
  }
  return out;
}

/** Utility helper to look up a proposal's owning project for undo or cleanup. */
export function removeProjectMemoryProposalsForProject(store: Store, projectId: string): void {
  for (const row of store.list<Item & { projectId?: string }>(STORE_TABLES.project_memory_proposals)) {
    if (row.projectId === projectId) {
      store.remove(STORE_TABLES.project_memory_proposals, row.id);
    }
  }
}

export function createProjectMemoryProposalHandlers(deps: {
  store: Store;
  getProject: (projectId: string) => ProjectRecord;
  assertOwnerDirectOrigin: (input: Data) => string;
  assertProjectManagerDirectOrigin: (input: Data, projectId: string) => string;
  resolveCallerAccess: (input: Data, projectId: string) => { isOwner: boolean };
  nowFn: () => number;
  markInternalWrite: (projectId: string, relPath: string) => void;
  registerRejectUndo?: (proposalId: string, principalId: string) => string;
  notify: () => void;
}): Handlers {
  const {
    store,
    getProject,
    assertProjectManagerDirectOrigin,
    resolveCallerAccess,
    nowFn,
    markInternalWrite,
    registerRejectUndo,
    notify,
  } = deps;
  return {
    'projects.memory.proposals.list': (input) => {
      const project = getProject(text(input.projectId, 'projectId', 200));
      const access = resolveCallerAccess(input, project.id);
      if (!access.isOwner) return { proposals: [] };
      const rawStatus = optionalText(input.status, 'status', 24) as ProjectMemoryProposalStatus | 'all' | undefined;
      const status =
        rawStatus === 'pending' || rawStatus === 'applied' || rawStatus === 'rejected' || rawStatus === 'all'
          ? rawStatus
          : 'pending';
      const limit = typeof input.limit === 'number' ? input.limit : 100;
      return { proposals: listProjectMemoryProposals(store, project.id, { status, limit }) };
    },
    'projects.memory.proposals.apply': (input) => {
      const projectId = text(input.projectId, 'projectId', 200);
      assertProjectManagerDirectOrigin(input, projectId);
      const project = getProject(projectId);
      const proposalId = text(input.proposalId ?? input.id, 'proposalId', 200);
      const editedContent = typeof input.editedContent === 'string' ? input.editedContent : undefined;
      const forceOverwrite = input.forceOverwrite === true;
      const res = applyProjectMemoryProposal(store, project, proposalId, {
        editedContent,
        forceOverwrite,
        nowMs: nowFn(),
      });
      markInternalWrite(project.id, `.tidehand/memory/${res.written.fileName}`);
      notify();
      return res;
    },
    'projects.memory.proposals.reject': (input) => {
      const projectId = text(input.projectId, 'projectId', 200);
      const principalId = assertProjectManagerDirectOrigin(input, projectId);
      const project = getProject(projectId);
      const proposalId = text(input.proposalId ?? input.id, 'proposalId', 200);
      const res = rejectProjectMemoryProposal(store, project, proposalId, { nowMs: nowFn() });
      const undoToken = registerRejectUndo?.(proposalId, principalId);
      notify();
      return { ...res, ...(undoToken ? { undoToken } : {}) };
    },
  };
}
