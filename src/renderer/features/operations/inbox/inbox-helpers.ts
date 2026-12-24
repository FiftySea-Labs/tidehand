import {
  inboxEntityKey,
  type InboxBatchActionType,
  type UnifiedInboxItem,
  type UnreadConversationItem,
} from '@tidehand/remote-protocol';

export const INBOX_REFRESH_SCOPES = {
  triage: ['inbox_triage', 'runs'],
  attention: [
    'inbox_triage',
    'attention_requests',
    'attention_responses',
    'runs',
    'bot_sessions',
    'messages',
    'group_sessions',
    'group_rounds',
    'group_messages',
  ],
  retryRun: ['inbox_triage', 'runs', 'messages', 'bot_sessions', 'group_messages', 'group_sessions'],
  switchOffer: ['inbox_triage', 'runs', 'attention_requests', 'attention_responses'],
  pairing: ['inbox_triage', 'remote_devices', 'remote_grants'],
  browserLock: ['inbox_triage', 'browser_profiles', 'browser'],
  memory: ['inbox_triage', 'memories', 'memory_candidates', 'project_memory_proposals'],
  flowRetro: [
    'inbox_triage',
    'flows',
    'flow_definition_versions',
    'flow_optimization_suggestions',
    'flow_retrospective_state',
  ],
  flowHandoff: ['inbox_triage', 'flows', 'flow_optimization_suggestions', 'bot_sessions', 'messages', 'runs'],
  skillSuggestion: ['inbox_triage', 'skills', 'skill_learning_suggestions', 'control_actions'],
  followUp: ['inbox_triage', 'follow_ups', 'runs', 'bot_sessions', 'messages'],
  proactive: ['inbox_triage', 'proactive_configs', 'pending_briefings', 'messages', 'bot_sessions'],
  watcher: ['inbox_triage', 'workspace_watchers'],
  unread: ['inbox_triage', 'bot_sessions', 'group_sessions'],
  undoInbox: [
    'inbox_triage',
    'runs',
    'bot_sessions',
    'group_sessions',
    'follow_ups',
    'memories',
    'memory_candidates',
    'project_memory_proposals',
    'pending_briefings',
    'proactive_configs',
    'flow_optimization_suggestions',
    'flow_retrospective_state',
    'skill_learning_suggestions',
  ],
} as const;

export function resolveInboxBatchRefreshScopes(batchAction: InboxBatchActionType): readonly string[] {
  switch (batchAction) {
    case 'mark_read':
      return INBOX_REFRESH_SCOPES.unread;
    case 'dismiss':
      return [
        'inbox_triage',
        'runs',
        'follow_ups',
        'pending_briefings',
        'proactive_configs',
        'flow_optimization_suggestions',
        'flow_retrospective_state',
        'skill_learning_suggestions',
      ];
    case 'retry_run':
      return INBOX_REFRESH_SCOPES.retryRun;
    case 'apply_memory':
    case 'reject_memory':
      return INBOX_REFRESH_SCOPES.memory;
    default:
      return INBOX_REFRESH_SCOPES.undoInbox;
  }
}

export type InboxSectionDisplayEntry =
  | { kind: 'single'; key: string; item: UnifiedInboxItem }
  | { kind: 'memory_group'; key: string; botId: string; items: UnifiedInboxItem[] };

export function buildInboxSourceOptions(
  items: readonly UnifiedInboxItem[],
  unread: readonly UnreadConversationItem[],
  systemLabel: string,
): Array<{ key: string; label: string; count: number }> {
  const map = new Map<string, { key: string; label: string; count: number }>();
  for (const item of items) {
    const key = item.entity.kind === 'system' ? 'system' : inboxEntityKey(item.entity);
    const label = item.entity.kind === 'system' ? systemLabel : item.entity.name;
    const existing = map.get(key);
    if (existing) existing.count += 1;
    else map.set(key, { key, label, count: 1 });
  }
  for (const row of unread) {
    const key = inboxEntityKey({ kind: row.entityKind, id: row.entityId });
    const existing = map.get(key);
    if (existing) existing.count += 1;
    else map.set(key, { key, label: row.entityName, count: 1 });
  }
  return [...map.values()];
}

export function applyRangeSelectionToggle(
  prev: ReadonlySet<string>,
  id: string,
  navIds: readonly string[],
  eligibleSet: ReadonlySet<string>,
  lastToggledId: string | undefined,
  shiftKey: boolean,
): ReadonlySet<string> {
  const next = new Set(prev);
  if (shiftKey && lastToggledId && navIds.includes(lastToggledId) && navIds.includes(id)) {
    const a = navIds.indexOf(lastToggledId);
    const b = navIds.indexOf(id);
    const [start, end] = a < b ? [a, b] : [b, a];
    for (let i = start; i <= end; i += 1) {
      const rangeId = navIds[i]!;
      if (eligibleSet.has(rangeId)) next.add(rangeId);
    }
  } else if (next.has(id)) {
    next.delete(id);
  } else {
    next.add(id);
  }
  return next;
}

