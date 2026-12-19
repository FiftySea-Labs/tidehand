import type { InboxBatchTarget, UnifiedInboxItem } from '@tidehand/remote-protocol';
import { HostError, type Data, type Item, type Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { removeBotReaddGuardsBySource } from './memory-curation-helpers';
import { restoreRejectedProjectMemoryProposal } from './projects/memory-proposals';

export async function dispatchInboxMemoryBatchItem(params: {
  action: 'apply_memory' | 'reject_memory';
  live: UnifiedInboxItem;
  target: InboxBatchTarget;
  origin?: Data;
  invokeAction?: (action: string, input: Data) => Promise<unknown> | unknown;
  rejectedCandidateIds: string[];
  rejectedProjectProposalIds: string[];
}): Promise<void> {
  const { action, live, target, origin, invokeAction, rejectedCandidateIds, rejectedProjectProposalIds } = params;
  if (!invokeAction) throw new HostError('ACTION_UNSUPPORTED');

  if (action === 'apply_memory') {
    if (live.kind === 'project_memory_proposal') {
      await invokeAction('projects.memory.proposals.apply', {
        projectId: live.payload.projectId,
        proposalId: live.payload.proposalId,
        ...(typeof target.extra?.editedContent === 'string' ? { editedContent: target.extra.editedContent } : {}),
        ...(target.extra?.forceOverwrite === true ? { forceOverwrite: true } : {}),
        ...(origin ? { origin } : {}),
      });
    } else {
      await invokeAction('memory.applyCandidate', {
        botId: live.payload.botId,
        candidateId: live.payload.candidateId,
        expectedVersion: target.expectedVersion ?? live.payload.version,
        ...(target.extra?.tier ? { tier: target.extra.tier } : {}),
        ...(origin ? { origin } : {}),
      });
    }
    return;
  }

  if (live.kind === 'project_memory_proposal') {
    await invokeAction('projects.memory.proposals.reject', {
      projectId: live.payload.projectId,
      proposalId: live.payload.proposalId,
      ...(origin ? { origin } : {}),
    });
    if (typeof live.payload.proposalId === 'string') {
      rejectedProjectProposalIds.push(live.payload.proposalId);
    }
  } else {
    await invokeAction('memory.rejectCandidate', {
      botId: live.payload.botId,
      candidateId: live.payload.candidateId,
      expectedVersion: target.expectedVersion ?? live.payload.version,
      ...(origin ? { origin } : {}),
    });
    if (typeof live.payload.candidateId === 'string') {
      rejectedCandidateIds.push(live.payload.candidateId);
    }
  }
}

export function restoreRejectedMemoryInboxUndo(
  store: Store,
  candidateIds: readonly string[],
  projectProposalIds: readonly string[] = [],
): number {
  return store.transaction(() => {
    let restored = 0;
    for (const candId of candidateIds) {
      const cand = store.get<Item & { botId?: string; status?: string; version?: number }>(
        STORE_TABLES.memory_candidates,
        candId,
      );
      if (cand && cand.status === 'rejected') {
        store.put(STORE_TABLES.memory_candidates, {
          ...cand,
          status: 'pending',
          version: (cand.version ?? 0) + 1,
        });
        if (typeof cand.botId === 'string') {
          removeBotReaddGuardsBySource(store, cand.botId, candId, 'candidate_reject');
        }
        restored += 1;
      }
    }
    for (const proposalId of projectProposalIds) {
      if (restoreRejectedProjectMemoryProposal(store, proposalId)) {
        restored += 1;
      }
    }
    return restored;
  });
}
