import { useEffect } from 'react';
import { useChatStore, useHostSessionStore, useRosterStore } from '../../stores/remoteStores';
function clearOfflinePreviews() {
  const state = useHostSessionStore.getState();
  if (!state.activeHost || state.demoMode || state.connectionState.kind === 'online' || state.effectiveAcl?.isOwner)
    return;
  const roster = useRosterStore.getState();
  if (![...roster.bots, ...roster.groupChats].some((r) => r.lastMessagePreview)) return;
  useRosterStore.getState().patch({
    bots: roster.bots.map((r) => ({ ...r, lastMessagePreview: undefined })),
    groupChats: roster.groupChats.map((r) => ({ ...r, lastMessagePreview: undefined })),
  });
}
export function useConversationAccessReset() {
  useEffect(() => useRosterStore.subscribe(clearOfflinePreviews), []);
  useEffect(
    () =>
      useHostSessionStore.subscribe((next, prev) => {
        if (!next.activeHost || next.demoMode) return;
        clearOfflinePreviews();
        if (
          (next.connectionState.kind !== 'online' &&
            !next.effectiveAcl?.isOwner &&
            prev.connectionState.kind === 'online') ||
          (prev.effectiveAcl &&
            next.effectiveAcl &&
            JSON.stringify(prev.effectiveAcl) !== JSON.stringify(next.effectiveAcl))
        ) {
          useChatStore.getState().patch({
            messagesBySession: {},
            groupMessagesBySession: {},
            conversationsByBot: {},
            groupSessionsByChat: {},
            hasMoreBySession: {},
          });
        }
      }),
    [],
  );
}
