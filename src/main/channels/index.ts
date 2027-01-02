import type { Run, RunEvent, Runs, Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import type { ChannelBridge } from '../domains/channel-outbound-tools';
import type { DomainSecrets } from '../domains/mcp';
import type {
  ChannelAttachmentRef,
  ChannelDriverFactory,
  ChannelDriverFactoryOptions,
  ChannelRuntimeHooks,
} from './channel-helpers';
import { createChannelInboundHandler } from './channel-inbound';
import { createChannelLifecycle } from './channel-lifecycle';
import { createChannelOutboundNotifier } from './channel-outbound';
import { createChannelRecordsHandlers } from './channel-records';
import { createInboundDeliveryTracker } from './delivery-ledger';
import { createImApprovalAllowGuard } from './im-approval-guard';
import { NumericInteractionRouter } from './numeric-interactions';
import { createChannelOutboundBridge } from './outbound-bridge';
import { ChannelProgressStream } from './progress-stream';
import { redactOutboundText } from './redact';
import { SameOriginOutboundGuard } from './same-origin-guard';
import type { ChannelDriver, ChannelRecord } from './types';
import { WeixinMediaCache, WeixinRuntimeStore } from './weixin';

export type { ChannelAttachmentRef, ChannelDriverFactory, ChannelRuntimeHooks };

export type CreateChannelsOptions = ChannelDriverFactoryOptions;

/**
 * Pure-local IM channel orchestrator (Feishu WS, Telegram Long Polling,
 * Personal WeChat iLink Long Polling, Slack/Discord/DingTalk/WeCom).
 * Enforces DM owner binding, strict group @-mention & anti-injection routing,
 * numeric reply interactions for buttonless platforms, same-origin outbound
 * isolation, atomic F10 approval sync, and redacted outbound pushes.
 */
export function createChannels(
  store: Store,
  runs: Runs,
  secrets: DomainSecrets | undefined,
  hooks: ChannelRuntimeHooks,
  driverFactory?: ChannelDriverFactory,
  options?: CreateChannelsOptions,
) {
  const table = STORE_TABLES.channels;
  const deliveriesTable = STORE_TABLES.channel_outbound_deliveries;
  const liveDrivers = new Map<string, ChannelDriver>();
  const secretCache = new Map<string, string[]>();
  const stopHandledRuns = new Set<string>();
  const numericInteractions = new NumericInteractionRouter();
  const pendingInputThreads = new Map<string, { channelId: string; threadId: string }>();
  const sameOriginGuard = new SameOriginOutboundGuard();
  const deliveryTracker = createInboundDeliveryTracker(store);
  const imApprovalGuard = createImApprovalAllowGuard();
  const weixinRuntimeStore = new WeixinRuntimeStore(store);
  const weixinMediaCache = new WeixinMediaCache(options?.mediaCacheRoot);

  function redactForChannel(channelId: string, content: string): string {
    return redactOutboundText(content, secretCache.get(channelId) ?? []);
  }

  const progressStream = new ChannelProgressStream({
    store,
    getDriver: (channelId) => liveDrivers.get(channelId),
    getChannel: (channelId) => store.get<ChannelRecord>(table, channelId),
    redactForChannel,
    sameOriginGuard,
    onAuthorizedStop: (runId) => {
      stopHandledRuns.add(runId);
      runs.cancel(runId);
    },
    debounceMs: options?.progressDebounceMs,
    platformThrottleMs: options?.progressThrottleMs,
  });

  const inboundHooks: ChannelRuntimeHooks = {
    ...hooks,
    respondAttention(input) {
      const attentionId = typeof input.attentionId === 'string' ? input.attentionId : '';
      if (attentionId && input.decision === 'allow') {
        const reqStr = typeof input.requestId === 'string' ? input.requestId : '';
        const channelId = /^channel-(?:approval|input):([^:]+):/u.exec(reqStr)?.[1];
        if (
          imApprovalGuard.isAllowDisabled({
            store,
            channelId,
            attentionId,
            getAttention: hooks.getAttention,
          })
        ) {
          // Fail-closed: reject IM text/button allow responses whenever the IM preview was truncated.
          return undefined;
        }
      }
      return hooks.respondAttention(input);
    },
  };

  const inbound = createChannelInboundHandler({
    store,
    runs,
    hooks: inboundHooks,
    liveDrivers,
    stopHandledRuns,
    numericInteractions,
    sameOriginGuard,
    deliveryTracker,
    weixinMediaCache,
    progressStream,
    redactForChannel,
  });

  const lifecycle = createChannelLifecycle({
    store,
    secrets,
    liveDrivers,
    secretCache,
    numericInteractions,
    pendingInputThreads,
    progressStream,
    weixinRuntimeStore,
    weixinMediaCache,
    driverFactory,
    options,
    onMessage: inbound.handleInboundMessage,
    onAction: async (action) => {
      if (
        action.decision === 'allow' &&
        imApprovalGuard.isAllowDisabled({
          store,
          channelId: action.channelId,
          attentionId: action.attentionId,
          getAttention: hooks.getAttention,
        })
      ) {
        return;
      }
      await inbound.handleInboundAction(action);
    },
  });

  const outbound = createChannelOutboundNotifier({
    store,
    runs,
    hooks,
    liveDrivers,
    numericInteractions,
    pendingInputThreads,
    sameOriginGuard,
    deliveryTracker,
    redactForChannel,
    imApprovalGuard,
  });

  const records = createChannelRecordsHandlers({
    store,
    secrets,
    liveDrivers,
    secretCache,
    numericInteractions,
    progressStream,
    weixinRuntimeStore,
    weixinMediaCache,
    options,
    getChannel: lifecycle.get,
    startDriver: lifecycle.startDriver,
    stopDriver: lifecycle.stopDriver,
    clearChannelInteractions: lifecycle.clearChannelInteractions,
    redactForChannel,
  });

  const outboundBridge: ChannelBridge = createChannelOutboundBridge({
    store,
    table,
    deliveriesTable,
    liveDrivers,
    getChannel: lifecycle.get,
    redactForChannel,
  });

  async function close(): Promise<void> {
    records.closeQrManagers();
    progressStream.close();
    pendingInputThreads.clear();
    await lifecycle.stopAll();
  }

  function onRunEvent(event: RunEvent, run: Run): void {
    progressStream.onRunEvent(event, run);
  }

  function sweepMediaCache(now?: number, ttlMs?: number): number {
    return weixinMediaCache.sweepExpired(now, ttlMs);
  }

  function notifyNonImSessionActivity(sessionId: string): string[] {
    const revoked = sameOriginGuard.revokeSession(sessionId);
    if (revoked.length > 0) progressStream.onRunsRevoked(revoked);
    return revoked;
  }

  function trackWakeupRun(sessionId: string, runId: string): void {
    sameOriginGuard.trackRun(sessionId, runId);
  }

  return {
    handlers: records.handlers,
    startAll: lifecycle.startAll,
    close,
    outboundBridge,
    onAttentionCreated: outbound.onAttentionCreated,
    onAttentionSettled: outbound.onAttentionSettled,
    onRunEvent,
    onRunSettled: outbound.onRunSettled,
    onSystemResume: lifecycle.onSystemResume,
    notifyNonImSessionActivity,
    trackWakeupRun,
    sweepMediaCache,
  };
}
