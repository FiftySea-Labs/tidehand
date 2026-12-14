import type { Item } from '../../shared/host';

export type ChannelPlatform = 'feishu' | 'telegram' | 'slack' | 'discord' | 'dingtalk' | 'wecom' | 'weixin';
export type ChannelStatus = 'idle' | 'connecting' | 'connected' | 'offline' | 'conflict' | 'error';
export type ChannelGroupPolicy = 'mention_only' | 'disabled';
export type FeishuDomainKind = 'feishu' | 'lark';
export type ChannelSchedulePushScope = 'explicit_only' | 'broadcast_default_bot';

export interface ChannelBotIdentity {
  id: string;
  name?: string;
  username?: string;
}

export interface ChannelRecord extends Item {
  version: number;
  platform: ChannelPlatform;
  name: string;
  enabled: boolean;
  status: ChannelStatus;
  errorCode?: string;
  lastDeliveryError?: string;
  defaultBotId?: string;
  groupBotOverrides?: Record<string, string>;
  ownerUserId?: string;
  ownerDmChatId?: string;
  allowedUsers: string[];
  groupPolicy: ChannelGroupPolicy;
  pushSchedules: boolean;
  /**
   * Explicit opt-in scope for channel-wide schedule broadcasts.
   * Legacy records without this field are treated as `'explicit_only'` so prior
   * default-on channel toggles never silently broadcast unrelated schedules.
   */
  pushSchedulesScope?: ChannelSchedulePushScope;
  pushScheduleApprovals?: boolean;
  pushFollowUps: boolean;
  feishuDomain?: FeishuDomainKind;
  weixinBaseUrl?: string;
  weixinQuoteCacheEnabled?: boolean;
  bindingEpoch?: string;
  botIdentity?: ChannelBotIdentity;
  secretRef?: string;
  secretNames: string[];
  updatedAt: number;
}

export function isChannelScheduleBroadcastEnabled(
  channel: Pick<ChannelRecord, 'pushSchedules' | 'pushSchedulesScope'> | undefined,
): boolean {
  return channel?.pushSchedules === true && channel.pushSchedulesScope === 'broadcast_default_bot';
}

export function toPublicChannelRecord(row: ChannelRecord): Omit<ChannelRecord, 'secretRef'> {
  const { secretRef: _secretRef, ...rest } = row;
  const broadcast = isChannelScheduleBroadcastEnabled(row);
  return {
    ...rest,
    pushSchedules: broadcast,
    pushSchedulesScope: broadcast ? 'broadcast_default_bot' : 'explicit_only',
  };
}

export function resolveChannelSchedulePushConfig(
  previous: Pick<ChannelRecord, 'pushSchedules' | 'pushSchedulesScope'> | undefined,
  explicitPushSchedules: boolean | undefined,
): { pushSchedules: boolean; pushSchedulesScope: ChannelSchedulePushScope } {
  if (explicitPushSchedules === undefined) {
    const broadcast = isChannelScheduleBroadcastEnabled(previous);
    return {
      pushSchedules: broadcast,
      pushSchedulesScope: broadcast ? 'broadcast_default_bot' : 'explicit_only',
    };
  }
  return {
    pushSchedules: explicitPushSchedules,
    pushSchedulesScope: explicitPushSchedules ? 'broadcast_default_bot' : 'explicit_only',
  };
}

export interface InboundChannelQuote {
  title?: string;
  text?: string;
  referencedMessageId?: string;
}

export interface InboundChannelMediaRef {
  kind: 'image' | 'file';
  downloadUrl?: string;
  encryptedQuery?: string;
  aesKeyBase64?: string;
  aesKeyHex?: string;
  messageId?: string;
  fileKey?: string;
  resourceType?: 'image' | 'file';
  fileName?: string;
  mimeType?: string;
  byteLength?: number;
  encryptedByteLength?: number;
  md5Hex?: string;
}

export type DownloadedInboundMediaResult =
  | {
      ok: true;
      bytes: Buffer;
      fileName: string;
      mimeType: string;
      isImage: boolean;
      cachePath?: string;
    }
  | {
      ok: false;
      errorCode: string;
      fileName?: string;
    };

export interface OutboundChannelMedia {
  bytes: Buffer;
  fileName: string;
  mimeType?: string;
  kind?: 'image' | 'file';
}

export interface InboundChannelMessage {
  channelId: string;
  platform: ChannelPlatform;
  messageId: string;
  chatId: string;
  chatType: 'dm' | 'group';
  threadId?: string;
  senderId: string;
  senderName?: string;
  text: string;
  mentionedBot: boolean;
  replyToBot?: boolean;
  quote?: InboundChannelQuote;
  weixinContextToken?: string;
  mediaRefs?: InboundChannelMediaRef[];
  unsupportedMediaKinds?: Array<'image' | 'file' | 'video' | 'voice'>;
}

