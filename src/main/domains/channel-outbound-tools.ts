/**
 * Built-in outbound external IM channel delivery tools (`channel_list_targets`,
 * `channel_send_message`, P2-5).
 *
 * Security invariants:
 * - Strict destination allowlist: only enabled channels with authorized targets
 *   (owner DM or explicitly registered group chat IDs) may be messaged.
 * - Mandatory secret redaction (`redactOutboundText`) before any text leaves the host.
 * - Interactive BOT calls require F10 user confirmation; scheduled/Flow runs may
 *   deliver autonomously ONLY to an owner DM whose channel explicitly enabled `pushSchedules`.
 */

import { normalizeScheduleChannelDelivery } from '@tidehand/remote-protocol';
import { z } from 'zod';
import { HostError, type Data, type Execution, type Item, type Run, type Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { redactOutboundText } from '../channels/redact';
import { isChannelScheduleBroadcastEnabled, type ChannelRecord } from '../channels/types';
import { parseChannelDmPurposeRef } from '../channels/schedule-delivery-helpers';
import type { PrincipalAclPolicy } from '../remote/acl';
import { shouldRequireToolApproval } from '../tools/approval-middleware';
import { defineBuiltinTool, parseToolArguments, type BuiltinToolSpec } from './tool-registry';
import { isExternalGroupChannel, isNonOwnerRun } from './trusted-policy';

export interface ChannelOutboundTarget {
  channelId: string;
  channelName: string;
  platform: string;
  status: string;
  chatId: string;
  chatType: 'owner_dm' | 'group';
  label: string;
  pushSchedules: boolean;
}

export interface ChannelBridge {
  listTargets(): ChannelOutboundTarget[];
  sendText(params: {
    channelId: string;
    chatId: string;
    text: string;
    runId?: string;
    threadId?: string;
  }): Promise<{ delivered: boolean; messageId?: string; channelId: string; chatId: string }>;
}

export const channelListTargetsSchema = z.strictObject({
  platform: z
    .enum(['feishu', 'telegram', 'slack', 'discord', 'dingtalk', 'wecom', 'weixin'])
    .optional()
    .describe('Optional platform filter.'),
});

export const channelSendMessageSchema = z.strictObject({
  channelId: z.string().trim().min(1).max(200).describe('Connected channel ID from channel_list_targets.'),
  chatId: z.string().trim().min(1).max(200).describe('Authorized destination chatId from channel_list_targets.'),
  text: z
    .string()
    .trim()
    .min(1)
    .max(8000)
    .describe('Message text to send (automatically redacted for secrets before transmission).'),
});

export const CHANNEL_LIST_TARGETS_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'channel_list_targets',
  domain: 'channel',
  description:
    'List connected external IM channels (Feishu, Telegram, Slack, Discord, DingTalk, WeCom, Personal WeChat) and their authorized destination chatIds (owner DM and bound groups; read-only).',
  guidance:
    'Always call channel_list_targets before channel_send_message to discover valid channelId and authorized chatId pairs.',
  searchAlias:
    'channel_list_targets list im channels feishu telegram slack discord dingtalk wecom weixin wechat 外部通道 飞书 微信 列表',
  schema: channelListTargetsSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

export const CHANNEL_SEND_MESSAGE_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'channel_send_message',
  domain: 'channel',
  description:
    'Send a proactive text message to an authorized external IM channel target (Feishu, Telegram, Slack, Discord, DingTalk, WeCom, Personal WeChat) with automatic secret redaction and F10 confirmation.',
  guidance:
    'Only send to channelId + chatId pairs returned by channel_list_targets. Never include secrets or tokens in outbound messages.',
  searchAlias:
    'channel_send_message post_message send im feishu telegram slack discord weixin wechat 推送消息 发飞书 发微信 外部IM',
  schema: channelSendMessageSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  approvalTier: 'L2_confirm',
  exposure: 'deferred',
});

export const CHANNEL_OUTBOUND_TOOL_SPECS: readonly BuiltinToolSpec[] = [
  CHANNEL_LIST_TARGETS_SPEC,
  CHANNEL_SEND_MESSAGE_SPEC,
];

export const CHANNEL_OUTBOUND_TOOL_NAMES = new Set(CHANNEL_OUTBOUND_TOOL_SPECS.map((spec) => spec.name));

