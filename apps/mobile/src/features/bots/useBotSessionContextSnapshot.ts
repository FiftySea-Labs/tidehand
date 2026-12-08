import { useCallback, useEffect, useRef, useState } from 'react';
import { useSessionUsageTick } from '../../stores/remoteStores';
import {
  createThrottledRefresh,
  LIVE_CONTEXT_REFRESH_THROTTLE_MS,
  type ThrottledRefreshController,
} from './bot-inspector-helpers';
import type { MobileSessionContextSnapshot } from './controlAndInsightsStore';

/**
 * Loads and keeps a BOT session's context snapshot fresh for the composer gauge
 * and inspector meter, including ~1200ms throttled live refreshes on `run.usage`.
 */
export function useBotSessionContextSnapshot(params: {
  activeHostId: string | undefined;
  botId: string | undefined;
  sessionId: string | undefined;
  isOnline: boolean;
  versionKey: string;
  getConversationContext: (botId: string, sessionId: string) => Promise<MobileSessionContextSnapshot | null>;
}): {
  sessionContextSnap: MobileSessionContextSnapshot | null;
  setSessionContextSnap: React.Dispatch<React.SetStateAction<MobileSessionContextSnapshot | null>>;
} {
  const { activeHostId, botId, sessionId, isOnline, versionKey, getConversationContext } = params;
  const [sessionContextSnap, setSessionContextSnap] = useState<MobileSessionContextSnapshot | null>(null);
  const sessionUsageTick = useSessionUsageTick(activeHostId, sessionId);

  const fetchSeqRef = useRef(0);
  const throttleRef = useRef<ThrottledRefreshController | null>(null);
  const lastUsageRef = useRef<{ key: string; tick: number }>({ key: '', tick: 0 });

  const fetchSnapshot = useCallback(
    (targetBotId: string, targetSessionId: string) => {
      const seq = ++fetchSeqRef.current;
      void getConversationContext(targetBotId, targetSessionId)
        .then((snap) => {
          if (fetchSeqRef.current === seq) {
            setSessionContextSnap(snap);
          }
        })
        .catch(() => {});
    },
    [getConversationContext],
  );

  useEffect(() => {
    throttleRef.current?.cancel();
    if (!botId || !sessionId || !isOnline) {
      fetchSeqRef.current += 1;
      throttleRef.current = null;
      setSessionContextSnap(null);
      return;
    }
    const throttler = createThrottledRefresh(() => fetchSnapshot(botId, sessionId), LIVE_CONTEXT_REFRESH_THROTTLE_MS);
    throttleRef.current = throttler;
    return () => {
      throttler.cancel();
      if (throttleRef.current === throttler) {
        throttleRef.current = null;
      }
      fetchSeqRef.current += 1;
    };
  }, [botId, sessionId, isOnline, fetchSnapshot]);

  useEffect(() => {
    if (!botId || !sessionId || !isOnline) return;
    throttleRef.current?.markInvoked();
    fetchSnapshot(botId, sessionId);
  }, [botId, sessionId, isOnline, versionKey, fetchSnapshot]);

  const usageSessionKey = `${activeHostId ?? ''}:${botId ?? ''}:${sessionId ?? ''}:${isOnline ? '1' : '0'}`;
  useEffect(() => {
    if (!botId || !sessionId || !isOnline) return;
    const prev = lastUsageRef.current;
    if (prev.key !== usageSessionKey) {
      lastUsageRef.current = { key: usageSessionKey, tick: sessionUsageTick };
      return;
    }
    if (sessionUsageTick <= prev.tick) return;
    lastUsageRef.current = { key: usageSessionKey, tick: sessionUsageTick };
    throttleRef.current?.trigger();
  }, [botId, sessionId, isOnline, usageSessionKey, sessionUsageTick]);

  return { sessionContextSnap, setSessionContextSnap };
}
