/**
 * Built-in multi-BOT collaboration tools (`start_bot_task`, `start_side_task`,
 * `message_side_task`, `get_bot_task`, `cancel_bot_task`, `manage_group_chat`).
 */

import { formatHostError, HOST_ERROR_CODE_PATTERN, type HostErrorDetails } from '@tidehand/i18n';
import { z } from 'zod';
import {
  HostError,
  type Data,
  type Execution,
  type Handlers,
  type Item,
  type ObjectRef,
  type Run,
  type RunErrorDetail,
  type Runs,
  type Store,
} from '../../shared/host';
import { getBotGrantMode, isBotWritable, OWNER_PRINCIPAL_ID, type PrincipalAclPolicy } from '../remote/acl';
import { shouldRequireToolApproval } from '../tools/approval-middleware';
import type { AttentionRecord } from '../runtime/attention';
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
import {
  extractPreservedParentOrigin,
  formatDelegationSessionTitle,
  isExternalGroupChannel,
  isNonOwnerChannelOrigin,
  isNonOwnerRun,
  isUnattendedFailClosedRun,
  resolveDelegationScope,
  resolveDelegationSessionRef,
  resolveNonOwnerAclPolicy,
  type DelegationScope,
} from './trusted-policy';

const ASYNC_TASKS_TABLE = 'async_bot_tasks';

export type AsyncBotTaskRecord = Item & {
  id: string;
  parentBotId: string;
  parentSessionId?: string;
  parentRunId: string;
  ownerPrincipalId?: string;
  callerScopeKey?: string;
  targetBotId: string;
  targetBotName: string;
  childRunId: string;
  requestSummary: string;
  status: string;
  createdAt: number;
  updatedAt: number;
  endedAt?: number;
  durationMs?: number;
  resultExcerpt?: string;
  artifacts?: DelegationArtifactSummary[];
  error?: string;
  errorDetail?: RunErrorDetail;
  needsVerification?: boolean;
  reportedToSession?: boolean;
  notifyOnComplete?: boolean;
  wakeupRunId?: string;
  wakeupDepth?: number;
  parentOrigin?: Data;
  isSideTask?: boolean;
  childSessionId?: string;
  readOnly?: boolean;
  maxOutputChars?: number;
};

function deriveLegacyTaskScopeKey(task: AsyncBotTaskRecord, runs: Runs): string {
  const parentRun = runs.get(task.parentRunId);
  if (parentRun) return resolveDelegationScope(parentRun).scopeKey;
  const origin = task.parentOrigin;
  if (origin?.kind === 'channel') {
    const isGroup = origin.chatType === 'group';
    const isOwner = origin.isOwner === true;
    if (isGroup || !isOwner) {
      const chDigest = digest([
        origin.channelId ?? '',
        origin.chatType ?? '',
        origin.chatId ?? '',
        isOwner ? 'owner' : (origin.senderId ?? ''),
      ]).slice(0, 16);
      return `ch:${chDigest}`;
    }
  }
  const fromOrigin = origin?.principalId;
  if (typeof fromOrigin === 'string' && fromOrigin.trim() && fromOrigin.trim() !== OWNER_PRINCIPAL_ID) {
    return `p:${fromOrigin.trim()}`;
  }
  // Fail-closed for legacy rows without scope provenance: treat as host owner-owned.
  return 'owner';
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
  if (callerScope.isIsolatedFromOwner || isGroupChannel) {
    if (taskScopeKey !== callerScope.scopeKey) return false;
    if (callerSessionId && task.parentSessionId !== callerSessionId) return false;
    return true;
  }
  return taskScopeKey === 'owner';
}

const MAX_DELEGATION_WAKEUP_DEPTH = 2;
const READ_ONLY_SIDE_DEFAULT_MAX_CHARS = 4_000;
export const MAX_ACTIVE_SIDE_THREADS = 4;

type SteerableRuns = Runs & {
  steer?: (runId: string, payload: { text: string; requestId: string }) => Promise<unknown> | unknown;
};

function buildSideTaskPrompt(body: string, readOnly: boolean, maxOutputChars?: number): string {
  if (!readOnly) return body;
  const effectiveMax = maxOutputChars ?? READ_ONLY_SIDE_DEFAULT_MAX_CHARS;
  return `Respond within ${effectiveMax} characters; read-only research mode — do not attempt edits or shell mutations.\n\n${body}`;
}

function extractParentTaskContext(run: Run): { wakeupDepth: number; preservedParentOrigin: Data } {
  const parentOrigin = run.request.origin ?? {};
  const wakeupDepth =
    typeof parentOrigin.delegationWakeupDepth === 'number' && Number.isFinite(parentOrigin.delegationWakeupDepth)
      ? Math.max(0, Math.trunc(parentOrigin.delegationWakeupDepth))
      : 0;
  const preservedParentOrigin: Data = {
    ...extractPreservedParentOrigin(parentOrigin),
    ...(isUnattendedFailClosedRun(run) ? { unattended: true } : {}),
  };
  return { wakeupDepth, preservedParentOrigin };
}

