import { getQueryCacheHostScope, queryAccessGeneration } from '../../app/query-cache';
import { useRemoteContext } from '../../app/remote-context';
import { buildRemoteHostAclSignature } from '../../app/remote-privilege-gates';

/** Read the live route after an async gap, including after the originating pane unmounts. */
export function useChatSendAccess() {
  const remote = useRemoteContext();
  return () => {
    const host = remote.activeHost();
    return JSON.stringify([
      queryAccessGeneration(),
      getQueryCacheHostScope(),
      host?.hostId,
      buildRemoteHostAclSignature(host?.effectiveAcl),
    ]);
  };
}
