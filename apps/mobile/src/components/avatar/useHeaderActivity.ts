import { deriveEntityAttentionMap } from '@tidehand/remote-protocol';
import { useMemo } from 'react';
import { indexActiveEntityRuns } from '../../features/groups/mobileListPresentation';
import { useAttentionStore, useHostSessionStore, useRunStreamStore } from '../../stores/remoteStores';

/** Reuse the roster's attention and live-run precedence on focused detail screens. */
export function useHeaderActivity(kind: 'bot' | 'flow' | 'group', id?: string) {
  const key = kind + ':' + id;
  const inbox = useAttentionStore((s) => s.unifiedInbox);
  const attentions = useAttentionStore((s) => s.attentions);
  const hostOnline = useHostSessionStore((s) => s.connectionState.kind === 'online');
  const activeEntityRuns = useRunStreamStore((s) => s.activeEntityRuns);
  const attention = useMemo(
    () => deriveEntityAttentionMap({ inbox, attentions, includeFixTier: true }).get(key),
    [inbox, attentions, key],
  );
  const activeRun = useMemo(() => indexActiveEntityRuns(activeEntityRuns).get(key), [activeEntityRuns, key]);
  return { attention, activeRun, hostOnline };
}
