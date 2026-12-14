import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { chunkChannelText } from './text-chunker';
import type {
  ApprovalCardSpec,
  ChannelBotIdentity,
  ChannelDriver,
  ChannelDriverCallbacks,
  FeishuDomainKind,
} from './types';

type FetchFn = typeof fetch;

/**
 * Verifies a Slack Events / Interactivity `X-Slack-Signature` (`v0=<hex>`) with ±5 min replay window.
 */
export function verifySlackSignature(params: {
  rawBody: string;
  timestamp: string;
  signature: string;
  signingSecret: string;
  nowMs?: number;
}): boolean {
  const ts = Number.parseInt(params.timestamp.trim(), 10);
  if (!Number.isFinite(ts) || !params.signingSecret || !params.signature.startsWith('v0=')) return false;
  const nowSec = Math.floor((params.nowMs ?? Date.now()) / 1000);
  if (Math.abs(nowSec - ts) > 300) return false;
  const provided = params.signature.slice(3).trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(provided)) return false;
  const base = `v0:${ts}:${params.rawBody}`;
  const expected = createHmac('sha256', params.signingSecret).update(base, 'utf8').digest('hex');
  return timingSafeEqual(Buffer.from(provided, 'hex'), Buffer.from(expected, 'hex'));
}

/**
 * Computes the official DingTalk Robot HMAC-SHA256 + Base64 URL-encoded signature.
 */
export function computeDingTalkSign(timestampMs: number, secret: string): string {
  const stringToSign = `${timestampMs}\n${secret}`;
  const digest = createHmac('sha256', secret).update(stringToSign, 'utf8').digest('base64');
  return encodeURIComponent(digest);
}

/**
 * Verifies an Enterprise WeChat (WeCom) SHA-1 callback signature.
 */
export function verifyWeComSignature(params: {
  token: string;
  timestamp: string;
  nonce: string;
  signature: string;
  encrypt?: string;
}): boolean {
  const parts = [params.token, params.timestamp, params.nonce, ...(params.encrypt ? [params.encrypt] : [])].sort();
  const expected = createHash('sha1').update(parts.join(''), 'utf8').digest('hex');
  const provided = params.signature.trim().toLowerCase();
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(provided, 'utf8'), Buffer.from(expected, 'utf8'));
}

/**
 * Slack Web API / Socket Mode channel driver using zero external SDK dependencies.
 */
export class SlackChannelDriver implements ChannelDriver {
  private botToken = '';
  private apiBase: string;
  private fetchImpl: FetchFn;

  constructor(_channelId: string, options: { apiBase?: string; fetchImpl?: FetchFn } = {}) {
    this.apiBase = (options.apiBase ?? 'https://slack.com/api').replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async start(
    credentials: Record<string, string>,
    _config: { feishuDomain?: FeishuDomainKind },
    callbacks: ChannelDriverCallbacks,
  ): Promise<{ botIdentity?: ChannelBotIdentity }> {
    this.botToken = (credentials.botToken ?? '').trim();
    if (!this.botToken) {
      callbacks.onStatus('error', 'CHANNEL_CREDENTIAL_REQUIRED');
      throw new Error('Slack botToken is required');
    }
    const res = await this.fetchImpl(`${this.apiBase}/auth.test`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.botToken}`,
        'Content-Type': 'application/json; charset=utf-8',
      },
    });
    const data = (await res.json()) as {
      ok?: boolean;
      user_id?: string;
      user?: string;
      bot_id?: string;
      error?: string;
    };
    if (!res.ok || !data.ok) {
      callbacks.onStatus('error', 'CHANNEL_AUTH_FAILED');
      throw new Error(data.error ?? `Slack auth.test failed (${res.status})`);
    }
    callbacks.onStatus('connected');
    return {
      botIdentity: {
        id: data.bot_id ?? data.user_id ?? 'slack-bot',
        name: data.user ?? 'Slack Bot',
      },
    };
  }

  async stop(): Promise<void> {
    this.botToken = '';
  }

  async sendText(chatId: string, text: string, replyToMessageId?: string): Promise<{ messageId?: string }> {
    const res = await this.fetchImpl(`${this.apiBase}/chat.postMessage`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.botToken}`,
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify({
        channel: chatId,
        text,
        ...(replyToMessageId ? { thread_ts: replyToMessageId } : {}),
      }),
    });
    const data = (await res.json()) as { ok?: boolean; ts?: string; error?: string };
    if (!res.ok || !data.ok) throw new Error(data.error ?? `Slack send failed (${res.status})`);
    return { messageId: data.ts };
  }

  async sendApprovalCard(chatId: string, spec: ApprovalCardSpec): Promise<{ messageId?: string }> {
    const res = await this.fetchImpl(`${this.apiBase}/chat.postMessage`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.botToken}`,
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify({
        channel: chatId,
        text: `[Approval] ${spec.title}: ${spec.summary}`,
        blocks: [
          {
            type: 'section',
            text: { type: 'mrkdwn', text: `*${spec.title}*\n${spec.summary}\n_${spec.executorName}_` },
          },
          {
            type: 'actions',
            elements: [
              {
                type: 'button',
                text: { type: 'plain_text', text: 'Allow' },
                style: 'primary',
                value: `allow:${spec.attentionId}`,
                action_id: 'tidehand_allow',
              },
              {
                type: 'button',
                text: { type: 'plain_text', text: 'Deny' },
                style: 'danger',
                value: `deny:${spec.attentionId}`,
                action_id: 'tidehand_deny',
              },
            ],
          },
        ],
      }),
    });
    const data = (await res.json()) as { ok?: boolean; ts?: string; error?: string };
    if (!res.ok || !data.ok) throw new Error(data.error ?? `Slack approval send failed (${res.status})`);
    return { messageId: data.ts };
  }

  async updateApprovalResult(
    chatId: string,
    messageId: string,
    resolved: 'approved' | 'denied' | 'expired',
  ): Promise<void> {
    if (!this.botToken) return;
    const label = resolved === 'approved' ? 'Approved' : resolved === 'denied' ? 'Declined' : 'Expired';
    await this.fetchImpl(`${this.apiBase}/chat.update`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.botToken}`,
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify({
        channel: chatId,
        ts: messageId,
        text: `[Approval ${label}]`,
        blocks: [
          {
            type: 'section',
            text: { type: 'mrkdwn', text: `*Approval ${label}*` },
          },
        ],
      }),
    }).catch(() => {});
  }
}

