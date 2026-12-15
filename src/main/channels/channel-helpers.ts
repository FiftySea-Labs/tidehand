import type { MessageTriggerMeta } from '@tidehand/remote-protocol';
import { HostError, type AttachmentMeta, type Data, type Item, type Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import type { ChannelOutboundTarget } from '../domains/channel-outbound-tools';
import { object, optionalText, text } from '../domains/common';
import { DINGTALK_MEDIA_MAX_BYTES, DingTalkChannelDriver } from './dingtalk';
import { DISCORD_MEDIA_MAX_OUTBOUND_BYTES, DiscordChannelDriver } from './discord';
import { FEISHU_MEDIA_MAX_BYTES, FeishuChannelDriver } from './feishu';
import { SLACK_MEDIA_MAX_BYTES, SlackChannelDriver } from './slack';
import { TELEGRAM_MEDIA_MAX_OUTBOUND_BYTES, TelegramChannelDriver } from './telegram';
import { WECOM_MEDIA_MAX_BYTES, WeComChannelDriver } from './wecom';
import {
  type ChannelDriver,
  type ChannelPlatform,
  type ChannelRecord,
  type InboundChannelMessage,
  isChannelScheduleBroadcastEnabled,
} from './types';
import {
  type IlinkFetchLike,
  WEIXIN_MEDIA_MAX_BYTES,
  WeixinChannelDriver,
  type WeixinMediaCache,
  type WeixinRuntimeStore,
} from './weixin';

export type ChannelDriverFactory = (channel: ChannelRecord) => ChannelDriver;

export interface ChannelAttachmentRef {
  id: string;
  name: string;
  mimeType: string;
  kind: string;
  bytes: number;
}

export interface ChannelRuntimeHooks {
  submitBotMessage(params: {
    botId: string;
    sessionKey: string;
    sessionTitle: string;
    requestId: string;
    text: string;
    attachmentIds?: string[];
    origin: Data;
  }): { runId: string; sessionId: string; messageId: string; deduped?: boolean };
  respondAttention(input: Data): unknown;
  getAttention(
    attentionId: string,
  ):
    | (Item & { version: number; runId: string; kind: string; status: string; details: Data; expiresAt?: number })
    | undefined;
  stageAttachmentBuffer?(params: {
    botId: string;
    name: string;
    bytes: Buffer;
    mimeType?: string;
  }): ChannelAttachmentRef;
  removeStagedAttachments?(params: { botId: string; attachmentIds: readonly string[] }): void;
  listRunAttachments?(runId: string): ChannelAttachmentRef[];
  readAttachmentBytes?(attachmentId: string, botId: string): { name: string; mimeType: string; bytes: Buffer };
  mirrorScheduledPushToChannelSession?(params: {
    botId: string;
    channelId: string;
    chatId: string;
    sessionKey: string;
    sessionTitle: string;
    text: string;
    runId: string;
    trigger: MessageTriggerMeta;
  }): string | undefined;
  onScheduleDeliverySettled?(params: {
    runId: string;
    scheduleId?: string;
    channelId: string;
    status: 'sent' | 'failed';
    errorCode?: string;
  }): void;
}

export function createChannelScheduleDeliveryHooks(deps: {
  store: Store;
  mirrorChannelScheduledPush?: ChannelRuntimeHooks['mirrorScheduledPushToChannelSession'];
  onChange: (detail: { scopes: string[] }) => void;
  getRemoteEventBus: () =>
    | {
        emitBotSessionsChanged: (botId: string) => void;
        emitFlowsOverview: (type: 'schedule.changed', payload: Record<string, unknown>) => void;
      }
    | undefined;
}): Pick<
  ChannelRuntimeHooks,
  'listRunAttachments' | 'mirrorScheduledPushToChannelSession' | 'onScheduleDeliverySettled'
> {
  return {
    listRunAttachments: (runId) => {
      const seen = new Set<string>();
      const out: ChannelAttachmentRef[] = [];
      const addMeta = (att: AttachmentMeta | undefined) => {
        if (!att || seen.has(att.id)) return;
        seen.add(att.id);
        out.push({
          id: att.id,
          name: att.name,
          mimeType: att.mimeType,
          kind: att.kind === 'image' ? 'image' : 'file',
          bytes: att.bytes,
        });
      };
      const msg = deps.store.get<{ id: string; attachments?: AttachmentMeta[] }>(STORE_TABLES.messages, `run:${runId}`);
      for (const att of msg?.attachments ?? []) addMeta(att);
      for (const att of deps.store.list<AttachmentMeta>(STORE_TABLES.attachments)) {
        if (att.runId === runId && att.origin !== 'upload') addMeta(att);
      }
      return out;
    },
    mirrorScheduledPushToChannelSession: deps.mirrorChannelScheduledPush
      ? (params) => {
          const mirroredId = deps.mirrorChannelScheduledPush!(params);
          if (mirroredId) {
            deps.onChange({ scopes: ['messages', 'bot_sessions'] });
            deps.getRemoteEventBus()?.emitBotSessionsChanged(params.botId);
          }
          return mirroredId;
        }
      : undefined,
    onScheduleDeliverySettled: (params) => {
      deps.onChange({ scopes: ['schedule_occurrences', 'schedules'] });
      deps.getRemoteEventBus()?.emitFlowsOverview('schedule.changed', {
        ...(params.scheduleId ? { scheduleId: params.scheduleId } : {}),
        runId: params.runId,
      });
    },
  };
}

export interface ApprovalCardBinding extends Item {
  attentionId: string;
  channelId: string;
  chatId: string;
  threadId?: string;
  messageId?: string;
  runId: string;
  groupOrigin: boolean;
  ownerOnly?: boolean;
}

export interface ChannelDriverFactoryOptions {
  mediaCacheRoot?: string;
  progressDebounceMs?: number;
  progressThrottleMs?: Partial<Record<ChannelPlatform, number>>;
  weixinFetchImpl?: IlinkFetchLike;
  weixinQrPollTimeoutMs?: number;
  weixinPollTimeoutMs?: number;
  weixinMediaTimeoutMs?: number;
  weixinChunkPaceMs?: number;
  weixinIdlePollDelayMs?: number;
  weixinRenderQrDataUrl?: (url: string) => Promise<string>;
}

/**
 * Validates and normalizes platform-specific channel credentials while preserving
 * backward compatibility with legacy DingTalk/WeCom webhook configurations.
 */
export function parseChannelCredentials(
  platform: ChannelPlatform,
  raw: unknown,
  existing?: Record<string, string>,
): Record<string, string> {
  const creds = object(raw, 'credentials');
  const cleaned: Record<string, string> = {};
  if (platform === 'feishu') {
    cleaned.appId = text(creds.appId, 'appId', 200).trim();
    cleaned.appSecret = text(creds.appSecret, 'appSecret', 400).trim();
  } else if (platform === 'dingtalk') {
    const clientId = optionalText(creds.clientId, 'clientId', 200)?.trim();
    const clientSecret = optionalText(creds.clientSecret, 'clientSecret', 400)?.trim();
    const webhookUrl = optionalText(creds.webhookUrl, 'webhookUrl', 1000)?.trim();
    if (clientId || clientSecret) {
      cleaned.clientId = text(creds.clientId, 'clientId', 200).trim();
      cleaned.clientSecret = text(creds.clientSecret, 'clientSecret', 400).trim();
    } else if (webhookUrl) {
      cleaned.webhookUrl = webhookUrl;
      const secretVal = optionalText(creds.secret, 'secret', 400);
      if (secretVal) cleaned.secret = secretVal.trim();
    } else {
      throw new HostError('CHANNEL_CREDENTIAL_REQUIRED');
    }
  } else if (platform === 'wecom') {
    const botId = optionalText(creds.botId, 'botId', 200)?.trim();
    const secret = optionalText(creds.secret, 'secret', 400)?.trim();
    const webhookUrl = optionalText(creds.webhookUrl, 'webhookUrl', 1000)?.trim();
    if (botId || secret) {
      cleaned.botId = text(creds.botId, 'botId', 200).trim();
      cleaned.secret = text(creds.secret, 'secret', 400).trim();
    } else if (webhookUrl) {
      cleaned.webhookUrl = webhookUrl;
    } else {
      throw new HostError('CHANNEL_CREDENTIAL_REQUIRED');
    }
  } else if (platform === 'weixin') {
    cleaned.botToken = text(creds.botToken, 'botToken', 600).trim();
    const ilinkBotId = optionalText(creds.ilinkBotId, 'ilinkBotId', 200);
    if (ilinkBotId) cleaned.ilinkBotId = ilinkBotId.trim();
  } else if (platform === 'slack') {
    const incomingBotToken = optionalText(creds.botToken, 'botToken', 400)?.trim();
    const effectiveBotToken = incomingBotToken || existing?.botToken?.trim();
    if (!effectiveBotToken) {
      throw new HostError('INVALID_FIELD', { field: 'botToken' });
    }
    cleaned.botToken = effectiveBotToken;
    const incomingAppToken = creds.appToken === '' ? '' : optionalText(creds.appToken, 'appToken', 400)?.trim();
    const effectiveAppToken = incomingAppToken !== undefined ? incomingAppToken : existing?.appToken?.trim();
    if (effectiveAppToken) cleaned.appToken = effectiveAppToken;
    const incomingSigningSecret =
      creds.signingSecret === '' ? '' : optionalText(creds.signingSecret, 'signingSecret', 400)?.trim();
    const effectiveSigningSecret =
      incomingSigningSecret !== undefined ? incomingSigningSecret : existing?.signingSecret?.trim();
    if (effectiveSigningSecret) cleaned.signingSecret = effectiveSigningSecret;
  } else {
    cleaned.botToken = text(creds.botToken, 'botToken', 400).trim();
    const signingSecret = optionalText(creds.signingSecret, 'signingSecret', 400);
    if (signingSecret) cleaned.signingSecret = signingSecret.trim();
  }
  return cleaned;
}

export async function loadExistingChannelCredentials(
  secrets: { get(ref: string): Promise<string | undefined> } | undefined,
  secretRef: string | undefined,
): Promise<Record<string, string> | undefined> {
  if (!secretRef || !secrets) return undefined;
  const rawPrev = await secrets.get(secretRef).catch(() => undefined);
  if (!rawPrev) return undefined;
  try {
    return JSON.parse(rawPrev) as Record<string, string>;
  } catch {
    return undefined;
  }
}

export function filterAuthorizedTextStopRuns(params: {
  runningIds: readonly string[];
  senderId: string;
  ownerUserId?: string;
  runRequesters: ReadonlyMap<string, string>;
  getRunOriginSenderId: (runId: string) => string | undefined;
}): string[] {
  const isOwner = Boolean(params.ownerUserId) && params.senderId === params.ownerUserId;
  return params.runningIds.filter((runId) => {
    if (isOwner) return true;
    const requesterId = params.runRequesters.get(runId) ?? params.getRunOriginSenderId(runId);
    return Boolean(requesterId) && requesterId === params.senderId;
  });
}

export async function collectWeixinLocalTokens(
  store: Store,
  table: string,
  secrets: { get(ref: string): Promise<string | undefined> } | undefined,
): Promise<string[]> {
  if (!secrets) return [];
  const tokens: string[] = [];
  for (const ch of store.list<ChannelRecord>(table)) {
    if (ch.platform !== 'weixin' || !ch.secretRef) continue;
    const raw = await secrets.get(ch.secretRef).catch(() => undefined);
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw) as { botToken?: string };
      if (typeof parsed.botToken === 'string' && parsed.botToken.trim()) {
        tokens.push(parsed.botToken.trim());
      }
    } catch {
      // Ignore malformed legacy entries.
    }
  }
  return tokens.slice(-10);
}

