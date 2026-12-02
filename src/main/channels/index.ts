import { HostError, type Data, type Handlers, type Item, type Run, type Runs, type Store } from '../../shared/host';
import { bool, digest, id, object, optionalText, text, version } from '../domains/common';
import type { DomainSecrets } from '../domains/mcp';
import type { ChannelBridge, ChannelOutboundTarget } from '../domains/channel-outbound-tools';
import {
  DingTalkChannelDriver,
  DiscordChannelDriver,
  SlackChannelDriver,
  WeComChannelDriver,
} from './extended-drivers';
import { FeishuChannelDriver } from './feishu';
import { FeishuQrRegistrationManager } from './feishu-registration';
import { redactOutboundText } from './redact';
import { TelegramChannelDriver } from './telegram';
import type {
  ChannelDriver,
  ChannelGroupPolicy,
  ChannelPlatform,
  ChannelRecord,
  ChannelStatus,
  FeishuDomainKind,
  InboundChannelAction,
  InboundChannelMessage,
} from './types';

export type ChannelDriverFactory = (channel: ChannelRecord) => ChannelDriver;

export interface ChannelRuntimeHooks {
  submitBotMessage(params: {
    botId: string;
    sessionKey: string;
    sessionTitle: string;
    requestId: string;
    text: string;
    origin: Data;
  }): { runId: string; sessionId: string; messageId: string };
  respondAttention(input: Data): unknown;
  getAttention(
    attentionId: string,
  ):
    | (Item & { version: number; runId: string; kind: string; status: string; details: Data; expiresAt?: number })
    | undefined;
}

interface ApprovalCardBinding extends Item {
  attentionId: string;
  channelId: string;
  chatId: string;
  messageId?: string;
  runId: string;
  groupOrigin: boolean;
}

const MAX_DEDUP_MESSAGES = 500;

