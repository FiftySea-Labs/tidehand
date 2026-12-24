/**
 * Built-in multi-BOT collaboration tools (`start_bot_task`, `start_side_task`,
 * `message_side_task`, `get_bot_task`, `cancel_bot_task`, `manage_group_chat`).
 */

import { formatHostError, HOST_ERROR_CODE_PATTERN, type HostErrorDetails } from '@tidehand/i18n';
import { z } from 'zod';
import { HostError, type Data, type Execution, type Handlers, type Item, type ObjectRef } from '../../shared/host';
import type { Run, RunErrorDetail, Runs, Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { getBotGrantMode, isBotWritable, OWNER_PRINCIPAL_ID, type PrincipalAclPolicy } from '../remote/acl';
import { shouldRequireToolApproval } from '../tools/approval-middleware';
import type { AttentionRecord } from '../runtime/attention';
import type { RuntimeRuns } from '../runtime/runs';
import { queryPendingAttentionRecords } from '../storage/indexed-queries';
import {
  buildPendingAttentionSummary,
  buildRunCurrentStepSummary,
  resolveRunLastActivityAt,
} from './bot-observability';
import type { Attachments } from './attachments';
import {
  appendRunReadFilePaths,
  cleanupUnboundHandoffFiles,
  finalizeStagedHandoffFiles,
  MAX_HANDOFF_FILES,
  mirrorChildDeliverablesToCaller,
  stageOutboundHandoffFiles,
  validateOutboundHandoffFiles,
  type DelegationArtifactSummary,
} from './delegation-artifacts';
import { extractLastFailedStepSummary, formatChildRunFailureForWakeup } from './delegation-error-format';
import type { Bots } from './bots';
import type { ReadGrantRow } from './workspace/path-policy';
import { digest, id, optionalText, terminal, text } from './common';
import type { createGroupChats } from './group-chats';
import type { createCalls } from './object-calls';
import { assertNoSecretFields, assertOwnerSettingsWrite } from './settings-tools';
import { defineBuiltinTool, parseToolArguments, type BuiltinToolSpec } from './tool-registry';
import { extractPreservedParentOrigin, formatDelegationSessionTitle, isExternalGroupChannel } from './trusted-policy';
import type { AsyncBotTaskRecord, PendingSideFollowUp } from './bot-collab-types';
import {
  AsyncWakeupCoalescer,
  countActiveEphemeralChildren,
  createSubagentRpcHandlers,
  finalizeAsyncSubagentWorktree,
  hasActiveAsyncSubagentWorktree,
  verifySettledAsyncSubagent,
} from './subagents';

export type { AsyncBotTaskRecord, PendingSideFollowUp };
import { isNonOwnerChannelOrigin, isNonOwnerRun, isUnattendedFailClosedRun } from './trusted-policy';
import { resolveDelegationScope, resolveDelegationSessionRef, resolveNonOwnerAclPolicy } from './trusted-policy';
import type { DelegationScope } from './trusted-policy';

const ASYNC_TASKS_TABLE = STORE_TABLES.async_bot_tasks;

function deriveLegacyTaskScopeKey(task: AsyncBotTaskRecord, runs: Runs): string {
  const parentRun = runs.get(task.parentRunId);
  if (parentRun) return resolveDelegationScope(parentRun).scopeKey;
  const origin = task.parentOrigin;
  if (origin?.kind === 'channel' && (origin.chatType === 'group' || origin.isOwner !== true)) {
    const sender = origin.isOwner === true ? 'owner' : (origin.senderId ?? '');
    return `ch:${digest([origin.channelId ?? '', origin.chatType ?? '', origin.chatId ?? '', sender]).slice(0, 16)}`;
  }
  const fromOrigin = typeof origin?.principalId === 'string' ? origin.principalId.trim() : '';
  return fromOrigin && fromOrigin !== OWNER_PRINCIPAL_ID ? `p:${fromOrigin}` : 'owner';
}

function canCallerAccessAsyncTask(
  task: AsyncBotTaskRecord,
  callerBotId: string,
  callerSessionId: string | undefined,
  callerScope: DelegationScope,
  isGroupChannel: boolean,
  runs: Runs,
): boolean {
  if (task.parentBotId !== callerBotId) return false;
  const taskScopeKey = task.callerScopeKey ?? deriveLegacyTaskScopeKey(task, runs);
  if (!callerScope.isIsolatedFromOwner && !isGroupChannel) return taskScopeKey === 'owner';
  return taskScopeKey === callerScope.scopeKey && (!callerSessionId || task.parentSessionId === callerSessionId);
}

const MAX_DELEGATION_WAKEUP_DEPTH = 2;
const READ_ONLY_SIDE_DEFAULT_MAX_CHARS = 4_000;
export const MAX_ACTIVE_SIDE_THREADS = 4;

type SteerableRuns = Runs & Partial<Pick<RuntimeRuns, 'steer'>>;

function buildSideTaskPrompt(body: string, readOnly: boolean, maxOutputChars?: number): string {
  if (!readOnly) return body;
  const max = maxOutputChars ?? READ_ONLY_SIDE_DEFAULT_MAX_CHARS;
  return `Respond within ${max} characters; read-only research mode — do not attempt edits or shell mutations.\n\n${body}`;
}

function assertSideThreadCapacity(store: Store, runs: Runs, parentBotId: string, parentSessionId?: string): void {
  const active = countActiveEphemeralChildren(store, runs, parentBotId, parentSessionId);
  if (active >= MAX_ACTIVE_SIDE_THREADS) {
    throw new HostError('SIDE_THREAD_LIMIT_EXCEEDED', { limit: MAX_ACTIVE_SIDE_THREADS, active });
  }
}

function persistSideThreadUserMessage(
  store: Store,
  botId: string,
  sessionId: string,
  messageId: string,
  runId: string,
  body: string,
): void {
  store.transaction(() => {
    if (store.get(STORE_TABLES.messages, messageId)) return;
    const s = store.get<Item & { botId: string; nextSeq?: number; updatedAt?: number }>(
      STORE_TABLES.bot_sessions,
      sessionId,
    );
    if (!s || s.botId !== botId) return;
    const seq = typeof s.nextSeq === 'number' && Number.isFinite(s.nextSeq) ? s.nextSeq : 1;
    const ts = Math.max(Date.now(), typeof s.updatedAt === 'number' ? s.updatedAt + 1 : 0);
    store.put(STORE_TABLES.bot_sessions, { ...s, nextSeq: seq + 1, updatedAt: ts });
    const msg = { id: messageId, botId, sessionId, seq, role: 'user', text: body, runId, createdAt: ts };
    store.put(STORE_TABLES.messages, msg);
  });
}

type SideThreadRunParams = {
  botId: string;
  caller: ObjectRef;
  parentRunId: string;
  parentSessionId?: string;
  requestId: string;
  callId: string;
  sessionId: string;
  text: string;
  readOnly: boolean;
  maxOutputChars?: number;
  historyScope?: number;
  parentOrigin: Data;
};

function launchSideThreadRun(store: Store, runs: Runs, p: SideThreadRunParams): Run {
  const effectiveReadOnly = p.readOnly || p.parentOrigin.readOnlyOnly === true;
  const messageId = `side-msg:${digest([p.requestId, 'user']).slice(0, 24)}`;
  const childRun = runs.start({
    requestId: p.requestId,
    trigger: 'object_call',
    executor: { kind: 'bot', id: p.botId },
    target: { sessionId: p.sessionId },
    input: {
      text: buildSideTaskPrompt(p.text, effectiveReadOnly, p.maxOutputChars),
      messageId,
      ...(p.historyScope !== undefined ? { historyScope: p.historyScope } : {}),
    },
    parentRunId: p.parentRunId,
    detachFromParent: true,
    origin: {
      ...p.parentOrigin,
      callId: p.callId,
      asyncTask: true,
      sideThread: true,
      ...(effectiveReadOnly ? { readOnlyOnly: true } : {}),
      caller: p.caller,
      ...(p.parentSessionId ? { parentSessionId: p.parentSessionId } : {}),
    },
  });
  persistSideThreadUserMessage(store, p.botId, p.sessionId, messageId, childRun.id, p.text);
  return childRun;
}

function extractParentTaskContext(run: Run): { wakeupDepth: number; preservedParentOrigin: Data } {
  const parentOrigin = run.request.origin ?? {};
  const d = parentOrigin.delegationWakeupDepth;
  const wakeupDepth = typeof d === 'number' && Number.isFinite(d) ? Math.max(0, Math.trunc(d)) : 0;
  const preservedParentOrigin: Data = {
    ...extractPreservedParentOrigin(parentOrigin),
    ...(isUnattendedFailClosedRun(run) ? { unattended: true } : {}),
  };
  return { wakeupDepth, preservedParentOrigin };
}

function resetTaskForFollowUp(
  record: AsyncBotTaskRecord,
  patch: Pick<AsyncBotTaskRecord, 'childSessionId' | 'childRunId' | 'parentRunId' | 'wakeupDepth' | 'pendingFollowUps'>,
): AsyncBotTaskRecord {
  const next: AsyncBotTaskRecord = { ...record, ...patch, status: 'running', updatedAt: Date.now() };
  const keys = 'endedAt durationMs resultExcerpt error errorDetail needsVerification reportedToSession wakeupRunId';
  for (const k of keys.split(' ') as Array<keyof AsyncBotTaskRecord>) delete next[k];
  return next;
}

function isBotSessionActive(store: Store, botId: string, sessionId?: string): boolean {
  if (!sessionId) return false;
  const bot = store.get<Item & { archived?: boolean }>(STORE_TABLES.bots, botId);
  const sess = store.get<Item & { botId?: string; archived?: boolean }>(STORE_TABLES.bot_sessions, sessionId);
  return Boolean(bot && !bot.archived && sess && sess.botId === botId && !sess.archived);
}

function clearPendingAndCancelTask(store: Store, runs: Runs, task: AsyncBotTaskRecord, onTerminal?: (r: Run) => void) {
  const c = runs.cancel(task.childRunId);
  if (onTerminal && terminal.has(c.status)) onTerminal(c);
  else {
    const patch = { ...task, status: c.status, pendingFollowUps: undefined, updatedAt: Date.now() };
    store.put<AsyncBotTaskRecord>(ASYNC_TASKS_TABLE, patch);
  }
  return { cancelled: true, taskId: task.id, childRunId: task.childRunId, status: c.status };
}

function optionalFailureFields(error?: string, errorDetail?: RunErrorDetail, needsVerification?: boolean) {
  const out: Pick<AsyncBotTaskRecord, 'error' | 'errorDetail' | 'needsVerification'> = {};
  if (error) out.error = error;
  if (errorDetail) out.errorDetail = errorDetail;
  if (needsVerification) out.needsVerification = true;
  return out;
}

function resolveTaskLiveTiming(task: AsyncBotTaskRecord, liveRun: Run | undefined, now: number) {
  const status = liveRun?.status ?? task.status;
  const isTerminal = terminal.has(status);
  const durationMs = liveRun?.endedAt !== undefined ? Math.max(0, liveRun.endedAt - task.createdAt) : task.durationMs;
  const elapsedMs = isTerminal
    ? (durationMs ?? Math.max(0, (task.endedAt ?? now) - task.createdAt))
    : Math.max(0, now - (liveRun?.startedAt ?? task.createdAt));
  return {
    status,
    isTerminal,
    durationMs,
    elapsedMs,
    error: liveRun?.error ?? task.error,
    errorDetail: liveRun?.errorDetail ?? task.errorDetail,
    needsVerification: liveRun?.needsVerification === true || task.needsVerification === true,
  };
}

async function trySteerActiveChildRun(runs: Runs, childRunId: string, textBody: string, requestId: string) {
  const steerFn = (runs as SteerableRuns).steer;
  if (typeof steerFn !== 'function') return false;
  try {
    const res: unknown = await steerFn(childRunId, { text: textBody, requestId });
    if (res === true || res === 'steered') return true;
    const rec = res && typeof res === 'object' ? (res as Data) : undefined;
    return rec?.delivery === 'steered' || rec?.steered === true || rec?.ok === true;
  } catch {
    // Fall back to queued follow-up run if live steering fails.
    return false;
  }
}

const trimmedText = (max: number, desc?: string) =>
  desc ? z.string().trim().min(1).max(max).describe(desc) : z.string().trim().min(1).max(max);
const optBool = (desc: string) => z.boolean().optional().describe(desc);
const optInt = (min: number, max: number, desc: string) => z.number().int().min(min).max(max).optional().describe(desc);
const MUTATE_ANNOTATIONS = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

export const startBotTaskSchema = z.strictObject({
  botId: trimmedText(200, 'Target active BOT ID from list_bots (cannot be your own BOT ID).'),
  request: trimmedText(24_000, 'Self-contained background task prompt for the target BOT.'),
  attachmentPaths: z
    .array(trimmedText(1024))
    .min(1)
    .max(MAX_HANDOFF_FILES)
    .optional()
    .describe('Optional workspace-relative/authorized file paths to hand off read-only (max 10 files, <= 50 MiB).'),
  notifyOnComplete: optBool('Automatically wake this conversation when done (default true).'),
});

export const startSideTaskSchema = z.strictObject({
  request: trimmedText(24_000, 'Self-contained parallel background task prompt for a side thread of this same BOT.'),
  title: trimmedText(80, 'Short label for the side thread.').optional(),
  readOnly: optBool('Read-only research mode (blocks edits, shell mutations, nested side tasks).'),
  maxOutputChars: optInt(500, 16_000, 'Max chars for completion summary (default 4000 in readOnly).'),
  notifyOnComplete: optBool('Wake this conversation when done (default true).'),
});

export const messageSideTaskSchema = z.strictObject({
  taskId: trimmedText(200, 'Side task ID returned by start_side_task.'),
  message: trimmedText(8_000, 'Follow-up instruction for the side thread.'),
  delivery: z.enum(['queue', 'steer']).default('queue').describe('Steer active run when supported, or queue/resume.'),
});

export const getBotTaskSchema = z.strictObject({
  taskId: trimmedText(200, 'Specific task ID; omit to list recent async tasks started by this BOT.').optional(),
  limit: optInt(1, 20, 'Max tasks returned when taskId is omitted (default 10).'),
});

export const cancelBotTaskSchema = z.strictObject({
  taskId: trimmedText(200, 'Async task ID from start_bot_task or get_bot_task.'),
});

export const manageGroupChatSchema = z.strictObject({
  action: z.enum(['list', 'create', 'update_members', 'send']).describe('Group chat action to perform.'),
  groupChatId: trimmedText(200, 'Target group chat ID (required for update_members and send).').optional(),
  name: trimmedText(120, 'Group chat display name (required for create).').optional(),
  memberBotIds: z.array(trimmedText(200)).min(2).max(12).optional().describe('2..12 active BOT IDs.'),
  text: trimmedText(16_000, 'Message text to post into the group chat (for send).').optional(),
});

export { extractPreservedParentOrigin };

const defineCollabTool = (
  spec: Omit<Parameters<typeof defineBuiltinTool>[0], 'domain' | 'exposure' | 'annotations'> & {
    annotations?: Parameters<typeof defineBuiltinTool>[0]['annotations'];
  },
): BuiltinToolSpec =>
  defineBuiltinTool({ domain: 'flow_bot', exposure: 'deferred', annotations: MUTATE_ANNOTATIONS, ...spec });

export const START_BOT_TASK_SPEC: BuiltinToolSpec = defineCollabTool({
  name: 'start_bot_task',
  description:
    'Start a non-blocking background task on another active specialist BOT and immediately return its taskId/childRunId. Automatically wakes up this BOT in the current conversation when finished unless notifyOnComplete is false (you can also check progress with get_bot_task or cancel with cancel_bot_task).',
  guidance:
    'Use start_bot_task instead of delegate_to_bot when launching long-running or parallel work across multiple specialist BOTs. When synthesizing completed results for the user, lead with items needing user decision, action, or attention (one line each), followed by at most 3 brief points on what is new, omitting routine checks that found nothing and unchanged "all OK" boilerplate unless a full report was requested.',
  searchAlias: 'start_bot_task async delegate background bot task 异步委托 后台派活 多bot并行',
  schema: startBotTaskSchema,
  approvalTier: 'L2_confirm',
});

export const GET_BOT_TASK_SPEC: BuiltinToolSpec = defineCollabTool({
  name: 'get_bot_task',
  description:
    'Check live status and result of an asynchronous BOT task (or list recent background tasks started by this BOT; read-only).',
  searchAlias: 'get_bot_task poll bot task status result 查看后台任务进度 异步任务结果',
  schema: getBotTaskSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
});

export const CANCEL_BOT_TASK_SPEC: BuiltinToolSpec = defineCollabTool({
  name: 'cancel_bot_task',
  description: 'Cancel an in-progress asynchronous background BOT task started by this BOT.',
  searchAlias: 'cancel_bot_task stop_bot_task interrupt_agent 取消后台任务 中断bot任务',
  schema: cancelBotTaskSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L2_confirm',
});

export const MANAGE_GROUP_CHAT_SPEC: BuiltinToolSpec = defineCollabTool({
  name: 'manage_group_chat',
  description:
    'List, create, update members of, or send a message to a multi-BOT collaborative group chat (owner 1:1 with confirmation for mutations).',
  guidance: 'Call list_bots first to get exact memberBotIds before creating or updating a collaborative group chat.',
  searchAlias: 'manage_group_chat create_channel group_chat 群聊 创建群聊 多bot群聊 管理群成员',
  schema: manageGroupChatSchema,
  approvalTier: 'L2_confirm',
});

export const START_SIDE_TASK_SPEC: BuiltinToolSpec = defineCollabTool({
  name: 'start_side_task',
  description:
    'Launch an isolated parallel background side thread on this same BOT (up to 4 concurrent side threads per conversation) and wake this conversation automatically when done.',
  guidance:
    'Use start_side_task when you want to run parallel research, checks, or drafts yourself in isolated context without blocking the main conversation.',
  searchAlias: 'start_side_task parallel side thread subtask background self delegate',
  schema: startSideTaskSchema,
  approvalTier: 'L0_auto',
});

export const MESSAGE_SIDE_TASK_SPEC: BuiltinToolSpec = defineCollabTool({
  name: 'message_side_task',
  description:
    'Send a follow-up message to an active or settled side thread started by start_side_task (steers when running or resumes the same side session).',
  searchAlias: 'message_side_task followup side thread steer resume worker',
  schema: messageSideTaskSchema,
  approvalTier: 'L0_auto',
});

export const BOT_COLLAB_TOOL_SPECS: readonly BuiltinToolSpec[] = [
  START_BOT_TASK_SPEC,
  START_SIDE_TASK_SPEC,
  MESSAGE_SIDE_TASK_SPEC,
  GET_BOT_TASK_SPEC,
  CANCEL_BOT_TASK_SPEC,
  MANAGE_GROUP_CHAT_SPEC,
];

export const BOT_COLLAB_TOOL_NAMES = new Set(BOT_COLLAB_TOOL_SPECS.map((spec) => spec.name));

export interface ExecuteBotCollabDeps {
  store: Store;
  runs: Runs;
  calls: ReturnType<typeof createCalls>;
  bots: () => Bots;
  groupChats?: ReturnType<typeof createGroupChats>;
  attachments?: Attachments;
  activeGrants?: readonly ReadGrantRow[];
  dataRoot?: string;
  execution: Execution;
  key: string;
  name: string;
  input: Data;
  intent: () => void;
  principalPolicy?: PrincipalAclPolicy;
  nonOwnerRun: boolean;
  trustedAutoApprove: boolean;
  approve: (
    toolName: string,
    previewPayload: Data,
    options?: {
      destinationOverride?: string;
      riskLevel?: 'low' | 'medium' | 'high';
      approvalType?: string;
      sessionScopeKey?: string;
      sessionScopeLabel?: string;
    },
  ) => Promise<void>;
}

export async function executeBotCollabTool(deps: ExecuteBotCollabDeps): Promise<Data> {
  const { store, runs, calls, bots, groupChats, attachments, activeGrants, dataRoot } = deps;
  const { execution, key, name, input, intent, principalPolicy, nonOwnerRun, trustedAutoApprove, approve } = deps;
  const run = execution.run;
  if (run.request.executor.kind !== 'bot') {
    throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
  }
  const callerBotId = run.request.executor.id;
  const callerSessionId =
    typeof run.request.target.sessionId === 'string' && run.request.target.sessionId.trim()
      ? run.request.target.sessionId.trim()
      : undefined;
  const callerScope = resolveDelegationScope(run);
  const isGroupChannel = isExternalGroupChannel(run);
  const isNativeGroupChat = run.request.origin?.isGroupChat === true || Boolean(run.request.target.groupChatId);
  const maybeApprove = async (
    approvalTier: BuiltinToolSpec['approvalTier'],
    previewPayload: Data,
    options: Parameters<ExecuteBotCollabDeps['approve']>[2],
    includeContextFlags = false,
  ) => {
    const req = { approvalTier, trustedAutoApprove, ...(includeContextFlags ? { nonOwnerRun, isGroupChannel } : {}) };
    if (shouldRequireToolApproval(req)) await approve(name, previewPayload, options);
  };
  const putTask = (record: AsyncBotTaskRecord) => store.put<AsyncBotTaskRecord>(ASYNC_TASKS_TABLE, record);
  const persistAsyncTaskRecord = (
    childRun: Run,
    fields: Pick<AsyncBotTaskRecord, 'targetBotId' | 'targetBotName' | 'requestSummary'> & Partial<AsyncBotTaskRecord>,
  ): AsyncBotTaskRecord => {
    const existing = store
      .list<AsyncBotTaskRecord>(ASYNC_TASKS_TABLE)
      .find((row) => row.childRunId === childRun.id && row.parentBotId === callerBotId);
    if (existing) return existing;
    const now = Date.now();
    return putTask({
      id: `task_${id()}`,
      parentBotId: callerBotId,
      ...(callerSessionId ? { parentSessionId: callerSessionId } : {}),
      parentRunId: run.id,
      ownerPrincipalId: callerScope.principalId,
      callerScopeKey: callerScope.scopeKey,
      childRunId: childRun.id,
      status: childRun.status,
      createdAt: now,
      updatedAt: now,
      ...fields,
    });
  };
  const findAccessibleTask = (taskId: string) => {
    const task = store.get<AsyncBotTaskRecord>(ASYNC_TASKS_TABLE, taskId);
    if (!task || !canCallerAccessAsyncTask(task, callerBotId, callerSessionId, callerScope, isGroupChannel, runs)) {
      throw new HostError('RUN_NOT_FOUND', { taskId });
    }
    return task;
  };
  const pendingAttentionRecords =
    name === GET_BOT_TASK_SPEC.name ? queryPendingAttentionRecords<AttentionRecord>(store) : [];
  const projectTask = (task: AsyncBotTaskRecord, liveRun: Run | undefined, now: number) => {
    const live = resolveTaskLiveTiming(task, liveRun, now);
    const pendingAttention = !live.isTerminal
      ? buildPendingAttentionSummary(store, task.childRunId, pendingAttentionRecords)
      : undefined;
    return {
      live,
      pendingAttention,
      base: {
        taskId: task.id,
        childRunId: task.childRunId,
        botId: task.targetBotId,
        botName: task.targetBotName,
        status: live.status,
        createdAt: task.createdAt,
        elapsedMs: live.elapsedMs,
        ...(pendingAttention ? { pendingAttention } : {}),
        ...optionalFailureFields(live.error, live.errorDetail, live.needsVerification),
      },
    };
  };

  // get_bot_task (L0 read-only)
  if (name === GET_BOT_TASK_SPEC.name) {
    const parsed = parseToolArguments(name, getBotTaskSchema, input, GET_BOT_TASK_SPEC.inputSchema);
    intent();
    const now = Date.now();
    if (parsed.taskId) {
      const task = findAccessibleTask(parsed.taskId);
      const liveRun = runs.get(task.childRunId);
      const { live, pendingAttention, base } = projectTask(task, liveRun, now);
      const lastActivityAt = resolveRunLastActivityAt(liveRun, task.updatedAt ?? task.createdAt);
      const currentStep = !live.isTerminal ? buildRunCurrentStepSummary(liveRun) : undefined;
      let artifacts = task.artifacts;
      if ((live.status === 'succeeded' || live.status === 'partial') && attachments && !artifacts?.length) {
        const mirrored = mirrorChildDeliverablesToCaller({
          store,
          attachments,
          childRunId: task.childRunId,
          callerBotId,
          callerSessionId,
          principalId: callerScope.principalId,
          allowHostAttachmentPaths: !callerScope.isIsolatedFromOwner && !isGroupChannel,
        });
        if (mirrored.artifacts.length > 0) artifacts = mirrored.artifacts;
      }
      if (artifacts?.length) appendRunReadFilePaths(execution, artifacts);
      const isWaiting =
        live.status === 'waiting_approval' || live.status === 'waiting_input' || Boolean(pendingAttention);
      const guidance = isWaiting
        ? 'This background task is paused waiting for user confirmation/input (see pendingAttention). Inform the user concisely what needs their action and end your turn — do not sleep-poll or inspect the app UI.'
        : !live.isTerminal && task.notifyOnComplete !== false
          ? 'This background task is still running and will automatically wake this conversation when it finishes. End your turn unless you have independent work to do now.'
          : undefined;
      const errorSummary =
        live.error && HOST_ERROR_CODE_PATTERN.test(live.error.trim())
          ? formatHostError(live.error.trim(), 'en', live.errorDetail as HostErrorDetails | undefined).message
          : undefined;
      const lastFailedStep =
        live.isTerminal && live.status !== 'succeeded' ? extractLastFailedStepSummary(liveRun) : undefined;
      return {
        task: {
          ...base,
          ...(lastActivityAt !== undefined ? { lastActivityAt } : {}),
          ...(liveRun?.endedAt !== undefined ? { endedAt: liveRun.endedAt, durationMs: live.durationMs } : {}),
          ...(currentStep ? { currentStep } : {}),
          ...(errorSummary ? { errorSummary } : {}),
          ...(lastFailedStep ? { lastFailedStep } : {}),
          ...(liveRun && terminal.has(liveRun.status) ? { result: liveRun.text.slice(0, 24_000) } : {}),
          ...(artifacts?.length ? { artifacts } : {}),
          ...(guidance ? { guidance } : {}),
        },
      };
    }

    const rows = store
      .list<AsyncBotTaskRecord>(ASYNC_TASKS_TABLE)
      .filter((row) => canCallerAccessAsyncTask(row, callerBotId, callerSessionId, callerScope, isGroupChannel, runs))
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, parsed.limit ?? 10)
      .map((task) => {
        const liveRun = runs.get(task.childRunId);
        const { base } = projectTask(task, liveRun, now);
        return {
          ...base,
          requestSummary: task.requestSummary,
          ...(task.artifacts?.length ? { artifactCount: task.artifacts.length } : {}),
          ...(liveRun && terminal.has(liveRun.status) && liveRun.text
            ? { resultExcerpt: liveRun.text.slice(0, 320) }
            : {}),
        };
      });
    return { tasks: rows, count: rows.length };
  }

  // start_side_task / message_side_task helpers
  const launchOwnSide = (p: Omit<SideThreadRunParams, 'botId' | 'caller' | 'parentRunId' | 'parentSessionId'>) =>
    launchSideThreadRun(store, runs, {
      botId: callerBotId,
      caller: run.request.executor,
      parentRunId: run.id,
      parentSessionId: callerSessionId,
      ...p,
    });

  if (name === START_SIDE_TASK_SPEC.name) {
    if (run.request.origin?.sideThread === true) {
      throw new HostError('SIDE_THREAD_NESTING_FORBIDDEN', {
        reason: 'Side threads cannot spawn nested side threads.',
      });
    }
    if (isNonOwnerRun(run, principalPolicy) || isGroupChannel || isNativeGroupChat) {
      throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name, reason: 'Owner 1:1 conversations only.' });
    }
    const parsed = parseToolArguments(name, startSideTaskSchema, input, START_SIDE_TASK_SPEC.inputSchema);
    assertSideThreadCapacity(store, runs, callerBotId, callerSessionId);
    const selfBot = bots().active(callerBotId);
    intent();
    const { wakeupDepth, preservedParentOrigin } = extractParentTaskContext(run);
    const readOnly =
      parsed.readOnly === true ||
      preservedParentOrigin.readOnlyOnly === true ||
      execution.prepared.metadata?.planMode === true;
    const maxOutputChars = parsed.maxOutputChars ?? (readOnly ? READ_ONLY_SIDE_DEFAULT_MAX_CHARS : undefined);
    const sideSessionId = bots().ensureSession(
      selfBot.id,
      'call',
      `side:${digest(key).slice(0, 16)}`,
      `Side Task · ${parsed.title?.trim() || parsed.request.slice(0, 48)}`,
    );
    const childRun = launchOwnSide({
      requestId: `side-task:${digest(key)}`,
      callId: key,
      sessionId: sideSessionId,
      text: parsed.request,
      readOnly,
      maxOutputChars,
      parentOrigin: preservedParentOrigin,
    });
    const taskRecord = persistAsyncTaskRecord(childRun, {
      targetBotId: selfBot.id,
      targetBotName: `${selfBot.name} (Side Thread)`,
      childSessionId: sideSessionId,
      readOnly,
      ...(maxOutputChars !== undefined ? { maxOutputChars } : {}),
      requestSummary: parsed.request.slice(0, 200),
      notifyOnComplete: parsed.notifyOnComplete !== false,
      wakeupDepth,
      isSideTask: true,
      taskKind: 'side_task',
      ...(Object.keys(preservedParentOrigin).length ? { parentOrigin: preservedParentOrigin } : {}),
    });
    return {
      started: true,
      isSideTask: true,
      taskId: taskRecord.id,
      childRunId: childRun.id,
      sessionId: sideSessionId,
      status: childRun.status,
      notifyOnComplete: taskRecord.notifyOnComplete !== false,
      ...(readOnly ? { readOnly: true } : {}),
      ...(maxOutputChars !== undefined ? { maxOutputChars } : {}),
    };
  }

  // message_side_task (steer active, non-destructively queue while active, or resume settled side thread)
  if (name === MESSAGE_SIDE_TASK_SPEC.name) {
    if (
      run.request.origin?.sideThread === true ||
      isNonOwnerRun(run, principalPolicy) ||
      isGroupChannel ||
      isNativeGroupChat
    ) {
      throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
    }
    const parsed = parseToolArguments(name, messageSideTaskSchema, input, MESSAGE_SIDE_TASK_SPEC.inputSchema);
    const record = store.get<AsyncBotTaskRecord>(ASYNC_TASKS_TABLE, parsed.taskId);
    if (
      record?.isSideTask !== true ||
      record.parentBotId !== callerBotId ||
      !callerSessionId ||
      record.parentSessionId !== callerSessionId ||
      !canCallerAccessAsyncTask(record, callerBotId, callerSessionId, callerScope, isGroupChannel, runs)
    ) {
      throw new HostError('NOT_FOUND', { taskId: parsed.taskId });
    }
    const latestChildRun = runs.get(record.childRunId);
    const rawSid = record.childSessionId ?? latestChildRun?.request.target.sessionId;
    const childSessionId = typeof rawSid === 'string' && rawSid.trim() ? rawSid.trim() : undefined;
    if (!childSessionId) throw new HostError('NOT_FOUND', { taskId: parsed.taskId });

    const childActive = Boolean(latestChildRun && !terminal.has(latestChildRun.status));
    const requestId = `side-msg:${digest(key)}`;
    if (!childActive) assertSideThreadCapacity(store, runs, callerBotId, callerSessionId);
    intent();
    if (
      childActive &&
      latestChildRun &&
      parsed.delivery === 'steer' &&
      (await trySteerActiveChildRun(runs, latestChildRun.id, parsed.message, requestId))
    ) {
      putTask({ ...record, childSessionId, updatedAt: Date.now() });
      return {
        ok: true,
        taskId: record.id,
        wakeKind: 'steered',
        childRunId: latestChildRun.id,
        sessionId: childSessionId,
      };
    }

    const { wakeupDepth, preservedParentOrigin } = extractParentTaskContext(run);
    const mergedParentOrigin: Data = { ...(record.parentOrigin ?? {}), ...preservedParentOrigin };
    const refreshedRecord = store.get<AsyncBotTaskRecord>(ASYNC_TASKS_TABLE, record.id) ?? record;
    const currentChildRun = runs.get(refreshedRecord.childRunId);
    if (currentChildRun && !terminal.has(currentChildRun.status)) {
      const existingQueue = refreshedRecord.pendingFollowUps ?? [];
      const followUp: PendingSideFollowUp = {
        text: parsed.message,
        createdAt: Date.now(),
        requestId,
        parentRunId: run.id,
        wakeupDepth,
        ...(Object.keys(mergedParentOrigin).length ? { parentOrigin: mergedParentOrigin } : {}),
      };
      const nextPending = existingQueue.some((i) => i.requestId === requestId)
        ? existingQueue
        : [...existingQueue, followUp];
      putTask({ ...refreshedRecord, childSessionId, pendingFollowUps: nextPending, updatedAt: Date.now() });
      const { id: taskId } = record;
      return {
        ok: true,
        taskId,
        wakeKind: 'queued',
        childRunId: refreshedRecord.childRunId,
        sessionId: childSessionId,
        queuedCount: nextPending.length,
      };
    }

    assertSideThreadCapacity(store, runs, callerBotId, callerSessionId);
    const nextRun = launchOwnSide({
      requestId,
      callId: record.id,
      sessionId: childSessionId,
      text: parsed.message,
      readOnly: refreshedRecord.readOnly === true,
      maxOutputChars: refreshedRecord.maxOutputChars,
      historyScope: 40,
      parentOrigin: mergedParentOrigin,
    });
    const nextRec = resetTaskForFollowUp(refreshedRecord, {
      childSessionId,
      childRunId: nextRun.id,
      parentRunId: run.id,
      wakeupDepth,
      pendingFollowUps: undefined,
    });
    putTask(nextRec);
    return { ok: true, taskId: record.id, wakeKind: 'resumed', childRunId: nextRun.id, sessionId: childSessionId };
  }

  // start_bot_task (asynchronous background BOT run)
  if (name === START_BOT_TASK_SPEC.name) {
    if (isGroupChannel || isNonOwnerChannelOrigin(run.request.origin))
      throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
    const parsed = parseToolArguments(name, startBotTaskSchema, input, START_BOT_TASK_SPEC.inputSchema);
    if (parsed.botId === callerBotId) throw new HostError('OBJECT_CALL_CYCLE', { botId: parsed.botId });
    const memberAcl = resolveNonOwnerAclPolicy(principalPolicy);
    if (nonOwnerRun && (!memberAcl || !isBotWritable(getBotGrantMode(memberAcl, parsed.botId)))) {
      throw new HostError('BOT_NOT_FOUND', { botId: parsed.botId });
    }
    const targetBot = bots().active(parsed.botId);
    const { id: tid, name: tname } = targetBot;
    const childRef: ObjectRef = { kind: 'bot', id: tid };
    calls.lineage(execution, childRef);
    if (parsed.attachmentPaths?.length && !attachments) {
      throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name, reason: 'Attachment storage unavailable.' });
    }
    const validated = parsed.attachmentPaths?.length
      ? await validateOutboundHandoffFiles({
          store,
          execution,
          activeGrants: activeGrants ?? [],
          attachmentPaths: parsed.attachmentPaths,
          principalPolicy,
          dataRoot,
        })
      : [];
    const attPreview = validated.length
      ? { attachments: validated.map((f) => ({ name: f.name, bytes: f.bytes })), attachmentCount: validated.length }
      : {};
    await maybeApprove(
      START_BOT_TASK_SPEC.approvalTier,
      { botId: tid, botName: tname, requestPreview: parsed.request.slice(0, 360), ...attPreview },
      {
        destinationOverride: `Background Delegation · ${tname}`,
        riskLevel: 'medium',
        approvalType: 'bot_collab',
        sessionScopeKey: `object_call:bot:${tid}`,
        sessionScopeLabel: `Delegate to BOT · ${tname}`,
      },
      true,
    );
    intent();
    const callerRec = store.get<Item & { name?: string }>(STORE_TABLES.bots, callerBotId);
    const callerBotName =
      typeof callerRec?.name === 'string' && callerRec.name.trim() ? callerRec.name.trim() : callerBotId;
    const { wakeupDepth, preservedParentOrigin } = extractParentTaskContext(run);
    const unattended = isUnattendedFailClosedRun(run);
    const callOwnership = callerScope.isIsolatedFromOwner
      ? { ownerPrincipalId: callerScope.principalId, visibility: 'private' as const }
      : undefined;
    const callSessionId = bots().ensureSession(
      tid,
      'call',
      resolveDelegationSessionRef(callerBotId, callerScope, unattended),
      formatDelegationSessionTitle('bot', callerBotName, unattended),
      callOwnership,
    );
    const staged =
      validated.length && attachments
        ? stageOutboundHandoffFiles({
            attachments,
            files: validated,
            targetBotId: tid,
            callerBotName,
            principalId: callerScope.principalId,
          })
        : [];
    let childRun: Run;
    try {
      childRun = runs.start({
        requestId: `async-task:${digest(key)}`,
        trigger: 'object_call',
        executor: childRef,
        target: { sessionId: callSessionId },
        input: { text: parsed.request },
        ...(staged.length ? { inputRefs: staged.map((m) => m.id) } : {}),
        parentRunId: run.id,
        detachFromParent: true,
        origin: {
          ...preservedParentOrigin,
          callId: key,
          asyncTask: true,
          caller: run.request.executor,
          ...(callerSessionId ? { parentSessionId: callerSessionId } : {}),
        },
      });
    } catch (err) {
      if (staged.length && attachments) cleanupUnboundHandoffFiles(attachments, tid, staged);
      throw err;
    }
    if (staged.length && attachments) {
      finalizeStagedHandoffFiles({
        attachments,
        targetBotId: tid,
        staged,
        acceptedInputRefs: childRun.request.inputRefs,
        sessionId: callSessionId,
        childRunId: childRun.id,
      });
    }
    const taskRecord = persistAsyncTaskRecord(childRun, {
      targetBotId: tid,
      targetBotName: tname,
      requestSummary: parsed.request.slice(0, 200),
      notifyOnComplete: parsed.notifyOnComplete !== false,
      wakeupDepth,
      ...(Object.keys(preservedParentOrigin).length ? { parentOrigin: preservedParentOrigin } : {}),
    });
    const notifyOnComplete = taskRecord.notifyOnComplete !== false;
    return {
      started: true,
      taskId: taskRecord.id,
      childRunId: childRun.id,
      botId: tid,
      botName: tname,
      status: childRun.status,
      notifyOnComplete,
    };
  }

  // cancel_bot_task
  if (name === CANCEL_BOT_TASK_SPEC.name) {
    const parsed = parseToolArguments(name, cancelBotTaskSchema, input, CANCEL_BOT_TASK_SPEC.inputSchema);
    const task = findAccessibleTask(parsed.taskId);
    const liveRun = runs.get(task.childRunId);
    if (liveRun && terminal.has(liveRun.status)) {
      intent();
      return { cancelled: false, alreadyTerminal: true, taskId: task.id, status: liveRun.status };
    }
    await maybeApprove(
      CANCEL_BOT_TASK_SPEC.approvalTier,
      { taskId: task.id, botName: task.targetBotName, childRunId: task.childRunId },
      { destinationOverride: `Cancel Task · ${task.targetBotName}`, riskLevel: 'low', approvalType: 'bot_collab' },
      true,
    );
    intent();
    return clearPendingAndCancelTask(store, runs, task);
  }

  // manage_group_chat
  if (!groupChats) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
  const parsed = parseToolArguments(name, manageGroupChatSchema, input, MANAGE_GROUP_CHAT_SPEC.inputSchema);
  if (parsed.action === 'list') {
    intent();
    const list = groupChats.handlers['groupChats.list']({
      includeArchived: false,
      ...(run.request.origin ? { origin: run.request.origin } : {}),
    }) as Array<Data>;
    const rows = list.map(({ id: gcId, name: gcName, memberBotIds, groupId }) => ({
      id: gcId,
      name: gcName,
      memberBotIds,
      ...(groupId ? { groupId } : {}),
    }));
    return { groupChats: rows, count: list.length };
  }
  assertNoSecretFields(input);
  assertOwnerSettingsWrite(store, run, nonOwnerRun, 'group_chat');
  const reqField = (val: string | undefined, field: string, reason = 'Required.'): string => {
    if (!val) throw new HostError('INVALID_FIELD', { field, reason });
    return val;
  };
  const requireMembers = (memberBotIds?: string[]): string[] => {
    if (!memberBotIds || memberBotIds.length < 2)
      throw new HostError('INVALID_FIELD', { field: 'memberBotIds', reason: 'At least 2 active BOT IDs required.' });
    for (const botId of memberBotIds) bots().active(botId);
    return memberBotIds;
  };
  const approveGc = (payload: Data, destinationOverride: string) =>
    maybeApprove(MANAGE_GROUP_CHAT_SPEC.approvalTier, payload, {
      destinationOverride,
      riskLevel: 'medium',
      approvalType: 'bot_collab',
    });

  if (parsed.action === 'create') {
    const gcName = reqField(parsed.name, 'name', 'Required for create.');
    const members = requireMembers(parsed.memberBotIds);
    await approveGc({ action: 'create', name: gcName, memberCount: members.length }, `Create Group Chat · ${gcName}`);
    intent();
    const saved = groupChats.handlers['groupChats.save']({ name: gcName, memberBotIds: members }) as Data;
    return { ok: true, action: 'create', groupChatId: String(saved.id ?? ''), groupChat: saved };
  }
  const gcId = reqField(parsed.groupChatId, 'groupChatId', parsed.action === 'send' ? 'Required for send.' : undefined);
  const existing = groupChats.handlers['groupChats.get']({ groupChatId: gcId }) as Data & {
    version?: number;
    name?: string;
    memberBotIds?: string[];
  };
  if (parsed.action === 'update_members') {
    const members = requireMembers(parsed.memberBotIds);
    const cur = Array.isArray(existing.memberBotIds) ? existing.memberBotIds : [];
    const [desiredSet, currentSet] = [new Set(members), new Set(cur)];
    await approveGc(
      { action: 'update_members', groupChatId: gcId, name: existing.name, memberCount: members.length },
      `Update Group Chat · ${existing.name ?? gcId}`,
    );
    intent();
    const updated = groupChats.handlers['groupChats.updateMembers']({
      groupChatId: gcId,
      expectedVersion: existing.version,
      addBotIds: members.filter((v) => !currentSet.has(v)),
      removeBotIds: cur.filter((v) => !desiredSet.has(v)),
    }) as Data;
    const memberBotIds = updated.memberBotIds ?? members;
    return { ok: true, action: 'update_members', groupChatId: gcId, memberBotIds, groupChat: updated };
  }
  const msgText = reqField(parsed.text, 'text', 'Required for send.');
  const sendPreview = { action: 'send', groupChatId: gcId, name: existing.name, textPreview: msgText.slice(0, 300) };
  await approveGc(sendPreview, `Group Chat · ${existing.name ?? gcId}`);
  intent();
  const sendReq = { groupChatId: gcId, requestId: `gc-tool:${digest(key)}`, text: msgText };
  return {
    ok: true,
    action: 'send',
    groupChatId: gcId,
    result: groupChats.handlers['groupChats.send'](sendReq) as Data,
  };
}