export function deleteChannelThreadRoots(store: Store, channelId: string): void {
  for (const root of store.list<{ id: string; channelId?: string }>(STORE_TABLES.channel_thread_roots)) {
    if (root.channelId === channelId || root.id.startsWith(`${channelId}:`)) {
      store.remove(STORE_TABLES.channel_thread_roots, root.id);
    }
  }
}

export function buildInboundChannelOrigin(channel: ChannelRecord, message: InboundChannelMessage): Data {
  return {
    kind: 'channel',
    channelId: channel.id,
    platform: channel.platform,
    chatType: message.chatType,
    chatId: message.chatId,
    senderId: message.senderId,
    isOwner: message.senderId === channel.ownerUserId,
    replyToMessageId: message.messageId,
    ...(message.threadId ? { threadId: message.threadId } : {}),
    ...(channel.bindingEpoch ? { bindingEpoch: channel.bindingEpoch } : {}),
    externalChat: true,
  };
}

export const SUPPORTED_CHANNEL_PLATFORMS = new Set<ChannelPlatform>([
  'feishu',
  'telegram',
  'slack',
  'discord',
  'dingtalk',
  'wecom',
  'weixin',
]);

const MAX_QUOTE_PROMPT_CHARS = 500;

export function parseChannelStringList(value: unknown, field: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 100) throw new HostError('INVALID_FIELD', { field });
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') throw new HostError('INVALID_FIELD', { field });
    const trimmed = item.trim();
    if (trimmed && trimmed.length <= 160 && !out.includes(trimmed)) out.push(trimmed);
  }
  return out;
}

