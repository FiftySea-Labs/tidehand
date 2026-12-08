import * as Lark from '@larksuiteoapi/node-sdk';
import { HostError, type Data } from '../../shared/host';
import { ConnectionRetry } from './retry';
import type {
  ApprovalCardSpec,
  ChannelBotIdentity,
  ChannelDriver,
  ChannelDriverCallbacks,
  FeishuDomainKind,
} from './types';

interface FeishuMention {
  key?: string;
  id?: { open_id?: string };
  name?: string;
}

interface FeishuReceiveEvent {
  sender?: { sender_id?: { open_id?: string }; sender_type?: string };
  message?: {
    message_id?: string;
    chat_id?: string;
    chat_type?: 'p2p' | 'group';
    thread_id?: string;
    root_id?: string;
    message_type?: string;
    content?: string;
    mentions?: FeishuMention[];
  };
}

interface FeishuCardEvent {
  operator?: { open_id?: string };
  context?: { open_message_id?: string; open_chat_id?: string };
  action?: { value?: Data };
}

function parseFeishuTextContent(
  messageType: string | undefined,
  content: string | undefined,
  mentions: FeishuMention[] = [],
): string {
  if (!content) return '';
  try {
    const parsed = JSON.parse(content) as Data;
    let text = '';
    if (messageType === 'text' && typeof parsed.text === 'string') {
      text = parsed.text;
    } else if (messageType === 'post' && Array.isArray(parsed.content)) {
      text = (parsed.content as unknown[])
        .flatMap((line) => (Array.isArray(line) ? line : []))
        .map((node) =>
          node && typeof node === 'object' && typeof (node as Data).text === 'string'
            ? String((node as Data).text)
            : '',
        )
        .join(' ');
    }
    for (const mention of mentions) {
      if (mention.key) text = text.split(mention.key).join('');
    }
    return text.trim();
  } catch {
    return '';
  }
}

function buildFeishuApprovalCardJson(spec: ApprovalCardSpec, resolved?: 'approved' | 'denied' | 'expired'): string {
  const statusTag =
    resolved === 'approved'
      ? 'Approved'
      : resolved === 'denied'
        ? 'Declined'
        : resolved === 'expired'
          ? 'Expired'
          : undefined;
  const elements: unknown[] = [
    {
      tag: 'markdown',
      content: [
        `**BOT**: ${spec.executorName}`,
        ...(spec.sourceLabel ? [`**Source**: ${spec.sourceLabel}`] : []),
        spec.summary,
        ...(statusTag ? [`\n**Status**: ${statusTag}`] : []),
      ].join('\n'),
    },
  ];
  if (!resolved) {
    elements.push({
      tag: 'action',
      actions: [
        {
          tag: 'button',
          text: { tag: 'plain_text', content: 'Allow once' },
          type: 'primary',
          value: { kind: 'tidehand_approval', attentionId: spec.attentionId, decision: 'allow' },
        },
        ...(spec.sessionApprovalEligible
          ? [
              {
                tag: 'button',
                text: { tag: 'plain_text', content: 'Allow for session' },
                type: 'default',
                value: {
                  kind: 'tidehand_approval',
                  attentionId: spec.attentionId,
                  decision: 'allow',
                  rememberForSession: true,
                },
              },
            ]
          : []),
        {
          tag: 'button',
          text: { tag: 'plain_text', content: 'Decline' },
          type: 'danger',
          value: { kind: 'tidehand_approval', attentionId: spec.attentionId, decision: 'deny' },
        },
      ],
    });
  }
  return JSON.stringify({
    config: { wide_screen_mode: true },
    header: {
      title: { tag: 'plain_text', content: statusTag ? `${spec.title} (${statusTag})` : `Approval: ${spec.title}` },
      template: resolved === 'approved' ? 'green' : resolved === 'denied' ? 'red' : 'orange',
    },
    elements,
  });
}

/**
 * Pure-local Feishu / Lark WebSocket long-connection driver backed by the
 * official `@larksuiteoapi/node-sdk` WSClient (no public webhook server needed).
 */