/**
 * Groups >= 2 pending `memory_candidate` items from the same BOT into a single
 * collapsible card while preserving the original ordering of all other entries.
 */
export function buildSectionDisplayEntries(rows: readonly UnifiedInboxItem[]): InboxSectionDisplayEntry[] {
  const memoryBuckets = new Map<string, UnifiedInboxItem[]>();
  for (const row of rows) {
    if (row.kind !== 'memory_candidate') continue;
    const list = memoryBuckets.get(row.entity.id);
    if (list) list.push(row);
    else memoryBuckets.set(row.entity.id, [row]);
  }
  const emittedBots = new Set<string>();
  const entries: InboxSectionDisplayEntry[] = [];
  for (const row of rows) {
    if (row.kind === 'memory_candidate') {
      const bucket = memoryBuckets.get(row.entity.id);
      if (bucket && bucket.length >= 2) {
        if (!emittedBots.has(row.entity.id)) {
          emittedBots.add(row.entity.id);
          entries.push({ kind: 'memory_group', key: `memgrp:${row.entity.id}`, botId: row.entity.id, items: bucket });
        }
        continue;
      }
    }
    entries.push({ kind: 'single', key: row.id, item: row });
  }
  return entries;
}

export function collectSectionNavigationState(
  sections: ReadonlyArray<{ rows: readonly UnifiedInboxItem[] }>,
  leavingIds: ReadonlyMap<string, unknown>,
  unread: readonly UnreadConversationItem[],
): { orderedNavIds: string[]; memoryGroupsByKey: Map<string, UnifiedInboxItem[]> } {
  const orderedNavIds: string[] = [];
  const memoryGroupsByKey = new Map<string, UnifiedInboxItem[]>();
  for (const s of sections) {
    for (const entry of buildSectionDisplayEntries(s.rows)) {
      if (entry.kind === 'memory_group') {
        const live = entry.items.filter((i) => !leavingIds.has(i.id));
        if (live.length > 0) {
          memoryGroupsByKey.set(entry.key, live);
          orderedNavIds.push(entry.key);
        }
      } else if (!leavingIds.has(entry.item.id)) {
        orderedNavIds.push(entry.item.id);
      }
    }
  }
  for (const u of unread) orderedNavIds.push(u.id);
  return { orderedNavIds, memoryGroupsByKey };
}

export function partitionMixedDismissTargets(items: readonly UnifiedInboxItem[]): {
  dismiss: Array<{ itemId: string; expectedVersion?: number }>;
  close_follow_up: Array<{ itemId: string; expectedVersion?: number }>;
  dismiss_proactive: Array<{ itemId: string; expectedVersion?: number }>;
} {
  const byKind = {
    dismiss: [] as Array<{ itemId: string; expectedVersion?: number }>,
    close_follow_up: [] as Array<{ itemId: string; expectedVersion?: number }>,
    dismiss_proactive: [] as Array<{ itemId: string; expectedVersion?: number }>,
  };
  for (const item of items) {
    if (item.batchActions.includes('dismiss')) byKind.dismiss.push({ itemId: item.id, expectedVersion: item.version });
    else if (item.batchActions.includes('close_follow_up'))
      byKind.close_follow_up.push({ itemId: item.id, expectedVersion: item.version });
    else if (item.batchActions.includes('dismiss_proactive'))
      byKind.dismiss_proactive.push({ itemId: item.id, expectedVersion: item.version });
  }
  return byKind;
}

export function buildApplyInboxMemoryRpc(
  item: UnifiedInboxItem,
  editedText?: string,
  tier?: 'essential' | 'searchable',
): { action: string; input: Record<string, unknown> } {
  if (item.kind === 'project_memory_proposal') {
    return {
      action: 'projects.memory.proposals.apply',
      input: {
        projectId: item.payload.projectId,
        proposalId: item.payload.proposalId ?? item.ref,
        ...(editedText ? { editedContent: editedText, forceOverwrite: true } : {}),
        ...(item.payload.hasConflict === true ? { forceOverwrite: true } : {}),
      },
    };
  }
  return {
    action: 'memory.applyCandidate',
    input: {
      botId: item.payload.botId,
      candidateId: item.payload.candidateId,
      expectedVersion: item.payload.version,
      ...(editedText ? { editedText } : {}),
      ...(tier ? { tier } : {}),
    },
  };
}

export function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(
    target.closest(
      'input, textarea, select, [contenteditable="true"], [role="menu"], [role="listbox"], [role="slider"], [role="radiogroup"]',
    ),
  );
}