function isUnattendedChannelSendAuthorized(
  store: Store,
  run: Run,
  matched: { channelId: string; chatId: string; chatType: string; pushSchedules: boolean },
): boolean {
  if (matched.chatType !== 'owner_dm') return false;
  // Manual "Run now" schedule trials never push to external IM without interactive confirmation.
  if (run.request.trigger === 'schedule_trial') return false;

  const channel = store.get<ChannelRecord>(STORE_TABLES.channels, matched.channelId);
  if (channel && (!channel.enabled || channel.ownerDmChatId !== matched.chatId)) return false;
  const channelBroadcastEnabled = channel
    ? isChannelScheduleBroadcastEnabled(channel) && matched.pushSchedules
    : matched.pushSchedules === true;
  const botMatchesDefaultChannel =
    run.request.executor.kind === 'bot' && (!channel || channel.defaultBotId === run.request.executor.id);

  const scheduleId =
    typeof run.request.origin?.scheduleId === 'string' && run.request.origin.scheduleId.trim()
      ? run.request.origin.scheduleId.trim()
      : undefined;

  if (scheduleId) {
    const rule = store.get<Item & { channelDelivery?: unknown; sessionId?: string }>(
      STORE_TABLES.schedules,
      scheduleId,
    );
    if (!rule) return false;
    const delivery = normalizeScheduleChannelDelivery(rule.channelDelivery);
    if (delivery?.mode === 'none') return false;
    if (delivery?.mode === 'selected') {
      return delivery.channelIds.includes(matched.channelId);
    }
    const sid = typeof run.request.target?.sessionId === 'string' ? run.request.target.sessionId : rule.sessionId;
    const session = sid
      ? store.get<Item & { purpose?: string; purposeRef?: string }>(STORE_TABLES.bot_sessions, sid)
      : undefined;
    const boundChannelDm = session?.purpose === 'channel' ? parseChannelDmPurposeRef(session.purposeRef) : undefined;
    if (delivery?.mode === 'bound_channel' || (!delivery && boundChannelDm)) {
      return Boolean(
        boundChannelDm && boundChannelDm.channelId === matched.channelId && boundChannelDm.chatId === matched.chatId,
      );
    }
    // Legacy schedule without explicit `channelDelivery`: only allow fallback broadcast
    // when this is a BOT schedule targeting the channel's own default BOT.
    return botMatchesDefaultChannel && channelBroadcastEnabled;
  }

  // Non-scheduled Flow or unattended run: require explicit channel-wide broadcast opt-in.
  if (run.request.executor.kind === 'bot') {
    return botMatchesDefaultChannel && channelBroadcastEnabled;
  }
  return channelBroadcastEnabled;
}

export interface ExecuteChannelOutboundDeps {
  store: Store;
  execution: Execution;
  name: string;
  input: Data;
  intent: () => void;
  principalPolicy?: PrincipalAclPolicy;
  trustedAutoApprove?: boolean;
  channelBridge?: ChannelBridge;
  approve: (
    toolName: string,
    previewPayload: Data,
    options?: {
      destinationOverride?: string;
      sensitiveReason?: string;
      riskLevel?: 'low' | 'medium' | 'high';
      approvalType?: string;
    },
  ) => Promise<void>;
}

export async function executeChannelOutboundTool(deps: ExecuteChannelOutboundDeps): Promise<Data> {
  const { execution, name, input, intent, principalPolicy, trustedAutoApprove, channelBridge, approve } = deps;
  if (!channelBridge) {
    throw new HostError('TOOL_NOT_AVAILABLE', {
      toolName: name,
      reason: 'External IM channels bridge is not configured.',
    });
  }
  const nonOwner = isNonOwnerRun(execution.run, principalPolicy);
  if (nonOwner || isExternalGroupChannel(execution.run)) {
    throw new HostError('TOOL_NOT_AVAILABLE', {
      toolName: name,
      reason: 'Only direct 1:1 host owner runs may use external IM channel delivery.',
    });
  }

  if (name === CHANNEL_LIST_TARGETS_SPEC.name) {
    const parsed = parseToolArguments(name, channelListTargetsSchema, input, CHANNEL_LIST_TARGETS_SPEC.inputSchema);
    const all = channelBridge.listTargets();
    const filtered = parsed.platform ? all.filter((t) => t.platform === parsed.platform) : all;
    intent();
    return {
      targets: filtered,
      count: filtered.length,
    };
  }

  // channel_send_message
  const parsed = parseToolArguments(name, channelSendMessageSchema, input, CHANNEL_SEND_MESSAGE_SPEC.inputSchema);
  const targets = channelBridge.listTargets();
  const matched = targets.find((t) => t.channelId === parsed.channelId && t.chatId === parsed.chatId);
  if (!matched) {
    throw new HostError('CHANNEL_TARGET_UNAUTHORIZED', {
      channelId: parsed.channelId,
      chatId: parsed.chatId,
      reason: 'Destination is not an authorized target of an enabled channel. Call channel_list_targets first.',
    });
  }

  const run = execution.run;
  const isUnattendedScheduleOrFlow =
    run.request.executor.kind === 'flow' ||
    run.request.trigger === 'schedule' ||
    run.request.trigger === 'schedule_trial';

  const safeText = redactOutboundText(parsed.text);

  if (isUnattendedScheduleOrFlow) {
    if (!isUnattendedChannelSendAuthorized(deps.store, run, matched)) {
      throw new HostError('CHANNEL_PUSH_NOT_PERMITTED', {
        channelId: matched.channelId,
        chatType: matched.chatType,
        reason:
          'Scheduled/Flow autonomous IM delivery is only allowed to an owner DM explicitly authorized on the schedule or channel.',
      });
    }
  } else if (shouldRequireToolApproval({ approvalTier: CHANNEL_SEND_MESSAGE_SPEC.approvalTier, trustedAutoApprove })) {
    await approve(
      name,
      {
        platform: matched.platform,
        channelName: matched.channelName,
        destination: matched.label,
        chatType: matched.chatType,
        messagePreview: safeText.slice(0, 400),
      },
      {
        destinationOverride: `${matched.platform} · ${matched.label}`,
        sensitiveReason: 'EXTERNAL_CHANNEL_SEND_CONFIRMATION',
        riskLevel: matched.chatType === 'group' ? 'high' : 'medium',
        approvalType: 'external_channel',
      },
    );
  }

  intent();
  const sent = await channelBridge.sendText({
    channelId: matched.channelId,
    chatId: matched.chatId,
    text: safeText,
    runId: run.id,
  });

  return {
    delivered: sent.delivered,
    channelId: sent.channelId,
    channelName: matched.channelName,
    platform: matched.platform,
    chatId: sent.chatId,
    chatType: matched.chatType,
    ...(sent.messageId ? { messageId: sent.messageId } : {}),
  };
}
