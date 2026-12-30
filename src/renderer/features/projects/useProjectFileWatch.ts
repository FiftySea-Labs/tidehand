import { createMemo, untrack } from 'solid-js';
import { invoke } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { createKeyedEffect } from '../../ui/reactivity';

/** Remote watch tokens and topic subscriptions end with their transport session. */
export function useProjectFileWatch(projectId: () => string, onReconnect: (id: string) => void) {
  const remote = useRemoteContext();
  const connection = createMemo(() => {
    const host = remote.activeHost();
    if (!host) return 'local';
    const state = host.connectionState;
    return state.kind === 'online' ? JSON.stringify([host.hostId, state.connectedAt]) : undefined;
  });
  let previous: string | undefined;
  createKeyedEffect(
    () => JSON.stringify([projectId(), connection()]),
    () => {
      const id = untrack(projectId);
      const session = untrack(connection);
      const scope = JSON.stringify([untrack(remote.activeHost)?.hostId, id]);
      const reconnect = previous === scope;
      previous = scope;
      if (!id || !session) return;
      let disposed = false;
      let watchId: string | undefined;
      const stop = (token?: string) => {
        if (!token || connection() !== session) return;
        void invoke('projects.watchStop', { projectId: id, watchId: token }).catch(() => {});
      };
      void invoke<{ watchId?: string }>('projects.watchStart', { projectId: id })
        .then((result) => {
          if (disposed) stop(result?.watchId);
          else watchId = result?.watchId;
        })
        .catch(() => {
          // Older hosts may not support watching. Still refresh on reconnect.
        })
        .finally(() => {
          if (reconnect && !disposed && connection() === session) onReconnect(id);
        });
      return () => {
        disposed = true;
        stop(watchId);
      };
    },
    { skipInitial: false },
  );
}
