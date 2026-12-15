import { HostError, type Store } from '../../shared/host';
import { id } from '../domains/common';
import type { ChannelBridge, ChannelOutboundTarget } from '../domains/channel-outbound-tools';
import {
  isChannelScheduleBroadcastEnabled,
  resolveChannelTargetCapabilities,
  type ChannelDriver,
  type ChannelRecord,
} from './types';

export function createChannelOutboundBridge(deps: {
  store: Store;
  table: string;
  deliveriesTable: string;
  liveDrivers: ReadonlyMap<string, ChannelDriver>;
  getChannel: (channelId: string) => ChannelRecord;
  redactForChannel: (channelId: string, text: string) => string;
}): ChannelBridge {
  const { store, table, deliveriesTable, liveDrivers, getChannel, redactForChannel } = deps;

  return {
    listTargets(): ChannelOutboundTarget[] {
      const out: ChannelOutboundTarget[] = [];
      for (const ch of store.list<ChannelRecord>(table)) {
        if (!ch.enabled) continue;
        const driver = liveDrivers.get(ch.id);
        if (ch.status !== 'connected' && !driver) continue;
        const capabilities = resolveChannelTargetCapabilities(ch.platform, driver);
        if (ch.ownerDmChatId) {
          out.push({
            channelId: ch.id,
            channelName: ch.name,
            platform: ch.platform,
            status: ch.status,
            chatId: ch.ownerDmChatId,
            chatType: 'owner_dm',
            label: `${ch.name} · Owner DM`,
            pushSchedules: isChannelScheduleBroadcastEnabled(ch),
            capabilities,
          });
        }
        if (ch.groupBotOverrides && typeof ch.groupBotOverrides === 'object') {
          for (const chatId of Object.keys(ch.groupBotOverrides)) {
            if (!chatId.trim()) continue;
            out.push({
              channelId: ch.id,
              channelName: ch.name,
              platform: ch.platform,
              status: ch.status,
              chatId,
              chatType: 'group',
              label: `${ch.name} · Group (${chatId.slice(0, 24)})`,
              pushSchedules: false,
              capabilities,
            });
          }
        }
      }
      return out;
    },

    async sendText(params) {
      const ch = getChannel(params.channelId);
      if (!ch.enabled) throw new HostError('CHANNEL_DISABLED');
      const driver = liveDrivers.get(ch.id);
      if (!driver || ch.status !== 'connected') throw new HostError('CHANNEL_NOT_CONNECTED');
      const safeText = redactForChannel(ch.id, params.text);
      const sent = await driver.sendText(
        params.chatId,
        safeText,
        undefined,
        params.threadId ? { threadId: params.threadId } : undefined,
      );
      const messageId =
        sent && typeof sent === 'object' && 'messageId' in sent && typeof sent.messageId === 'string'
          ? sent.messageId
          : undefined;
      store.put(deliveriesTable, {
        id: id(),
        channelId: ch.id,
        chatId: params.chatId,
        runId: params.runId,
        messageId,
        deliveredAt: Date.now(),
      });
      return {
        delivered: true,
        channelId: ch.id,
        chatId: params.chatId,
        ...(messageId ? { messageId } : {}),
      };
    },

    async sendFile(params) {
      const ch = getChannel(params.channelId);
      if (!ch.enabled) throw new HostError('CHANNEL_DISABLED');
      const driver = liveDrivers.get(ch.id);
      if (!driver || ch.status !== 'connected') throw new HostError('CHANNEL_NOT_CONNECTED');
      if (typeof driver.sendMedia !== 'function') {
        throw new HostError('CHANNEL_MEDIA_UNSUPPORTED', { platform: ch.platform, channelId: ch.id });
      }
      const threadOptions = params.threadId ? { threadId: params.threadId } : undefined;
      const sent = await driver.sendMedia(
        params.chatId,
        {
          bytes: params.bytes,
          fileName: params.fileName,
          mimeType: params.mimeType,
          kind: params.kind,
        },
        threadOptions,
      );
      if (params.caption?.trim()) {
        const safeCaption = redactForChannel(ch.id, params.caption.trim());
        await driver.sendText(params.chatId, safeCaption, undefined, threadOptions).catch(() => {
          // Caption delivery is best-effort once media has been uploaded.
        });
      }
      const messageId =
        sent && typeof sent === 'object' && 'messageId' in sent && typeof sent.messageId === 'string'
          ? sent.messageId
          : undefined;
      store.put(deliveriesTable, {
        id: id(),
        channelId: ch.id,
        chatId: params.chatId,
        runId: params.runId,
        messageId,
        deliveredAt: Date.now(),
      });
      return {
        delivered: true,
        channelId: ch.id,
        chatId: params.chatId,
        ...(messageId ? { messageId } : {}),
      };
    },
  };
}