export function parseChannelGroupOverrides(value: unknown): Record<string, string> {
  if (value === undefined) return {};
  const raw = object(value, 'groupBotOverrides');
  const out: Record<string, string> = {};
  for (const [chatId, botId] of Object.entries(raw)) {
    if (typeof botId !== 'string' || !chatId.trim() || !botId.trim()) continue;
    out[chatId.trim()] = botId.trim();
  }
  return out;
}

export function formatQuotedChannelPrompt(message: InboundChannelMessage): string {
  if (!message.quote) return message.text;
  const quotedBody = message.quote.text?.trim();
  const clipped = quotedBody ? Array.from(quotedBody).slice(0, MAX_QUOTE_PROMPT_CHARS).join('') : '';
  const header = message.quote.title ? `[Quoted message · ${message.quote.title}]` : '[Quoted message]';
  const body = clipped || '(Earlier message content unavailable)';
  return `${header}\n${body}\n[/Quoted message]\n\n${message.text}`;
}

export function cleanupStagedInboundAttachments(
  store: Store,
  hooks: Pick<ChannelRuntimeHooks, 'removeStagedAttachments'>,
  botId: string,
  attachmentIds: readonly string[],
): void {
  if (attachmentIds.length === 0) return;
  if (hooks.removeStagedAttachments) {
    try {
      hooks.removeStagedAttachments({ botId, attachmentIds });
    } catch {
      // Best-effort cleanup; never mask the submission failure reply.
    }
    return;
  }
  for (const attachmentId of attachmentIds) {
    const meta = store.get<{ id: string; sessionId?: string; runId?: string }>(STORE_TABLES.attachments, attachmentId);
    if (meta && !meta.sessionId && !meta.runId) {
      try {
        store.remove(STORE_TABLES.attachments, attachmentId);
      } catch {
        // Best-effort fallback cleanup.
      }
    }
  }
}