export interface InboundChannelAction {
  channelId: string;
  platform: ChannelPlatform;
  attentionId: string;
  decision: 'allow' | 'deny';
  rememberForSession?: boolean;
  operatorUserId: string;
  chatId: string;
  messageId?: string;
}

export interface ApprovalCardSpec {
  attentionId: string;
  title: string;
  summary: string;
  executorName: string;
  sourceLabel?: string;
  sessionApprovalEligible?: boolean;
  sessionScopeLabel?: string;
  expiresAt?: number;
}

export interface ChannelDriverConfig {
  feishuDomain?: FeishuDomainKind;
  weixinBaseUrl?: string;
  weixinQuoteCacheEnabled?: boolean;
  bindingEpoch?: string;
  botIdentityId?: string;
}

export interface ChannelDriverCallbacks {
  onStatus(status: ChannelStatus, errorCode?: string): void;
  onMessage(message: InboundChannelMessage): void | Promise<void>;
  onAction(action: InboundChannelAction): void | Promise<void>;
}

export interface ChannelTargetCapabilities {
  supportsMedia: boolean;
  supportsThread: boolean;
  maxTextChars: number;
  maxMediaBytes?: number;
}

const PLATFORM_DEFAULT_CAPABILITIES: Readonly<Record<ChannelPlatform, ChannelTargetCapabilities>> = {
  feishu: { supportsMedia: true, supportsThread: true, maxTextChars: 30_000, maxMediaBytes: 20 * 1024 * 1024 },
  weixin: { supportsMedia: true, supportsThread: false, maxTextChars: 4_000, maxMediaBytes: 20 * 1024 * 1024 },
  telegram: { supportsMedia: true, supportsThread: true, maxTextChars: 4_096, maxMediaBytes: 50 * 1024 * 1024 },
  slack: { supportsMedia: false, supportsThread: true, maxTextChars: 4_000 },
  discord: { supportsMedia: false, supportsThread: true, maxTextChars: 2_000 },
  dingtalk: { supportsMedia: false, supportsThread: false, maxTextChars: 4_000 },
  wecom: { supportsMedia: false, supportsThread: false, maxTextChars: 4_000 },
};

/**
 * Resolves outbound delivery capabilities for a channel platform, reflecting live
 * driver `sendMedia` and `maxOutboundMediaBytes` when a driver instance is available.
 */
export function resolveChannelTargetCapabilities(
  platform: string,
  driver?: Pick<ChannelDriver, 'sendMedia' | 'maxOutboundMediaBytes'>,
): ChannelTargetCapabilities {
  const base = Object.hasOwn(PLATFORM_DEFAULT_CAPABILITIES, platform)
    ? PLATFORM_DEFAULT_CAPABILITIES[platform as ChannelPlatform]
    : { supportsMedia: false, supportsThread: false, maxTextChars: 4_000 };
  const supportsMedia = driver ? typeof driver.sendMedia === 'function' : base.supportsMedia;
  const maxMediaBytes =
    typeof driver?.maxOutboundMediaBytes === 'number' && driver.maxOutboundMediaBytes > 0
      ? driver.maxOutboundMediaBytes
      : supportsMedia
        ? (base.maxMediaBytes ?? 20 * 1024 * 1024)
        : undefined;
  return {
    supportsMedia,
    supportsThread: base.supportsThread,
    maxTextChars: base.maxTextChars,
    ...(maxMediaBytes !== undefined ? { maxMediaBytes } : {}),
  };
}

export interface ChannelDriver {
  readonly supportsInteractiveCards?: boolean;
  readonly maxOutboundMediaBytes?: number;
  start(
    credentials: Record<string, string>,
    config: ChannelDriverConfig,
    callbacks: ChannelDriverCallbacks,
  ): Promise<{ botIdentity?: ChannelBotIdentity }>;
  stop(): Promise<void>;
  sendText(
    chatId: string,
    text: string,
    replyToMessageId?: string,
    options?: { threadId?: string },
  ): Promise<{ messageId?: string }>;
  sendMedia?(
    chatId: string,
    media: OutboundChannelMedia,
    options?: { replyToMessageId?: string; threadId?: string },
  ): Promise<{ messageId?: string }>;
  downloadInboundMedia?(refs: InboundChannelMediaRef[]): Promise<DownloadedInboundMediaResult[]>;
  sendApprovalCard(
    chatId: string,
    spec: ApprovalCardSpec,
    options?: { threadId?: string },
  ): Promise<{ messageId?: string }>;
  updateApprovalResult?(chatId: string, messageId: string, resolved: 'approved' | 'denied' | 'expired'): Promise<void>;
  sendTyping?(chatId: string, active: boolean): Promise<void>;
  triggerReconnect?(): void;
  onAuthorizedInbound?(chatId: string, contextToken?: string): void;
}
