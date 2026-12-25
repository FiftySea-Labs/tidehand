import { z } from 'zod';
import { HostError, type Data, type Execution, type Item, type Store } from '../../../shared/host';
import { isRunInPrivacyIsolatedProject } from '../../policy/project-privacy';
import { resolveActiveProjectForRun } from '../../policy/workspace-scope';
import {
  canMutateMemoryRecord,
  canReadMemoryRecord,
  getBotGrantMode,
  isOwnerPolicy,
  isRunMemoryAllowed,
  isRunSessionHistoryAllowed,
} from '../../remote/acl';
import type { Bots } from '../bots';
import { formatMemoryReadPreview, recordRunMemoryReads } from '../bots/memory-read-collector';
import type { readBotSessionHistory } from '../bots/session-history';
import type { ControlActions } from '../control-actions';
import type { Memories } from '../memory';
import { resolveEffectiveWriteMode, type MemoryReviewWriteMode } from '../memory-reviews';
import { defineBuiltinTool, parseToolArguments } from '../tool-registry';
import { isExternalGroupChannel, isNativeGroupChatRun, isNonOwnerRun } from '../trusted-policy';
import { evaluateToolApprovalPolicy } from '../../tools/approval-middleware';
import type { ApproveToolFn, ToolExecutionContext } from '../../tools/types';
import { STORE_TABLES } from '../../../shared/store-tables';

export const memorySearchSchema = z.strictObject({
  query: z.string().trim().min(1).max(200).describe('Lookup query (whitespace-separated terms match with AND).'),
  after: z
    .string()
    .trim()
    .min(1)
    .max(40)
    .optional()
    .describe('Optional lower date bound (24h, 7d, 30d, or YYYY-MM-DD).'),
  before: z.string().trim().min(1).max(40).optional().describe('Optional upper date bound (YYYY-MM-DD or ISO date).'),
  limit: z.number().int().min(1).max(10).optional(),
});

export const memoryListSchema = z.strictObject({
  cursor: z.string().trim().min(1).max(200).optional(),
  limit: z.number().int().min(1).max(20).optional(),
});

export const sessionHistorySearchSchema = z.strictObject({
  query: z.string().trim().max(200).optional().describe('Keywords (AND-matched); omit for recent turns.'),
  sessionId: z.string().trim().min(1).max(200).optional(),
  excludeCurrentSession: z.boolean().optional(),
  after: z.string().trim().min(1).max(40).optional().describe('Lower date bound: 24h, 7d, 30d, or YYYY-MM-DD.'),
  before: z.string().trim().min(1).max(40).optional().describe('Upper date bound: YYYY-MM-DD or ISO date.'),
  limit: z.number().int().min(1).max(10).optional(),
});

export const sessionHistoryReadSchema = z.strictObject({
  sessionId: z.string().trim().min(1).max(200).describe('Conversation session ID from session_history_search.'),
  aroundMessageId: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe('Optional message ID to center the window around.'),
  offset: z.number().int().min(0).max(50_000).optional(),
  limit: z.number().int().min(1).max(30).optional().describe('Number of messages to read (default 12, max 30).'),
  includeWorkSteps: z
    .boolean()
    .optional()
    .describe('Include compact redacted work-step summaries for assistant turns (default false).'),
});

export const proposeMemorySchema = z.strictObject({
  text: z.string().trim().min(1).max(2000).describe('Preference or fact.'),
  targetMemoryId: z.string().trim().min(1).max(200).optional().describe('ID to update.'),
  until: z.string().trim().max(10).optional().describe('YYYY-MM-DD.'),
  explicitUserRequest: z
    .boolean()
    .optional()
    .describe('Set true ONLY when the user explicitly asked to remember/save this fact in the current turn.'),
});

export const forgetMemorySchema = z.strictObject({
  memoryId: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .describe('Confirmed memory ID from memory_search or memory_list to disable.'),
  reason: z.string().trim().max(400).optional(),
});

export const MEMORY_SEARCH_SPEC = defineBuiltinTool({
  name: 'memory_search',
  domain: 'memory_history',
  description: 'Search confirmed memories of this BOT.',
  schema: memorySearchSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'direct',
});