/**
 * Host RPC and run-settlement manager for asynchronous background BOT delegations (`async_bot_tasks`).
 * Automatically writes an idempotent inline result card back into the parent conversation when
 * a background delegation run settles.
 */
export function createBotTasksDomain(
  store: Store,
  runs: Runs,
  bots: Bots,
  attachments?: Attachments,
  options?: { readonly wakeupDebounceMs?: number; readonly wakeupMaxWaitMs?: number },
) {
  const coalescer = new AsyncWakeupCoalescer({
    store,
    runs,
    isSessionActive: (botId, sessionId) => isBotSessionActive(store, botId, sessionId),
    countActiveSiblings: (botId, sessionId, excludeTaskIds, batchId) =>
      store
        .list<AsyncBotTaskRecord>(ASYNC_TASKS_TABLE)
        .filter(
          (row) =>
            !excludeTaskIds.has(row.id) &&
            row.parentBotId === botId &&
            row.parentSessionId === sessionId &&
            (!batchId || row.batchId === batchId) &&
            !terminal.has(runs.get(row.childRunId)?.status ?? row.status),
        ).length,
    onWakeupDispatched: (taskIds, wakeupRunId) => {
      const now = Date.now();
      for (const tid of taskIds) {
        const existing = store.get<AsyncBotTaskRecord>(ASYNC_TASKS_TABLE, tid);
        if (!existing || existing.wakeupRunId) continue;
        store.put<AsyncBotTaskRecord>(ASYNC_TASKS_TABLE, {
          ...existing,
          wakeupRunId,
          updatedAt: now,
        });
      }
    },
    ...(options?.wakeupDebounceMs !== undefined ? { debounceMs: options.wakeupDebounceMs } : {}),
    ...(options?.wakeupMaxWaitMs !== undefined ? { maxWaitMs: options.wakeupMaxWaitMs } : {}),
  });

  function settleRun(run: Run): void {
    if (run.request.trigger !== 'object_call' || !terminal.has(run.status)) return;
    const matches = store.list<AsyncBotTaskRecord>(ASYNC_TASKS_TABLE).filter((row) => row.childRunId === run.id);
    if (!matches.length) return;
    const now = Date.now();
    const endedAt = run.endedAt ?? now;
    const error = typeof run.error === 'string' && run.error.trim() ? run.error.trim() : undefined;
    const failure = optionalFailureFields(error, run.errorDetail, run.needsVerification === true);

    for (const task of matches) {
      const limit =
        typeof task.maxOutputChars === 'number' && Number.isFinite(task.maxOutputChars)
          ? Math.max(500, Math.min(16_000, Math.trunc(task.maxOutputChars)))
          : READ_ONLY_SIDE_DEFAULT_MAX_CHARS;
      const trimmedText = run.text?.trim() ?? '';
      const resultExcerpt = trimmedText ? trimmedText.slice(0, Math.min(600, limit)) : undefined;
      const durationMs = Math.max(0, endedAt - task.createdAt);
      const mirrored =
        run.status === 'succeeded' || run.status === 'partial'
          ? mirrorChildDeliverablesToCaller({
              store,
              attachments,
              childRunId: task.childRunId,
              callerBotId: task.parentBotId,
              callerSessionId: task.parentSessionId,
              principalId: task.ownerPrincipalId ?? OWNER_PRINCIPAL_ID,
              allowHostAttachmentPaths: (task.callerScopeKey ?? deriveLegacyTaskScopeKey(task, runs)) === 'owner',
            })
          : { artifacts: [] as DelegationArtifactSummary[], mirroredMetas: [] };
      const artifacts = mirrored.artifacts.length > 0 ? mirrored.artifacts : task.artifacts;
      let reportedToSession = task.reportedToSession === true;
      if (task.parentSessionId && !reportedToSession) {
        bots.appendDelegationResult(
          task.parentBotId,
          task.parentSessionId,
          {
            taskId: task.id,
            childRunId: task.childRunId,
            targetBotId: task.targetBotId,
            targetBotName: task.targetBotName,
            status: run.status,
            requestSummary: task.requestSummary,
            ...(resultExcerpt ? { resultExcerpt } : {}),
            durationMs,
            ...failure,
          },
          mirrored.mirroredMetas.length ? mirrored.mirroredMetas : undefined,
        );
        reportedToSession = true;
      }
      // Drain queued side-thread follow-ups sequentially after the prior turn persists its assistant reply.
      const [nextFollowUp, ...restFollowUps] = task.pendingFollowUps ?? [];
      const childSessionId = task.childSessionId ?? run.request.target.sessionId;
      if (
        run.status !== 'cancelled' &&
        task.isSideTask === true &&
        nextFollowUp &&
        childSessionId &&
        isBotSessionActive(store, task.targetBotId, childSessionId)
      ) {
        try {
          const nextRun = launchSideThreadRun(store, runs, {
            botId: task.targetBotId,
            caller: { kind: 'bot', id: task.parentBotId },
            parentRunId: nextFollowUp.parentRunId,
            parentSessionId: task.parentSessionId,
            requestId: nextFollowUp.requestId,
            callId: task.id,
            sessionId: childSessionId,
            text: nextFollowUp.text,
            readOnly: task.readOnly === true,
            maxOutputChars: task.maxOutputChars,
            historyScope: 40,
            parentOrigin: { ...(task.parentOrigin ?? {}), ...(nextFollowUp.parentOrigin ?? {}) },
          });
          store.put<AsyncBotTaskRecord>(
            ASYNC_TASKS_TABLE,
            resetTaskForFollowUp(task, {
              childSessionId,
              childRunId: nextRun.id,
              parentRunId: nextFollowUp.parentRunId,
              wakeupDepth: nextFollowUp.wakeupDepth,
              pendingFollowUps: restFollowUps.length ? restFollowUps : undefined,
            }),
          );
          continue;
        } catch {
          // Fall through to normal settlement if queued follow-up cannot be launched.
        }
      }
      const deliveryCheckNote =
        task.taskKind === 'subagent' ? verifySettledAsyncSubagent(store, run, trimmedText, now) : '';

      // Persist terminal task state before enqueuing wakeup so coalescer counts & handlers see accurate state.
      store.put<AsyncBotTaskRecord>(ASYNC_TASKS_TABLE, {
        ...task,
        status: run.status,
        updatedAt: now,
        endedAt,
        durationMs,
        pendingFollowUps: undefined,
        ...(resultExcerpt ? { resultExcerpt } : {}),
        ...(artifacts?.length ? { artifacts } : {}),
        ...failure,
        ...(reportedToSession ? { reportedToSession: true } : {}),
        ...(task.wakeupRunId ? { wakeupRunId: task.wakeupRunId } : {}),
      });

      if (
        task.notifyOnComplete !== false &&
        task.parentSessionId &&
        !task.wakeupRunId &&
        run.status !== 'cancelled' &&
        (task.wakeupDepth ?? 0) < MAX_DELEGATION_WAKEUP_DEPTH &&
        isBotSessionActive(store, task.parentBotId, task.parentSessionId)
      ) {
        const outcomeBody =
          run.status === 'succeeded'
            ? trimmedText.slice(0, limit) || '(completed with no text output)'
            : formatChildRunFailureForWakeup(run, error);
        const artifactNote = artifacts?.length
          ? `\nDeliverable artifacts produced (read-only):\n${artifacts.map((a) => `- ${a.name} (${a.bytes} B)${a.readablePath ? ` -> ${a.readablePath}` : ''}`).join('\n')}`
          : '';
        const enqueueWakeup = (extraNote = '') => {
          const combinedNote = `${deliveryCheckNote}${extraNote}`;
          coalescer.enqueue(task.parentBotId, task.parentSessionId!, {
            taskId: task.id,
            childRunId: task.childRunId,
            targetBotId: task.targetBotId,
            targetBotName: task.targetBotName,
            requestSummary: task.requestSummary,
            status: run.status,
            outcomeBody,
            ...(artifactNote ? { artifactNote } : {}),
            ...(combinedNote ? { deliveryCheckNote: combinedNote } : {}),
            createdAt: task.createdAt,
            wakeupDepth: task.wakeupDepth ?? 0,
            parentOrigin: task.parentOrigin,
            ...(task.batchId ? { batchId: task.batchId } : {}),
          });
        };
        if (task.taskKind === 'subagent' && hasActiveAsyncSubagentWorktree(store, run.id)) {
          void finalizeAsyncSubagentWorktree(store, run, now).then(
            (wtNote) => enqueueWakeup(wtNote),
            () => enqueueWakeup(''),
          );
        } else {
          enqueueWakeup();
        }
      }
    }
  }

  const handlers: Handlers = {
    'botTasks.list': (input) => {
      const botId = text(input.botId, 'botId', 200);
      const sessionId = optionalText(input.sessionId, 'sessionId', 200);
      const rawLim = typeof input.limit === 'number' && Number.isFinite(input.limit) ? Math.trunc(input.limit) : 20;
      const now = Date.now();
      return store
        .list<AsyncBotTaskRecord>(ASYNC_TASKS_TABLE)
        .filter((row) => row.parentBotId === botId && (!sessionId || row.parentSessionId === sessionId))
        .map((task) => {
          const liveRun = runs.get(task.childRunId);
          const live = resolveTaskLiveTiming(task, liveRun, now);
          const endedAt = liveRun?.endedAt ?? task.endedAt;
          const excerpt =
            liveRun && terminal.has(liveRun.status) && liveRun.text?.trim()
              ? liveRun.text.trim().slice(0, 600)
              : task.resultExcerpt;
          const fail = optionalFailureFields(live.error, live.errorDetail, live.needsVerification);
          const stepObj = !live.isTerminal ? buildRunCurrentStepSummary(liveRun) : undefined;
          const currentStepSummary = stepObj?.label || stepObj?.name;
          const taskKind = task.taskKind ?? (task.isSideTask ? 'side_task' : 'bot_delegation');
          return {
            ...task,
            taskKind,
            status: live.status,
            ...(currentStepSummary ? { currentStepSummary } : {}),
            ...(endedAt !== undefined ? { endedAt } : {}),
            ...(live.durationMs !== undefined ? { durationMs: live.durationMs } : {}),
            ...(excerpt ? { resultExcerpt: excerpt } : {}),
            ...fail,
          };
        })
        .filter((task) => input.includeTerminal === true || !terminal.has(task.status))
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, Math.max(1, Math.min(50, rawLim)));
    },
    'botTasks.cancel': (input) => {
      const taskId = text(input.taskId ?? input.id, 'taskId', 200);
      const task = store.get<AsyncBotTaskRecord>(ASYNC_TASKS_TABLE, taskId);
      if (!task) throw new HostError('RUN_NOT_FOUND', { taskId });
      const liveRun = runs.get(task.childRunId);
      if (liveRun && terminal.has(liveRun.status)) {
        settleRun(liveRun);
        return { cancelled: false, alreadyTerminal: true, taskId, childRunId: task.childRunId, status: liveRun.status };
      }
      return clearPendingAndCancelTask(store, runs, task, settleRun);
    },
    ...createSubagentRpcHandlers(store, runs, coalescer),
  };
  return { handlers, settleRun, coalescer };
}
