import { resolveConversationRuntimeState, type ConversationRuntimeSummary } from '@tidehand/composer-kit';
import { isSupersededSteerRun, type Data, type Item, type Run, type Store } from '../../../shared/host';
import { isSessionVisibleForActiveProject } from '../../policy/project-privacy';
import { OWNER_PRINCIPAL_ID } from '../../remote/acl';
import { queryBotSessions, queryPendingAttentionRecords, queryRunsForBot } from '../../storage/indexed-queries';
import { queryRunMetaForBot } from '../../storage/run-meta';
import { optionalText, terminal, text } from '../common';
import { resolveSessionReadCursor, sanitizeSessionReadFieldsForPrincipal } from '../entity-list-enrichment';
import type { SessionTitleService } from '../session-title';
import { isInternalProactiveReflectionRun } from './run-lifecycle';
import type { Session } from './types';

export function listBotConversations(
  deps: {
    store: Store;
    assertBotExists: (botId: string) => unknown;
    getSessionTitleService?: () => SessionTitleService | undefined;
  },
  input: Data,
) {
  const { store, assertBotExists, getSessionTitleService } = deps;
  const botId = text(input.botId, 'botId', 200);
  assertBotExists(botId);
  const origin =
    input.origin && typeof input.origin === 'object' && !Array.isArray(input.origin)
      ? (input.origin as Data)
      : undefined;
  const callerPrincipalId =
    typeof origin?.principalId === 'string' && origin.principalId.trim()
      ? origin.principalId.trim()
      : OWNER_PRINCIPAL_ID;
  const includePrivacyIsolated = input.includePrivacyIsolated === true;
  const activeProjectId = optionalText(input.activeProjectId, 'activeProjectId', 200);
  const rawRows = queryBotSessions<Session>(store, botId, input.includeArchived === true);
  const rows = includePrivacyIsolated
    ? rawRows
    : rawRows.filter((row) => isSessionVisibleForActiveProject(store, row, activeProjectId));
  const botRuns = queryRunMetaForBot(store, botId) ?? queryRunsForBot(store, botId);
  const runsBySession = new Map<string, Run[]>();
  for (const run of botRuns) {
    if (isInternalProactiveReflectionRun(run)) continue;
    const sid = run.request.target.sessionId;
    if (!sid) continue;
    const list = runsBySession.get(sid);
    if (list) list.push(run);
    else runsBySession.set(sid, [run]);
  }
  const pendingAttentionByRun = new Map<string, number>();
  for (const att of queryPendingAttentionRecords<Item & { runId?: string; status: string; createdAt: number }>(store)) {
    if (typeof att.runId !== 'string') continue;
    pendingAttentionByRun.set(att.runId, (pendingAttentionByRun.get(att.runId) ?? 0) + 1);
  }
  const titleSvc = getSessionTitleService?.();

  return rows
    .map((row) => {
      const sRuns = runsBySession.get(row.id) ?? [];
      sRuns.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
      const activeRuns = sRuns.filter((r) => !terminal.has(r.status));
      const queuedCount = activeRuns.filter((r) => r.status === 'queued').length;
      const isRunning = activeRuns.length > 0;
      let pendingAttentionCount = 0;
      for (const r of activeRuns) {
        const mapped = pendingAttentionByRun.get(r.id) ?? 0;
        const waitingFallback = r.status === 'waiting_approval' || r.status === 'waiting_input' ? 1 : 0;
        pendingAttentionCount += Math.max(mapped, waitingFallback);
      }
      const latestRun = sRuns.find((r) => !isSupersededSteerRun(r));
      const principalLastReadAt = resolveSessionReadCursor(row, callerPrincipalId);
      const latestRunErrorAt = latestRun?.endedAt ?? latestRun?.createdAt ?? 0;
      const hasRecentError =
        Boolean(latestRun && (latestRun.status === 'failed' || latestRun.status === 'interrupted')) &&
        latestRunErrorAt > principalLastReadAt;
      const hasUnreadMessage =
        typeof row.lastAssistantMessageAt === 'number' && row.lastAssistantMessageAt > principalLastReadAt;
      const unreadDone = !isRunning && hasUnreadMessage;
      const state = resolveConversationRuntimeState({
        pendingAttentionCount,
        hasRecentError,
        isRunning,
        unreadDone,
      });
      const runtimeSummary: ConversationRuntimeSummary = {
        state,
        queuedCount,
        pendingAttentionCount,
        unreadDone,
        hasUnreadMessage,
        readCursorAt: principalLastReadAt,
        ...(row.planMode ? { planMode: true } : {}),
        ...(row.pinned ? { pinned: true } : {}),
        ...(hasRecentError && latestRun?.error ? { lastError: latestRun.error } : {}),
        ...(hasRecentError && latestRunErrorAt > 0 ? { lastErrorAt: latestRunErrorAt } : {}),
      };
      return {
        ...sanitizeSessionReadFieldsForPrincipal(row, callerPrincipalId),
        runtimeSummary,
        ...(titleSvc?.isNaming(row.id) ? { titleNaming: true } : {}),
      };
    })
    .sort((a, b) => {
      const pinDiff = (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0);
      if (pinDiff !== 0) return pinDiff;
      return (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
    });
}
