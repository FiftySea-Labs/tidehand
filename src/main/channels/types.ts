import type { Item } from '../../shared/host';

export type ChannelPlatform = 'feishu' | 'telegram' | 'slack' | 'discord' | 'dingtalk' | 'wecom' | 'weixin';
export type ChannelStatus = 'idle' | 'connecting' | 'connected' | 'offline' | 'conflict' | 'error';
export type ChannelGroupPolicy = 'mention_only' | 'disabled';
export type FeishuDomainKind = 'feishu' | 'lark';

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

export interface InboundChannelQuote {
  title?: string;
  text?: string;
  referencedMessageId?: string;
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

export interface ChannelDriver {
  readonly supportsInteractiveCards?: boolean;
  start(
    credentials: Record<string, string>,
    config: ChannelDriverConfig,
    callbacks: ChannelDriverCallbacks,
  ): Promise<{ botIdentity?: ChannelBotIdentity }>;
  stop(): Promise<void>;
  sendText(chatId: string, text: string, replyToMessageId?: string): Promise<{ messageId?: string }>;
  sendApprovalCard(chatId: string, spec: ApprovalCardSpec): Promise<{ messageId?: string }>;
  updateApprovalResult?(chatId: string, messageId: string, resolved: 'approved' | 'denied' | 'expired'): Promise<void>;
  sendTyping?(chatId: string, active: boolean): Promise<void>;
  triggerReconnect?(): void;
  onAuthorizedInbound?(chatId: string, contextToken?: string): void;
}