function resetTaskForFollowUp(
  record: AsyncBotTaskRecord,
  patch: Pick<AsyncBotTaskRecord, 'childSessionId' | 'childRunId' | 'parentRunId' | 'wakeupDepth'>,
): AsyncBotTaskRecord {
  const next: AsyncBotTaskRecord = { ...record, ...patch, status: 'running', updatedAt: Date.now() };
  next.endedAt = undefined;
  next.durationMs = undefined;
  next.resultExcerpt = undefined;
  next.error = undefined;
  next.errorDetail = undefined;
  next.needsVerification = undefined;
  next.reportedToSession = undefined;
  next.wakeupRunId = undefined;
  return next;
}

function optionalFailureFields(
  error?: string,
  errorDetail?: RunErrorDetail,
  needsVerification?: boolean,
): Pick<AsyncBotTaskRecord, 'error' | 'errorDetail' | 'needsVerification'> {
  return {
    ...(error ? { error } : {}),
    ...(errorDetail ? { errorDetail } : {}),
    ...(needsVerification ? { needsVerification: true } : {}),
  };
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
    const res = await steerFn(childRunId, { text: textBody, requestId });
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
const MUTATE_ANNOTATIONS = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

export const startBotTaskSchema = z.strictObject({
  botId: trimmedText(200, 'Target active BOT ID from list_bots (cannot be your own BOT ID).'),
  request: trimmedText(24_000, 'Self-contained background task prompt for the target BOT.'),
  attachmentPaths: z
    .array(trimmedText(1024))
    .min(1)
    .max(MAX_HANDOFF_FILES)
    .optional()
    .describe(
      'Optional workspace-relative (or authorized) file paths from your own workspace to hand off read-only to the target BOT (max 10 files, <= 50 MiB total). Never pass credentials or sensitive files.',
    ),
  notifyOnComplete: z
    .boolean()
    .optional()
    .describe(
      'Automatically wake up this BOT in the current conversation when the background task finishes to synthesize results for the user (default true).',
    ),
});

export const startSideTaskSchema = z.strictObject({
  request: trimmedText(24_000, 'Self-contained parallel background task prompt for a side thread of this same BOT.'),
  title: trimmedText(80, 'Short label for the side thread.').optional(),
  readOnly: z
    .boolean()
    .optional()
    .describe('Read-only research mode (blocks edits, shell mutations, nested side tasks).'),
  maxOutputChars: z
    .number()
    .int()
    .min(500)
    .max(16_000)
    .optional()
    .describe('Optional max characters for the completion wakeup summary (defaults to 4000 in readOnly mode).'),
  notifyOnComplete: z.boolean().optional().describe('Wake this conversation when done (default true).'),
});

export const messageSideTaskSchema = z.strictObject({
  taskId: trimmedText(200, 'Side task ID returned by start_side_task.'),
  message: trimmedText(8_000, 'Follow-up instruction for the side thread.'),
  delivery: z
    .enum(['queue', 'steer'])
    .default('queue')
    .describe('Steer an active run when supported, or queue/resume.'),
});

export const getBotTaskSchema = z.strictObject({
  taskId: trimmedText(200, 'Specific task ID; omit to list recent async tasks started by this BOT.').optional(),
  limit: z.number().int().min(1).max(20).optional().describe('Max tasks returned when taskId is omitted (default 10).'),
});

export const cancelBotTaskSchema = z.strictObject({
  taskId: trimmedText(200, 'Async task ID from start_bot_task or get_bot_task.'),
});

export const manageGroupChatSchema = z.strictObject({
  action: z.enum(['list', 'create', 'update_members', 'send']).describe('Group chat action to perform.'),
  groupChatId: trimmedText(200, 'Target group chat ID (required for update_members and send).').optional(),
  name: trimmedText(120, 'Group chat display name (required for create).').optional(),
  memberBotIds: z
    .array(trimmedText(200))
    .min(2)
    .max(12)
    .optional()
    .describe('Ordered list of 2..12 active BOT IDs (for create or update_members).'),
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
  const persistAsyncTaskRecord = (
    childRun: Run,
    fields: Pick<
      AsyncBotTaskRecord,
      | 'targetBotId'
      | 'targetBotName'
      | 'requestSummary'
      | 'notifyOnComplete'
      | 'wakeupDepth'
      | 'parentOrigin'
      | 'isSideTask'
      | 'childSessionId'
      | 'readOnly'
      | 'maxOutputChars'
    >,
  ): AsyncBotTaskRecord => {
    const existingTask = store
      .list<AsyncBotTaskRecord>(ASYNC_TASKS_TABLE)
      .find((row) => row.childRunId === childRun.id && row.parentBotId === callerBotId);
    if (existingTask) return existingTask;
    const now = Date.now();
    return store.put<AsyncBotTaskRecord>(ASYNC_TASKS_TABLE, {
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

  // get_bot_task (L0 read-only)
  if (name === GET_BOT_TASK_SPEC.name) {
    const parsed = parseToolArguments(name, getBotTaskSchema, input, GET_BOT_TASK_SPEC.inputSchema);
    intent();
    const now = Date.now();
    const pendingAttentionRecords = queryPendingAttentionRecords<AttentionRecord>(store);
    if (parsed.taskId) {
      const task = store.get<AsyncBotTaskRecord>(ASYNC_TASKS_TABLE, parsed.taskId);
      if (!task || !canCallerAccessAsyncTask(task, callerBotId, callerSessionId, callerScope, isGroupChannel, runs)) {
        throw new HostError('RUN_NOT_FOUND', { taskId: parsed.taskId });
      }
      const liveRun = runs.get(task.childRunId);
      const live = resolveTaskLiveTiming(task, liveRun, now);
      const lastActivityAt = resolveRunLastActivityAt(liveRun, task.updatedAt ?? task.createdAt);
      const currentStep = !live.isTerminal ? buildRunCurrentStepSummary(liveRun) : undefined;
      const pendingAttention = !live.isTerminal
        ? buildPendingAttentionSummary(store, task.childRunId, pendingAttentionRecords)
        : undefined;
      const isWaiting =
        live.status === 'waiting_approval' || live.status === 'waiting_input' || Boolean(pendingAttention);
      const canMirrorDeliverables = live.status === 'succeeded' || live.status === 'partial';
      let artifacts = task.artifacts;
      if (canMirrorDeliverables && attachments && (!artifacts || artifacts.length === 0)) {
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
      if (artifacts && artifacts.length > 0) appendRunReadFilePaths(execution, artifacts);
      const guidance = isWaiting
        ? 'This background task is paused waiting for user confirmation/input (see pendingAttention). Inform the user concisely what needs their action and end your turn — do not sleep-poll or inspect the app UI.'
        : !live.isTerminal && task.notifyOnComplete !== false
          ? 'This background task is still running and will automatically wake this conversation when it finishes. End your turn unless you have independent work to do now.'
          : undefined;
      const taskErrorSummary =
        live.error && HOST_ERROR_CODE_PATTERN.test(live.error.trim())
          ? formatHostError(live.error.trim(), 'en', live.errorDetail as HostErrorDetails | undefined).message
          : undefined;
      const lastFailedStep =
        live.isTerminal && live.status !== 'succeeded' ? extractLastFailedStepSummary(liveRun) : undefined;
      return {
        task: {
          taskId: task.id,
          childRunId: task.childRunId,
          botId: task.targetBotId,
          botName: task.targetBotName,
          status: live.status,
          createdAt: task.createdAt,
          elapsedMs: live.elapsedMs,
          ...(lastActivityAt !== undefined ? { lastActivityAt } : {}),
          ...(liveRun?.endedAt !== undefined ? { endedAt: liveRun.endedAt, durationMs: live.durationMs } : {}),
          ...(currentStep ? { currentStep } : {}),
          ...(pendingAttention ? { pendingAttention } : {}),
          ...optionalFailureFields(live.error, live.errorDetail, live.needsVerification),
          ...(taskErrorSummary ? { errorSummary: taskErrorSummary } : {}),
          ...(lastFailedStep ? { lastFailedStep } : {}),
          ...(liveRun && terminal.has(liveRun.status) ? { result: liveRun.text.slice(0, 24_000) } : {}),
          ...(artifacts && artifacts.length > 0 ? { artifacts } : {}),
          ...(guidance ? { guidance } : {}),
        },
      };
    }

    const limit = parsed.limit ?? 10;
    const rows = store
      .list<AsyncBotTaskRecord>(ASYNC_TASKS_TABLE)
      .filter((row) => canCallerAccessAsyncTask(row, callerBotId, callerSessionId, callerScope, isGroupChannel, runs))
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit)
      .map((task) => {
        const liveRun = runs.get(task.childRunId);
        const live = resolveTaskLiveTiming(task, liveRun, now);
        const pendingAttention = !live.isTerminal
          ? buildPendingAttentionSummary(store, task.childRunId, pendingAttentionRecords)
          : undefined;
        return {
          taskId: task.id,
          childRunId: task.childRunId,
          botId: task.targetBotId,
          botName: task.targetBotName,
          status: live.status,
          requestSummary: task.requestSummary,
          createdAt: task.createdAt,
          elapsedMs: live.elapsedMs,
          ...(pendingAttention ? { pendingAttention } : {}),
          ...(task.artifacts && task.artifacts.length > 0 ? { artifactCount: task.artifacts.length } : {}),
          ...optionalFailureFields(live.error, live.errorDetail, live.needsVerification),
          ...(liveRun && terminal.has(liveRun.status) && liveRun.text
            ? { resultExcerpt: liveRun.text.slice(0, 320) }
            : {}),
        };
      });
    return { tasks: rows, count: rows.length };
  }

  const startSideThreadRun = (params: {
    requestId: string;
    callId: string;
    sessionId: string;
    text: string;
    readOnly: boolean;
    maxOutputChars?: number;
    historyScope?: number;
    parentOrigin: Data;
  }) =>
    runs.start({
      requestId: params.requestId,
      trigger: 'object_call',
      executor: { kind: 'bot', id: callerBotId },
      target: { sessionId: params.sessionId },
      input: {
        text: buildSideTaskPrompt(params.text, params.readOnly, params.maxOutputChars),
        ...(params.historyScope !== undefined ? { historyScope: params.historyScope } : {}),
      },
      parentRunId: run.id,
      detachFromParent: true,
      origin: {
        callId: params.callId,
        asyncTask: true,
        sideThread: true,
        ...(params.readOnly ? { readOnlyOnly: true } : {}),
        caller: run.request.executor,
        ...(callerSessionId ? { parentSessionId: callerSessionId } : {}),
        ...params.parentOrigin,
      },
    });

  // start_side_task (same-BOT parallel isolated side thread)
  if (name === START_SIDE_TASK_SPEC.name) {
    if (run.request.origin?.sideThread === true) {
      throw new HostError('SIDE_THREAD_NESTING_FORBIDDEN', {
        reason: 'Side threads cannot spawn nested side threads.',
      });
    }
    if (isNonOwnerRun(run, principalPolicy) || isGroupChannel || isNativeGroupChat) {
      throw new HostError('TOOL_NOT_AVAILABLE', {
        toolName: name,
        reason: 'Parallel side threads are only available in owner 1:1 conversations.',
      });
    }
    const parsed = parseToolArguments(name, startSideTaskSchema, input, START_SIDE_TASK_SPEC.inputSchema);
    const activeSideCount = store
      .list<AsyncBotTaskRecord>(ASYNC_TASKS_TABLE)
      .filter(
        (row) =>
          row.isSideTask === true &&
          row.parentBotId === callerBotId &&
          (!callerSessionId || row.parentSessionId === callerSessionId) &&
          !terminal.has(runs.get(row.childRunId)?.status ?? row.status),
      ).length;
    if (activeSideCount >= MAX_ACTIVE_SIDE_THREADS) {
      throw new HostError('SIDE_THREAD_LIMIT_EXCEEDED', { limit: MAX_ACTIVE_SIDE_THREADS, active: activeSideCount });
    }
    const selfBot = bots().active(callerBotId);
    intent();
    const { wakeupDepth, preservedParentOrigin } = extractParentTaskContext(run);
    const readOnly = parsed.readOnly === true;
    const maxOutputChars = parsed.maxOutputChars ?? (readOnly ? READ_ONLY_SIDE_DEFAULT_MAX_CHARS : undefined);
    const sideLabel = parsed.title?.trim() || parsed.request.slice(0, 48);
    const sideSessionId = bots().ensureSession(
      selfBot.id,
      'call',
      `side:${digest(key).slice(0, 16)}`,
      `Side Task · ${sideLabel}`,
    );
    const childRun = startSideThreadRun({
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

  // message_side_task (steer active or resume settled side thread)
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
      !record ||
      record.isSideTask !== true ||
      record.parentBotId !== callerBotId ||
      !callerSessionId ||
      record.parentSessionId !== callerSessionId ||
      !canCallerAccessAsyncTask(record, callerBotId, callerSessionId, callerScope, isGroupChannel, runs)
    ) {
      throw new HostError('NOT_FOUND', { taskId: parsed.taskId });
    }
    const latestChildRun = runs.get(record.childRunId);
    const rawChildSessionId = record.childSessionId ?? latestChildRun?.request.target.sessionId;
    const childSessionId =
      typeof rawChildSessionId === 'string' && rawChildSessionId.trim() ? rawChildSessionId.trim() : undefined;
    if (!childSessionId) throw new HostError('NOT_FOUND', { taskId: parsed.taskId });

    const childActive = Boolean(latestChildRun && !terminal.has(latestChildRun.status));
    intent();
    const requestId = `side-msg:${digest(key)}`;
    if (childActive && latestChildRun && parsed.delivery === 'steer') {
      if (await trySteerActiveChildRun(runs, latestChildRun.id, parsed.message, requestId)) {
        store.put<AsyncBotTaskRecord>(ASYNC_TASKS_TABLE, { ...record, childSessionId, updatedAt: Date.now() });
        return {
          ok: true,
          taskId: record.id,
          wakeKind: 'steered',
          childRunId: latestChildRun.id,
          sessionId: childSessionId,
        };
      }
    }

    const { wakeupDepth, preservedParentOrigin } = extractParentTaskContext(run);
    const nextRun = startSideThreadRun({
      requestId,
      callId: record.id,
      sessionId: childSessionId,
      text: parsed.message,
      readOnly: record.readOnly === true,
      maxOutputChars: record.maxOutputChars,
      historyScope: 40,
      parentOrigin: { ...(record.parentOrigin ?? {}), ...preservedParentOrigin },
    });
    store.put<AsyncBotTaskRecord>(
      ASYNC_TASKS_TABLE,
      resetTaskForFollowUp(record, { childSessionId, childRunId: nextRun.id, parentRunId: run.id, wakeupDepth }),
    );
    const wakeKind = childActive ? 'queued' : 'resumed';
    return { ok: true, taskId: record.id, wakeKind, childRunId: nextRun.id, sessionId: childSessionId };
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
    const childRef: ObjectRef = { kind: 'bot', id: targetBot.id };
    calls.lineage(execution, childRef);

    const hasAttachments = Boolean(parsed.attachmentPaths?.length);
    if (hasAttachments && !attachments) {
      throw new HostError('TOOL_NOT_AVAILABLE', {
        toolName: name,
        reason: 'Attachment storage is unavailable for cross-BOT file handoff.',
      });
    }
    const validatedHandoffFiles = hasAttachments
      ? await validateOutboundHandoffFiles({
          store,
          execution,
          activeGrants: activeGrants ?? [],
          attachmentPaths: parsed.attachmentPaths!,
          principalPolicy,
          dataRoot,
        })
      : [];

    await maybeApprove(
      START_BOT_TASK_SPEC.approvalTier,
      {
        botId: targetBot.id,
        botName: targetBot.name,
        requestPreview: parsed.request.slice(0, 360),
        ...(validatedHandoffFiles.length > 0
          ? {
              attachments: validatedHandoffFiles.map((f) => ({ name: f.name, bytes: f.bytes })),
              attachmentCount: validatedHandoffFiles.length,
            }
          : {}),
      },
      {
        destinationOverride: `Background Delegation · ${targetBot.name}`,
        riskLevel: 'medium',
        approvalType: 'bot_collab',
        sessionScopeKey: `object_call:bot:${targetBot.id}`,
        sessionScopeLabel: `Delegate to BOT · ${targetBot.name}`,
      },
      true,
    );

    intent();
    const callerBotRecord = store.get<Item & { name?: string }>('bots', callerBotId);
    const callerBotName =
      typeof callerBotRecord?.name === 'string' && callerBotRecord.name.trim()
        ? callerBotRecord.name.trim()
        : callerBotId;
    const { wakeupDepth, preservedParentOrigin } = extractParentTaskContext(run);
    const isUnattendedParent = isUnattendedFailClosedRun(run);
    const callOwnership = callerScope.isIsolatedFromOwner
      ? { ownerPrincipalId: callerScope.principalId, visibility: 'private' as const }
      : undefined;
    const callSessionId = bots().ensureSession(
      targetBot.id,
      'call',
      resolveDelegationSessionRef(callerBotId, callerScope, isUnattendedParent),
      formatDelegationSessionTitle('bot', callerBotName, isUnattendedParent),
      callOwnership,
    );
    const stagedHandoff =
      validatedHandoffFiles.length > 0 && attachments
        ? stageOutboundHandoffFiles({
            attachments,
            files: validatedHandoffFiles,
            targetBotId: targetBot.id,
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
        ...(stagedHandoff.length > 0 ? { inputRefs: stagedHandoff.map((m) => m.id) } : {}),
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
      if (stagedHandoff.length > 0 && attachments) cleanupUnboundHandoffFiles(attachments, targetBot.id, stagedHandoff);
      throw err;
    }
    if (stagedHandoff.length > 0 && attachments) {
      finalizeStagedHandoffFiles({
        attachments,
        targetBotId: targetBot.id,
        staged: stagedHandoff,
        acceptedInputRefs: childRun.request.inputRefs,
        sessionId: callSessionId,
        childRunId: childRun.id,
      });
    }
    const taskRecord = persistAsyncTaskRecord(childRun, {
      targetBotId: targetBot.id,
      targetBotName: targetBot.name,
      requestSummary: parsed.request.slice(0, 200),
      notifyOnComplete: parsed.notifyOnComplete !== false,
      wakeupDepth,
      ...(Object.keys(preservedParentOrigin).length ? { parentOrigin: preservedParentOrigin } : {}),
    });
    return {
      started: true,
      taskId: taskRecord.id,
      childRunId: childRun.id,
      botId: targetBot.id,
      botName: targetBot.name,
      status: childRun.status,
      notifyOnComplete: taskRecord.notifyOnComplete !== false,
    };
  }

  // cancel_bot_task
  if (name === CANCEL_BOT_TASK_SPEC.name) {
    const parsed = parseToolArguments(name, cancelBotTaskSchema, input, CANCEL_BOT_TASK_SPEC.inputSchema);
    const task = store.get<AsyncBotTaskRecord>(ASYNC_TASKS_TABLE, parsed.taskId);
    if (!task || !canCallerAccessAsyncTask(task, callerBotId, callerSessionId, callerScope, isGroupChannel, runs)) {
      throw new HostError('RUN_NOT_FOUND', { taskId: parsed.taskId });
    }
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
    const cancelled = runs.cancel(task.childRunId);
    store.put<AsyncBotTaskRecord>(ASYNC_TASKS_TABLE, { ...task, status: cancelled.status, updatedAt: Date.now() });
    return { cancelled: true, taskId: task.id, childRunId: task.childRunId, status: cancelled.status };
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
    const groupChatRows = list.map((gc) => ({
      id: gc.id,
      name: gc.name,
      memberBotIds: gc.memberBotIds,
      ...(gc.groupId ? { groupId: gc.groupId } : {}),
    }));
    return { groupChats: groupChatRows, count: list.length };
  }

  assertNoSecretFields(input);
  assertOwnerSettingsWrite(store, run, nonOwnerRun, 'group_chat');
  const requireMembers = (memberBotIds?: string[]): string[] => {
    if (!memberBotIds || memberBotIds.length < 2) {
      throw new HostError('INVALID_FIELD', { field: 'memberBotIds', reason: 'At least 2 active BOT IDs required.' });
    }
    for (const botId of memberBotIds) bots().active(botId);
    return memberBotIds;
  };
  const groupChatApproval = (destinationOverride: string) => ({
    destinationOverride,
    riskLevel: 'medium' as const,
    approvalType: 'bot_collab',
  });

  if (parsed.action === 'create') {
    if (!parsed.name) throw new HostError('INVALID_FIELD', { field: 'name', reason: 'Required for create.' });
    const members = requireMembers(parsed.memberBotIds);
    await maybeApprove(
      MANAGE_GROUP_CHAT_SPEC.approvalTier,
      { action: 'create', name: parsed.name, memberCount: members.length },
      groupChatApproval(`Create Group Chat · ${parsed.name}`),
    );
    intent();
    const saved = groupChats.handlers['groupChats.save']({ name: parsed.name, memberBotIds: members }) as Data;
    return { ok: true, action: 'create', groupChatId: String(saved.id ?? ''), groupChat: saved };
  }

  if (parsed.action === 'update_members') {
    if (!parsed.groupChatId) throw new HostError('INVALID_FIELD', { field: 'groupChatId', reason: 'Required.' });
    const members = requireMembers(parsed.memberBotIds);
    const existing = groupChats.handlers['groupChats.get']({ groupChatId: parsed.groupChatId }) as Data & {
      version?: number;
      name?: string;
      memberBotIds?: string[];
    };
    const currentMembers = Array.isArray(existing.memberBotIds) ? existing.memberBotIds : [];
    const desiredSet = new Set(members);
    const currentSet = new Set(currentMembers);
    const addBotIds = members.filter((idVal) => !currentSet.has(idVal));
    const removeBotIds = currentMembers.filter((idVal) => !desiredSet.has(idVal));
    await maybeApprove(
      MANAGE_GROUP_CHAT_SPEC.approvalTier,
      { action: 'update_members', groupChatId: parsed.groupChatId, name: existing.name, memberCount: members.length },
      groupChatApproval(`Update Group Chat · ${existing.name ?? parsed.groupChatId}`),
    );
    intent();
    const updated = groupChats.handlers['groupChats.updateMembers']({
      groupChatId: parsed.groupChatId,
      expectedVersion: existing.version,
      addBotIds,
      removeBotIds,
    }) as Data;
    return {
      ok: true,
      action: 'update_members',
      groupChatId: parsed.groupChatId,
      memberBotIds: updated.memberBotIds ?? members,
      groupChat: updated,
    };
  }

  // action === 'send'
  if (!parsed.groupChatId) throw new HostError('INVALID_FIELD', { field: 'groupChatId', reason: 'Required for send.' });
  if (!parsed.text) throw new HostError('INVALID_FIELD', { field: 'text', reason: 'Required for send.' });
  const existing = groupChats.handlers['groupChats.get']({ groupChatId: parsed.groupChatId }) as Data & {
    name?: string;
  };
  await maybeApprove(
    MANAGE_GROUP_CHAT_SPEC.approvalTier,
    { action: 'send', groupChatId: parsed.groupChatId, name: existing.name, textPreview: parsed.text.slice(0, 300) },
    groupChatApproval(`Group Chat · ${existing.name ?? parsed.groupChatId}`),
  );
  intent();
  const sent = groupChats.handlers['groupChats.send']({
    groupChatId: parsed.groupChatId,
    requestId: `gc-tool:${digest(key)}`,
    text: parsed.text,
  }) as Data;
  return { ok: true, action: 'send', groupChatId: parsed.groupChatId, result: sent };
}

/**
 * Host RPC and run-settlement manager for asynchronous background BOT delegations (`async_bot_tasks`).
 * Automatically writes an idempotent inline result card back into the parent conversation when
 * a background delegation run settles.
 */
export function createBotTasksDomain(store: Store, runs: Runs, bots: Bots, attachments?: Attachments) {
  function settleRun(run: Run): void {
    if (run.request.trigger !== 'object_call' || !terminal.has(run.status)) return;
    const matches = store.list<AsyncBotTaskRecord>(ASYNC_TASKS_TABLE).filter((row) => row.childRunId === run.id);
    if (!matches.length) return;

    const now = Date.now();
    const endedAt = run.endedAt ?? now;
    const error = typeof run.error === 'string' && run.error.trim() ? run.error.trim() : undefined;
    const errorDetail = run.errorDetail;
    const needsVerification = run.needsVerification === true;

    for (const task of matches) {
      const wakeupOutputLimit =
        typeof task.maxOutputChars === 'number' && Number.isFinite(task.maxOutputChars)
          ? Math.max(500, Math.min(16_000, Math.trunc(task.maxOutputChars)))
          : READ_ONLY_SIDE_DEFAULT_MAX_CHARS;
      const resultExcerpt = run.text?.trim() ? run.text.trim().slice(0, Math.min(600, wakeupOutputLimit)) : undefined;
      const durationMs = Math.max(0, endedAt - task.createdAt);
      const taskScopeKey = task.callerScopeKey ?? deriveLegacyTaskScopeKey(task, runs);
      const allowHostAttachmentPaths = taskScopeKey === 'owner';
      const mirrored =
        run.status === 'succeeded' || run.status === 'partial'
          ? mirrorChildDeliverablesToCaller({
              store,
              attachments,
              childRunId: task.childRunId,
              callerBotId: task.parentBotId,
              callerSessionId: task.parentSessionId,
              principalId: task.ownerPrincipalId ?? OWNER_PRINCIPAL_ID,
              allowHostAttachmentPaths,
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
            ...optionalFailureFields(error, errorDetail, needsVerification),
          },
          mirrored.mirroredMetas.length > 0 ? mirrored.mirroredMetas : undefined,
        );
        reportedToSession = true;
      }
      let wakeupRunId = task.wakeupRunId;
      const shouldWakeParent =
        task.notifyOnComplete !== false &&
        Boolean(task.parentSessionId) &&
        !wakeupRunId &&
        run.status !== 'cancelled' &&
        (task.wakeupDepth ?? 0) < MAX_DELEGATION_WAKEUP_DEPTH;

      if (shouldWakeParent && task.parentSessionId) {
        const parentBot = store.get<Item & { archived?: boolean }>('bots', task.parentBotId);
        const parentSession = store.get<Item & { botId?: string; archived?: boolean }>(
          'bot_sessions',
          task.parentSessionId,
        );
        const parentActive =
          parentBot &&
          !parentBot.archived &&
          parentSession &&
          parentSession.botId === task.parentBotId &&
          !parentSession.archived;
        if (parentActive) {
          const remainingSiblings = store
            .list<AsyncBotTaskRecord>(ASYNC_TASKS_TABLE)
            .filter(
              (row) =>
                row.id !== task.id &&
                row.parentBotId === task.parentBotId &&
                row.parentSessionId === task.parentSessionId &&
                !terminal.has(runs.get(row.childRunId)?.status ?? row.status),
            ).length;
          const fullOutput = run.text?.trim() ? run.text.trim().slice(0, wakeupOutputLimit) : '';
          const outcomeBody =
            run.status === 'succeeded'
              ? fullOutput || '(completed with no text output)'
              : formatChildRunFailureForWakeup(run, error);
          const artifactNote = artifacts?.length
            ? `\nDeliverable artifacts produced (read-only):\n${artifacts
                .map((a) => `- ${a.name} (${a.bytes} B)${a.readablePath ? ` -> ${a.readablePath}` : ''}`)
                .join('\n')}`
            : '';
          const siblingNote = remainingSiblings
            ? `\nNote: ${remainingSiblings} other background task(s) are still running in this conversation; summarize what is ready now without inventing pending results.`
            : '';
          const wakeupInstruction =
            `Background task "${task.requestSummary}" delegated to ${task.targetBotName} has finished (status: ${run.status}).\n\n` +
            `Result:\n${outcomeBody}${artifactNote}${siblingNote}\n\n` +
            'Synthesize this result concisely for the user in this conversation: lead with items requiring user decision, action, or attention (one line each), followed by at most 3 brief points on what is new or produced. Omit routine checks that found nothing and unchanged "all OK" boilerplate unless the user explicitly requested a full format.';
          try {
            const wakeupRun = runs.start({
              requestId: `delegation-wakeup:${task.id}:${task.childRunId}`,
              trigger: 'bot_message',
              executor: { kind: 'bot', id: task.parentBotId },
              target: { sessionId: task.parentSessionId },
              input: { instruction: wakeupInstruction },
              origin: {
                ...(task.parentOrigin ?? {}),
                delegationWakeup: true,
                delegationWakeupDepth: (task.wakeupDepth ?? 0) + 1,
                parentTaskCreatedAt: task.createdAt,
                taskId: task.id,
                childRunId: task.childRunId,
                targetBotId: task.targetBotId,
                targetBotName: task.targetBotName,
              },
            });
            wakeupRunId = wakeupRun.id;
          } catch {
            // Never fail child run settlement if parent wakeup cannot be queued.
          }
        }
      }

      store.put<AsyncBotTaskRecord>(ASYNC_TASKS_TABLE, {
        ...task,
        status: run.status,
        updatedAt: now,
        endedAt,
        durationMs,
        ...(resultExcerpt ? { resultExcerpt } : {}),
        ...(artifacts && artifacts.length > 0 ? { artifacts } : {}),
        ...optionalFailureFields(error, errorDetail, needsVerification),
        ...(reportedToSession ? { reportedToSession: true } : {}),
        ...(wakeupRunId ? { wakeupRunId } : {}),
      });
    }
  }

  const handlers: Handlers = {
    'botTasks.list': (input) => {
      const botId = text(input.botId, 'botId', 200);
      const sessionId = optionalText(input.sessionId, 'sessionId', 200);
      const includeTerminal = input.includeTerminal === true;
      const rawLimit = typeof input.limit === 'number' && Number.isFinite(input.limit) ? Math.trunc(input.limit) : 20;
      const limit = Math.max(1, Math.min(50, rawLimit));
      const now = Date.now();
      return store
        .list<AsyncBotTaskRecord>(ASYNC_TASKS_TABLE)
        .filter((row) => row.parentBotId === botId && (!sessionId || row.parentSessionId === sessionId))
        .map((task) => {
          const liveRun = runs.get(task.childRunId);
          const live = resolveTaskLiveTiming(task, liveRun, now);
          const endedAt = liveRun?.endedAt ?? task.endedAt;
          const resultExcerpt =
            liveRun && terminal.has(liveRun.status) && liveRun.text?.trim()
              ? liveRun.text.trim().slice(0, 600)
              : task.resultExcerpt;
          return {
            ...task,
            status: live.status,
            ...(endedAt !== undefined ? { endedAt } : {}),
            ...(live.durationMs !== undefined ? { durationMs: live.durationMs } : {}),
            ...(resultExcerpt ? { resultExcerpt } : {}),
            ...optionalFailureFields(live.error, live.errorDetail, live.needsVerification),
          };
        })
        .filter((task) => includeTerminal || !terminal.has(task.status))
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, limit);
    },
    'botTasks.cancel': (input) => {
      const taskId = text(input.taskId ?? input.id, 'taskId', 200);
      const task = store.get<AsyncBotTaskRecord>(ASYNC_TASKS_TABLE, taskId);
      if (!task) throw new HostError('RUN_NOT_FOUND', { taskId });
      const liveRun = runs.get(task.childRunId);
      if (liveRun && terminal.has(liveRun.status)) {
        settleRun(liveRun);
        return {
          cancelled: false,
          alreadyTerminal: true,
          taskId: task.id,
          childRunId: task.childRunId,
          status: liveRun.status,
        };
      }
      const cancelled = runs.cancel(task.childRunId);
      if (terminal.has(cancelled.status)) settleRun(cancelled);
      else
        store.put<AsyncBotTaskRecord>(ASYNC_TASKS_TABLE, { ...task, status: cancelled.status, updatedAt: Date.now() });
      return { cancelled: true, taskId: task.id, childRunId: task.childRunId, status: cancelled.status };
    },
  };
  return { handlers, settleRun };
}
