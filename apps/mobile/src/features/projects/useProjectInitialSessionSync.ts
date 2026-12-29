import { useEffect, useMemo, useRef } from 'react';
import type { MobileBotSummary } from '../bots/botChatStore';
import type { MobileGroupChat } from '../groups/groupChatStore';
import type { MobileProjectConversationSummary, MobileProjectDetail } from './projectClient';

/**
 * Applies an incoming `?sessionId=` deep-link parameter onto a Project detail screen once,
 * aligning both the active conversation ID and owning BOT/Group entity without bouncing
 * back on subsequent metadata refreshes after the user switches conversations manually.
 */
export function useProjectInitialSessionSync(params: {
  initialSessionId?: string;
  conversations: readonly MobileProjectConversationSummary[];
  onSelectSession: (sessionId: string) => void;
  onSelectEntity: (entity: { kind: 'bot' | 'group'; id: string }) => void;
}) {
  const { initialSessionId, conversations, onSelectSession, onSelectEntity } = params;
  const appliedSessionRef = useRef<string | undefined>(undefined);
  const appliedEntityRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (!initialSessionId) return;
    if (appliedSessionRef.current !== initialSessionId) {
      appliedSessionRef.current = initialSessionId;
      appliedEntityRef.current = undefined;
      onSelectSession(initialSessionId);
    }
    if (appliedEntityRef.current !== initialSessionId) {
      const match = conversations.find((c) => c.sessionId === initialSessionId);
      if (match) {
        appliedEntityRef.current = initialSessionId;
        onSelectEntity({ kind: match.kind, id: match.entityId });
      }
    }
  }, [conversations, initialSessionId, onSelectEntity, onSelectSession]);
}

export function useProjectActiveGroupMembers(
  activeGroup: MobileGroupChat | undefined,
  botsById: ReadonlyMap<string, MobileBotSummary>,
): MobileBotSummary[] {
  return useMemo(
    () =>
      (activeGroup?.memberBotIds ?? [])
        .map((id) => botsById.get(id))
        .filter((b): b is NonNullable<typeof b> => Boolean(b)),
    [activeGroup?.memberBotIds, botsById],
  );
}

export function useProjectBoundMembers(
  detail: MobileProjectDetail | null,
  bots: readonly MobileBotSummary[],
  groupChats: readonly MobileGroupChat[],
): Array<{ kind: 'bot' | 'group'; id: string; name: string }> {
  return useMemo(() => {
    if (!detail) return [];
    const botIds = new Set([detail.project.leadBotId, ...(detail.project.memberBotIds ?? [])]);
    const list: Array<{ kind: 'bot' | 'group'; id: string; name: string }> = [];
    for (const bot of bots) {
      if (botIds.has(bot.id)) list.push({ kind: 'bot', id: bot.id, name: bot.name });
    }
    for (const gc of groupChats) {
      if (detail.project.groupChatIds?.includes(gc.id)) list.push({ kind: 'group', id: gc.id, name: gc.name });
    }
    return list;
  }, [bots, detail, groupChats]);
}
