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

import { constants as fsConstants } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { basename } from 'node:path';
import { normalizeScheduleChannelDelivery } from '@tidehand/remote-protocol';
import { z } from 'zod';
import { HostError, type Data, type Execution, type Item, type Run, type Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { redactOutboundText } from '../channels/redact';
import {
  isChannelScheduleBroadcastEnabled,
  resolveChannelTargetCapabilities,
  type ChannelRecord,
  type ChannelTargetCapabilities,
} from '../channels/types';
import { parseChannelDmPurposeRef } from '../channels/schedule-delivery-helpers';
import { shouldFailClosedOnApproval } from '../policy/run-origin';
import type { PrincipalAclPolicy } from '../remote/acl';
import { shouldRequireToolApproval } from '../tools/approval-middleware';
import { resolveAuthorizedFileForExport } from './attach-file-tool';
import { classifyAttachment } from './attachments';
import { defineBuiltinTool, parseToolArguments, type BuiltinToolSpec } from './tool-registry';
import { isExternalGroupChannel, isNativeGroupChatRun, isNonOwnerRun } from './trusted-policy';
import type { ReadGrantRow } from './workspace-tools';

const DEFAULT_MAX_OUTBOUND_FILE_BYTES = 20 * 1024 * 1024;
const OUTBOUND_FILE_READ_CHUNK_BYTES = 64 * 1024;

export interface ChannelOutboundTarget {
  channelId: string;
  channelName: string;
  platform: string;
  status: string;
  chatId: string;
  chatType: 'owner_dm' | 'group';
  label: string;
  pushSchedules: boolean;
  capabilities?: ChannelTargetCapabilities;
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
  sendFile?(params: {
    channelId: string;
    chatId: string;
    bytes: Buffer;
    fileName: string;
    mimeType?: string;
    kind?: 'image' | 'file';
    caption?: string;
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

export const channelSendFileSchema = z.strictObject({
  channelId: z.string().trim().min(1).max(200).describe('Connected channel ID from channel_list_targets.'),
  chatId: z.string().trim().min(1).max(200).describe('Authorized destination chatId from channel_list_targets.'),
  path: z
    .string()
    .trim()
    .min(1)
    .max(4096)
    .describe('Workspace-relative or authorized absolute path of the file to send.'),
  name: z.string().trim().min(1).max(180).optional().describe('Optional friendly display filename.'),
  caption: z
    .string()
    .trim()
    .max(1000)
    .optional()
    .describe('Optional accompanying caption (automatically redacted for secrets).'),
});

export const CHANNEL_LIST_TARGETS_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'channel_list_targets',
  domain: 'channel',
  description:
    'List connected external IM channels (Feishu, Telegram, Slack, Discord, DingTalk, WeCom, Personal WeChat), their authorized destination chatIds, and per-target delivery capabilities (supportsMedia, supportsThread, maxTextChars; read-only).',
  guidance:
    'Always call channel_list_targets before channel_send_message or channel_send_file to discover valid channelId, authorized chatId, and media capability.',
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

export const CHANNEL_SEND_FILE_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'channel_send_file',
  domain: 'channel',
  description:
    'Send an authorized workspace file or image to an external IM channel target that supports media (e.g. Feishu, Telegram, Personal WeChat) with sensitive-path blocking, O_NOFOLLOW verification, size bounds, and L2 confirmation.',
  guidance:
    'Call channel_list_targets first and check capabilities.supportsMedia before calling channel_send_file. Never send credentials, .env files, or secrets.',
  searchAlias:
    'channel_send_file send file media attachment image pdf im feishu telegram weixin wechat 发送文件 发附件 发图片 飞书 微信 电报',
  schema: channelSendFileSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  approvalTier: 'L2_confirm',
  exposure: 'deferred',
});

export const CHANNEL_OUTBOUND_TOOL_SPECS: readonly BuiltinToolSpec[] = [
  CHANNEL_LIST_TARGETS_SPEC,
  CHANNEL_SEND_MESSAGE_SPEC,
  CHANNEL_SEND_FILE_SPEC,
];

export const CHANNEL_OUTBOUND_TOOL_NAMES = new Set(CHANNEL_OUTBOUND_TOOL_SPECS.map((spec) => spec.name));

function isUnattendedChannelSendAuthorized(
  store: Store,
  run: Run,
  matched: { channelId: string; chatId: string; chatType: string; pushSchedules: boolean },
): boolean {
  if (matched.chatType !== 'owner_dm') return false;
  // Manual "Run now" schedule trials and non-schedule unattended triggers (webhook, watcher,
  // wait_wake, proactive, detached async tasks, explicit unattended) never push autonomously.
  if (run.request.trigger === 'schedule_trial') return false;
  if (
    run.request.origin?.kind === 'webhook' ||
    run.request.origin?.kind === 'watcher' ||
    run.request.origin?.kind === 'wait_wake' ||
    run.request.origin?.unattended === true ||
    run.request.origin?.asyncTask === true ||
    run.request.detachFromParent === true ||
    run.request.trigger === 'proactive'
  ) {
    return false;
  }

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
  activeGrants?: readonly ReadGrantRow[];
  dataRoot?: string;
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

function enrichTargetCapabilities(target: ChannelOutboundTarget): ChannelOutboundTarget & {
  capabilities: ChannelTargetCapabilities;
} {
  return {
    ...target,
    capabilities: target.capabilities ?? resolveChannelTargetCapabilities(target.platform),
  };
}

function resolveOutboundThreadId(
  store: Store,
  run: Run,
  matched: { channelId: string; chatId: string },
): string | undefined {
  const origin = run.request.origin;
  if (
    origin?.kind === 'channel' &&
    origin.channelId === matched.channelId &&
    origin.chatId === matched.chatId &&
    typeof origin.threadId === 'string' &&
    origin.threadId.trim()
  ) {
    return origin.threadId.trim();
  }
  const sid = typeof run.request.target?.sessionId === 'string' ? run.request.target.sessionId.trim() : '';
  if (sid) {
    const session = store.get<Item & { purpose?: string; purposeRef?: string }>(STORE_TABLES.bot_sessions, sid);
    if (session?.purpose === 'channel') {
      const parsed = parseChannelDmPurposeRef(session.purposeRef);
      if (parsed && parsed.channelId === matched.channelId && parsed.chatId === matched.chatId && parsed.threadId) {
        return parsed.threadId;
      }
    }
  }
  return undefined;
}

async function readOutboundFileNoFollow(realPath: string, maxBytes: number, signal?: AbortSignal): Promise<Buffer> {
  const noFollowFlag = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
  const nonBlockFlag = typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0;
  let fh: FileHandle | undefined;
  try {
    fh = await open(realPath, fsConstants.O_RDONLY | noFollowFlag | nonBlockFlag);
    const st = await fh.stat();
    if (!st.isFile()) {
      throw new HostError('RESOURCE_UNREADABLE', { reason: 'Target path is not a regular file.' });
    }
    if (st.size <= 0) {
      throw new HostError('ATTACHMENT_EMPTY');
    }
    if (st.size > maxBytes) {
      throw new HostError('RESOURCE_TOO_LARGE', { size: st.size, maxBytes });
    }
    const chunks: Buffer[] = [];
    let totalRead = 0;
    while (true) {
      if (signal?.aborted) {
        throw new HostError('EXECUTION_CANCELLED');
      }
      const chunkSize = Math.min(OUTBOUND_FILE_READ_CHUNK_BYTES, maxBytes - totalRead + 1);
      const buf = Buffer.allocUnsafe(chunkSize);
      const { bytesRead } = await fh.read(buf, 0, chunkSize, null);
      if (bytesRead === 0) break;
      totalRead += bytesRead;
      if (totalRead > maxBytes) {
        throw new HostError('RESOURCE_TOO_LARGE', { size: totalRead, maxBytes });
      }
      chunks.push(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
    }
    if (totalRead === 0) {
      throw new HostError('ATTACHMENT_EMPTY');
    }
    return Buffer.concat(chunks, totalRead);
  } catch (err) {
    if (err instanceof HostError) throw err;
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ELOOP') {
      throw new HostError('RESOURCE_OUT_OF_SCOPE', { reason: 'Symlink target rejected by O_NOFOLLOW.' });
    }
    throw new HostError('RESOURCE_UNREADABLE', {
      reason: err instanceof Error ? err.message : String(err),
    });
  } finally {
    if (fh !== undefined) {
      await fh.close().catch(() => {
        // Best-effort descriptor cleanup.
      });
    }
  }
}

async function executeChannelSendFile(deps: ExecuteChannelOutboundDeps): Promise<Data> {
  const { execution, name, input, intent, principalPolicy, trustedAutoApprove, channelBridge, approve } = deps;
  const parsed = parseToolArguments(name, channelSendFileSchema, input, CHANNEL_SEND_FILE_SPEC.inputSchema);
  const targets = channelBridge!.listTargets().map(enrichTargetCapabilities);
  const matched = targets.find((t) => t.channelId === parsed.channelId && t.chatId === parsed.chatId);
  if (!matched) {
    throw new HostError('CHANNEL_TARGET_UNAUTHORIZED', {
      channelId: parsed.channelId,
      chatId: parsed.chatId,
      reason: 'Destination is not an authorized target of an enabled channel. Call channel_list_targets first.',
    });
  }
  if (!matched.capabilities.supportsMedia || typeof channelBridge!.sendFile !== 'function') {
    throw new HostError('CHANNEL_MEDIA_UNSUPPORTED', {
      channelId: matched.channelId,
      platform: matched.platform,
      reason: `Channel platform "${matched.platform}" does not support outbound file delivery.`,
    });
  }

  const maxBytes = matched.capabilities.maxMediaBytes ?? DEFAULT_MAX_OUTBOUND_FILE_BYTES;
  const preResolved = await resolveAuthorizedFileForExport(
    deps.store,
    execution,
    deps.activeGrants ?? [],
    parsed.path,
    principalPolicy,
    deps.dataRoot,
  );
  if (preResolved.bytes > maxBytes) {
    throw new HostError('RESOURCE_TOO_LARGE', { size: preResolved.bytes, maxBytes });
  }

  const previewName = (parsed.name ? basename(parsed.name) : basename(preResolved.realPath)).slice(0, 180) || 'file';
  const safeCaption = parsed.caption ? redactOutboundText(parsed.caption) : undefined;

  const run = execution.run;
  const isUnattendedOrFlow = run.request.executor.kind === 'flow' || shouldFailClosedOnApproval(run);

  if (isUnattendedOrFlow) {
    if (!isUnattendedChannelSendAuthorized(deps.store, run, matched)) {
      throw new HostError('CHANNEL_PUSH_NOT_PERMITTED', {
        channelId: matched.channelId,
        chatType: matched.chatType,
        reason:
          'Unattended/Flow autonomous IM delivery is only allowed to an owner DM explicitly authorized on the schedule or channel.',
      });
    }
  } else {
    // External IM group file exports always require explicit user confirmation even in Trusted mode.
    const requiresApproval =
      matched.chatType === 'group' ||
      shouldRequireToolApproval({
        approvalTier: CHANNEL_SEND_FILE_SPEC.approvalTier,
        trustedAutoApprove,
      });
    if (requiresApproval) {
      await approve(
        name,
        {
          platform: matched.platform,
          channelName: matched.channelName,
          destination: matched.label,
          chatType: matched.chatType,
          fileName: previewName,
          path: preResolved.relPath,
          bytes: preResolved.bytes,
          ...(safeCaption ? { captionPreview: safeCaption.slice(0, 240) } : {}),
        },
        {
          destinationOverride: `${matched.platform} · ${matched.label}`,
          sensitiveReason: 'EXTERNAL_CHANNEL_FILE_SEND_CONFIRMATION',
          riskLevel: matched.chatType === 'group' ? 'high' : 'medium',
          approvalType: 'external_channel',
        },
      );
    }
  }

  // Re-validate path resolution, boundaries, sensitive-file rules, and symlink checks AFTER approval
  // to close TOCTOU races between approval prompt and file descriptor open.
  const postResolved = await resolveAuthorizedFileForExport(
    deps.store,
    execution,
    deps.activeGrants ?? [],
    parsed.path,
    principalPolicy,
    deps.dataRoot,
  );
  if (postResolved.bytes > maxBytes) {
    throw new HostError('RESOURCE_TOO_LARGE', { size: postResolved.bytes, maxBytes });
  }

  const displayName = (parsed.name ? basename(parsed.name) : basename(postResolved.realPath)).slice(0, 180) || 'file';
  const classified = classifyAttachment(displayName);
  const mediaKind: 'image' | 'file' = classified.kind === 'image' ? 'image' : 'file';
  const threadId = resolveOutboundThreadId(deps.store, run, matched);

  const bytes = await readOutboundFileNoFollow(postResolved.realPath, maxBytes, execution.signal);
  intent();
  const sent = await channelBridge!.sendFile({
    channelId: matched.channelId,
    chatId: matched.chatId,
    bytes,
    fileName: displayName,
    mimeType: classified.mimeType,
    kind: mediaKind,
    ...(safeCaption ? { caption: safeCaption } : {}),
    runId: run.id,
    ...(threadId ? { threadId } : {}),
  });

  return {
    delivered: sent.delivered,
    channelId: sent.channelId,
    channelName: matched.channelName,
    platform: matched.platform,
    chatId: sent.chatId,
    chatType: matched.chatType,
    fileName: displayName,
    bytes: bytes.length,
    ...(sent.messageId ? { messageId: sent.messageId } : {}),
  };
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
  if (nonOwner || isExternalGroupChannel(execution.run) || isNativeGroupChatRun(execution.run)) {
    throw new HostError('TOOL_NOT_AVAILABLE', {
      toolName: name,
      reason: 'Only direct 1:1 host owner runs may use external IM channel delivery.',
    });
  }

  if (name === CHANNEL_LIST_TARGETS_SPEC.name) {
    const parsed = parseToolArguments(name, channelListTargetsSchema, input, CHANNEL_LIST_TARGETS_SPEC.inputSchema);
    const all = channelBridge.listTargets().map(enrichTargetCapabilities);
    const filtered = parsed.platform ? all.filter((t) => t.platform === parsed.platform) : all;
    intent();
    return {
      targets: filtered,
      count: filtered.length,
    };
  }

  if (name === CHANNEL_SEND_FILE_SPEC.name) {
    return executeChannelSendFile(deps);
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
  const isUnattendedOrFlow = run.request.executor.kind === 'flow' || shouldFailClosedOnApproval(run);

  const safeText = redactOutboundText(parsed.text);

  if (isUnattendedOrFlow) {
    if (!isUnattendedChannelSendAuthorized(deps.store, run, matched)) {
      throw new HostError('CHANNEL_PUSH_NOT_PERMITTED', {
        channelId: matched.channelId,
        chatType: matched.chatType,
        reason:
          'Unattended/Flow autonomous IM delivery is only allowed to an owner DM explicitly authorized on the schedule or channel.',
      });
    }
  } else if (
    matched.chatType === 'group' ||
    shouldRequireToolApproval({ approvalTier: CHANNEL_SEND_MESSAGE_SPEC.approvalTier, trustedAutoApprove })
  ) {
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

  const threadId = resolveOutboundThreadId(deps.store, run, matched);
  intent();
  const sent = await channelBridge.sendText({
    channelId: matched.channelId,
    chatId: matched.chatId,
    text: safeText,
    runId: run.id,
    ...(threadId ? { threadId } : {}),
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
