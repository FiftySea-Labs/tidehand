import { HostError, type Data, type Handlers, type Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { removeSecretGroup } from '../diagnostics/redact';
import { bool, id, optionalText, text, version } from '../domains/common';
import type { DomainSecrets } from '../domains/mcp';
import {
  collectWeixinLocalTokens,
  deleteChannelThreadRoots,
  loadExistingChannelCredentials,
  parseChannelCredentials,
  parseChannelGroupOverrides,
  parseChannelStringList,
  SUPPORTED_CHANNEL_PLATFORMS,
  type ChannelDriverFactoryOptions,
} from './channel-helpers';
import { FeishuQrRegistrationManager } from './feishu-registration';
import type { NumericInteractionRouter } from './numeric-interactions';
import type { ChannelProgressStream } from './progress-stream';
import {
  resolveChannelSchedulePushConfig,
  toPublicChannelRecord,
  type ChannelDriver,
  type ChannelGroupPolicy,
  type ChannelPlatform,
  type ChannelRecord,
  type FeishuDomainKind,
} from './types';
import {
  asWeixinIlinkError,
  validateTencentIlinkBaseUrl,
  WeixinQrRegistrationManager,
  type WeixinMediaCache,
  type WeixinRuntimeStore,
} from './weixin';

export interface ChannelRecordsDeps {
  store: Store;
  secrets: DomainSecrets | undefined;
  liveDrivers: Map<string, ChannelDriver>;
  secretCache: Map<string, string[]>;
  numericInteractions: NumericInteractionRouter;
  progressStream: ChannelProgressStream;
  weixinRuntimeStore: WeixinRuntimeStore;
  weixinMediaCache: WeixinMediaCache;
  options?: ChannelDriverFactoryOptions;
  getChannel: (channelId: string) => ChannelRecord;
  startDriver: (channelId: string) => Promise<ChannelRecord>;
  stopDriver: (channelId: string) => Promise<void>;
  clearChannelInteractions: (channelId: string) => void;
  redactForChannel: (channelId: string, content: string) => string;
}

/**
 * Builds the IM channel CRUD, owner-reset, test-send, and Feishu/WeChat QR registration
 * RPC handlers along with QR manager shutdown cleanup.
 */
export function createChannelRecordsHandlers(deps: ChannelRecordsDeps) {
  const {
    store,
    secrets,
    liveDrivers,
    secretCache,
    numericInteractions,
    progressStream,
    weixinRuntimeStore,
    weixinMediaCache,
    options,
    getChannel,
    startDriver,
    stopDriver,
    clearChannelInteractions,
    redactForChannel,
  } = deps;
  const table = STORE_TABLES.channels;
  const publicView = toPublicChannelRecord;

  const requested = (input: Data) => {
    const row = getChannel(text(input.id ?? input.channelId, 'channelId', 200));
    version(row, input.expectedVersion);
    return row;
  };

  const handlers: Handlers = {
    'channels.list': () =>
      store
        .list<ChannelRecord>(table)
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .map(publicView),

    'channels.save': async (input) => {
      const existingId = optionalText(input.id ?? input.channelId, 'channelId', 200);
      const previous = existingId ? requested(input) : undefined;
      const platform = (input.platform ?? previous?.platform) as ChannelPlatform;
      if (!SUPPORTED_CHANNEL_PLATFORMS.has(platform)) throw new HostError('INVALID_FIELD', { field: 'platform' });
      const name = text(input.name, 'name', 120);
      const enabled = input.enabled === undefined ? (previous?.enabled ?? true) : bool(input.enabled, 'enabled');
      const defaultBotId =
        input.defaultBotId === ''
          ? undefined
          : (optionalText(input.defaultBotId, 'defaultBotId', 200) ?? previous?.defaultBotId);
      if (defaultBotId) {
        const bot = store.get(STORE_TABLES.bots, defaultBotId);
        if (!bot || bot.archived === true) throw new HostError('BOT_NOT_FOUND');
      }
      const groupPolicy: ChannelGroupPolicy =
        platform === 'weixin'
          ? 'disabled'
          : ((input.groupPolicy ?? previous?.groupPolicy ?? 'mention_only') as ChannelGroupPolicy);
      if (groupPolicy !== 'mention_only' && groupPolicy !== 'disabled') {
        throw new HostError('INVALID_FIELD', { field: 'groupPolicy' });
      }
      const feishuDomain =
        platform === 'feishu'
          ? ((input.feishuDomain ?? previous?.feishuDomain ?? 'feishu') as FeishuDomainKind)
          : undefined;
      if (feishuDomain && feishuDomain !== 'feishu' && feishuDomain !== 'lark') {
        throw new HostError('INVALID_FIELD', { field: 'feishuDomain' });
      }
      const rawWeixinBaseUrl =
        platform === 'weixin'
          ? (optionalText(input.weixinBaseUrl, 'weixinBaseUrl', 400) ?? previous?.weixinBaseUrl)
          : undefined;
      let weixinBaseUrl: string | undefined;
      if (platform === 'weixin' && rawWeixinBaseUrl) {
        try {
          weixinBaseUrl = validateTencentIlinkBaseUrl(rawWeixinBaseUrl).origin;
        } catch (error) {
          throw new HostError(asWeixinIlinkError(error).code);
        }
      }
      const weixinQuoteCacheEnabled =
        platform === 'weixin'
          ? input.weixinQuoteCacheEnabled === undefined
            ? (previous?.weixinQuoteCacheEnabled ?? true)
            : bool(input.weixinQuoteCacheEnabled, 'weixinQuoteCacheEnabled')
          : undefined;
      const bindingEpoch = optionalText(input.bindingEpoch, 'bindingEpoch', 120) ?? previous?.bindingEpoch;
      const ownerUserId =
        input.ownerUserId === ''
          ? undefined
          : (optionalText(input.ownerUserId, 'ownerUserId', 200) ?? previous?.ownerUserId);
      const ownerDmChatId =
        input.ownerDmChatId === ''
          ? undefined
          : (optionalText(input.ownerDmChatId, 'ownerDmChatId', 200) ?? previous?.ownerDmChatId);
      const allowedUsers =
        input.allowedUsers === undefined
          ? (previous?.allowedUsers ?? [])
          : parseChannelStringList(input.allowedUsers, 'allowedUsers');
      const groupBotOverrides =
        input.groupBotOverrides === undefined
          ? (previous?.groupBotOverrides ?? {})
          : parseChannelGroupOverrides(input.groupBotOverrides);
      const { pushSchedules, pushSchedulesScope } = resolveChannelSchedulePushConfig(
        previous,
        input.pushSchedules === undefined ? undefined : bool(input.pushSchedules, 'pushSchedules'),
      );
      const pushScheduleApprovals =
        input.pushScheduleApprovals === undefined
          ? (previous?.pushScheduleApprovals ?? false)
          : bool(input.pushScheduleApprovals, 'pushScheduleApprovals');
      const pushFollowUps =
        input.pushFollowUps === undefined
          ? (previous?.pushFollowUps ?? false)
          : bool(input.pushFollowUps, 'pushFollowUps');

      const replacingCredentials = Object.hasOwn(input, 'credentials') && input.credentials !== undefined;
      let secretRef = previous?.secretRef;
      let secretNames = previous?.secretNames ?? [];
      if (replacingCredentials) {
        const existingCredentials = await loadExistingChannelCredentials(secrets, previous?.secretRef);
        const cleaned = parseChannelCredentials(platform, input.credentials, existingCredentials);
        if (!secrets) throw new HostError('CHANNEL_SECRET_UNAVAILABLE');
        secretRef = `channel-secret:${id()}`;
        secretNames = Object.keys(cleaned);
        await secrets.set(secretRef, JSON.stringify(cleaned));
      } else if (!previous?.secretRef) {
        throw new HostError('CHANNEL_CREDENTIAL_REQUIRED');
      }

      const saved = store.transaction(() => {
        if (previous) version(getChannel(previous.id), previous.version);
        return store.put<ChannelRecord>(table, {
          id: previous?.id ?? id(),
          version: (previous?.version ?? 0) + 1,
          platform,
          name,
          enabled,
          status: enabled ? 'connecting' : 'offline',
          errorCode: undefined,
          defaultBotId,
          groupBotOverrides,
          ownerUserId,
          ownerDmChatId,
          allowedUsers,
          groupPolicy,
          pushSchedules,
          pushSchedulesScope,
          pushScheduleApprovals,
          pushFollowUps,
          feishuDomain,
          ...(weixinBaseUrl ? { weixinBaseUrl } : {}),
          ...(weixinQuoteCacheEnabled !== undefined ? { weixinQuoteCacheEnabled } : {}),
          ...(bindingEpoch ? { bindingEpoch } : {}),
          ...(previous?.lastDeliveryError && !replacingCredentials
            ? { lastDeliveryError: previous.lastDeliveryError }
            : {}),
          botIdentity: previous?.botIdentity,
          secretRef,
          secretNames,
          updatedAt: Date.now(),
        });
      });

      if (platform === 'weixin') {
        if (weixinQuoteCacheEnabled === false) {
          weixinRuntimeStore.clearSentCache(saved.id);
        }
        if (bindingEpoch && bindingEpoch !== previous?.bindingEpoch) {
          const ownerChanged = Boolean(previous?.ownerUserId && ownerUserId && previous.ownerUserId !== ownerUserId);
          weixinRuntimeStore.ensureEpoch(saved.id, bindingEpoch, ownerChanged);
          if (ownerChanged) {
            weixinMediaCache.purgeChannel(saved.id);
          }
        }
      }

      if (previous?.secretRef && previous.secretRef !== secretRef) {
        await secrets?.remove(previous.secretRef).catch(() => {
          // Best-effort removal of superseded channel secret.
        });
      }

      if (enabled) {
        try {
          return publicView(await startDriver(saved.id));
        } catch {
          return publicView(getChannel(saved.id));
        }
      }
      await stopDriver(saved.id);
      return publicView(getChannel(saved.id));
    },

    'channels.setEnabled': async (input) => {
      const channel = requested(input);
      const enabled = bool(input.enabled, 'enabled');
      store.put<ChannelRecord>(table, {
        ...channel,
        enabled,
        status: enabled ? 'connecting' : 'offline',
        errorCode: undefined,
        version: channel.version + 1,
        updatedAt: Date.now(),
      });
      if (!enabled) {
        await stopDriver(channel.id);
        return publicView(getChannel(channel.id));
      }
      try {
        return publicView(await startDriver(channel.id));
      } catch {
        return publicView(getChannel(channel.id));
      }
    },

    'channels.reconnect': async (input) => {
      const channel = requested(input);
      if (!channel.enabled) throw new HostError('CHANNEL_DISABLED');
      return publicView(await startDriver(channel.id));
    },

    'channels.clearOwner': (input) => {
      const channel = requested(input);
      clearChannelInteractions(channel.id);
      if (channel.platform === 'weixin') {
        weixinRuntimeStore.deleteChannelState(channel.id);
        weixinMediaCache.purgeChannel(channel.id);
      }
      return publicView(
        store.put<ChannelRecord>(table, {
          ...channel,
          ownerUserId: undefined,
          ownerDmChatId: undefined,
          version: channel.version + 1,
          updatedAt: Date.now(),
        }),
      );
    },

    'channels.delete': async (input) => {
      const channel = requested(input);
      await stopDriver(channel.id);
      numericInteractions.clearChannel(channel.id);
      progressStream.deleteChannelRecords(channel.id);
      if (channel.platform === 'weixin') {
        weixinRuntimeStore.deleteChannelState(channel.id);
        weixinMediaCache.purgeChannel(channel.id);
      }
      deleteChannelThreadRoots(store, channel.id);
      store.remove(table, channel.id);
      secretCache.delete(channel.id);
      removeSecretGroup(`channel:${channel.id}`);
      if (channel.secretRef) {
        await secrets?.remove(channel.secretRef).catch(() => {
          // Best-effort cleanup of deleted channel secret.
        });
      }
      return { id: channel.id };
    },

    'channels.testSend': async (input) => {
      const channel = requested(input);
      const driver = liveDrivers.get(channel.id);
      if (!driver || channel.status !== 'connected') throw new HostError('CHANNEL_NOT_CONNECTED');
      if (!channel.ownerDmChatId) throw new HostError('CHANNEL_OWNER_REQUIRED');
      const message = optionalText(input.text, 'text', 500) ?? `TideHand test message (${channel.name})`;
      return driver.sendText(channel.ownerDmChatId, redactForChannel(channel.id, message));
    },

    'channels.feishu.qrBegin': async (input) => {
      const name = optionalText(input.name, 'name', 120) ?? 'Feishu Bot';
      const channelId = optionalText(input.channelId, 'channelId', 200);
      const defaultBotId = optionalText(input.defaultBotId, 'defaultBotId', 200);
      const groupPolicy = input.groupPolicy === 'disabled' ? 'disabled' : 'mention_only';
      const domain = input.feishuDomain === 'lark' ? 'lark' : 'feishu';
      return feishuQr.begin({
        channelId,
        name,
        defaultBotId,
        groupPolicy,
        pushSchedules: input.pushSchedules === undefined ? false : bool(input.pushSchedules, 'pushSchedules'),
        pushScheduleApprovals:
          input.pushScheduleApprovals === undefined
            ? false
            : bool(input.pushScheduleApprovals, 'pushScheduleApprovals'),
        pushFollowUps: input.pushFollowUps === undefined ? false : bool(input.pushFollowUps, 'pushFollowUps'),
        domain,
      });
    },

    'channels.feishu.qrStatus': (input) => {
      const runId = typeof input.runId === 'number' && Number.isFinite(input.runId) ? input.runId : undefined;
      return feishuQr.getStatus(runId);
    },

    'channels.feishu.qrCancel': (input) => {
      const runId = typeof input.runId === 'number' && Number.isFinite(input.runId) ? input.runId : undefined;
      return feishuQr.cancel(runId);
    },

    'channels.weixin.qrBegin': async (input) => {
      const name = optionalText(input.name, 'name', 120) ?? 'WeChat';
      const channelId = optionalText(input.channelId, 'channelId', 200);
      const defaultBotId = optionalText(input.defaultBotId, 'defaultBotId', 200);
      return weixinQr.begin({
        channelId,
        name,
        defaultBotId,
        pushSchedules: input.pushSchedules === undefined ? false : bool(input.pushSchedules, 'pushSchedules'),
        pushScheduleApprovals:
          input.pushScheduleApprovals === undefined
            ? false
            : bool(input.pushScheduleApprovals, 'pushScheduleApprovals'),
        pushFollowUps: input.pushFollowUps === undefined ? false : bool(input.pushFollowUps, 'pushFollowUps'),
        weixinQuoteCacheEnabled:
          input.weixinQuoteCacheEnabled === undefined
            ? true
            : bool(input.weixinQuoteCacheEnabled, 'weixinQuoteCacheEnabled'),
      });
    },

    'channels.weixin.qrStatus': (input) => {
      const runId = typeof input.runId === 'number' && Number.isFinite(input.runId) ? input.runId : undefined;
      return weixinQr.getStatus(runId);
    },

    'channels.weixin.qrSubmitCode': (input) => {
      const runId = typeof input.runId === 'number' && Number.isFinite(input.runId) ? input.runId : undefined;
      const code = text(input.code, 'code', 32);
      return weixinQr.submitCode(runId, code);
    },

    'channels.weixin.qrUpdateOptions': (input) => {
      const runId = typeof input.runId === 'number' && Number.isFinite(input.runId) ? input.runId : undefined;
      const name = optionalText(input.name, 'name', 120);
      const defaultBotId = input.defaultBotId === '' ? '' : optionalText(input.defaultBotId, 'defaultBotId', 200);
      return weixinQr.updateOptions(runId, {
        ...(name !== undefined ? { name } : {}),
        ...(defaultBotId !== undefined ? { defaultBotId } : {}),
        ...(input.pushSchedules !== undefined ? { pushSchedules: bool(input.pushSchedules, 'pushSchedules') } : {}),
        ...(input.pushScheduleApprovals !== undefined
          ? { pushScheduleApprovals: bool(input.pushScheduleApprovals, 'pushScheduleApprovals') }
          : {}),
        ...(input.pushFollowUps !== undefined ? { pushFollowUps: bool(input.pushFollowUps, 'pushFollowUps') } : {}),
        ...(input.weixinQuoteCacheEnabled !== undefined
          ? { weixinQuoteCacheEnabled: bool(input.weixinQuoteCacheEnabled, 'weixinQuoteCacheEnabled') }
          : {}),
      });
    },

    'channels.weixin.qrCancel': (input) => {
      const runId = typeof input.runId === 'number' && Number.isFinite(input.runId) ? input.runId : undefined;
      return weixinQr.cancel(runId);
    },
  };

  const weixinQr = new WeixinQrRegistrationManager({
    fetchImpl: options?.weixinFetchImpl,
    qrPollTimeoutMs: options?.weixinQrPollTimeoutMs,
    renderQrDataUrl: options?.weixinRenderQrDataUrl,
    getLocalTokens: () => collectWeixinLocalTokens(store, table, secrets),
    commitCredentials: async (commit) => {
      const existing = commit.channelId ? store.get<ChannelRecord>(table, commit.channelId) : undefined;
      const saved = (await handlers['channels.save']({
        ...(existing ? { id: existing.id, expectedVersion: existing.version } : {}),
        platform: 'weixin',
        name: commit.name,
        enabled: true,
        defaultBotId: commit.defaultBotId ?? existing?.defaultBotId ?? '',
        groupPolicy: 'disabled',
        pushSchedules: commit.pushSchedules,
        pushScheduleApprovals: commit.pushScheduleApprovals,
        pushFollowUps: commit.pushFollowUps,
        weixinBaseUrl: commit.baseUrl,
        weixinQuoteCacheEnabled: commit.weixinQuoteCacheEnabled,
        bindingEpoch: commit.bindingEpoch,
        ownerUserId: commit.ilinkUserId,
        ownerDmChatId: commit.ilinkUserId,
        credentials: {
          botToken: commit.botToken,
          ilinkBotId: commit.ilinkBotId,
        },
      })) as { id: string };
      return { id: saved.id };
    },
    rollbackChannel: async (channelId) => {
      const row = store.get<ChannelRecord>(table, channelId);
      if (!row) return;
      await handlers['channels.delete']({ id: row.id, expectedVersion: row.version });
    },
  });

  const feishuQr = new FeishuQrRegistrationManager({
    commitCredentials: async (commit) => {
      const existing = commit.channelId ? store.get<ChannelRecord>(table, commit.channelId) : undefined;
      const saved = (await handlers['channels.save']({
        ...(existing ? { id: existing.id, expectedVersion: existing.version } : {}),
        platform: 'feishu',
        name: commit.name,
        enabled: true,
        defaultBotId: commit.defaultBotId ?? existing?.defaultBotId ?? '',
        groupPolicy: commit.groupPolicy,
        pushSchedules: commit.pushSchedules,
        pushScheduleApprovals: commit.pushScheduleApprovals,
        pushFollowUps: commit.pushFollowUps,
        feishuDomain: commit.domain,
        ...(commit.ownerOpenId ? { ownerUserId: commit.ownerOpenId } : {}),
        credentials: {
          appId: commit.clientId,
          appSecret: commit.clientSecret,
        },
      })) as { id: string };
      return { id: saved.id };
    },
    rollbackChannel: async (channelId) => {
      const row = store.get<ChannelRecord>(table, channelId);
      if (!row) return;
      await handlers['channels.delete']({ id: row.id, expectedVersion: row.version });
    },
  });

  return {
    handlers,
    closeQrManagers: () => {
      feishuQr.close();
      weixinQr.close();
    },
  };
}