/**
 * Discord Bot REST API channel driver using zero external SDK dependencies.
 */
export class DiscordChannelDriver implements ChannelDriver {
  private botToken = '';
  private apiBase: string;
  private fetchImpl: FetchFn;

  constructor(_channelId: string, options: { apiBase?: string; fetchImpl?: FetchFn } = {}) {
    this.apiBase = (options.apiBase ?? 'https://discord.com/api/v10').replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async start(
    credentials: Record<string, string>,
    _config: { feishuDomain?: FeishuDomainKind },
    callbacks: ChannelDriverCallbacks,
  ): Promise<{ botIdentity?: ChannelBotIdentity }> {
    this.botToken = (credentials.botToken ?? '').trim();
    if (!this.botToken) {
      callbacks.onStatus('error', 'CHANNEL_CREDENTIAL_REQUIRED');
      throw new Error('Discord botToken is required');
    }
    const res = await this.fetchImpl(`${this.apiBase}/users/@me`, {
      method: 'GET',
      headers: { Authorization: `Bot ${this.botToken}` },
    });
    const data = (await res.json()) as { id?: string; username?: string; global_name?: string };
    if (!res.ok || !data.id) {
      callbacks.onStatus('error', 'CHANNEL_AUTH_FAILED');
      throw new Error(`Discord auth failed (${res.status})`);
    }
    callbacks.onStatus('connected');
    return {
      botIdentity: {
        id: data.id,
        name: data.global_name ?? data.username ?? 'Discord Bot',
        username: data.username,
      },
    };
  }

  async stop(): Promise<void> {
    this.botToken = '';
  }

  async sendText(chatId: string, text: string, replyToMessageId?: string): Promise<{ messageId?: string }> {
    const parts = chunkChannelText(text, { maxChars: 1900 });
    const chunks = parts.length > 0 ? parts : [text.slice(0, 1900)];
    let lastId: string | undefined;
    for (const chunk of chunks) {
      const res = await this.fetchImpl(`${this.apiBase}/channels/${encodeURIComponent(chatId)}/messages`, {
        method: 'POST',
        headers: {
          Authorization: `Bot ${this.botToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          content: chunk,
          ...(replyToMessageId && !lastId ? { message_reference: { message_id: replyToMessageId } } : {}),
        }),
      });
      const data = (await res.json()) as { id?: string };
      if (!res.ok) throw new Error(`Discord send failed (${res.status})`);
      lastId = data.id;
    }
    return { messageId: lastId };
  }

  async sendApprovalCard(chatId: string, spec: ApprovalCardSpec): Promise<{ messageId?: string }> {
    const res = await this.fetchImpl(`${this.apiBase}/channels/${encodeURIComponent(chatId)}/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bot ${this.botToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        content: `**${spec.title}** (${spec.executorName})\n${spec.summary}`,
        components: [
          {
            type: 1,
            components: [
              { type: 2, style: 3, label: 'Allow', custom_id: `tidehand:allow:${spec.attentionId}` },
              { type: 2, style: 4, label: 'Deny', custom_id: `tidehand:deny:${spec.attentionId}` },
            ],
          },
        ],
      }),
    });
    const data = (await res.json()) as { id?: string };
    if (!res.ok) throw new Error(`Discord approval send failed (${res.status})`);
    return { messageId: data.id };
  }

  async updateApprovalResult(
    chatId: string,
    messageId: string,
    resolved: 'approved' | 'denied' | 'expired',
  ): Promise<void> {
    if (!this.botToken) return;
    const label = resolved === 'approved' ? 'Approved' : resolved === 'denied' ? 'Declined' : 'Expired';
    await this.fetchImpl(
      `${this.apiBase}/channels/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bot ${this.botToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          content: `[Approval ${label}]`,
          components: [],
        }),
      },
    ).catch(() => {});
  }
}

/**
 * DingTalk Robot Webhook driver with official HMAC-SHA256 timestamp signing.
 */
export class DingTalkChannelDriver implements ChannelDriver {
  private webhookUrl = '';
  private secret = '';
  private fetchImpl: FetchFn;

  constructor(_channelId: string, options: { fetchImpl?: FetchFn } = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async start(
    credentials: Record<string, string>,
    _config: { feishuDomain?: FeishuDomainKind },
    callbacks: ChannelDriverCallbacks,
  ): Promise<{ botIdentity?: ChannelBotIdentity }> {
    const rawUrl = (credentials.webhookUrl ?? '').trim();
    if (!rawUrl || !rawUrl.startsWith('https://')) {
      callbacks.onStatus('error', 'CHANNEL_CREDENTIAL_REQUIRED');
      throw new Error('DingTalk HTTPS webhookUrl is required');
    }
    this.webhookUrl = rawUrl;
    this.secret = (credentials.secret ?? '').trim();
    callbacks.onStatus('connected');
    return { botIdentity: { id: 'dingtalk-robot', name: 'DingTalk Robot' } };
  }

  async stop(): Promise<void> {
    this.webhookUrl = '';
    this.secret = '';
  }

  private signedUrl(): string {
    if (!this.secret) return this.webhookUrl;
    const ts = Date.now();
    const sign = computeDingTalkSign(ts, this.secret);
    const sep = this.webhookUrl.includes('?') ? '&' : '?';
    return `${this.webhookUrl}${sep}timestamp=${ts}&sign=${sign}`;
  }

  async sendText(_chatId: string, text: string): Promise<{ messageId?: string }> {
    const res = await this.fetchImpl(this.signedUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ msgtype: 'markdown', markdown: { title: 'TideHand', text } }),
    });
    const data = (await res.json()) as { errcode?: number; errmsg?: string };
    if (!res.ok || (data.errcode !== undefined && data.errcode !== 0)) {
      throw new Error(data.errmsg ?? `DingTalk send failed (${res.status})`);
    }
    return {};
  }

  async sendApprovalCard(_chatId: string, spec: ApprovalCardSpec): Promise<{ messageId?: string }> {
    const text = `### ${spec.title}\n\n- Executor: ${spec.executorName}\n- Detail: ${spec.summary}\n\nPlease approve or deny in TideHand desktop/mobile.`;
    return this.sendText(_chatId, text);
  }
}

/**
 * Enterprise WeChat (WeCom) Webhook driver.
 */
export class WeComChannelDriver implements ChannelDriver {
  private webhookUrl = '';
  private fetchImpl: FetchFn;

  constructor(_channelId: string, options: { fetchImpl?: FetchFn } = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async start(
    credentials: Record<string, string>,
    _config: { feishuDomain?: FeishuDomainKind },
    callbacks: ChannelDriverCallbacks,
  ): Promise<{ botIdentity?: ChannelBotIdentity }> {
    const rawUrl = (credentials.webhookUrl ?? '').trim();
    if (!rawUrl || !rawUrl.startsWith('https://')) {
      callbacks.onStatus('error', 'CHANNEL_CREDENTIAL_REQUIRED');
      throw new Error('WeCom HTTPS webhookUrl is required');
    }
    this.webhookUrl = rawUrl;
    callbacks.onStatus('connected');
    return { botIdentity: { id: 'wecom-robot', name: 'WeCom Robot' } };
  }

  async stop(): Promise<void> {
    this.webhookUrl = '';
  }

  async sendText(_chatId: string, text: string): Promise<{ messageId?: string }> {
    const res = await this.fetchImpl(this.webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ msgtype: 'markdown', markdown: { content: text.slice(0, 4096) } }),
    });
    const data = (await res.json()) as { errcode?: number; errmsg?: string };
    if (!res.ok || (data.errcode !== undefined && data.errcode !== 0)) {
      throw new Error(data.errmsg ?? `WeCom send failed (${res.status})`);
    }
    return {};
  }

  async sendApprovalCard(_chatId: string, spec: ApprovalCardSpec): Promise<{ messageId?: string }> {
    const content = `**${spec.title}**\n> Executor: ${spec.executorName}\n> ${spec.summary}\n\nOpen TideHand to approve or deny.`;
    return this.sendText(_chatId, content);
  }
}
