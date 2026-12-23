import type React from 'react';
import { useEffect, useRef } from 'react';
import type { RemoteRpcClient } from '@tidehand/remote-protocol';
import type { createBotChatController } from '../../features/bots/botChatStore';
import type { DurableOutboxFlushResult, DurableOutboxStore } from '../../features/bots/durableOutbox';
import { createOutboxFlushScheduler, type OutboxFlushScheduler } from '../../features/bots/outboxFlushScheduler';
import type { PairedHostCredential } from '../../transport/secureStore';

/**
 * Binds `createOutboxFlushScheduler` to the active host's online connection state
 * and durable outbox mutations so `queued_offline` entries automatically retry with
 * bounded exponential backoff whenever the host is online and send-ready.
 */
export function useOutboxAutoFlush(params: {
  activeHostId: string | undefined;
  isOnline: boolean;
  durableOutbox: DurableOutboxStore;
  activeHostRef: React.MutableRefObject<PairedHostCredential | null>;
  chatCtrlRef: React.MutableRefObject<ReturnType<typeof createBotChatController> | null>;
  getActiveRpc: () => RemoteRpcClient | null;
  flushHostOutbox: (hostId: string) => Promise<DurableOutboxFlushResult | undefined>;
  flushHostOutboxRef: React.MutableRefObject<((hostId: string) => Promise<unknown>) | null>;
}): void {
  const {
    activeHostId,
    isOnline,
    durableOutbox,
    activeHostRef,
    chatCtrlRef,
    getActiveRpc,
    flushHostOutbox,
    flushHostOutboxRef,
  } = params;
  const flushFnRef = useRef(flushHostOutbox);
  flushFnRef.current = flushHostOutbox;
  const getActiveRpcRef = useRef(getActiveRpc);
  getActiveRpcRef.current = getActiveRpc;
  const schedulerRef = useRef<OutboxFlushScheduler | null>(null);

  flushHostOutboxRef.current = (hostId: string) =>
    schedulerRef.current ? schedulerRef.current.triggerImmediateFlush(hostId) : flushFnRef.current(hostId);

  useEffect(() => {
    const scheduler = createOutboxFlushScheduler({
      hasQueuedEntries: (hostId) => durableOutbox.hasQueuedHostEntries(hostId),
      canFlush: (hostId) =>
        Boolean(activeHostRef.current?.hostId === hostId && chatCtrlRef.current && getActiveRpcRef.current()),
      flushHost: (hostId) => flushFnRef.current(hostId),
    });
    schedulerRef.current = scheduler;
    const unsubscribe = durableOutbox.subscribe((changedHostId) => {
      scheduler.notifyOutboxChanged(changedHostId);
    });
    return () => {
      unsubscribe();
      scheduler.dispose();
      if (schedulerRef.current === scheduler) {
        schedulerRef.current = null;
      }
    };
  }, [activeHostRef, chatCtrlRef, durableOutbox]);

  useEffect(() => {
    schedulerRef.current?.notifyConnectionState(activeHostId, isOnline);
  }, [activeHostId, isOnline]);
}
