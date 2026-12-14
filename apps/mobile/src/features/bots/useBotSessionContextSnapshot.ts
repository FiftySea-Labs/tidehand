import { useCallback, useEffect, useRef, useState } from 'react';
import { registerActiveBotViewSession } from '../../context/remote-app/hydrateHostSnapshot';
import { useSessionUsageTick } from '../../stores/remoteStores';
import { resolveSessionContextSyncPlan } from './bot-chat-helpers';
import {
  createThrottledRefresh,
  LIVE_CONTEXT_REFRESH_THROTTLE_MS,
  type ThrottledRefreshController,
} from './bot-inspector-helpers';
import type { MobileSessionContextSnapshot } from './controlAndInsightsStore';

/**
 * Loads and keeps a BOT session's context snapshot fresh for the composer gauge
 * and inspector meter, including ~1200ms throttled live refreshes on `run.usage`.
 * Preserves the last known snapshot across brief reconnects while resetting
 * immediately on host/BOT/session switch or revocation/unpair.
 */
export function useBotSessionContextSnapshot(params: {
  activeHostId: string | undefined;
  botId: string | undefined;
  sessionId: string | undefined;
  isOnline: boolean;
  connectionKind?: string;
  versionKey: string;
  getConversationContext: (botId: string, sessionId: string) => Promise<MobileSessionContextSnapshot | null>;
}): {
  sessionContextSnap: MobileSessionContextSnapshot | null;
  setSessionContextSnap: React.Dispatch<React.SetStateAction<MobileSessionContextSnapshot | null>>;
} {
  const { activeHostId, botId, sessionId, isOnline, connectionKind, versionKey, getConversationContext } = params;
  const resolvedConnectionKind = connectionKind ?? (isOnline ? 'online' : 'reconnecting');
  const effectiveIsOnline = resolvedConnectionKind === 'online';
  const [sessionContextSnap, setSessionContextSnap] = useState<MobileSessionContextSnapshot | null>(null);
  const sessionUsageTick = useSessionUsageTick(activeHostId, sessionId);

  useEffect(() => (botId ? registerActiveBotViewSession(botId, sessionId) : undefined), [botId, sessionId]);

  const fetchSeqRef = useRef(0);
  const prevScopeKeyRef = useRef('');
  const throttleRef = useRef<ThrottledRefreshController | null>(null);
  const lastUsageRef = useRef<{ key: string; tick: number }>({ key: '', tick: 0 });

  const fetchSnapshot = useCallback(
    (targetBotId: string, targetSessionId: string) => {
      const seq = ++fetchSeqRef.current;
      void getConversationContext(targetBotId, targetSessionId)
        .then((snap) => {
          if (fetchSeqRef.current === seq && snap) {
            setSessionContextSnap(snap);
          }
        })
        .catch(() => {});
    },
    [getConversationContext],
  );

  useEffect(() => {
    const scopeKey = `${activeHostId ?? ''}:${botId ?? ''}:${sessionId ?? ''}`;
    const scopeChanged = prevScopeKeyRef.current !== scopeKey;
    prevScopeKeyRef.current = scopeKey;

    const plan = resolveSessionContextSyncPlan({
      scopeChanged,
      hasTarget: Boolean(botId && sessionId),
      connectionKind: resolvedConnectionKind,
    });
    if (plan.reset) {
      setSessionContextSnap(null);
    }

    throttleRef.current?.cancel();
    if (!plan.fetch || !botId || !sessionId) {
      fetchSeqRef.current += 1;
      throttleRef.current = null;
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
  }, [activeHostId, botId, sessionId, resolvedConnectionKind, fetchSnapshot]);

  useEffect(() => {
    if (!botId || !sessionId || !effectiveIsOnline) return;
    throttleRef.current?.markInvoked();
    fetchSnapshot(botId, sessionId);
  }, [activeHostId, botId, sessionId, effectiveIsOnline, versionKey, fetchSnapshot]);

  const usageSessionKey = `${activeHostId ?? ''}:${botId ?? ''}:${sessionId ?? ''}:${effectiveIsOnline ? '1' : '0'}`;
  useEffect(() => {
    if (!botId || !sessionId || !effectiveIsOnline) return;
    const prev = lastUsageRef.current;
    if (prev.key !== usageSessionKey) {
      lastUsageRef.current = { key: usageSessionKey, tick: sessionUsageTick };
      return;
    }
    if (sessionUsageTick <= prev.tick) return;
    lastUsageRef.current = { key: usageSessionKey, tick: sessionUsageTick };
    throttleRef.current?.trigger();
  }, [botId, sessionId, effectiveIsOnline, usageSessionKey, sessionUsageTick]);

  return { sessionContextSnap, setSessionContextSnap };
}
