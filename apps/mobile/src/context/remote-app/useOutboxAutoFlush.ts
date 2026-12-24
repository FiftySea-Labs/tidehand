import type React from 'react';
import { useEffect, useRef } from 'react';
import type { RemoteRpcClient } from '@tidehand/remote-protocol';
import type { createBotChatController } from '../../features/bots/botChatStore';
import type { DurableOutboxFlushResult, DurableOutboxStore } from '../../features/bots/durableOutbox';
import { createOutboxFlushScheduler, type OutboxFlushScheduler } from '../../features/bots/outboxFlushScheduler';
import { useHostSessionStore } from '../../stores/remoteStores';
import type { PairedHostCredential } from '../../transport/secureStore';

/**
 * Binds `createOutboxFlushScheduler` directly to `useHostSessionStore` connection state
 * and durable outbox mutations so `queued_offline` entries automatically retry with
 * bounded exponential backoff whenever the host is online and send-ready.
 */
export function useOutboxAutoFlush(params: {
  durableOutbox: DurableOutboxStore;
  activeHostRef: React.MutableRefObject<PairedHostCredential | null>;
  chatCtrlRef: React.MutableRefObject<ReturnType<typeof createBotChatController> | null>;
  getActiveRpc: () => RemoteRpcClient | null;
  flushHostOutbox: (hostId: string) => Promise<DurableOutboxFlushResult | undefined>;
  flushHostOutboxRef: React.MutableRefObject<((hostId: string) => Promise<unknown>) | null>;
}): void {
  const { durableOutbox, activeHostRef, chatCtrlRef, getActiveRpc, flushHostOutbox, flushHostOutboxRef } = params;
  const flushFnRef = useRef(flushHostOutbox);
  flushFnRef.current = flushHostOutbox;
  const getActiveRpcRef = useRef(getActiveRpc);
  getActiveRpcRef.current = getActiveRpc;
  const schedulerRef = useRef<OutboxFlushScheduler | null>(null);

  flushHostOutboxRef.current = (hostId: string) =>
    Promise.resolve(
      schedulerRef.current ? schedulerRef.current.triggerImmediateFlush(hostId) : flushFnRef.current(hostId),
    ).catch(() => {
      // Best-effort outbox flush; transient failures remain queued for bounded retry.
      return undefined;
    });

  useEffect(() => {
    const scheduler = createOutboxFlushScheduler({
      hasQueuedEntries: (hostId) => durableOutbox.hasQueuedHostEntries(hostId),
      canFlush: (hostId) =>
        Boolean(activeHostRef.current?.hostId === hostId && chatCtrlRef.current && getActiveRpcRef.current()),
      flushHost: (hostId) => flushFnRef.current(hostId),
    });
    schedulerRef.current = scheduler;

    const initialHostState = useHostSessionStore.getState();
    scheduler.notifyConnectionState(
      initialHostState.activeHost?.hostId,
      initialHostState.connectionState.kind === 'online',
    );

    const unsubscribeHost = useHostSessionStore.subscribe((state, prev) => {
      const nextHostId = state.activeHost?.hostId;
      const nextOnline = state.connectionState.kind === 'online';
      const prevHostId = prev.activeHost?.hostId;
      const prevOnline = prev.connectionState.kind === 'online';
      if (nextHostId !== prevHostId || nextOnline !== prevOnline) {
        scheduler.notifyConnectionState(nextHostId, nextOnline);
      }
    });

    const unsubscribeOutbox = durableOutbox.subscribe((changedHostId) => {
      scheduler.notifyOutboxChanged(changedHostId);
    });

    return () => {
      unsubscribeHost();
      unsubscribeOutbox();
      scheduler.dispose();
      if (schedulerRef.current === scheduler) {
        schedulerRef.current = null;
      }
    };
  }, [activeHostRef, chatCtrlRef, durableOutbox]);
}