export function buildDefaultChannelDriver(
  channel: ChannelRecord,
  weixinRuntimeStore: WeixinRuntimeStore,
  weixinMediaCache: WeixinMediaCache,
  options: ChannelDriverFactoryOptions | undefined,
  onWeixinDeliveryError: (channelId: string, errorCode?: string) => void,
  store?: Store,
): ChannelDriver {
  switch (channel.platform) {
    case 'feishu':
      return new FeishuChannelDriver(channel.id, { store });
    case 'telegram':
      return new TelegramChannelDriver(channel.id);
    case 'slack':
      return new SlackChannelDriver(channel.id);
    case 'discord':
      return new DiscordChannelDriver(channel.id);
    case 'dingtalk':
      return new DingTalkChannelDriver(channel.id);
    case 'wecom':
      return new WeComChannelDriver(channel.id);
    case 'weixin':
      return new WeixinChannelDriver(channel.id, {
        runtimeStore: weixinRuntimeStore,
        mediaCache: weixinMediaCache,
        fetchImpl: options?.weixinFetchImpl,
        pollTimeoutMs: options?.weixinPollTimeoutMs,
        mediaTransferTimeoutMs: options?.weixinMediaTimeoutMs,
        chunkPaceMs: options?.weixinChunkPaceMs,
        idlePollDelayMs: options?.weixinIdlePollDelayMs,
        onDeliveryError: (errorCode) => onWeixinDeliveryError(channel.id, errorCode),
      });
  }
}

export function listConnectedChannelOutboundTargets(
  channels: readonly ChannelRecord[],
  liveDriverIds: ReadonlySet<string>,
): ChannelOutboundTarget[] {
  const out: ChannelOutboundTarget[] = [];
  for (const ch of channels) {
    if (!ch.enabled) continue;
    if (ch.status !== 'connected' && !liveDriverIds.has(ch.id)) continue;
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
        });
      }
    }
  }
  return out;
}

