import type { UnifiedSessionItemDto } from '@tidehand/remote-protocol';
import type { MobileRunListParams, MobileRunSummary } from '../runs/runHistoryStore';

type Item = Pick<UnifiedSessionItemDto, 'kind' | 'entityId' | 'sessionId' | 'activeRunId'>;
const cancellable = new Set(['preparing', 'dispatching', 'running', 'waiting_approval', 'waiting_input']);
const pending = new Set<string>();

/** Old hosts need a targeted list request. Never infer a task from the global recent list. */
export async function cancelSessionTask(
  item: Item,
  listRuns: (params: MobileRunListParams) => Promise<MobileRunSummary[]>,
  cancelRun: (id: string) => Promise<void>,
  currentHost: () => string | undefined,
): Promise<'requested' | 'pending' | 'missing'> {
  const host = currentHost();
  const key = JSON.stringify([host, item.kind, item.entityId, item.sessionId]);
  if (!host) return 'missing';
  if (pending.has(key)) return 'pending';
  pending.add(key);
  try {
    let id = item.activeRunId;
    if (!id) {
      const results = await listRuns(
        item.kind === 'bot'
          ? { botId: item.entityId, sessionId: item.sessionId }
          : { groupChatId: item.entityId, groupSessionId: item.sessionId },
      );
      id = results.find(({ status, request }) => {
        if (!cancellable.has(status)) return false;
        const target = request?.target;
        return item.kind === 'bot'
          ? request?.executor?.kind === 'bot' &&
              request.executor.id === item.entityId &&
              target?.sessionId === item.sessionId &&
              !target.groupChatId
          : target?.groupChatId === item.entityId && target.groupSessionId === item.sessionId;
      })?.id;
    }
    if (!id || currentHost() !== host) return 'missing';
    await cancelRun(id);
    return 'requested';
  } finally {
    pending.delete(key);
  }
}
