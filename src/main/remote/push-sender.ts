import { entityInitial, resolveBotAvatar, resolveFlowAvatar } from '@tidehand/avatar-kit';
import type { PushNotificationSender } from '@tidehand/remote-protocol';
import type { Item, Run, Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';

type BotEntityRow = Item & {
  id: string;
  name?: string;
  avatar?: unknown;
  avatarColor?: string;
};

type FlowEntityRow = Item & {
  id: string;
  name?: string;
  avatar?: unknown;
};

type GroupChatRow = Item & {
  id: string;
  name?: string;
  memberBotIds?: string[];
  leadBotId?: string;
};

type ScheduleRuleRow = Item & {
  id: string;
  name?: string;
};

function senderFromBot(
  bot: BotEntityRow,
  isGroup = false,
  recipientCount?: number,
  conversationId?: string,
): PushNotificationSender {
  const avatar = resolveBotAvatar(bot);
  const name = bot.name?.trim() || 'BOT';
  return {
    id: `bot:${bot.id}`,
    conversationId: conversationId ?? `bot:${bot.id}`,
    name,
    kind: 'bot',
    tone: avatar.tone,
    ...(avatar.kind === 'emoji' ? { emoji: avatar.emoji } : {}),
    initial: entityInitial(name, 'B'),
    ...(isGroup ? { isGroup: true } : {}),
    ...(typeof recipientCount === 'number' && recipientCount > 0 ? { recipientCount } : {}),
  };
}

function senderFromFlow(flow: FlowEntityRow): PushNotificationSender {
  const avatar = resolveFlowAvatar(flow);
  const name = flow.name?.trim() || 'Flow';
  return {
    id: `flow:${flow.id}`,
    conversationId: `flow:${flow.id}`,
    name,
    kind: 'flow',
    tone: avatar.tone,
    ...(avatar.kind === 'emoji' ? { emoji: avatar.emoji } : {}),
    initial: entityInitial(name, 'F'),
  };
}

/**
 * Resolves compact speaking-entity avatar/identity metadata for iOS Communication
 * Notifications (`INSendMessageIntent`) and Android notification large icons.
 */
export function resolvePushSender(
  store: Store,
  params: {
    run?: Run;
    botId?: string;
    flowId?: string;
    groupChatId?: string;
    entityName?: string;
  },
): PushNotificationSender | undefined {
  const groupChatId = params.groupChatId ?? params.run?.request?.target?.groupChatId;
  const executor = params.run?.request?.executor;

  if (groupChatId) {
    const group = store.get<GroupChatRow>(STORE_TABLES.group_chats, groupChatId);
    const recipientCount = (group?.memberBotIds?.length ?? 0) + 1; // Members + user.
    const speakingBotId = params.botId ?? (executor?.kind === 'bot' ? executor.id : undefined) ?? group?.leadBotId;
    if (speakingBotId) {
      const bot = store.get<BotEntityRow>(STORE_TABLES.bots, speakingBotId);
      if (bot) return senderFromBot(bot, true, recipientCount, `group:${groupChatId}`);
    }
    const groupName = group?.name?.trim() || params.entityName?.trim();
    if (!groupName) return undefined;
    return {
      id: `group:${groupChatId}`,
      conversationId: `group:${groupChatId}`,
      name: groupName,
      kind: 'group',
      tone: 'cobalt',
      initial: entityInitial(groupName, 'G'),
      isGroup: true,
      ...(recipientCount > 1 ? { recipientCount } : {}),
    };
  }

  const botId = params.botId ?? (executor?.kind === 'bot' ? executor.id : undefined);
  if (botId) {
    const bot = store.get<BotEntityRow>(STORE_TABLES.bots, botId);
    if (bot) return senderFromBot(bot);
    if (params.entityName?.trim()) {
      return {
        id: `bot:${botId}`,
        conversationId: `bot:${botId}`,
        name: params.entityName.trim(),
        kind: 'bot',
        tone: 'coral',
        initial: entityInitial(params.entityName.trim(), 'B'),
      };
    }
  }

  const flowId = params.flowId ?? (executor?.kind === 'flow' ? executor.id : undefined);
  if (flowId) {
    const flow = store.get<FlowEntityRow>(STORE_TABLES.flows, flowId);
    if (flow) return senderFromFlow(flow);
    if (params.entityName?.trim()) {
      return {
        id: `flow:${flowId}`,
        conversationId: `flow:${flowId}`,
        name: params.entityName.trim(),
        kind: 'flow',
        tone: 'cobalt',
        initial: entityInitial(params.entityName.trim(), 'F'),
      };
    }
  }

  return undefined;
}

/**
 * Extracts schedule or proactive context labels from a Run record so notifications
 * place the task name cleanly in Subtitle rather than crowding Title or Body.
 */
export function resolveRunContextLabels(
  store: Store,
  run: Run | undefined,
): { scheduleName?: string; proactiveLabel?: string; senderBotName?: string } {
  if (!run?.request) return {};
  const origin = run.request.origin;
  const originLabel =
    typeof origin?.sourceLabel === 'string' && origin.sourceLabel.trim() ? origin.sourceLabel.trim() : undefined;
  let scheduleName: string | undefined;
  if (run.request.trigger === 'schedule') {
    const scheduleId = typeof origin?.scheduleId === 'string' ? origin.scheduleId.trim() : '';
    const rule = scheduleId ? store.get<ScheduleRuleRow>(STORE_TABLES.schedules, scheduleId) : undefined;
    scheduleName = rule?.name?.trim() || originLabel;
  }
  const proactiveLabel = !scheduleName && run.request.trigger === 'proactive' ? originLabel : undefined;

  let senderBotName: string | undefined;
  if (run.request.target?.groupChatId && run.request.executor?.kind === 'bot') {
    const bot = store.get<BotEntityRow>(STORE_TABLES.bots, run.request.executor.id);
    if (bot?.name?.trim()) senderBotName = bot.name.trim();
  }

  return {
    ...(scheduleName ? { scheduleName } : {}),
    ...(proactiveLabel ? { proactiveLabel } : {}),
    ...(senderBotName ? { senderBotName } : {}),
  };
}

/**
 * Builds the structured `remotePush.onRunSettled` payload from a terminal Run
 * and its entity records so `host.ts` stays concise.
 */
export function buildSettledRunPushParams(params: {
  store: Store;
  run: Run;
  flowName?: string;
  botId?: string;
  botName?: string;
  botNotificationLevel?: 'all' | 'needs_me' | 'muted';
  isProactive: boolean;
  quietHours?: import('@tidehand/remote-protocol').QuietHoursConfig;
}) {
  const { store, run, flowName, botId, botName, botNotificationLevel, isProactive, quietHours } = params;
  const groupRecord = run.request.target.groupChatId
    ? store.get<{ id: string; name?: string }>(STORE_TABLES.group_chats, run.request.target.groupChatId)
    : undefined;
  const entityKind: 'bot' | 'flow' | 'group' = groupRecord
    ? 'group'
    : run.request.executor.kind === 'flow'
      ? 'flow'
      : 'bot';
  const entityName =
    groupRecord?.name || flowName || botName || (run.request.executor.kind === 'flow' ? 'Flow' : 'BOT');
  const rawError =
    run.status === 'failed' && typeof run.error === 'string' && run.error.trim()
      ? run.error.trim().slice(0, 180)
      : undefined;
  return {
    runId: run.id,
    sessionId: run.request.target.sessionId,
    groupChatId: run.request.target.groupChatId,
    groupSessionId: run.request.target.groupSessionId,
    groupRoundId: run.request.target.groupRoundId,
    entityKind,
    entityName,
    ...(groupRecord && botName ? { senderBotName: botName } : {}),
    ...(groupRecord && botId ? { senderBotId: botId } : {}),
    status: run.status as 'succeeded' | 'failed' | 'partial',
    summary: typeof run.text === 'string' && run.text.trim() ? run.text.trim().slice(0, 600) : undefined,
    rawError,
    noUpdate: run.result?.noUpdate === true && !run.result?.mcpAuthRequired && !run.result?.browserAuthRequired,
    isProactive,
    botNotificationLevel,
    urgent: run.request.origin?.urgent === true || run.result?.proactiveUrgent === true,
    quietHours,
  };
}
