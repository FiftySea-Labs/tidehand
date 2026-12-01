import { RemoteProtocolError, type RemoteRpcClient } from '@tidehand/remote-protocol';
import type { ReconcileSummary, RemoteAttentionSummary } from './types';

export const REMOTE_RESULT_UNKNOWN_CODE = 'REMOTE_RESULT_UNKNOWN';

/**
 * Tracks minimum accepted entity revisions after remote write commands so stale
 * cached snapshots or out-of-order sync frames never overwrite newer state.
 */
export class RemoteRevisionGate {
  private readonly floors = new Map<string, number>();

  noteMinRevision(scopeKey: string, revision: number): void {
    if (!scopeKey || !Number.isFinite(revision)) return;
    const prev = this.floors.get(scopeKey) ?? -1;
    if (revision > prev) this.floors.set(scopeKey, revision);
  }

  shouldAccept(scopeKey: string, revision: number): boolean {
    const floor = this.floors.get(scopeKey);
    if (floor === undefined) return true;
    return Number.isFinite(revision) && revision >= floor;
  }

  clear(scopeKey?: string): void {
    if (scopeKey === undefined) this.floors.clear();
    else this.floors.delete(scopeKey);
  }
}

/**
 * Invokes a mutating remote RPC with anti-duplicate outcome boundaries:
 * if transport drops or times out after dispatch, wraps the failure as
 * `REMOTE_RESULT_UNKNOWN` so callers reconcile by state/requestId instead of
 * blindly auto-replaying side effects.
 */
export async function invokeRemoteMutationSafe<T = unknown>(
  rpc: RemoteRpcClient,
  action: string,
  params: Record<string, unknown>,
  options?: { revisionGate?: RemoteRevisionGate; scopeKey?: string; extractRevision?: (res: T) => number | undefined },
): Promise<T> {
  try {
    const result = await rpc.invoke<T>(action, params);
    if (options?.revisionGate && options.scopeKey && options.extractRevision) {
      const rev = options.extractRevision(result);
      if (typeof rev === 'number' && Number.isFinite(rev)) {
        options.revisionGate.noteMinRevision(options.scopeKey, rev);
      }
    }
    return result;
  } catch (error) {
    const code = error instanceof RemoteProtocolError ? error.code : '';
    if (code === 'RPC_TIMEOUT' || code === 'TRANSPORT_CLOSED' || code === 'SESSION_CLOSED') {
      throw new RemoteProtocolError(REMOTE_RESULT_UNKNOWN_CODE, {
        action,
        underlyingCode: code,
        doNotAutoReplay: true,
      });
    }
    throw error;
  }
}

/**
 * Three-beat delta reconciliation executed immediately after a client connects
 * or recovers from sleep/network switch (M15 / M19 §2):
 * 1. Fetch `remote.hostSummary` + `attention.list`;
 * 2. Catch up any active runs via `runs.events({ runId, afterSeq })`;
 * 3. Notify caller to refresh lists & offline skeleton cache.
 */
export async function reconcileReconnectedHost(params: {
  rpc: RemoteRpcClient;
  activeRunCursors?: ReadonlyMap<string, number>;
  onRunEvents?: (runId: string, events: Array<{ seq: number; type: string; payload: Record<string, unknown> }>) => void;
}): Promise<ReconcileSummary> {
  const [summary, attentions] = await Promise.all([
    params.rpc.invoke<Record<string, unknown>>('remote.hostSummary', {}).catch(() => null),
    params.rpc.invoke<RemoteAttentionSummary[]>('attention.list', {}).catch(() => []),
  ]);

  if (params.activeRunCursors && params.activeRunCursors.size > 0 && params.onRunEvents) {
    await Promise.all(
      [...params.activeRunCursors.entries()].map(async ([runId, afterSeq]) => {
        try {
          const events = await params.rpc.invoke<
            Array<{ seq: number; type: string; payload: Record<string, unknown> }>
          >('runs.events', { runId, afterSeq, limit: 200 });
          if (Array.isArray(events) && events.length > 0) {
            params.onRunEvents?.(runId, events);
          }
        } catch {
          // Run may have been pruned or revoked; ignore and let list refresh settle.
        }
      }),
    );
  }

  return {
    hostSummary: summary,
    pendingAttentions: Array.isArray(attentions) ? attentions : [],
  };
}
