import type React from 'react';
import { useEffect, useRef } from 'react';
import type { RemoteRpcClient } from '@tidehand/remote-protocol';
import type { createBotChatController } from '../../features/bots/botChatStore';
import type { DurableOutboxFlushResult, DurableOutboxStore } from '../../features/bots/durableOutbox';
import { createOutboxFlushScheduler, type OutboxFlushScheduler } from '../../features/bots/outboxFlushScheduler';
import { useHostSessionStore } from '../../stores/remoteStores';
import type { PairedHostCredential } from '../../transport/secureStore';

export interface OutboxAutoFlushBindingParams {
  durableOutbox: DurableOutboxStore;
  activeHostRef: React.MutableRefObject<PairedHostCredential | null>;
  chatCtrlRef: React.MutableRefObject<ReturnType<typeof createBotChatController> | null>;
  chatCtrlHostIdRef?: React.MutableRefObject<string | null>;
  getActiveRpc: () => RemoteRpcClient | null;
  flushHostOutbox: (hostId: string) => Promise<DurableOutboxFlushResult | undefined>;
}

/**
 * Subscribes `createOutboxFlushScheduler` directly to `useHostSessionStore` and
 * `durableOutbox` with controller-ownership and torn-host-switch guards.
 */
export function bindOutboxAutoFlush(params: OutboxAutoFlushBindingParams): {
  scheduler: OutboxFlushScheduler;
  dispose: () => void;
} {
  const { durableOutbox, activeHostRef, chatCtrlRef, chatCtrlHostIdRef, getActiveRpc, flushHostOutbox } = params;

  const isControllerReadyForHost = (hostId: string | undefined): boolean => {
    if (!hostId) return false;
    if (activeHostRef.current?.hostId !== hostId) return false;
    if (useHostSessionStore.getState().activeHost?.hostId !== hostId) return false;
    if (!chatCtrlRef.current || !getActiveRpc()) return false;
    if (chatCtrlHostIdRef && chatCtrlHostIdRef.current !== hostId) return false;
    return true;
  };

  const scheduler = createOutboxFlushScheduler({
    hasQueuedEntries: (hostId) => durableOutbox.hasQueuedHostEntries(hostId),
    canFlush: (hostId) => isControllerReadyForHost(hostId),
    flushHost: (hostId) => flushHostOutbox(hostId),
  });

  const initialHostState = useHostSessionStore.getState();
  const initialHostId = initialHostState.activeHost?.hostId;
  const initialOnline =
    initialHostState.connectionState.kind === 'online' &&
    (!chatCtrlHostIdRef || !initialHostId || chatCtrlHostIdRef.current === initialHostId);
  scheduler.notifyConnectionState(initialHostId, initialOnline);

  const unsubscribeHost = useHostSessionStore.subscribe((state, prev) => {
    const nextHostId = state.activeHost?.hostId;
    const nextOnline = state.connectionState.kind === 'online';
    const prevHostId = prev.activeHost?.hostId;
    const prevOnline = prev.connectionState.kind === 'online';
    if (nextHostId !== prevHostId || nextOnline !== prevOnline) {
      const hostChanged = nextHostId !== prevHostId;
      // Defense-in-depth: never flush a newly switched host using a stale `online`
      // state carried over from the outgoing host or another host's chat controller.
      const staleOnlineCarryover = hostChanged && prevOnline && state.connectionState === prev.connectionState;
      const ctrlBelongsToHost = !chatCtrlHostIdRef || !nextHostId || chatCtrlHostIdRef.current === nextHostId;
      const effectiveOnline = nextOnline && !staleOnlineCarryover && ctrlBelongsToHost;
      scheduler.notifyConnectionState(nextHostId, effectiveOnline);
    }
  });

  const unsubscribeOutbox = durableOutbox.subscribe((changedHostId) => {
    scheduler.notifyOutboxChanged(changedHostId);
  });

  return {
    scheduler,
    dispose: () => {
      unsubscribeHost();
      unsubscribeOutbox();
      scheduler.dispose();
    },
  };
}

/**
 * Binds `createOutboxFlushScheduler` directly to `useHostSessionStore` connection state
 * and durable outbox mutations so `queued_offline` entries automatically retry with
 * bounded exponential backoff whenever the host is online and send-ready.
 */
export function useOutboxAutoFlush(params: {
  durableOutbox: DurableOutboxStore;
  activeHostRef: React.MutableRefObject<PairedHostCredential | null>;
  chatCtrlRef: React.MutableRefObject<ReturnType<typeof createBotChatController> | null>;
  chatCtrlHostIdRef?: React.MutableRefObject<string | null>;
  getActiveRpc: () => RemoteRpcClient | null;
  flushHostOutbox: (hostId: string) => Promise<DurableOutboxFlushResult | undefined>;
  flushHostOutboxRef: React.MutableRefObject<((hostId: string) => Promise<unknown>) | null>;
}): void {
  const {
    durableOutbox,
    activeHostRef,
    chatCtrlRef,
    chatCtrlHostIdRef,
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
    Promise.resolve(
      schedulerRef.current ? schedulerRef.current.triggerImmediateFlush(hostId) : flushFnRef.current(hostId),
    ).catch(() => {
      // Best-effort outbox flush; transient failures remain queued for bounded retry.
      return undefined;
    });

  useEffect(() => {
    const binding = bindOutboxAutoFlush({
      durableOutbox,
      activeHostRef,
      chatCtrlRef,
      chatCtrlHostIdRef,
      getActiveRpc: () => getActiveRpcRef.current(),
      flushHostOutbox: (hostId) => flushFnRef.current(hostId),
    });
    schedulerRef.current = binding.scheduler;

    return () => {
      binding.dispose();
      if (schedulerRef.current === binding.scheduler) {
        schedulerRef.current = null;
      }
    };
  }, [activeHostRef, chatCtrlHostIdRef, chatCtrlRef, durableOutbox]);
}
