/**
 * Built-in multi-BOT collaboration tools (`start_bot_task`, `get_bot_task`,
 * `cancel_bot_task`, `manage_group_chat`, P2-2).
 *
 * Complements synchronous `delegate_to_bot` with:
 * - Asynchronous non-blocking background BOT task delegation (reusing `runs.start`
 *   with `trigger: 'object_call'`, `purpose: 'call'` isolated session, and `lineage()`
 *   depth <= 3 + cycle protection).
 * - Multi-BOT group chat inspection, creation, membership updates, and messaging
 *   delegated to `groupChats.*`.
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
export const MAX_ACTIVE_SIDE_THREADS = 4;

export const startBotTaskSchema = z.strictObject({
  botId: z.string().trim().min(1).max(200).describe('Target active BOT ID from list_bots (cannot be your own BOT ID).'),
  request: z.string().trim().min(1).max(24_000).describe('Self-contained background task prompt for the target BOT.'),
  attachmentPaths: z
    .array(z.string().trim().min(1).max(1024))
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
  request: z
    .string()
    .trim()
    .min(1)
    .max(24_000)
    .describe('Self-contained parallel background task prompt for a side thread of this same BOT.'),
  title: z.string().trim().min(1).max(80).optional().describe('Short label for the side thread.'),
  notifyOnComplete: z
    .boolean()
    .optional()
    .describe('Automatically wake up this conversation when the side task completes (default true).'),
});

export const getBotTaskSchema = z.strictObject({
  taskId: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe('Specific task ID returned by start_bot_task; omit to list recent async tasks started by this BOT.'),
  limit: z.number().int().min(1).max(20).optional().describe('Max tasks returned when taskId is omitted (default 10).'),
});

export const cancelBotTaskSchema = z.strictObject({
  taskId: z.string().trim().min(1).max(200).describe('Async task ID from start_bot_task or get_bot_task.'),
});

export const manageGroupChatSchema = z.strictObject({
  action: z.enum(['list', 'create', 'update_members', 'send']).describe('Group chat action to perform.'),
  groupChatId: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe('Target group chat ID (required for update_members and send).'),
  name: z.string().trim().min(1).max(120).optional().describe('Group chat display name (required for create).'),
  memberBotIds: z
    .array(z.string().trim().min(1).max(200))
    .min(2)
    .max(12)
    .optional()
    .describe('Ordered list of 2..12 active BOT IDs (for create or update_members).'),
  text: z
    .string()
    .trim()
    .min(1)
    .max(16_000)
    .optional()
    .describe('Message text to post into the group chat (for send).'),
});

export { extractPreservedParentOrigin };

export const START_BOT_TASK_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'start_bot_task',
  domain: 'flow_bot',
  description:
    'Start a non-blocking background task on another active specialist BOT and immediately return its taskId/childRunId. Automatically wakes up this BOT in the current conversation when finished unless notifyOnComplete is false (you can also check progress with get_bot_task or cancel with cancel_bot_task).',
  guidance:
    'Use start_bot_task instead of delegate_to_bot when launching long-running or parallel work across multiple specialist BOTs. When synthesizing completed results for the user, lead with items needing user decision, action, or attention (one line each), followed by at most 3 brief points on what is new, omitting routine checks that found nothing and unchanged "all OK" boilerplate unless a full report was requested.',
  searchAlias: 'start_bot_task async delegate background bot task 异步委托 后台派活 多bot并行',
  schema: startBotTaskSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  approvalTier: 'L2_confirm',
  exposure: 'deferred',
});

export const GET_BOT_TASK_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'get_bot_task',
  domain: 'flow_bot',
  description:
    'Check live status and result of an asynchronous BOT task (or list recent background tasks started by this BOT; read-only).',
  searchAlias: 'get_bot_task poll bot task status result 查看后台任务进度 异步任务结果',
  schema: getBotTaskSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

export const CANCEL_BOT_TASK_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'cancel_bot_task',
  domain: 'flow_bot',
  description: 'Cancel an in-progress asynchronous background BOT task started by this BOT.',
  searchAlias: 'cancel_bot_task stop_bot_task interrupt_agent 取消后台任务 中断bot任务',
  schema: cancelBotTaskSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L2_confirm',
  exposure: 'deferred',
});

export const MANAGE_GROUP_CHAT_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'manage_group_chat',
  domain: 'flow_bot',
  description:
    'List, create, update members of, or send a message to a multi-BOT collaborative group chat (owner 1:1 with confirmation for mutations).',
  guidance: 'Call list_bots first to get exact memberBotIds before creating or updating a collaborative group chat.',
  searchAlias: 'manage_group_chat create_channel group_chat 群聊 创建群聊 多bot群聊 管理群成员',
  schema: manageGroupChatSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  approvalTier: 'L2_confirm',
  exposure: 'deferred',
});

export const START_SIDE_TASK_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'start_side_task',
  domain: 'flow_bot',
  description:
    'Launch an isolated parallel background side thread on this same BOT (up to 4 concurrent side threads per conversation) and wake this conversation automatically when done.',
  guidance:
    'Use start_side_task when you want to run parallel research, checks, or drafts yourself in isolated context without blocking the main conversation.',
  searchAlias: 'start_side_task parallel side thread subtask background self delegate',
  schema: startSideTaskSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

export const BOT_COLLAB_TOOL_SPECS: readonly BuiltinToolSpec[] = [
  START_BOT_TASK_SPEC,
  START_SIDE_TASK_SPEC,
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
  const {
    store,
    runs,
    calls,
    bots,
    groupChats,
    attachments,
    activeGrants,
    dataRoot,
    execution,
    key,
    name,
    input,
    intent,
    principalPolicy,
    nonOwnerRun,
    trustedAutoApprove,
    approve,
  } = deps;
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

  // -------------------------------------------------------------------------
  // get_bot_task (L0 read-only)
  // -------------------------------------------------------------------------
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
      const status = liveRun?.status ?? task.status;
      const isTerminal = terminal.has(status);
      const durationMs =
        liveRun?.endedAt !== undefined ? Math.max(0, liveRun.endedAt - task.createdAt) : task.durationMs;
      const elapsedMs = isTerminal
        ? (durationMs ?? Math.max(0, (task.endedAt ?? now) - task.createdAt))
        : Math.max(0, now - (liveRun?.startedAt ?? task.createdAt));
      const lastActivityAt = resolveRunLastActivityAt(liveRun, task.updatedAt ?? task.createdAt);
      const currentStep = !isTerminal ? buildRunCurrentStepSummary(liveRun) : undefined;
      const pendingAttention = !isTerminal
        ? buildPendingAttentionSummary(store, task.childRunId, pendingAttentionRecords)
        : undefined;
      const isWaiting = status === 'waiting_approval' || status === 'waiting_input' || Boolean(pendingAttention);
      const canMirrorDeliverables = status === 'succeeded' || status === 'partial';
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
        if (mirrored.artifacts.length > 0) {
          artifacts = mirrored.artifacts;
        }
      }
      if (artifacts && artifacts.length > 0) {
        appendRunReadFilePaths(execution, artifacts);
      }
      const guidance = isWaiting
        ? 'This background task is paused waiting for user confirmation/input (see pendingAttention). Inform the user concisely what needs their action and end your turn — do not sleep-poll or inspect the app UI.'
        : !isTerminal && task.notifyOnComplete !== false
          ? 'This background task is still running and will automatically wake this conversation when it finishes. End your turn unless you have independent work to do now.'
          : undefined;
      const taskError = liveRun?.error ?? task.error;
      const taskErrorDetail = liveRun?.errorDetail ?? task.errorDetail;
      const taskNeedsVerification = liveRun?.needsVerification === true || task.needsVerification === true;
      const taskErrorSummary =
        taskError && HOST_ERROR_CODE_PATTERN.test(taskError.trim())
          ? formatHostError(taskError.trim(), 'en', taskErrorDetail as HostErrorDetails | undefined).message
          : undefined;
      const lastFailedStep = isTerminal && status !== 'succeeded' ? extractLastFailedStepSummary(liveRun) : undefined;
      return {
        task: {
          taskId: task.id,
          childRunId: task.childRunId,
          botId: task.targetBotId,
          botName: task.targetBotName,
          status,
          createdAt: task.createdAt,
          elapsedMs,
          ...(lastActivityAt !== undefined ? { lastActivityAt } : {}),
          ...(liveRun?.endedAt !== undefined ? { endedAt: liveRun.endedAt, durationMs } : {}),
          ...(currentStep ? { currentStep } : {}),
          ...(pendingAttention ? { pendingAttention } : {}),
          ...(taskError ? { error: taskError } : {}),
          ...(taskErrorSummary ? { errorSummary: taskErrorSummary } : {}),
          ...(taskErrorDetail ? { errorDetail: taskErrorDetail } : {}),
          ...(taskNeedsVerification ? { needsVerification: true } : {}),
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
        const status = liveRun?.status ?? task.status;
        const isTerminal = terminal.has(status);
        const elapsedMs = isTerminal
          ? liveRun?.endedAt !== undefined
            ? Math.max(0, liveRun.endedAt - task.createdAt)
            : (task.durationMs ?? Math.max(0, (task.endedAt ?? now) - task.createdAt))
          : Math.max(0, now - (liveRun?.startedAt ?? task.createdAt));
        const pendingAttention = !isTerminal
          ? buildPendingAttentionSummary(store, task.childRunId, pendingAttentionRecords)
          : undefined;
        const rowError = liveRun?.error ?? task.error;
        const rowErrorDetail = liveRun?.errorDetail ?? task.errorDetail;
        const rowNeedsVerification = liveRun?.needsVerification === true || task.needsVerification === true;
        return {
          taskId: task.id,
          childRunId: task.childRunId,
          botId: task.targetBotId,
          botName: task.targetBotName,
          status,
          requestSummary: task.requestSummary,
          createdAt: task.createdAt,
          elapsedMs,
          ...(pendingAttention ? { pendingAttention } : {}),
          ...(task.artifacts && task.artifacts.length > 0 ? { artifactCount: task.artifacts.length } : {}),
          ...(rowError ? { error: rowError } : {}),
          ...(rowErrorDetail ? { errorDetail: rowErrorDetail } : {}),
          ...(rowNeedsVerification ? { needsVerification: true } : {}),
          ...(liveRun && terminal.has(liveRun.status) && liveRun.text
            ? { resultExcerpt: liveRun.text.slice(0, 320) }
            : {}),
        };
      });
    return { tasks: rows, count: rows.length };
  }

  // -------------------------------------------------------------------------
  // start_side_task (same-BOT parallel isolated side thread)
  // -------------------------------------------------------------------------
  if (name === START_SIDE_TASK_SPEC.name) {
    if (run.request.origin?.sideThread === true) {
      throw new HostError('SIDE_THREAD_NESTING_FORBIDDEN', {
        reason: 'Side threads cannot spawn nested side threads.',
      });
    }
    const isNativeGroupChat = run.request.origin?.isGroupChat === true || Boolean(run.request.target.groupChatId);
    if (isNonOwnerRun(run, principalPolicy) || isGroupChannel || isNativeGroupChat) {
      throw new HostError('TOOL_NOT_AVAILABLE', {
        toolName: name,
        reason: 'Parallel side threads are only available in owner 1:1 conversations.',
      });
    }
    const parsed = parseToolArguments(name, startSideTaskSchema, input, START_SIDE_TASK_SPEC.inputSchema);
    const parentSessionId =
      typeof run.request.target.sessionId === 'string' && run.request.target.sessionId.trim()
        ? run.request.target.sessionId.trim()
        : undefined;
    const activeSideCount = store
      .list<AsyncBotTaskRecord>(ASYNC_TASKS_TABLE)
      .filter(
        (row) =>
          row.isSideTask === true &&
          row.parentBotId === callerBotId &&
          (!parentSessionId || row.parentSessionId === parentSessionId) &&
          !terminal.has(runs.get(row.childRunId)?.status ?? row.status),
      ).length;
    if (activeSideCount >= MAX_ACTIVE_SIDE_THREADS) {
      throw new HostError('SIDE_THREAD_LIMIT_EXCEEDED', {
        limit: MAX_ACTIVE_SIDE_THREADS,
        active: activeSideCount,
      });
    }
    const selfBot = bots().active(callerBotId);
    intent();
    const parentOrigin = run.request.origin ?? {};
    const wakeupDepth =
      typeof parentOrigin.delegationWakeupDepth === 'number' && Number.isFinite(parentOrigin.delegationWakeupDepth)
        ? Math.max(0, Math.trunc(parentOrigin.delegationWakeupDepth))
        : 0;
    const preservedParentOrigin: Data = {
      ...extractPreservedParentOrigin(parentOrigin),
      ...(isUnattendedFailClosedRun(run) ? { unattended: true } : {}),
    };
    const sideLabel = parsed.title?.trim() || parsed.request.slice(0, 48);
    const sideSessionRef = `side:${digest(key).slice(0, 16)}`;
    const sideSessionId = bots().ensureSession(selfBot.id, 'call', sideSessionRef, `Side Task · ${sideLabel}`);
    const childRun = runs.start({
      requestId: `side-task:${digest(key)}`,
      trigger: 'object_call',
      executor: { kind: 'bot', id: selfBot.id },
      target: { sessionId: sideSessionId },
      input: { text: parsed.request },
      parentRunId: run.id,
      detachFromParent: true,
      origin: {
        callId: key,
        asyncTask: true,
        sideThread: true,
        caller: run.request.executor,
        ...(parentSessionId ? { parentSessionId } : {}),
        ...preservedParentOrigin,
      },
    });
    const existingTask = store
      .list<AsyncBotTaskRecord>(ASYNC_TASKS_TABLE)
      .find((row) => row.childRunId === childRun.id && row.parentBotId === callerBotId);
    const now = Date.now();
    const notifyOnComplete = parsed.notifyOnComplete !== false;
    const taskRecord: AsyncBotTaskRecord =
      existingTask ??
      store.put<AsyncBotTaskRecord>(ASYNC_TASKS_TABLE, {
        id: `task_${id()}`,
        parentBotId: callerBotId,
        ...(parentSessionId ? { parentSessionId } : {}),
        parentRunId: run.id,
        ownerPrincipalId: callerScope.principalId,
        callerScopeKey: callerScope.scopeKey,
        targetBotId: selfBot.id,
        targetBotName: `${selfBot.name} (Side Thread)`,
        childRunId: childRun.id,
        requestSummary: parsed.request.slice(0, 200),
        status: childRun.status,
        notifyOnComplete,
        wakeupDepth,
        isSideTask: true,
        ...(Object.keys(preservedParentOrigin).length ? { parentOrigin: preservedParentOrigin } : {}),
        createdAt: now,
        updatedAt: now,
      });
    return {
      started: true,
      isSideTask: true,
      taskId: taskRecord.id,
      childRunId: childRun.id,
      sessionId: sideSessionId,
      status: childRun.status,
      notifyOnComplete: taskRecord.notifyOnComplete !== false,
    };
  }

  // -------------------------------------------------------------------------
  // start_bot_task (asynchronous background BOT run)
  // -------------------------------------------------------------------------
  if (name === START_BOT_TASK_SPEC.name) {
    if (isGroupChannel || isNonOwnerChannelOrigin(run.request.origin)) {
      throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
    }
    const parsed = parseToolArguments(name, startBotTaskSchema, input, START_BOT_TASK_SPEC.inputSchema);
    if (parsed.botId === callerBotId) {
      throw new HostError('OBJECT_CALL_CYCLE', { botId: parsed.botId });
    }
    const memberAcl = resolveNonOwnerAclPolicy(principalPolicy);
    if (nonOwnerRun && (!memberAcl || !isBotWritable(getBotGrantMode(memberAcl, parsed.botId)))) {
      throw new HostError('BOT_NOT_FOUND', { botId: parsed.botId });
    }
    const targetBot = bots().active(parsed.botId);
    const childRef: ObjectRef = { kind: 'bot', id: targetBot.id };
    calls.lineage(execution, childRef);

    if (parsed.attachmentPaths && parsed.attachmentPaths.length > 0 && !attachments) {
      throw new HostError('TOOL_NOT_AVAILABLE', {
        toolName: name,
        reason: 'Attachment storage is unavailable for cross-BOT file handoff.',
      });
    }
    const validatedHandoffFiles =
      parsed.attachmentPaths && parsed.attachmentPaths.length > 0
        ? await validateOutboundHandoffFiles({
            store,
            execution,
            activeGrants: activeGrants ?? [],
            attachmentPaths: parsed.attachmentPaths,
            principalPolicy,
            dataRoot,
          })
        : [];

    if (
      shouldRequireToolApproval({
        approvalTier: START_BOT_TASK_SPEC.approvalTier,
        trustedAutoApprove,
        nonOwnerRun,
        isGroupChannel,
      })
    ) {
      await approve(
        name,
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
      );
    }

    intent();
    const callerBotRecord = store.get<Item & { name?: string }>('bots', callerBotId);
    const callerBotName =
      typeof callerBotRecord?.name === 'string' && callerBotRecord.name.trim()
        ? callerBotRecord.name.trim()
        : callerBotId;
    const parentOrigin = run.request.origin ?? {};
    const parentSessionId = callerSessionId;
    const preservedParentOrigin: Data = {
      ...extractPreservedParentOrigin(parentOrigin),
      ...(isUnattendedFailClosedRun(run) ? { unattended: true } : {}),
    };
    const propagatedOrigin: Data = {
      ...preservedParentOrigin,
      callId: key,
      asyncTask: true,
      caller: run.request.executor,
      ...(parentSessionId ? { parentSessionId } : {}),
    };
    const isUnattendedParent = isUnattendedFailClosedRun(run);
    const callPurposeRef = resolveDelegationSessionRef(callerBotId, callerScope, isUnattendedParent);
    const callSessionTitle = formatDelegationSessionTitle('bot', callerBotName, isUnattendedParent);
    const callOwnership = callerScope.isIsolatedFromOwner
      ? { ownerPrincipalId: callerScope.principalId, visibility: 'private' as const }
      : undefined;
    const callSessionId = bots().ensureSession(targetBot.id, 'call', callPurposeRef, callSessionTitle, callOwnership);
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
        origin: propagatedOrigin,
      });
    } catch (err) {
      if (stagedHandoff.length > 0 && attachments) {
        cleanupUnboundHandoffFiles(attachments, targetBot.id, stagedHandoff);
      }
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
    const existingTask = store
      .list<AsyncBotTaskRecord>(ASYNC_TASKS_TABLE)
      .find((row) => row.childRunId === childRun.id && row.parentBotId === callerBotId);
    const now = Date.now();
    const wakeupDepth =
      typeof parentOrigin.delegationWakeupDepth === 'number' && Number.isFinite(parentOrigin.delegationWakeupDepth)
        ? Math.max(0, Math.trunc(parentOrigin.delegationWakeupDepth))
        : 0;
    const notifyOnComplete = parsed.notifyOnComplete !== false;
    const taskRecord: AsyncBotTaskRecord =
      existingTask ??
      store.put<AsyncBotTaskRecord>(ASYNC_TASKS_TABLE, {
        id: `task_${id()}`,
        parentBotId: callerBotId,
        ...(parentSessionId ? { parentSessionId } : {}),
        parentRunId: run.id,
        ownerPrincipalId: callerScope.principalId,
        callerScopeKey: callerScope.scopeKey,
        targetBotId: targetBot.id,
        targetBotName: targetBot.name,
        childRunId: childRun.id,
        requestSummary: parsed.request.slice(0, 200),
        status: childRun.status,
        notifyOnComplete,
        wakeupDepth,
        ...(Object.keys(preservedParentOrigin).length ? { parentOrigin: preservedParentOrigin } : {}),
        createdAt: now,
        updatedAt: now,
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

  // -------------------------------------------------------------------------
  // cancel_bot_task
  // -------------------------------------------------------------------------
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
    if (
      shouldRequireToolApproval({
        approvalTier: CANCEL_BOT_TASK_SPEC.approvalTier,
        trustedAutoApprove,
        nonOwnerRun,
        isGroupChannel,
      })
    ) {
      await approve(
        name,
        { taskId: task.id, botName: task.targetBotName, childRunId: task.childRunId },
        {
          destinationOverride: `Cancel Task · ${task.targetBotName}`,
          riskLevel: 'low',
          approvalType: 'bot_collab',
        },
      );
    }
    intent();
    const cancelled = runs.cancel(task.childRunId);
    store.put<AsyncBotTaskRecord>(ASYNC_TASKS_TABLE, {
      ...task,
      status: cancelled.status,
      updatedAt: Date.now(),
    });
    return {
      cancelled: true,
      taskId: task.id,
      childRunId: task.childRunId,
      status: cancelled.status,
    };
  }

  // -------------------------------------------------------------------------
  // manage_group_chat
  // -------------------------------------------------------------------------
  if (!groupChats) {
    throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
  }
  const parsed = parseToolArguments(name, manageGroupChatSchema, input, MANAGE_GROUP_CHAT_SPEC.inputSchema);

  if (parsed.action === 'list') {
    intent();
    const list = groupChats.handlers['groupChats.list']({
      includeArchived: false,
      ...(run.request.origin ? { origin: run.request.origin } : {}),
    }) as Array<Data>;
    return {
      groupChats: list.map((gc) => ({
        id: gc.id,
        name: gc.name,
        memberBotIds: gc.memberBotIds,
        ...(gc.groupId ? { groupId: gc.groupId } : {}),
      })),
      count: list.length,
    };
  }

  assertNoSecretFields(input);
  assertOwnerSettingsWrite(store, run, nonOwnerRun, 'group_chat');

  if (parsed.action === 'create') {
    if (!parsed.name) throw new HostError('INVALID_FIELD', { field: 'name', reason: 'Required for create.' });
    if (!parsed.memberBotIds || parsed.memberBotIds.length < 2) {
      throw new HostError('INVALID_FIELD', { field: 'memberBotIds', reason: 'At least 2 active BOT IDs required.' });
    }
    for (const botId of parsed.memberBotIds) bots().active(botId);

    if (shouldRequireToolApproval({ approvalTier: MANAGE_GROUP_CHAT_SPEC.approvalTier, trustedAutoApprove })) {
      await approve(
        name,
        { action: 'create', name: parsed.name, memberCount: parsed.memberBotIds.length },
        { destinationOverride: `Create Group Chat · ${parsed.name}`, riskLevel: 'medium', approvalType: 'bot_collab' },
      );
    }
    intent();
    const saved = groupChats.handlers['groupChats.save']({
      name: parsed.name,
      memberBotIds: parsed.memberBotIds,
    }) as Data;
    return {
      ok: true,
      action: 'create',
      groupChatId: String(saved.id ?? ''),
      groupChat: saved,
    };
  }

  if (parsed.action === 'update_members') {
    if (!parsed.groupChatId) throw new HostError('INVALID_FIELD', { field: 'groupChatId', reason: 'Required.' });
    if (!parsed.memberBotIds || parsed.memberBotIds.length < 2) {
      throw new HostError('INVALID_FIELD', { field: 'memberBotIds', reason: 'At least 2 active BOT IDs required.' });
    }
    for (const botId of parsed.memberBotIds) bots().active(botId);
    const existing = groupChats.handlers['groupChats.get']({ groupChatId: parsed.groupChatId }) as Data & {
      version?: number;
      name?: string;
      memberBotIds?: string[];
    };
    const currentMembers = Array.isArray(existing.memberBotIds) ? existing.memberBotIds : [];
    const desiredSet = new Set(parsed.memberBotIds);
    const currentSet = new Set(currentMembers);
    const addBotIds = parsed.memberBotIds.filter((idVal) => !currentSet.has(idVal));
    const removeBotIds = currentMembers.filter((idVal) => !desiredSet.has(idVal));
    if (shouldRequireToolApproval({ approvalTier: MANAGE_GROUP_CHAT_SPEC.approvalTier, trustedAutoApprove })) {
      await approve(
        name,
        {
          action: 'update_members',
          groupChatId: parsed.groupChatId,
          name: existing.name,
          memberCount: parsed.memberBotIds.length,
        },
        {
          destinationOverride: `Update Group Chat · ${existing.name ?? parsed.groupChatId}`,
          riskLevel: 'medium',
          approvalType: 'bot_collab',
        },
      );
    }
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
      memberBotIds: updated.memberBotIds ?? parsed.memberBotIds,
      groupChat: updated,
    };
  }

  // action === 'send'
  if (!parsed.groupChatId) throw new HostError('INVALID_FIELD', { field: 'groupChatId', reason: 'Required for send.' });
  if (!parsed.text) throw new HostError('INVALID_FIELD', { field: 'text', reason: 'Required for send.' });
  const existing = groupChats.handlers['groupChats.get']({ groupChatId: parsed.groupChatId }) as Data & {
    name?: string;
  };
  if (shouldRequireToolApproval({ approvalTier: MANAGE_GROUP_CHAT_SPEC.approvalTier, trustedAutoApprove })) {
    await approve(
      name,
      { action: 'send', groupChatId: parsed.groupChatId, name: existing.name, textPreview: parsed.text.slice(0, 300) },
      {
        destinationOverride: `Group Chat · ${existing.name ?? parsed.groupChatId}`,
        riskLevel: 'medium',
        approvalType: 'bot_collab',
      },
    );
  }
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
    const resultExcerpt = run.text?.trim() ? run.text.trim().slice(0, 600) : undefined;
    const error = typeof run.error === 'string' && run.error.trim() ? run.error.trim() : undefined;
    const errorDetail = run.errorDetail;
    const needsVerification = run.needsVerification === true;

    for (const task of matches) {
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
            ...(error ? { error } : {}),
            ...(errorDetail ? { errorDetail } : {}),
            ...(needsVerification ? { needsVerification: true } : {}),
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
        if (
          parentBot &&
          !parentBot.archived &&
          parentSession &&
          parentSession.botId === task.parentBotId &&
          !parentSession.archived
        ) {
          const remainingSiblings = store
            .list<AsyncBotTaskRecord>(ASYNC_TASKS_TABLE)
            .filter(
              (row) =>
                row.id !== task.id &&
                row.parentBotId === task.parentBotId &&
                row.parentSessionId === task.parentSessionId &&
                !terminal.has(runs.get(row.childRunId)?.status ?? row.status),
            ).length;
          const fullOutput = run.text?.trim() ? run.text.trim().slice(0, 4000) : '';
          const outcomeBody =
            run.status === 'succeeded'
              ? fullOutput || '(completed with no text output)'
              : formatChildRunFailureForWakeup(run, error);
          const artifactNote =
            artifacts && artifacts.length > 0
              ? `\nDeliverable artifacts produced (read-only):\n${artifacts
                  .map((a) => `- ${a.name} (${a.bytes} B)${a.readablePath ? ` -> ${a.readablePath}` : ''}`)
                  .join('\n')}`
              : '';
          const siblingNote =
            remainingSiblings > 0
              ? `\nNote: ${remainingSiblings} other background task(s) are still running in this conversation; summarize what is ready now without inventing pending results.`
              : '';
          const wakeupInstruction =
            `Background task "${task.requestSummary}" delegated to ${task.targetBotName} has finished (status: ${run.status}).\n\n` +
            `Result:\n${outcomeBody}${artifactNote}${siblingNote}\n\n` +
            'Synthesize this result concisely for the user in this conversation: lead with items requiring user decision, action, or attention (one line each), followed by at most 3 brief points on what is new or produced. Omit routine checks that found nothing and unchanged "all OK" boilerplate unless the user explicitly requested a full format.';
          try {
            const wakeupRun = runs.start({
              requestId: `delegation-wakeup:${task.id}`,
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
        ...(error ? { error } : {}),
        ...(errorDetail ? { errorDetail } : {}),
        ...(needsVerification ? { needsVerification: true } : {}),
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

      return store
        .list<AsyncBotTaskRecord>(ASYNC_TASKS_TABLE)
        .filter((row) => row.parentBotId === botId && (!sessionId || row.parentSessionId === sessionId))
        .map((task) => {
          const liveRun = runs.get(task.childRunId);
          const status = liveRun?.status ?? task.status;
          const endedAt = liveRun?.endedAt ?? task.endedAt;
          const durationMs = endedAt !== undefined ? Math.max(0, endedAt - task.createdAt) : task.durationMs;
          const resultExcerpt =
            liveRun && terminal.has(liveRun.status) && liveRun.text?.trim()
              ? liveRun.text.trim().slice(0, 600)
              : task.resultExcerpt;
          const error = liveRun?.error ?? task.error;
          const errorDetail = liveRun?.errorDetail ?? task.errorDetail;
          const needsVerification = liveRun?.needsVerification === true || task.needsVerification === true;
          return {
            ...task,
            status,
            ...(endedAt !== undefined ? { endedAt } : {}),
            ...(durationMs !== undefined ? { durationMs } : {}),
            ...(resultExcerpt ? { resultExcerpt } : {}),
            ...(error ? { error } : {}),
            ...(errorDetail ? { errorDetail } : {}),
            ...(needsVerification ? { needsVerification: true } : {}),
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
      if (terminal.has(cancelled.status)) {
        settleRun(cancelled);
      } else {
        store.put<AsyncBotTaskRecord>(ASYNC_TASKS_TABLE, {
          ...task,
          status: cancelled.status,
          updatedAt: Date.now(),
        });
      }
      return {
        cancelled: true,
        taskId: task.id,
        childRunId: task.childRunId,
        status: cancelled.status,
      };
    },
  };

  return {
    handlers,
    settleRun,
  };
}