export class FeishuChannelDriver implements ChannelDriver {
  private readonly retry = new ConnectionRetry();
  private readonly cardSpecs = new Map<string, ApprovalCardSpec>();
  private readonly threadRoots = new Map<string, string>();
  private client?: Lark.Client;
  private wsClient?: Lark.WSClient;
  private bot?: ChannelBotIdentity;

  constructor(private readonly channelId: string) {}

  async start(
    credentials: Record<string, string>,
    config: { feishuDomain?: FeishuDomainKind },
    callbacks: ChannelDriverCallbacks,
  ): Promise<{ botIdentity?: ChannelBotIdentity }> {
    const appId = credentials.appId?.trim();
    const appSecret = credentials.appSecret?.trim();
    if (!appId || !appSecret) throw new HostError('CHANNEL_CREDENTIAL_REQUIRED');
    await this.stop();
    this.retry.arm();
    callbacks.onStatus('connecting');

    const domain = config.feishuDomain === 'lark' ? Lark.Domain.Lark : Lark.Domain.Feishu;
    const client = new Lark.Client({ appId, appSecret, domain });
    this.client = client;

    // Fetch bot open_id to strictly validate group @-mentions against real identity.
    try {
      const info = (await client.request({ method: 'GET', url: '/open-apis/bot/v3/info' })) as {
        code?: number;
        bot?: { open_id?: string; app_name?: string };
      };
      if (info?.code && info.code !== 0) {
        throw new HostError('CHANNEL_INVALID_TOKEN');
      }
      this.bot = {
        id: info?.bot?.open_id ?? appId,
        name: info?.bot?.app_name,
      };
    } catch (error) {
      if (error instanceof HostError) throw error;
      throw new HostError('CHANNEL_INVALID_TOKEN');
    }

    const dispatcher = new Lark.EventDispatcher({}).register({
      'im.message.receive_v1': async (data: unknown) => {
        await this.handleReceiveEvent(data, callbacks);
      },
      'card.action.trigger': async (data: unknown) => {
        const event = data as FeishuCardEvent;
        const operatorId = event.operator?.open_id;
        const value = event.action?.value;
        if (!operatorId || !value || value.kind !== 'tidehand_approval') return {};
        const attentionId = typeof value.attentionId === 'string' ? value.attentionId : '';
        const decision = value.decision === 'allow' || value.decision === 'deny' ? value.decision : undefined;
        const rememberForSession = decision === 'allow' && value.rememberForSession === true;
        if (!attentionId || !decision) return {};
        setImmediate(() => {
          void callbacks.onAction({
            channelId: this.channelId,
            platform: 'feishu',
            attentionId,
            decision,
            ...(rememberForSession ? { rememberForSession: true } : {}),
            operatorUserId: operatorId,
            chatId: event.context?.open_chat_id ?? '',
            messageId: event.context?.open_message_id,
          });
        });
        return { toast: { type: 'info', content: decision === 'allow' ? 'Approval submitted' : 'Decline submitted' } };
      },
    });

    const wsClient = new Lark.WSClient({
      appId,
      appSecret,
      domain,
      loggerLevel: Lark.LoggerLevel.warn,
    });
    this.wsClient = wsClient;

    await wsClient.start({ eventDispatcher: dispatcher });
    callbacks.onStatus('connected');
    return { botIdentity: this.bot };
  }

  /** @internal */
  async handleReceiveEvent(data: unknown, callbacks: Pick<ChannelDriverCallbacks, 'onMessage'>): Promise<void> {
    const event = data as FeishuReceiveEvent;
    if (event.sender?.sender_type === 'app') return;
    const msg = event.message;
    const senderId = event.sender?.sender_id?.open_id;
    if (!msg?.message_id || !msg.chat_id || !senderId) return;
    const isGroup = msg.chat_type === 'group';
    const mentions = msg.mentions ?? [];
    const mentionedBot = !isGroup || mentions.some((item) => item.id?.open_id && item.id.open_id === this.bot?.id);
    const text = parseFeishuTextContent(msg.message_type, msg.content, mentions);
    if (!text) return;
    const topicThreadId = msg.thread_id || undefined;
    if (topicThreadId) {
      if (this.threadRoots.size >= 500) {
        const oldestKey = this.threadRoots.keys().next().value;
        if (oldestKey) this.threadRoots.delete(oldestKey);
      }
      this.threadRoots.set(topicThreadId, msg.root_id ?? msg.message_id);
    }
    await callbacks.onMessage({
      channelId: this.channelId,
      platform: 'feishu',
      messageId: msg.message_id,
      chatId: msg.chat_id,
      chatType: isGroup ? 'group' : 'dm',
      threadId: topicThreadId,
      senderId,
      text,
      mentionedBot,
    });
  }

