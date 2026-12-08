import type { TrackedDraftMention, TrayContextRef } from '@tidehand/composer-kit';
import { RemoteProtocolError } from '@tidehand/remote-protocol';

export interface GroupSendRollbackSnapshot<TReply> {
  draft: string;
  trackedMentions: TrackedDraftMention[];
  trayContextRefs: TrayContextRef[];
  replyTo: TReply | null;
}

/**
 * Shared guard for Mobile group chat & flow start offline error throwing
 * so offline clicks surface explicit `HOST_OFFLINE` errors instead of silent no-ops.
 */
export function requireOnlineHandle<T>(handle: T | null | undefined): T {
  if (!handle) {
    throw new RemoteProtocolError('HOST_OFFLINE');
  }
  return handle;
}

/**
 * Executes a group chat send with optimistic composer clear and clean rollback
 * of unsent draft, tracked mentions, tray context refs, and reply quote when
 * offline or RPC dispatch fails (unless the user has already started typing a new draft).
 */
export async function sendGroupMessageWithRollback<TReply>(params: {
  snapshot: GroupSendRollbackSnapshot<TReply>;
  clearComposer: () => void;
  getCurrentDraft: () => string;
  restoreComposer: (snapshot: GroupSendRollbackSnapshot<TReply>) => void;
  dispatch: () => Promise<void>;
  onError: (err: unknown) => void;
}): Promise<boolean> {
  params.clearComposer();
  try {
    await params.dispatch();
    return true;
  } catch (err) {
    if (!params.getCurrentDraft().trim()) {
      params.restoreComposer(params.snapshot);
    }
    params.onError(err);
    return false;
  }
}