function parseStringList(value: unknown, field: string): string[] {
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

function parseGroupOverrides(value: unknown): Record<string, string> {
  if (value === undefined) return {};
  const raw = object(value, 'groupBotOverrides');
  const out: Record<string, string> = {};
  for (const [chatId, botId] of Object.entries(raw)) {
    if (typeof botId !== 'string' || !chatId.trim() || !botId.trim()) continue;
    out[chatId.trim()] = botId.trim();
  }
  return out;
}

const SUPPORTED_PLATFORMS = new Set<ChannelPlatform>(['feishu', 'telegram', 'slack', 'discord', 'dingtalk', 'wecom']);

function defaultDriverFactory(channel: ChannelRecord): ChannelDriver {
  switch (channel.platform) {
    case 'feishu':
      return new FeishuChannelDriver(channel.id);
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
  }
}

/**
 * Pure-local IM channel orchestrator (Feishu WS + Telegram Long Polling).
 * Enforces DM TOFU owner claiming, strict group @-mention & anti-injection
 * routing (approvals routed only to owner DM + desktop), atomic F10 approval
 * sync, and redacted F15/F19 outbound pushes.
 */
export function createChannels(
  store: Store,
  runs: Runs,
  secrets: DomainSecrets | undefined,
  hooks: ChannelRuntimeHooks,
  driverFactory: ChannelDriverFactory = defaultDriverFactory,
) {
  const table = 'channels';
  const cardsTable = 'channel_approval_cards';
  const deliveriesTable = 'channel_outbound_deliveries';
  const liveDrivers = new Map<string, ChannelDriver>();
  const seenInbound = new Set<string>();
  const secretCache = new Map<string, string[]>();

  function get(channelId: string): ChannelRecord {
    const row = store.get<ChannelRecord>(table, channelId);
    if (!row || (row.status === 'idle' && row.name === '__removed__')) throw new HostError('CHANNEL_NOT_FOUND');
    return row;
  }

  function publicView(row: ChannelRecord) {
    const { secretRef: _secretRef, ...rest } = row;
    return rest;
  }

  function updateStatus(
    channelId: string,
    status: ChannelStatus,
    errorCode?: string,
    extra: Partial<ChannelRecord> = {},
  ) {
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

  function trackDedup(key: string): boolean {
    if (seenInbound.has(key)) return false;
    seenInbound.add(key);
    if (seenInbound.size > MAX_DEDUP_MESSAGES) {
      const oldest = seenInbound.values().next().value;
      if (oldest) seenInbound.delete(oldest);
    }
    return true;
  }

  function redactForChannel(channelId: string, content: string): string {
    return redactOutboundText(content, secretCache.get(channelId) ?? []);
  }

  async function stopDriver(channelId: string): Promise<void> {
    const driver = liveDrivers.get(channelId);
    liveDrivers.delete(channelId);
    if (driver) await driver.stop().catch(() => {});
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
    secretCache.set(
      channel.id,
      Object.values(credentials).filter((v) => typeof v === 'string' && v.length >= 8),
    );

    const driver = driverFactory(channel);
    liveDrivers.set(channel.id, driver);
    try {
      const started = await driver.start(
        credentials,
        { feishuDomain: channel.feishuDomain },
        {
          onStatus: (status, errorCode) => {
            if (liveDrivers.get(channel.id) !== driver) return;
            updateStatus(channel.id, status, errorCode);
          },
          onMessage: (message) => handleInboundMessage(message),
          onAction: (action) => handleInboundAction(action),
        },
      );
      updateStatus(channel.id, 'connected', undefined, {
        ...(started.botIdentity ? { botIdentity: started.botIdentity } : {}),
      });
      return get(channel.id);
    } catch (error) {
      liveDrivers.delete(channel.id);
      const code = error instanceof HostError ? error.code : 'CHANNEL_CONNECT_FAILED';
      const nextStatus: ChannelStatus = code === 'CHANNEL_CONFLICT' ? 'conflict' : 'error';
      updateStatus(channel.id, nextStatus, code);
      throw error instanceof HostError ? error : new HostError(code);
    }
  }

  async function handleInboundMessage(message: InboundChannelMessage): Promise<void> {
    const dedupKey = `${message.channelId}:${message.messageId}`;
    if (!trackDedup(dedupKey)) return;

    const channel = store.get<ChannelRecord>(table, message.channelId);
    if (!channel || !channel.enabled) return;
    const driver = liveDrivers.get(channel.id);
    if (!driver) return;

    // 1. Private DM owner TOFU claim and allowlist gate.
    if (message.chatType === 'dm') {
      if (!channel.ownerUserId) {
        store.put<ChannelRecord>(table, {
          ...channel,
          ownerUserId: message.senderId,
          ownerDmChatId: message.chatId,
          version: channel.version + 1,
          updatedAt: Date.now(),
        });
      } else {
        const isOwner = message.senderId === channel.ownerUserId;
        const isAllowed = isOwner || channel.allowedUsers.includes(message.senderId);
        if (!isAllowed) return;
        if (isOwner && channel.ownerDmChatId !== message.chatId) {
          store.put<ChannelRecord>(table, {
            ...channel,
            ownerDmChatId: message.chatId,
            updatedAt: Date.now(),
          });
        }
      }
    } else {
      // 2. Group chat strict anti-injection gate:
      // NEVER TOFU-claim owner in a group; require bound owner and explicit @-mention.
      if (!channel.ownerUserId) return;
      if (channel.groupPolicy === 'disabled') return;
      if (!message.mentionedBot && !message.replyToBot) return;
    }

    const latest = store.get<ChannelRecord>(table, channel.id)!;
    const botId =
      (message.chatType === 'group' ? latest.groupBotOverrides?.[message.chatId] : undefined) ?? latest.defaultBotId;
    if (!botId) {
      await driver
        .sendText(
          message.chatId,
          'No BOT is bound to this channel yet. Choose a default BOT in TideHand Settings -> Channels.',
          message.chatType === 'group' ? message.messageId : undefined,
        )
        .catch(() => {});
      return;
    }

    const isOwner = message.senderId === latest.ownerUserId;
    const sessionKey = `channel:${channel.id}:${message.chatType}:${message.chatId}${message.threadId ? `:${message.threadId}` : ''}`;
    const sessionTitle = `${latest.name} · ${message.chatType === 'group' ? 'Group' : 'Direct'}`;
    const origin: Data = {
      kind: 'channel',
      channelId: channel.id,
      platform: channel.platform,
      chatType: message.chatType,
      chatId: message.chatId,
      senderId: message.senderId,
      isOwner,
      replyToMessageId: message.messageId,
      externalChat: true,
    };

    let submitted: { runId: string; sessionId: string; messageId: string };
    try {
      submitted = hooks.submitBotMessage({
        botId,
        sessionKey,
        sessionTitle,
        requestId: `im:${digest([channel.id, message.messageId])}`,
        text: message.text,
        origin,
      });
    } catch {
      await driver
        .sendText(
          message.chatId,
          'Could not start this request. Check the bound BOT in TideHand.',
          message.chatType === 'group' ? message.messageId : undefined,
        )
        .catch(() => {});
      return;
    }

    // Await run completion asynchronously without blocking inbound polling.
    void runs
      .wait(submitted.runId)
      .then(async (settledRun) => {
        const activeDriver = liveDrivers.get(channel.id);
        if (!activeDriver) return;
        const replyText =
          settledRun.status === 'succeeded' || settledRun.status === 'partial'
            ? settledRun.text.trim() || 'Done.'
            : settledRun.status === 'cancelled'
              ? 'Stopped.'
              : `Could not finish this request (${settledRun.error ?? settledRun.status}).`;
        await activeDriver
          .sendText(
            message.chatId,
            redactForChannel(channel.id, replyText),
            message.chatType === 'group' ? message.messageId : undefined,
          )
          .catch(() => {});
      })
      .catch(() => {});
  }

  async function handleInboundAction(action: InboundChannelAction): Promise<void> {
    const channel = store.get<ChannelRecord>(table, action.channelId);
    if (!channel || !channel.enabled) return;

    const binding = store.list<ApprovalCardBinding>(cardsTable).find((row) => row.attentionId === action.attentionId);
    if (!binding || binding.channelId !== channel.id) return;

    // Security invariant: group-originated approvals can ONLY be decided by the bound channel owner.
    const isOwner = Boolean(channel.ownerUserId) && action.operatorUserId === channel.ownerUserId;
    if (binding.groupOrigin && !isOwner) return;
    if (!binding.groupOrigin && !isOwner && !channel.allowedUsers.includes(action.operatorUserId)) return;

    const record = hooks.getAttention(action.attentionId);
    if (!record || record.status !== 'pending') return;

    try {
      const allowRememberForSession =
        !binding.groupOrigin && isOwner && action.decision === 'allow' && action.rememberForSession === true;
      hooks.respondAttention({
        attentionId: record.id,
        expectedVersion: record.version,
        requestId: `channel-approval:${channel.id}:${record.id}:${action.operatorUserId}:${action.decision}`,
        decision: action.decision,
        ...(allowRememberForSession ? { rememberForSession: true } : {}),
      });
    } catch {
      // Already settled on desktop or stale version; card update happens via onAttentionSettled.
    }
  }

  /**
   * Called when F10 creates a pending approval. For channel-originated runs,
   * delivers an interactive approval card to owner DM (NEVER to group chats).
   * For unattended scheduled runs, optionally forwards to enabled channels with
   * `pushScheduleApprovals === true` so the owner can approve away from desktop.
   */
  function onAttentionCreated(record: { id: string; runId: string; kind: string; details: Data; expiresAt?: number }) {
    if (record.kind !== 'approval') return;
    const run = runs.get(record.runId);
    if (!run) return;

    const toolLabel =
      typeof record.details.toolLabel === 'string'
        ? record.details.toolLabel
        : typeof record.details.toolName === 'string'
          ? record.details.toolName
          : 'Tool action';
    const rawSummary =
      typeof record.details.argumentSummary === 'string'
        ? record.details.argumentSummary
        : 'Approval required before execution.';

    if (run.request.origin?.kind !== 'channel') {
      if (run.request.trigger !== 'schedule') return;
      const entity = store.get(run.request.executor.kind === 'bot' ? 'bots' : 'flows', run.request.executor.id);
      const executorName = typeof entity?.name === 'string' ? entity.name : run.request.executor.id;
      for (const channel of store.list<ChannelRecord>(table)) {
        if (!channel.enabled || channel.pushScheduleApprovals !== true || !channel.ownerDmChatId) continue;
        const driver = liveDrivers.get(channel.id);
        if (!driver) continue;
        void driver
          .sendApprovalCard(channel.ownerDmChatId, {
            attentionId: record.id,
            title: toolLabel,
            executorName,
            sourceLabel: `${channel.name} (Scheduled)`,
            summary: redactForChannel(channel.id, rawSummary),
            expiresAt: record.expiresAt,
          })
          .then((sent) => {
            store.put<ApprovalCardBinding>(cardsTable, {
              id: `${record.id}:${channel.id}`,
              attentionId: record.id,
              channelId: channel.id,
              chatId: channel.ownerDmChatId!,
              messageId: sent.messageId,
              runId: run.id,
              groupOrigin: true, // Restrict approval strictly to channel owner.
            });
          })
          .catch(() => {});
      }
      return;
    }

    const channelId = typeof run.request.origin.channelId === 'string' ? run.request.origin.channelId : '';
    const channel = channelId ? store.get<ChannelRecord>(table, channelId) : undefined;
    const driver = channelId ? liveDrivers.get(channelId) : undefined;
    if (!channel || !driver) return;

    const isGroup = run.request.origin.chatType === 'group';
    const isOwnerDm = !isGroup && run.request.origin.isOwner === true;
    // Group approvals are strictly routed to owner DM only (never posted into the group chat).
    const targetChatId = isGroup
      ? channel.ownerDmChatId
      : typeof run.request.origin.chatId === 'string'
        ? run.request.origin.chatId
        : channel.ownerDmChatId;
    if (!targetChatId) return;

    const bot = store.get('bots', run.request.executor.id);
    const executorName = typeof bot?.name === 'string' ? bot.name : run.request.executor.id;
    const canRememberForSession = Boolean(
      isOwnerDm && record.details.sessionApprovalEligible === true && record.details.destructive !== true,
    );

    void driver
      .sendApprovalCard(targetChatId, {
        attentionId: record.id,
        title: toolLabel,
        executorName,
        sourceLabel: isGroup ? `${channel.name} (Group)` : channel.name,
        summary: redactForChannel(channel.id, rawSummary),
        ...(canRememberForSession
          ? {
              sessionApprovalEligible: true,
              sessionScopeLabel:
                typeof record.details.sessionScopeLabel === 'string' ? record.details.sessionScopeLabel : undefined,
            }
          : {}),
        expiresAt: record.expiresAt,
      })
      .then((sent) => {
        store.put<ApprovalCardBinding>(cardsTable, {
          id: record.id,
          attentionId: record.id,
          channelId: channel.id,
          chatId: targetChatId,
          messageId: sent.messageId,
          runId: run.id,
          groupOrigin: isGroup,
        });
      })
      .catch(() => {});
  }

  /**
   * Called when F10 settles an approval from either desktop or IM so the IM card
   * immediately updates to its final state.
   */
  function onAttentionSettled(record: { id: string; status: string }) {
    const binding = store.get<ApprovalCardBinding>(cardsTable, record.id);
    if (!binding || !binding.messageId) return;
    const driver = liveDrivers.get(binding.channelId);
    const resolved = record.status === 'approved' ? 'approved' : record.status === 'denied' ? 'denied' : 'expired';
    if (driver?.updateApprovalResult) {
      void driver.updateApprovalResult(binding.chatId, binding.messageId, resolved).catch(() => {});
    }
    store.remove(cardsTable, binding.id);
  }

  /**
   * Pushes redacted F15 scheduled run and F19 published follow-up summaries to
   * connected channels whose bound BOT matches the run executor.
   */
  function onRunSettled(run: Run) {
    if (run.request.origin?.kind === 'channel') {
      // Forward parent-BOT replies triggered by async delegation wakeups back to the originating IM chat.
      if (run.request.origin.delegationWakeup !== true) return;
      if (run.status !== 'succeeded' && run.status !== 'partial') return;
      const wakeupText = run.text.trim();
      if (!wakeupText) return;
      const channelId = typeof run.request.origin.channelId === 'string' ? run.request.origin.channelId : '';
      const chatId = typeof run.request.origin.chatId === 'string' ? run.request.origin.chatId : '';
      if (!channelId || !chatId) return;
      const driver = liveDrivers.get(channelId);
      if (!driver) return;
      const deliveryKey = `${run.id}:${channelId}`;
      if (store.get(deliveriesTable, deliveryKey)) return;
      store.put(deliveriesTable, { id: deliveryKey, runId: run.id, channelId, sentAt: Date.now() });
      const payload = redactForChannel(channelId, wakeupText.slice(0, 1800));
      void driver.sendText(chatId, payload).catch(() => {});
      return;
    }
    const isSchedule = run.request.trigger === 'schedule';
    const isFollowUp = run.request.trigger === 'follow_up' && run.result?.followUpPublished !== false;
    if (!isSchedule && !isFollowUp) return;
    if (run.status !== 'succeeded' && run.status !== 'partial') return;
    const textBody = run.text.trim();
    if (!textBody) return;

    const botId = run.request.executor.kind === 'bot' ? run.request.executor.id : undefined;
    if (!botId) return;
    const bot = store.get('bots', botId);
    const botName = typeof bot?.name === 'string' ? bot.name : 'BOT';

    for (const channel of store.list<ChannelRecord>(table)) {
      if (!channel.enabled || channel.defaultBotId !== botId || !channel.ownerDmChatId) continue;
      if (isSchedule && !channel.pushSchedules) continue;
      if (isFollowUp && !channel.pushFollowUps) continue;
      const driver = liveDrivers.get(channel.id);
      if (!driver) continue;
      const deliveryKey = `${run.id}:${channel.id}`;
      if (store.get(deliveriesTable, deliveryKey)) continue;
      store.put(deliveriesTable, { id: deliveryKey, runId: run.id, channelId: channel.id, sentAt: Date.now() });
      const prefix = isSchedule ? `[Scheduled · ${botName}]` : `[Follow-up · ${botName}]`;
      const payload = redactForChannel(channel.id, `${prefix}\n${textBody.slice(0, 1800)}`);
      void driver.sendText(channel.ownerDmChatId, payload).catch(() => {});
    }
  }

  const requested = (input: Data) => {
    const row = get(text(input.id ?? input.channelId, 'channelId', 200));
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
      if (!SUPPORTED_PLATFORMS.has(platform)) throw new HostError('INVALID_FIELD', { field: 'platform' });
      const name = text(input.name, 'name', 120);
      const enabled = input.enabled === undefined ? (previous?.enabled ?? true) : bool(input.enabled, 'enabled');
      const defaultBotId =
        input.defaultBotId === ''
          ? undefined
          : (optionalText(input.defaultBotId, 'defaultBotId', 200) ?? previous?.defaultBotId);
      if (defaultBotId) {
        const bot = store.get('bots', defaultBotId);
        if (!bot || bot.archived === true) throw new HostError('BOT_NOT_FOUND');
      }
      const groupPolicy = (input.groupPolicy ?? previous?.groupPolicy ?? 'mention_only') as ChannelGroupPolicy;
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
          : parseStringList(input.allowedUsers, 'allowedUsers');
      const groupBotOverrides =
        input.groupBotOverrides === undefined
          ? (previous?.groupBotOverrides ?? {})
          : parseGroupOverrides(input.groupBotOverrides);
      const pushSchedules =
        input.pushSchedules === undefined
          ? (previous?.pushSchedules ?? true)
          : bool(input.pushSchedules, 'pushSchedules');
      const pushScheduleApprovals =
        input.pushScheduleApprovals === undefined
          ? (previous?.pushScheduleApprovals ?? false)
          : bool(input.pushScheduleApprovals, 'pushScheduleApprovals');
      const pushFollowUps =
        input.pushFollowUps === undefined
          ? (previous?.pushFollowUps ?? true)
          : bool(input.pushFollowUps, 'pushFollowUps');

      const replacingCredentials = Object.hasOwn(input, 'credentials') && input.credentials !== undefined;
      let secretRef = previous?.secretRef;
      let secretNames = previous?.secretNames ?? [];
      if (replacingCredentials) {
        const creds = object(input.credentials, 'credentials');
        const cleaned: Record<string, string> = {};
        if (platform === 'feishu') {
          cleaned.appId = text(creds.appId, 'appId', 200).trim();
          cleaned.appSecret = text(creds.appSecret, 'appSecret', 400).trim();
        } else if (platform === 'dingtalk') {
          cleaned.webhookUrl = text(creds.webhookUrl, 'webhookUrl', 1000).trim();
          const secretVal = optionalText(creds.secret, 'secret', 400);
          if (secretVal) cleaned.secret = secretVal.trim();
        } else if (platform === 'wecom') {
          cleaned.webhookUrl = text(creds.webhookUrl, 'webhookUrl', 1000).trim();
        } else {
          cleaned.botToken = text(creds.botToken, 'botToken', 400).trim();
          const signingSecret = optionalText(creds.signingSecret, 'signingSecret', 400);
          if (signingSecret) cleaned.signingSecret = signingSecret.trim();
        }
        if (!secrets) throw new HostError('CHANNEL_SECRET_UNAVAILABLE');
        secretRef = `channel-secret:${id()}`;
        secretNames = Object.keys(cleaned);
        await secrets.set(secretRef, JSON.stringify(cleaned));
      } else if (!previous?.secretRef) {
        throw new HostError('CHANNEL_CREDENTIAL_REQUIRED');
      }

      const saved = store.transaction(() => {
        if (previous) version(get(previous.id), previous.version);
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
          pushScheduleApprovals,
          pushFollowUps,
          feishuDomain,
          botIdentity: previous?.botIdentity,
          secretRef,
          secretNames,
          updatedAt: Date.now(),
        });
      });

      if (previous?.secretRef && previous.secretRef !== secretRef) {
        await secrets?.remove(previous.secretRef).catch(() => {});
      }

      if (enabled) {
        try {
          return publicView(await startDriver(saved.id));
        } catch {
          return publicView(get(saved.id));
        }
      }
      await stopDriver(saved.id);
      return publicView(get(saved.id));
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
        return publicView(get(channel.id));
      }
      try {
        return publicView(await startDriver(channel.id));
      } catch {
        return publicView(get(channel.id));
      }
    },

    'channels.reconnect': async (input) => {
      const channel = requested(input);
      if (!channel.enabled) throw new HostError('CHANNEL_DISABLED');
      return publicView(await startDriver(channel.id));
    },

    'channels.clearOwner': (input) => {
      const channel = requested(input);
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
      store.remove(table, channel.id);
      secretCache.delete(channel.id);
      if (channel.secretRef) await secrets?.remove(channel.secretRef).catch(() => {});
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
        pushSchedules: input.pushSchedules === undefined ? true : bool(input.pushSchedules, 'pushSchedules'),
        pushScheduleApprovals:
          input.pushScheduleApprovals === undefined
            ? false
            : bool(input.pushScheduleApprovals, 'pushScheduleApprovals'),
        pushFollowUps: input.pushFollowUps === undefined ? true : bool(input.pushFollowUps, 'pushFollowUps'),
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
  };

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

  async function startAll(): Promise<void> {
    const enabledChannels = store.list<ChannelRecord>(table).filter((row) => row.enabled);
    await Promise.allSettled(enabledChannels.map((row) => startDriver(row.id)));
  }

  async function close(): Promise<void> {
    feishuQr.close();
    await Promise.allSettled([...liveDrivers.keys()].map((idKey) => stopDriver(idKey)));
  }

  const outboundBridge: ChannelBridge = {
    listTargets(): ChannelOutboundTarget[] {
      const out: ChannelOutboundTarget[] = [];
      for (const ch of store.list<ChannelRecord>(table)) {
        if (!ch.enabled) continue;
        if (ch.status !== 'connected' && !liveDrivers.has(ch.id)) continue;
        if (ch.ownerDmChatId) {
          out.push({
            channelId: ch.id,
            channelName: ch.name,
            platform: ch.platform,
            status: ch.status,
            chatId: ch.ownerDmChatId,
            chatType: 'owner_dm',
            label: `${ch.name} · Owner DM`,
            pushSchedules: ch.pushSchedules === true,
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
    },
    async sendText(params) {
      const ch = get(params.channelId);
      if (!ch.enabled) throw new HostError('CHANNEL_DISABLED');
      const driver = liveDrivers.get(ch.id);
      if (!driver || ch.status !== 'connected') throw new HostError('CHANNEL_NOT_CONNECTED');
      const safeText = redactForChannel(ch.id, params.text);
      const sent = await driver.sendText(params.chatId, safeText);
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

  return {
    handlers,
    startAll,
    close,
    outboundBridge,
    onAttentionCreated,
    onAttentionSettled,
    onRunSettled,
  };
}