  async stop(): Promise<void> {
    this.retry.cancel();
    if (this.wsClient) {
      try {
        this.wsClient.close({ force: true });
      } catch {
        // Ignore close errors on already stopped SDK socket.
      }
      this.wsClient = undefined;
    }
    this.client = undefined;
    this.threadRoots.clear();
  }

  async sendText(
    chatId: string,
    text: string,
    replyToMessageId?: string,
    options?: { threadId?: string },
  ): Promise<{ messageId?: string }> {
    if (!this.client) throw new HostError('CHANNEL_NOT_CONNECTED');
    const threadId =
      typeof options?.threadId === 'string' && options.threadId.trim() ? options.threadId.trim() : undefined;
    if (replyToMessageId) {
      if (threadId) {
        try {
          const reply = await this.client.im.v1.message.reply({
            path: { message_id: replyToMessageId },
            data: {
              msg_type: 'text',
              content: JSON.stringify({ text }),
              reply_in_thread: true,
            },
          });
          return { messageId: reply?.data?.message_id };
        } catch {
          // Fall back to standard chat send when threaded reply fails (e.g. withdrawn root message or P2P chat).
        }
      } else {
        const reply = await this.client.im.v1.message.reply({
          path: { message_id: replyToMessageId },
          data: {
            msg_type: 'text',
            content: JSON.stringify({ text }),
          },
        });
        return { messageId: reply?.data?.message_id };
      }
    } else if (threadId) {
      const anchorMessageId = this.threadRoots.get(threadId) ?? (!threadId.startsWith('omt_') ? threadId : undefined);
      if (anchorMessageId) {
        try {
          const reply = await this.client.im.v1.message.reply({
            path: { message_id: anchorMessageId },
            data: {
              msg_type: 'text',
              content: JSON.stringify({ text }),
              reply_in_thread: true,
            },
          });
          return { messageId: reply?.data?.message_id };
        } catch {
          // Fall back to standard chat send when threaded reply fails (e.g. withdrawn root message or P2P chat).
        }
      }
    }
    const sent = await this.client.im.v1.message.create({
      params: { receive_id_type: 'chat_id' },
      data: {
        receive_id: chatId,
        msg_type: 'text',
        content: JSON.stringify({ text }),
      },
    });
    return { messageId: sent?.data?.message_id };
  }

  async sendApprovalCard(chatId: string, spec: ApprovalCardSpec): Promise<{ messageId?: string }> {
    if (!this.client) throw new HostError('CHANNEL_NOT_CONNECTED');
    const sent = await this.client.im.v1.message.create({
      params: { receive_id_type: 'chat_id' },
      data: {
        receive_id: chatId,
        msg_type: 'interactive',
        content: buildFeishuApprovalCardJson(spec),
      },
    });
    const messageId = sent?.data?.message_id;
    if (messageId) this.cardSpecs.set(messageId, spec);
    return { messageId };
  }

  async updateApprovalResult(
    _chatId: string,
    messageId: string,
    resolved: 'approved' | 'denied' | 'expired',
  ): Promise<void> {
    if (!this.client) return;
    const spec = this.cardSpecs.get(messageId) ?? {
      attentionId: '',
      title: 'Approval',
      summary: '',
      executorName: 'BOT',
    };
    await this.client.im.v1.message
      .patch({
        path: { message_id: messageId },
        data: { content: buildFeishuApprovalCardJson(spec, resolved) },
      })
      .catch(() => {});
    this.cardSpecs.delete(messageId);
  }
}