export function resolveOutboundMediaLimitBytes(platform: ChannelPlatform, driver: ChannelDriver): number | undefined {
  if (typeof driver.maxOutboundMediaBytes === 'number' && driver.maxOutboundMediaBytes > 0) {
    return driver.maxOutboundMediaBytes;
  }
  if (platform === 'weixin') return WEIXIN_MEDIA_MAX_BYTES;
  if (platform === 'feishu') return FEISHU_MEDIA_MAX_BYTES;
  if (platform === 'telegram') return TELEGRAM_MEDIA_MAX_OUTBOUND_BYTES;
  if (platform === 'slack') return SLACK_MEDIA_MAX_BYTES;
  if (platform === 'discord') return DISCORD_MEDIA_MAX_OUTBOUND_BYTES;
  if (platform === 'dingtalk') return DINGTALK_MEDIA_MAX_BYTES;
  if (platform === 'wecom') return WECOM_MEDIA_MAX_BYTES;
  return undefined;
}

export function formatPlatformMediaLimitLabel(platform: ChannelPlatform, limitBytes: number | undefined): string {
  const mb = limitBytes ? Math.max(1, Math.round(limitBytes / (1024 * 1024))) : undefined;
  if (platform === 'weixin') {
    return mb ? `WeChat's ${mb} MB file limit` : "WeChat's file size limit";
  }
  if (platform === 'feishu') {
    return mb ? `Feishu's ${mb} MB file limit` : "Feishu's file size limit";
  }
  if (platform === 'telegram') {
    return mb ? `Telegram's ${mb} MB file limit` : "Telegram's file size limit";
  }
  if (platform === 'slack') {
    return mb ? `Slack's ${mb} MB file limit` : "Slack's file size limit";
  }
  if (platform === 'discord') {
    return mb ? `Discord's ${mb} MB file limit` : "Discord's file size limit";
  }
  if (platform === 'dingtalk') {
    return mb ? `DingTalk's ${mb} MB file limit` : "DingTalk's file size limit";
  }
  if (platform === 'wecom') {
    return mb ? `WeCom's ${mb} MB file limit` : "WeCom's file size limit";
  }
  return mb ? `the ${mb} MB file limit` : 'the file size limit';
}

export function formatInboundMediaFailureNotice(failedMediaCodes: readonly string[], partial: boolean): string {
  const isTooLarge =
    failedMediaCodes.includes('WEIXIN_MEDIA_TOO_LARGE') ||
    failedMediaCodes.includes('FEISHU_MEDIA_TOO_LARGE') ||
    failedMediaCodes.includes('TELEGRAM_MEDIA_TOO_LARGE') ||
    failedMediaCodes.includes('SLACK_MEDIA_TOO_LARGE') ||
    failedMediaCodes.includes('DISCORD_MEDIA_TOO_LARGE') ||
    failedMediaCodes.includes('DINGTALK_MEDIA_TOO_LARGE') ||
    failedMediaCodes.includes('WECOM_MEDIA_TOO_LARGE');
  const is20Mb =
    failedMediaCodes.includes('TELEGRAM_MEDIA_TOO_LARGE') ||
    failedMediaCodes.includes('SLACK_MEDIA_TOO_LARGE') ||
    failedMediaCodes.includes('DISCORD_MEDIA_TOO_LARGE') ||
    failedMediaCodes.includes('DINGTALK_MEDIA_TOO_LARGE') ||
    failedMediaCodes.includes('WECOM_MEDIA_TOO_LARGE');
  if (partial) {
    if (!isTooLarge) return 'Note: one or more attached files failed verification and were skipped.';
    if (failedMediaCodes.includes('WEIXIN_MEDIA_TOO_LARGE')) {
      return 'Note: one or more attached files exceeded the 5 MB limit and were skipped.';
    }
    if (is20Mb) {
      return 'Note: one or more attached files exceeded the 20 MB limit and were skipped.';
    }
    return 'Note: one or more attached files exceeded the size limit and were skipped.';
  }
  if (isTooLarge) {
    if (failedMediaCodes.includes('WEIXIN_MEDIA_TOO_LARGE')) {
      return 'That image or file exceeds the 5 MB limit and could not be received.';
    }
    if (is20Mb) {
      return 'That image or file exceeds the 20 MB limit and could not be received.';
    }
    return 'That image or file exceeds the size limit and could not be received.';
  }
  if (failedMediaCodes.length > 0) {
    return 'Could not receive that image or file safely (verification failed). Please try sending it again.';
  }
  return 'This message type is not supported yet. Please send text, voice, image, or file messages.';
}