export const MEMORY_LIST_SPEC = defineBuiltinTool({
  name: 'memory_list',
  domain: 'memory_history',
  description: 'List confirmed active memories for this BOT.',
  schema: memoryListSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

export const SESSION_HISTORY_SEARCH_SPEC = defineBuiltinTool({
  name: 'session_history_search',
  domain: 'memory_history',
  description: 'Search or list recent prior conversation messages of this BOT.',
  schema: sessionHistorySearchSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'direct',
});

export const SESSION_HISTORY_READ_SPEC = defineBuiltinTool({
  name: 'session_history_read',
  domain: 'memory_history',
  description:
    'Read full messages from a specific prior conversation session of this BOT (supports aroundMessageId or offset/limit).',
  schema: sessionHistoryReadSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

export const PROPOSE_MEMORY_SPEC = defineBuiltinTool({
  name: 'propose_memory',
  domain: 'memory_history',
  description: 'Save or update BOT memory.',
  guidance:
    'Proactively call propose_memory when the user shares a lasting preference, standing instruction, correction, or durable project fact. Pass targetMemoryId when updating an existing memory. Never store temporary chatter or secrets.',
  searchAlias: 'propose_memory save_memory remember memory preference rule habit',
  schema: proposeMemorySchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'direct',
});

export const FORGET_MEMORY_SPEC = defineBuiltinTool({
  name: 'forget_memory',
  domain: 'memory_history',
  description:
    'Disable an existing confirmed memory of this BOT with explicit user confirmation (preserves revision history).',
  schema: forgetMemorySchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L2_confirm',
  exposure: 'deferred',
});

export const BUILTIN_MEMORY_TOOL_NAMES = new Set([
  MEMORY_SEARCH_SPEC.name,
  MEMORY_LIST_SPEC.name,
  PROPOSE_MEMORY_SPEC.name,
  FORGET_MEMORY_SPEC.name,
  SESSION_HISTORY_SEARCH_SPEC.name,
  SESSION_HISTORY_READ_SPEC.name,
]);

export interface ExecuteMemoryToolParams {
  store: Store;
  execution: Execution;
  ctx: ToolExecutionContext;
  name: string;
  input: Data;
  intent: () => void;
  approve: ApproveToolFn;
  countConfirmedProposalsInRun: () => number;
  memory?: Memories;
  bots?: () => Bots;
  controlActions?: ControlActions;
}

export async function executeMemoryOrHistoryTool(params: ExecuteMemoryToolParams): Promise<unknown> {
  const {
    store,
    execution,
    ctx,
    name,
    input,
    intent,
    approve,
    countConfirmedProposalsInRun,
    memory,
    bots,
    controlActions,
  } = params;
  if (execution.run.request.executor.kind !== 'bot') {
    throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
  }
  const botId = execution.run.request.executor.id;
  const runPolicy = ctx.principalPolicy;
  const preparedProjectId =
    typeof execution.prepared.metadata?.projectId === 'string' ? execution.prepared.metadata.projectId : undefined;
  const activeProjectId = preparedProjectId ?? resolveActiveProjectForRun(store, execution.run)?.id;

  const canRecordMemoryReads =
    isRunMemoryAllowed(execution.run, runPolicy) &&
    !isNonOwnerRun(execution.run, runPolicy) &&
    !isExternalGroupChannel(execution.run) &&
    !isNativeGroupChatRun(execution.run);

  if (name === MEMORY_SEARCH_SPEC.name) {
    if (!memory || !isRunMemoryAllowed(execution.run, runPolicy)) {
      throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
    }
    const parsed = parseToolArguments(name, memorySearchSchema, input, MEMORY_SEARCH_SPEC.inputSchema);
    intent();
    const bounds = {
      ...(parsed.after ? { after: parsed.after } : {}),
      ...(parsed.before ? { before: parsed.before } : {}),
    };
    const canRead =
      runPolicy && !isOwnerPolicy(runPolicy)
        ? (item: { ownerPrincipalId?: string; visibility?: 'private' | 'shared' }) =>
            canReadMemoryRecord(runPolicy, botId, item)
        : undefined;
    const res =
      typeof memory.searchEffectiveHybrid === 'function'
        ? await memory.searchEffectiveHybrid(botId, parsed.query, parsed.limit, bounds, canRead, {
            projectId: activeProjectId,
            sessionId: execution.run.request.target.sessionId,
          })
        : (() => {
            const rawRes = memory.searchEffective(botId, parsed.query, parsed.limit, bounds);
            return canRead ? { ...rawRes, memories: rawRes.memories.filter(canRead) } : rawRes;
          })();
    if (canRecordMemoryReads && res.memories.length > 0) {
      recordRunMemoryReads(
        execution.run.id,
        res.memories.map((item) => ({
          memoryId: item.id,
          preview: formatMemoryReadPreview(item.text),
          tier: item.tier === 'searchable' ? 'searchable' : 'essential',
          source: 'search',
          ...(item.pinned ? { pinned: true } : {}),
          ...(item.until ? { until: item.until } : {}),
        })),
      );
    }
    return res;
  }

  if (name === MEMORY_LIST_SPEC.name) {
    if (!memory || !isRunMemoryAllowed(execution.run, runPolicy)) {
      throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
    }
    const parsed = parseToolArguments(name, memoryListSchema, input, MEMORY_LIST_SPEC.inputSchema);
    intent();
    const rawRes = memory.listEffectivePage(botId, parsed.cursor, parsed.limit);
    const res =
      runPolicy && !isOwnerPolicy(runPolicy)
        ? { ...rawRes, memories: rawRes.memories.filter((item) => canReadMemoryRecord(runPolicy, botId, item)) }
        : rawRes;
    if (canRecordMemoryReads && res.memories.length > 0) {
      recordRunMemoryReads(
        execution.run.id,
        res.memories.map((item) => ({
          memoryId: item.id,
          preview: formatMemoryReadPreview(item.text),
          tier: item.tier === 'searchable' ? 'searchable' : 'essential',
          source: 'list',
          ...(item.pinned ? { pinned: true } : {}),
          ...(item.until ? { until: item.until } : {}),
        })),
      );
    }
    return res;
  }

  if (name === PROPOSE_MEMORY_SPEC.name) {
    if (
      !memory ||
      execution.run.request.trigger !== 'bot_message' ||
      !isRunMemoryAllowed(execution.run, runPolicy) ||
      isRunInPrivacyIsolatedProject(store, execution.run, preparedProjectId)
    ) {
      throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
    }
    const parsed = parseToolArguments(name, proposeMemorySchema, input, PROPOSE_MEMORY_SPEC.inputSchema);
    if (countConfirmedProposalsInRun() >= 5) {
      throw new HostError('REVIEW_CANDIDATE_LIMIT', { limit: 5 });
    }
    const userMsgId =
      typeof execution.prepared.metadata?.userMessageId === 'string'
        ? execution.prepared.metadata.userMessageId
        : undefined;
    const historyIds = Array.isArray(execution.prepared.metadata?.historyIds)
      ? (execution.prepared.metadata.historyIds as string[]).filter((v) => typeof v === 'string')
      : [];
    const sourceRefs = userMsgId ? [userMsgId] : historyIds.slice(-1);
    const existingTarget = parsed.targetMemoryId
      ? store.get<
          Item & {
            botId?: string;
            userEdited?: boolean;
            pinned?: boolean;
            ownerPrincipalId?: string;
            visibility?: 'private' | 'shared';
          }
        >(STORE_TABLES.memories, parsed.targetMemoryId)
      : undefined;
    if (
      existingTarget &&
      runPolicy &&
      !isOwnerPolicy(runPolicy) &&
      !canMutateMemoryRecord(runPolicy, botId, existingTarget)
    ) {
      throw new HostError('MEMORY_NOT_FOUND');
    }
    const targetProtectedFromDirectEdit =
      existingTarget?.botId === botId && (existingTarget.userEdited === true || existingTarget.pinned === true);
    const ownerPidForWrite = runPolicy && !isOwnerPolicy(runPolicy) ? runPolicy.id : undefined;
    // Respect explicit per-BOT `writeMode` preference (`auto_searchable` | `suggest_only` | `off`).
    const reviewPref = store.get<
      Item & {
        writeMode?: MemoryReviewWriteMode;
        cadence?: 'daily' | 'weekly' | 'biweekly' | 'monthly' | 'off';
        eventDriven?: boolean;
        enabled?: boolean;
        version?: number;
      }
    >(STORE_TABLES.memory_review_settings, botId);
    const effectiveWriteMode: MemoryReviewWriteMode = reviewPref
      ? resolveEffectiveWriteMode({
          writeMode: reviewPref.writeMode,
          cadence: reviewPref.cadence,
          eventDriven: reviewPref.eventDriven,
          enabled: reviewPref.enabled === true,
          version: reviewPref.version,
        })
      : 'auto_searchable';

    if (!ownerPidForWrite && effectiveWriteMode === 'off' && parsed.explicitUserRequest !== true) {
      intent();
      return {
        proposed: false,
        saved: false,
        skipped: true,
        reason: 'memory_auto_record_off',
      };
    }

    // Owner 1:1 interactive turns default to opt-out direct memory persistence (including under `ask` policy)
    // unless the owner explicitly opted into `suggest_only`. Manually edited & pinned memories stay protected.
    const ownerInteractiveDirectWrite =
      execution.run.request.trigger === 'bot_message' &&
      !isNonOwnerRun(execution.run, runPolicy) &&
      !isExternalGroupChannel(execution.run) &&
      !isNativeGroupChatRun(execution.run) &&
      effectiveWriteMode !== 'suggest_only';
    // Scoped non-owner members (`member_isolated`, or `dedicated_only` on their own dedicated BOT)
    // persist directly into their isolated `ownerPrincipalId` memory slot rather than into Owner's candidate review queue.
    const memberPersonalDirectWrite = Boolean(
      ownerPidForWrite &&
        runPolicy &&
        (runPolicy.capabilities.memoryAccess === 'member_isolated' ||
          (runPolicy.capabilities.memoryAccess === 'dedicated_only' &&
            getBotGrantMode(runPolicy, botId) === 'dedicated')),
    );
    const directApply =
      !targetProtectedFromDirectEdit &&
      (ownerInteractiveDirectWrite ||
        memberPersonalDirectWrite ||
        (ctx.directApplyAllowed && effectiveWriteMode !== 'suggest_only'));
    intent();
    if (directApply) {
      const saved = memory.saveDirect(botId, parsed, sourceRefs, ownerPidForWrite);
      if (saved.suppressed || !saved.memory) {
        return {
          proposed: false,
          saved: false,
          skipped: true,
          reason: 'previously_rejected',
        };
      }
      const prevText =
        typeof saved.beforeSnapshot?.text === 'string' && saved.beforeSnapshot.text.trim()
          ? saved.beforeSnapshot.text.trim().slice(0, 120)
          : undefined;
      const controlAction = !saved.duplicate
        ? controlActions?.record({
            runId: execution.run.id,
            botId,
            sessionId:
              typeof execution.run.request.target.sessionId === 'string'
                ? execution.run.request.target.sessionId
                : undefined,
            kind: 'save_memory',
            targetId: saved.memory.id,
            targetName: saved.memory.text.slice(0, 60),
            summary: saved.created
              ? `Saved memory "${saved.memory.text.slice(0, 60)}"`
              : `Updated memory "${saved.memory.text.slice(0, 60)}"`,
            summaryMeta: {
              op: saved.created ? 'created' : 'updated',
              source: 'auto_chat',
              ...(prevText ? { previousText: prevText } : {}),
            },
            ...(saved.beforeSnapshot ? { beforeSnapshot: saved.beforeSnapshot } : {}),
            afterSnapshot: {
              id: saved.memory.id,
              version: saved.memory.version,
              text: saved.memory.text,
              tier: saved.memory.tier ?? 'essential',
              enabled: saved.memory.enabled,
            },
            afterVersion: saved.memory.version,
          })
        : undefined;
      if (controlAction && !saved.created) {
        memory.linkAutoUpdateControlAction(botId, saved.memory.id, controlAction.id);
      }
      if (execution.prepared.metadata) {
        execution.prepared.metadata.memoryEpoch = memory.snapshot(botId).epoch;
      }
      return {
        proposed: true,
        saved: true,
        directApplied: true,
        pendingApproval: false,
        memoryId: saved.memory.id,
        tier: saved.memory.tier ?? 'essential',
        version: saved.memory.version,
        ...(saved.memory.until ? { until: saved.memory.until } : {}),
        ...(saved.overflowed?.length
          ? {
              overflowedCount: saved.overflowed.length,
              overflowedNote: `Moved ${saved.overflowed.length} older unpinned essential ${saved.overflowed.length === 1 ? 'memory' : 'memories'} to searchable (still retrievable via memory_search).`,
            }
          : {}),
        ...(saved.duplicate ? { duplicate: true } : {}),
        ...(controlAction ? { controlActionId: controlAction.id } : {}),
      };
    }
    return memory.proposeDirect(botId, parsed, sourceRefs);
  }

  if (name === FORGET_MEMORY_SPEC.name) {
    if (
      !memory ||
      execution.run.request.trigger !== 'bot_message' ||
      !isRunMemoryAllowed(execution.run, runPolicy) ||
      isRunInPrivacyIsolatedProject(store, execution.run, preparedProjectId)
    ) {
      throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
    }
    const parsed = parseToolArguments(name, forgetMemorySchema, input, FORGET_MEMORY_SPEC.inputSchema);
    const existing = memory.get(botId, parsed.memoryId);
    if (runPolicy && !isOwnerPolicy(runPolicy) && !canMutateMemoryRecord(runPolicy, botId, existing)) {
      throw new HostError('MEMORY_NOT_FOUND');
    }
    const forgetDecision = evaluateToolApprovalPolicy({
      approvalTier: FORGET_MEMORY_SPEC.approvalTier,
      ctx,
      allowDirectApplyWithUndo: true,
    });
    if (forgetDecision.requiresApproval) {
      await approve(
        execution,
        name,
        {
          memoryId: existing.id,
          text: existing.text.slice(0, 240),
          ...(parsed.reason ? { reason: parsed.reason } : {}),
        },
        undefined,
        {
          destinationOverride: 'BOT Memory',
          riskLevel: 'low',
          extraDetails: {
            requesterOnly: true,
            hostOwnedConfirmation: true,
          },
        },
      );
    }
    intent();
    const revoked = memory.revokeEffective(botId, existing.id);
    if (execution.prepared.metadata) {
      execution.prepared.metadata.memoryEpoch = memory.snapshot(botId).epoch;
    }
    const controlAction =
      ctx.directApplyAllowed && !revoked.alreadyDisabled
        ? controlActions?.record({
            runId: execution.run.id,
            botId,
            sessionId:
              typeof execution.run.request.target.sessionId === 'string'
                ? execution.run.request.target.sessionId
                : undefined,
            kind: 'forget_memory',
            targetId: existing.id,
            targetName: existing.text.slice(0, 60),
            summary: `Disabled memory "${existing.text.slice(0, 60)}"`,
            summaryMeta: { op: 'forgotten' },
            beforeSnapshot: { enabled: existing.enabled },
            afterVersion: revoked.version,
          })
        : undefined;
    return {
      ...revoked,
      ...(controlAction ? { controlActionId: controlAction.id, directApplied: true } : {}),
    };
  }

  if (name === SESSION_HISTORY_READ_SPEC.name) {
    if (!bots || !isRunSessionHistoryAllowed(execution.run, runPolicy)) {
      throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
    }
    const parsed = parseToolArguments(name, sessionHistoryReadSchema, input, SESSION_HISTORY_READ_SPEC.inputSchema);
    intent();
    const readOptions: Parameters<typeof readBotSessionHistory>[3] = {
      aroundMessageId: parsed.aroundMessageId,
      offset: parsed.offset,
      limit: parsed.limit,
      ...(parsed.includeWorkSteps === true ? { includeWorkSteps: true } : {}),
      ...(activeProjectId ? { activeProjectId } : {}),
      principalPolicy: runPolicy,
    };
    const readHistory = bots().readSessionHistory as (
      targetBotId: string,
      sessionId: string,
      options?: Parameters<typeof readBotSessionHistory>[3],
    ) => ReturnType<typeof readBotSessionHistory>;
    return readHistory(botId, parsed.sessionId, readOptions);
  }

  if (!bots || !isRunSessionHistoryAllowed(execution.run, runPolicy)) {
    throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
  }
  const parsed = parseToolArguments(name, sessionHistorySearchSchema, input, SESSION_HISTORY_SEARCH_SPEC.inputSchema);
  const excludeSessionId = parsed.excludeCurrentSession === true ? execution.run.request.target.sessionId : undefined;
  intent();
  const searchOpts = {
    sessionId: parsed.sessionId,
    excludeSessionId,
    after: parsed.after,
    before: parsed.before,
    limit: parsed.limit,
    ...(activeProjectId ? { activeProjectId } : {}),
    principalPolicy: runPolicy,
  };
  const botsApi = bots();
  if (typeof botsApi.searchSessionHistoryHybrid === 'function') {
    return await botsApi.searchSessionHistoryHybrid(botId, parsed.query ?? '', searchOpts);
  }
  return botsApi.searchSessionHistory(botId, parsed.query ?? '', searchOpts);
}
