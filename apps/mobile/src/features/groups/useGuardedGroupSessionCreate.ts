import { useCallback, useRef } from 'react';
import { mobileToast } from '../../components/toast';
import type { RemoteAppActionsValue } from '../../context/RemoteAppContext';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useChatStore } from '../../stores/remoteStores';
import type { SessionSwitchGuard } from '../bots/sessionSwitchGuard';
import { isSessionEmptyForCreation } from '../projects/projectConversationHelpers';
import { formatRemoteErrorMessage } from '../security/aclPermissions';

/**
 * Guards group chat session creation so tapping "+ New conversation", `/new`, or Cmd+N
 * while already on an empty active group session shows a deduplicated toast instead of spawning duplicates.
 */
export function useGuardedGroupSessionCreate(params: {
  groupId: string;
  projectId?: string;
  activeSessionId?: string;
  activeSession?: { archived?: boolean };
  hasActiveRun: boolean;
  language: MobileLanguage;
  sessionGuardRef: { current: SessionSwitchGuard | null };
  createGroupSession: RemoteAppActionsValue['createGroupSession'];
  setSessionId: (id: string | undefined) => void;
  onSessionResolved?: (sessionId: string) => void;
  onCreated?: () => void;
  flashNotice: (text: string, tone?: 'neutral' | 'info' | 'success' | 'warning' | 'error') => void;
}) {
  const {
    groupId,
    projectId,
    activeSessionId,
    activeSession,
    hasActiveRun,
    language,
    sessionGuardRef,
    createGroupSession,
    setSessionId,
    onSessionResolved,
    onCreated,
    flashNotice,
  } = params;
  const creatingRef = useRef(false);

  return useCallback(async (): Promise<boolean> => {
    if (!groupId || creatingRef.current) return false;
    const loadedMessages = activeSessionId
      ? useChatStore.getState().groupMessagesBySession[activeSessionId]
      : undefined;
    if (
      isSessionEmptyForCreation({
        sessionId: activeSessionId,
        archived: activeSession?.archived,
        sessionMetaMissing: Boolean(activeSessionId && !activeSession),
        loadedMessageCount: loadedMessages?.length,
        hasActiveRun,
      })
    ) {
      mobileToast.info(tMobile(language, 'common.session.alreadyEmptyHint'), { id: 'empty-session-guard' });
      return false;
    }
    creatingRef.current = true;
    const guard = sessionGuardRef.current!;
    const seq = guard.beginManualSwitch();
    try {
      const created = await createGroupSession(groupId, undefined, projectId ? { projectId } : undefined);
      if (!guard.isCurrent(seq) || !created) return false;
      setSessionId(created.id);
      onSessionResolved?.(created.id);
      onCreated?.();
      return true;
    } catch (err) {
      if (guard.isCurrent(seq)) flashNotice(formatRemoteErrorMessage(err, language), 'error');
      return false;
    } finally {
      creatingRef.current = false;
    }
  }, [
    activeSession,
    activeSessionId,
    createGroupSession,
    flashNotice,
    groupId,
    hasActiveRun,
    language,
    onCreated,
    onSessionResolved,
    projectId,
    sessionGuardRef,
    setSessionId,
  ]);
}
