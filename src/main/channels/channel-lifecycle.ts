import { HostError, type Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { isRedactableCredentialKey } from '../core/secrets';
import { replaceSecretGroup } from '../diagnostics/redact';
import type { DomainSecrets } from '../domains/mcp';
import {
  buildDefaultChannelDriver,
  type ChannelDriverFactory,
  type ChannelDriverFactoryOptions,
} from './channel-helpers';
import { pruneChannelOutboundDeliveries } from './delivery-ledger';
import type { NumericInteractionRouter } from './numeric-interactions';
import type { ChannelProgressStream } from './progress-stream';
import type { ChannelDriver, ChannelRecord, ChannelStatus, InboundChannelAction, InboundChannelMessage } from './types';
import type { WeixinMediaCache, WeixinRuntimeStore } from './weixin';

const MEDIA_CACHE_SWEEP_INTERVAL_MS = 60 * 60_000;

export interface ChannelLifecycleDeps {
  store: Store;
  secrets: DomainSecrets | undefined;
  liveDrivers: Map<string, ChannelDriver>;
  secretCache: Map<string, string[]>;
  numericInteractions: NumericInteractionRouter;
  pendingInputThreads: Map<string, { channelId: string; threadId: string }>;
  progressStream: ChannelProgressStream;
  weixinRuntimeStore: WeixinRuntimeStore;
  weixinMediaCache: WeixinMediaCache;
  driverFactory?: ChannelDriverFactory;
  options?: ChannelDriverFactoryOptions;
  onMessage: (message: InboundChannelMessage) => Promise<void>;
  onAction: (action: InboundChannelAction) => Promise<void>;
}

/**
 * Manages IM channel driver startup/shutdown, status persistence, credential redaction groups,
 * periodic media cache / delivery ledger sweeps, and system resume reconnects.
 */
export function createChannelLifecycle(deps: ChannelLifecycleDeps) {
  const {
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
    onMessage,
    onAction,
  } = deps;
  const table = STORE_TABLES.channels;
  let mediaSweepTimer: ReturnType<typeof setInterval> | undefined;

  const updateWeixinDeliveryError = (channelId: string, errorCode?: string) => {
    const current = store.get<ChannelRecord>(table, channelId);
    if (!current || current.lastDeliveryError === errorCode) return;
    store.put<ChannelRecord>(table, {
      ...current,
      lastDeliveryError: errorCode,
      updatedAt: Date.now(),
    });
  };

  const resolveDriver: ChannelDriverFactory =
    driverFactory ??
    ((channel) =>
      buildDefaultChannelDriver(
        channel,
        weixinRuntimeStore,
        weixinMediaCache,
        options,
        updateWeixinDeliveryError,
        store,
      ));

  function get(channelId: string): ChannelRecord {
    const row = store.get<ChannelRecord>(table, channelId);
    if (!row || (row.status === 'idle' && row.name === '__removed__')) throw new HostError('CHANNEL_NOT_FOUND');
    return row;
  }

  function updateStatus(
    channelId: string,
    status: ChannelStatus,
    errorCode?: string,
    extra: Partial<ChannelRecord> = {},
  ): void {
    const current = store.get<ChannelRecord>(table, channelId);
    if (!current) return;
    if (current.status === status && current.errorCode === errorCode && !Object.keys(extra).length) return;
    store.put<ChannelRecord>(table, {
      ...current,
      ...extra,
      status,
      errorCode,
      updatedAt: Date.now(),
    });
  }

  function clearChannelInteractions(channelId: string): void {
    const clearedAttentionIds = numericInteractions.clearChannel(channelId);
    for (const attentionId of clearedAttentionIds) {
      pendingInputThreads.delete(attentionId);
    }
    for (const [attentionId, entry] of pendingInputThreads.entries()) {
      if (entry.channelId === channelId) {
        pendingInputThreads.delete(attentionId);
      }
    }
  }

  async function stopDriver(channelId: string): Promise<void> {
    const driver = liveDrivers.get(channelId);
    liveDrivers.delete(channelId);
    clearChannelInteractions(channelId);
    progressStream.clearChannel(channelId);
    if (driver)
      await driver.stop().catch(() => {
        /* Best-effort driver stop. */
      });
  }

  async function startDriver(channelId: string): Promise<ChannelRecord> {
    const channel = get(channelId);
    await stopDriver(channel.id);
    if (!channel.enabled) {
      updateStatus(channel.id, 'offline', undefined);
      return get(channel.id);
    }
    if (!channel.secretRef || !secrets) {
      updateStatus(channel.id, 'error', 'CHANNEL_CREDENTIAL_REQUIRED');
      throw new HostError('CHANNEL_CREDENTIAL_REQUIRED');
    }
    const rawSecret = await secrets.get(channel.secretRef);
    if (!rawSecret) {
      updateStatus(channel.id, 'error', 'CHANNEL_CREDENTIAL_REQUIRED');
      throw new HostError('CHANNEL_CREDENTIAL_REQUIRED');
    }
    const credentials = JSON.parse(rawSecret) as Record<string, string>;
    const credSecrets = Object.entries(credentials)
      .filter(([key, val]) => isRedactableCredentialKey(key) && typeof val === 'string' && val.trim().length >= 8)
      .map(([, val]) => val.trim());
    secretCache.set(channel.id, credSecrets);
    replaceSecretGroup(`channel:${channel.id}`, credSecrets);

    const driver = resolveDriver(channel);
    liveDrivers.set(channel.id, driver);
    try {
      let driverReportedStatus: ChannelStatus | undefined;
      let driverReportedError: string | undefined;
      const started = await driver.start(
        credentials,
        {
          feishuDomain: channel.feishuDomain,
          weixinBaseUrl: channel.weixinBaseUrl,
          weixinQuoteCacheEnabled: channel.weixinQuoteCacheEnabled,
          bindingEpoch: channel.bindingEpoch,
          botIdentityId: channel.botIdentity?.id,
        },
        {
          onStatus: (status, errorCode) => {
            if (liveDrivers.get(channel.id) !== driver) return;
            driverReportedStatus = status;
            driverReportedError = errorCode;
            updateStatus(channel.id, status, errorCode);
          },
          onMessage,
          onAction,
          onStopAction: async (action) => {
            await progressStream.handleStopAction(action);
          },
        },
      );
      updateStatus(channel.id, driverReportedStatus ?? 'connected', driverReportedError, {
        ...(started.botIdentity ? { botIdentity: started.botIdentity } : {}),
      });
      void progressStream.sweepOrphanedPosts(channel.id, driver).catch(() => {
        // Best-effort crash-recovery orphan sweep on channel startup.
      });
      return get(channel.id);
    } catch (error) {
      if (liveDrivers.get(channel.id) === driver) {
        liveDrivers.delete(channel.id);
      }
      await driver.stop().catch(() => {
        /* Best-effort cleanup of partially started driver. */
      });
      const code = error instanceof HostError ? error.code : 'CHANNEL_CONNECT_FAILED';
      const nextStatus: ChannelStatus = code === 'CHANNEL_CONFLICT' ? 'conflict' : 'error';
      updateStatus(channel.id, nextStatus, code);
      throw error instanceof HostError ? error : new HostError(code);
    }
  }

  async function startAll(): Promise<void> {
    weixinMediaCache.sweepExpired();
    pruneChannelOutboundDeliveries(store);
    if (!mediaSweepTimer) {
      mediaSweepTimer = setInterval(() => {
        if (options?.mediaCacheRoot) weixinMediaCache.sweepExpired();
        pruneChannelOutboundDeliveries(store);
      }, MEDIA_CACHE_SWEEP_INTERVAL_MS);
      mediaSweepTimer.unref?.();
    }
    const enabledChannels = store.list<ChannelRecord>(table).filter((row) => row.enabled);
    await Promise.allSettled(enabledChannels.map((row) => startDriver(row.id)));
  }

  async function stopAll(): Promise<void> {
    if (mediaSweepTimer) {
      clearInterval(mediaSweepTimer);
      mediaSweepTimer = undefined;
    }
    await Promise.allSettled([...liveDrivers.keys()].map((idKey) => stopDriver(idKey)));
  }

  function onSystemResume(): void {
    for (const driver of liveDrivers.values()) {
      driver.triggerReconnect?.();
    }
  }

  return {
    get,
    updateStatus,
    clearChannelInteractions,
    stopDriver,
    startDriver,
    startAll,
    stopAll,
    onSystemResume,
  };
}
