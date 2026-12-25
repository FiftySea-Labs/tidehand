import { randomUUID } from 'node:crypto';
import {
  extractAttentionPresentation,
  isTerminalRunStatus,
  isTrustedUpgradeEligibleApprovalDetails,
} from '@tidehand/remote-protocol';
import { HostError, type Data, type Handlers, type Item, type Run, type Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { isComputerToolName } from '../integrations/computer-use';
import {
  isNonOwnerChannelOrigin,
  isPrivateOwnerNativeGroupChat,
  isUnattendedFailClosedRun,
  resolveEffectiveExecutorPolicy,
} from '../policy/trusted-policy';
import { resolveOriginPrincipalId, resolveRunPrincipalId } from '../remote/acl/grants';
import { resolveAttentionRunLineage } from './attention-lineage';
import { buildAttentionPresentation, truncateUtf8Safe } from './attention-presenter';
import { queryAttentionRecords, queryPendingAttentionRecords } from '../storage/indexed-queries';

const MAX_FULL_PAYLOAD_RPC_BYTES = 512 * 1024;
const MAX_DIRECT_REPLY_CHARS = 16_000;

export interface AskUserDirectReplyQuery {
  botId: string;
  sessionId: string;
  callerPrincipalId: string;
  callerOrigin?: Data;
}

export interface AskUserDirectReplyTarget {
  record: AttentionRecord;
  waitingRun: Run;
  sessionRunId: string;
  isDirectSessionMatch: boolean;
}

export interface AskUserDirectReplyParams extends AskUserDirectReplyQuery {
  requestId: string;
  messageId: string;
  renderedText: string;
  rawText: string;
}

export interface AskUserDirectReplyResolution {
  attentionId: string;
  version: number;
  waitingRunId: string;
  sessionRunId: string;
}

interface AskUserDirectReplyPort {
  findEligibleAskUser(query: AskUserDirectReplyQuery): AskUserDirectReplyTarget | undefined;
  resolveAskUserByMessage(params: AskUserDirectReplyParams): AskUserDirectReplyResolution | undefined;
}

const directReplyPortsByStore = new WeakMap<Store, Set<AskUserDirectReplyPort>>();

function registerDirectReplyPort(store: Store, port: AskUserDirectReplyPort): void {
  let ports = directReplyPortsByStore.get(store);
  if (!ports) {
    ports = new Set();
    directReplyPortsByStore.set(store, ports);
  }
  ports.add(port);
}

/**
 * Finds the active eligible pending `ask_user` attention card for `(botId, sessionId)`
 * owned by a live `createAttention` instance bound to `store`.
 */
export function findEligibleAskUserForMessage(
  store: Store,
  query: AskUserDirectReplyQuery,
): AskUserDirectReplyTarget | undefined {
  const ports = directReplyPortsByStore.get(store);
  if (!ports) return undefined;
  for (const port of ports) {
    const match = port.findEligibleAskUser(query);
    if (match) return match;
  }
  return undefined;
}

/**
 * Atomically resolves a matching pending `ask_user` attention card bound to `store`
 * using the user's direct chat reply. Returns `undefined` when no eligible card exists.
 */
export function resolveAskUserByMessageForStore(
  store: Store,
  params: AskUserDirectReplyParams,
): AskUserDirectReplyResolution | undefined {
  const ports = directReplyPortsByStore.get(store);
  if (!ports) return undefined;
  for (const port of ports) {
    const resolved = port.resolveAskUserByMessage(params);
    if (resolved) return resolved;
  }
  return undefined;
}

export type AttentionRecord = Item & {
  version: number;
  runId: string;
  kind: 'approval' | 'input';
  status: string;
  details: Data;
  createdAt: number;
  expiresAt?: number;
};

export type AttentionListener = {
  onCreated?(record: AttentionRecord): void;
  onSettled?(record: AttentionRecord): void;
};

export interface NonBlockingInputAnsweredPayload {
  record: AttentionRecord;
  run: Run;
  answer: string;
  origin?: Data;
  callerOrigin?: Data;
}

export interface NonBlockingInputScope {
  botId: string;
  sessionId?: string;
  principalId?: string;
}

export interface WithdrawNonBlockingInputResult {
  attentionId: string;
  withdrawn: boolean;
  status: string;
  version: number;
}

export interface CreateAttentionOptions {
  onNonBlockingInputAnswered?: (payload: NonBlockingInputAnsweredPayload) => void | Promise<void>;
}

export function createAttention(
  store: Store,
  getRun: (id: string) => Run | undefined,
  now: () => number,
  options?: CreateAttentionOptions,
) {
  const answers = new Map<string, (value: Data | undefined) => void>();
  const fullPayloads = new Map<string, string>();
  const listeners = new Set<AttentionListener>();
  let onNonBlockingInputAnswered = options?.onNonBlockingInputAnswered;

  function close(record: AttentionRecord, status: string, value?: Data) {
    const updated = store.put<AttentionRecord>(STORE_TABLES.attention_requests, {
      ...record,
      status,
      version: record.version + 1,
    });
    const notifySettled = () => {
      fullPayloads.delete(record.id);
      for (const listener of listeners) {
        try {
          listener.onSettled?.(updated);
        } catch {
          /* ignore listener errors */
        }
      }
    };
    if (typeof store.afterCommit === 'function') {
      store.afterCommit(notifySettled);
    } else {
      notifySettled();
    }
    return { updated, value };
  }

  function invalidate(match: (record: AttentionRecord) => boolean, status: string) {
    for (const record of queryPendingAttentionRecords<AttentionRecord>(store)) {
      if (record.status !== 'pending' || !match(record)) continue;
      close(record, status);
      answers.get(record.id)?.(undefined);
    }
  }

  const handlers: Handlers = {
    'attention.list': () => queryAttentionRecords<AttentionRecord>(store),
    'attention.getFullPayload': (input) => {
      if (typeof input.attentionId !== 'string' || !input.attentionId.trim()) {
        throw new HostError('INVALID_INPUT');
      }
      const record = store.get<AttentionRecord>(STORE_TABLES.attention_requests, input.attentionId);
      if (!record) throw new HostError('NOT_FOUND');
      const cached = fullPayloads.get(record.id);
      if (cached !== undefined) {
        const fullByteLength = Buffer.byteLength(cached, 'utf8');
        if (fullByteLength > MAX_FULL_PAYLOAD_RPC_BYTES) {
          return {
            attentionId: record.id,
            rawArguments: `${truncateUtf8Safe(cached, MAX_FULL_PAYLOAD_RPC_BYTES)}\n…`,
            fullByteLength,
            truncated: true,
            capped: true,
          };
        }
        return {
          attentionId: record.id,
          rawArguments: cached,
          fullByteLength,
          truncated: false,
        };
      }
      const pres = extractAttentionPresentation(record.details);
      const fallbackRaw =
        pres?.technical.rawArguments ??
        (typeof record.details.argumentSummary === 'string' ? record.details.argumentSummary : '');
      const fallbackBytes = Buffer.byteLength(fallbackRaw, 'utf8');
      const stillTruncated = pres?.technical.truncated === true;
      return {
        attentionId: record.id,
        rawArguments: fallbackRaw,
        fullByteLength: pres?.technical.fullByteLength ?? fallbackBytes,
        truncated: stillTruncated,
      };
    },
    'attention.respond': (input) => {
      if (typeof input.attentionId !== 'string' || typeof input.requestId !== 'string')
        throw new HostError('INVALID_INPUT');
      const requestId = input.requestId;
      const previous = store.get(STORE_TABLES.attention_responses, requestId);
      if (previous) {
        const answerMismatch = previous.redacted === true ? false : previous.answer !== input.answer;
        if (previous.attentionId !== input.attentionId || previous.intent !== input.decision || answerMismatch) {
          throw new HostError('REQUEST_CONFLICT');
        }
        return { id: previous.attentionId, version: previous.responseVersion };
      }
      const record = store.get<AttentionRecord>(STORE_TABLES.attention_requests, input.attentionId);
      if (!record) throw new HostError('NOT_FOUND');
      const run = getRun(record.runId);
      const isNonBlockingInput = record.kind === 'input' && record.details?.nonBlocking === true;
      if (
        !run ||
        record.status !== 'pending' ||
        (!isNonBlockingInput && (isTerminalRunStatus(run.status) || !answers.has(record.id)))
      ) {
        throw new HostError('ATTENTION_INACTIVE');
      }
      if (record.version !== input.expectedVersion) throw new HostError('VERSION_CONFLICT');
      const ruleId = run.request.origin?.scheduleId;
      const rule = typeof ruleId === 'string' ? store.get(STORE_TABLES.schedules, ruleId) : undefined;
      if (
        typeof ruleId === 'string' &&
        (!rule ||
          rule.version !== run.request.origin?.scheduleVersion ||
          (run.request.trigger === 'schedule' && rule.enabled !== true))
      ) {
        invalidate((item) => item.id === record.id, 'revoked');
        throw new HostError('SCHEDULE_CHANGED');
      }
      if (record.expiresAt !== undefined && now() >= record.expiresAt) {
        invalidate((item) => item.id === record.id, 'expired');
        throw new HostError('ATTENTION_EXPIRED');
      }
      const decision = input.decision === 'approve' ? 'allow' : input.decision;
      if (decision !== 'allow' && decision !== 'deny') throw new HostError('INVALID_INPUT');
      const isSecretHandoff = record.details.secretHandoff === true;
      const isEphemeralPrivacy = record.details.ephemeralPrivacy === true;
      const hasSecretQuestion = record.details.hasSecretQuestion === true;
      const shouldRedactAnswer = isSecretHandoff || isEphemeralPrivacy || hasSecretQuestion;
      const isRequesterOnly = record.details.requesterOnly === true;
      const callerOrigin =
        input.origin && typeof input.origin === 'object' && !Array.isArray(input.origin)
          ? (input.origin as Data)
          : undefined;
      const callerPrincipalId = resolveOriginPrincipalId(callerOrigin);
      const runOwnerPrincipalId = resolveRunPrincipalId(run);
      if (isRequesterOnly && callerPrincipalId !== runOwnerPrincipalId) {
        throw new HostError('ACL_FORBIDDEN', { reason: 'REQUESTER_ONLY' });
      }
      if (isNonBlockingInput && callerPrincipalId !== 'owner' && callerPrincipalId !== runOwnerPrincipalId) {
        throw new HostError('ACL_FORBIDDEN', { reason: 'REQUESTER_ONLY' });
      }
      const allowEmptyAnswer = record.details.allowEmptyAnswer === true;
      const answer = typeof input.answer === 'string' ? input.answer.trim() : '';
      if (answer.length > 16000 || (decision === 'allow' && record.kind === 'input' && !answer && !allowEmptyAnswer)) {
        throw new HostError('INVALID_INPUT');
      }
      const rememberForRun =
        record.kind === 'approval' &&
        decision === 'allow' &&
        input.rememberForRun === true &&
        record.details.runApprovalEligible === true &&
        record.details.destructive !== true;
      const rememberForSession =
        record.kind === 'approval' && decision === 'allow' && input.rememberForSession === true;
      const rememberRule =
        record.kind === 'approval' &&
        decision === 'allow' &&
        input.rememberRule === true &&
        record.details.sessionApprovalEligible === true &&
        record.details.destructive !== true;
      const value = {
        decision,
        ...(rememberForRun ? { rememberForRun: true } : {}),
        ...(rememberForSession ? { rememberForSession: true } : {}),
        ...(rememberRule ? { rememberRule: true } : {}),
        ...(record.kind === 'input' && decision === 'allow' ? { answer } : {}),
      };
      const siblingSessionScopeKey =
        record.kind === 'approval' &&
        decision === 'allow' &&
        (rememberForSession || rememberRule) &&
        record.details.sessionApprovalEligible === true &&
        record.details.destructive !== true &&
        typeof record.details.sessionScopeKey === 'string' &&
        record.details.sessionScopeKey.trim().length > 0
          ? record.details.sessionScopeKey.trim()
          : undefined;
      const siblingRunScopeKey =
        !siblingSessionScopeKey &&
        record.kind === 'approval' &&
        decision === 'allow' &&
        rememberForRun &&
        record.details.runApprovalEligible === true &&
        record.details.destructive !== true &&
        typeof record.details.runScopeKey === 'string' &&
        record.details.runScopeKey.trim().length > 0
          ? record.details.runScopeKey.trim()
          : undefined;
      const autoApprovedSiblings: Array<{ record: AttentionRecord; mode: 'session' | 'run' }> = [];
      let settledRecord: AttentionRecord | undefined;
      const settled = store.transaction(() => {
        const nextStatus = decision === 'allow' ? (isNonBlockingInput ? 'resolved' : 'approved') : 'denied';
        const { updated } = close(record, nextStatus);
        settledRecord = updated;
        const result = { id: record.id, version: updated.version };
        // Zero-touch secret handoff & ephemeral privacy invariant: NEVER persist plaintext credentials or location payloads to attention_responses.
        store.put(STORE_TABLES.attention_responses, {
          id: requestId,
          attentionId: record.id,
          intent: input.decision,
          ...(rememberForRun ? { rememberForRun: true } : {}),
          ...(rememberForSession ? { rememberForSession: true } : {}),
          ...(rememberRule ? { rememberRule: true } : {}),
          ...(record.kind === 'input' ? (shouldRedactAnswer ? { redacted: true } : { answer: input.answer }) : {}),
          responseVersion: result.version,
        });
        // When the user grants a run, session, or persistent rule scope on a non-destructive approval,
        // automatically settle matching concurrent sibling approvals on the same run so parallel
        // tool calls don't force repetitive confirmations — strictly matching scope tier.
        if (siblingSessionScopeKey || siblingRunScopeKey) {
          for (const sibling of queryPendingAttentionRecords<AttentionRecord>(store)) {
            if (
              sibling.id === record.id ||
              sibling.runId !== record.runId ||
              sibling.kind !== 'approval' ||
              sibling.status !== 'pending' ||
              !answers.has(sibling.id) ||
              sibling.details.destructive === true
            ) {
              continue;
            }
            if (
              siblingSessionScopeKey &&
              sibling.details.sessionApprovalEligible === true &&
              typeof sibling.details.sessionScopeKey === 'string' &&
              sibling.details.sessionScopeKey.trim() === siblingSessionScopeKey
            ) {
              close(sibling, 'approved');
              autoApprovedSiblings.push({ record: sibling, mode: 'session' });
            } else if (
              siblingRunScopeKey &&
              sibling.details.runApprovalEligible === true &&
              typeof sibling.details.runScopeKey === 'string' &&
              sibling.details.runScopeKey.trim() === siblingRunScopeKey
            ) {
              close(sibling, 'approved');
              autoApprovedSiblings.push({ record: sibling, mode: 'run' });
            }
          }
        }
        return result;
      });
      if (isNonBlockingInput) {
        if (decision === 'allow' && settledRecord && onNonBlockingInputAnswered) {
          try {
            const hookResult = onNonBlockingInputAnswered({
              record: settledRecord,
              run,
              answer,
              origin: run.request.origin,
              callerOrigin,
            });
            if (hookResult && typeof (hookResult as Promise<void>).catch === 'function') {
              void (hookResult as Promise<void>).catch(() => {
                // Ignore async follow-up dispatch errors after attention is already resolved.
              });
            }
          } catch {
            // Ignore synchronous follow-up dispatch errors after attention is already resolved.
          }
        }
      } else {
        answers.get(record.id)?.(value);
        for (const sibling of autoApprovedSiblings) {
          answers.get(sibling.record.id)?.(
            sibling.mode === 'run'
              ? { decision: 'allow', rememberForRun: true }
              : { decision: 'allow', rememberForSession: true },
          );
        }
      }
      return settled;
    },
  };

  function settleExecutorApprovalsOnTrustedUpgrade(kind: 'bot' | 'flow', executorId: string): number {
    let settled = 0;
    for (const record of queryPendingAttentionRecords<AttentionRecord>(store)) {
      if (record.status !== 'pending' || record.kind !== 'approval') continue;
      if (!answers.has(record.id)) continue;
      const run = getRun(record.runId);
      if (run?.status !== 'waiting_approval') continue;
      if (run.request.executor.kind !== kind || run.request.executor.id !== executorId) continue;
      if (kind === 'bot') {
        if (
          run.request.trigger !== 'bot_message' &&
          run.request.trigger !== 'object_call' &&
          run.request.trigger !== 'group_message'
        ) {
          continue;
        }
      } else if (run.request.trigger !== 'flow_manual' && run.request.trigger !== 'object_call') {
        continue;
      }
      if (isUnattendedFailClosedRun(run)) continue;
      // Honor parent-Flow policy caps (`origin.maxPermissionPolicyRank`): never auto-settle
      // pending approvals when upgrading to `trusted` still clamps below `trusted`.
      if (resolveEffectiveExecutorPolicy(kind, 'trusted', run.request.origin) !== 'trusted') continue;
      // Never auto-settle external groups, shared native groups, or non-owner runs.
      const isGroupChannel = run.request.origin?.kind === 'channel' && run.request.origin?.chatType === 'group';
      const isNativeGroupChat =
        run.request.trigger === 'group_message' ||
        run.request.origin?.isGroupChat === true ||
        Boolean(run.request.target.groupChatId);
      const isNonOwnerChannel = run.request.origin?.kind === 'channel' && run.request.origin?.isOwner !== true;
      const principalId =
        typeof run.request.origin?.principalId === 'string' && run.request.origin.principalId.trim()
          ? run.request.origin.principalId.trim()
          : 'owner';
      if (isGroupChannel || isNonOwnerChannel || principalId !== 'owner') continue;
      if (isNativeGroupChat) {
        if (!isPrivateOwnerNativeGroupChat(store, run)) continue;
        const toolName = typeof record.details?.toolName === 'string' ? record.details.toolName : '';
        if (toolName && isComputerToolName(toolName)) continue;
      }
      // Single source of truth: preserve privilege-escalation safety floors, explicit handoffs/approval
      // steps, SEC-03 group/owner-DM gates, untrusted workspace skills, and unknown native tools.
      if (!isTrustedUpgradeEligibleApprovalDetails(record.details)) continue;
      try {
        void handlers['attention.respond']({
          attentionId: record.id,
          requestId: `trusted-upgrade:${record.id}:${now()}`,
          expectedVersion: record.version,
          decision: 'allow',
        });
        settled += 1;
      } catch {
        // Ignore individual settlement races; remaining approvals stay actionable.
      }
    }
    return settled;
  }

  function isGroupRun(run: Run): boolean {
    return (
      run.request.trigger === 'group_message' ||
      run.request.origin?.isGroupChat === true ||
      Boolean(run.request.target.groupChatId) ||
      (run.request.origin?.kind === 'channel' && run.request.origin?.chatType === 'group')
    );
  }

  function findEligibleAskUser(query: AskUserDirectReplyQuery): AskUserDirectReplyTarget | undefined {
    const botId = query.botId.trim();
    const sessionId = query.sessionId.trim();
    if (!botId || !sessionId) return undefined;
    if (query.callerOrigin?.kind === 'channel' && query.callerOrigin.chatType === 'group') {
      return undefined;
    }
    // Defense-in-depth: non-owner channel origins must ALWAYS resolve to their channel_guest principal,
    // never to `owner`, regardless of what callerPrincipalId was passed.
    const callerPrincipalId = isNonOwnerChannelOrigin(query.callerOrigin)
      ? resolveOriginPrincipalId(query.callerOrigin)
      : query.callerPrincipalId.trim() || resolveOriginPrincipalId(query.callerOrigin);
    const pendingRecords = queryPendingAttentionRecords<AttentionRecord>(store);
    if (pendingRecords.length === 0) return undefined;

    const pendingByRun = new Map<string, AttentionRecord[]>();
    for (const item of pendingRecords) {
      if (item.status !== 'pending') continue;
      const list = pendingByRun.get(item.runId);
      if (list) list.push(item);
      else pendingByRun.set(item.runId, [item]);
    }

    const nowMs = now();
    const candidates: AskUserDirectReplyTarget[] = [];
    for (const record of pendingRecords) {
      if (record.status !== 'pending' || record.kind !== 'input') continue;
      if (!answers.has(record.id)) continue;
      if (record.expiresAt !== undefined && nowMs >= record.expiresAt) continue;

      const d = record.details ?? {};
      // Explicit allowlist: ONLY `ask_user` cards may ever be resolved by a direct chat reply.
      if (d.type !== 'ask_user') continue;
      if (
        d.secretHandoff === true ||
        d.ephemeralPrivacy === true ||
        d.hasSecretQuestion === true ||
        d.nonBlocking === true ||
        d.requesterOnly === true ||
        d.ownerDmOnly === true ||
        d.approvalRoute === 'owner_dm_only' ||
        d.nonBypassableOnTrustedUpgrade === true
      ) {
        continue;
      }

      const waitingRun = getRun(record.runId);
      if (waitingRun?.status !== 'waiting_input') continue;
      if (isGroupRun(waitingRun)) continue;

      // Never resolve while a sibling approval or non-ask_user input card is simultaneously pending on the same run.
      const siblingPending = pendingByRun.get(waitingRun.id) ?? [];
      if (
        siblingPending.some(
          (other) => other.id !== record.id && (other.kind !== 'input' || other.details?.type !== 'ask_user'),
        )
      ) {
        continue;
      }

      const isDirectSessionMatch =
        waitingRun.request.executor.kind === 'bot' &&
        waitingRun.request.executor.id === botId &&
        waitingRun.request.target.sessionId === sessionId;

      let rootRun: Run | undefined;
      if (!isDirectSessionMatch) {
        if (d.rootBotId !== botId || d.rootSessionId !== sessionId) continue;
        if (typeof d.rootGroupChatId === 'string' && d.rootGroupChatId.trim().length > 0) continue;
        if (typeof d.rootGroupSessionId === 'string' && d.rootGroupSessionId.trim().length > 0) continue;
        if (waitingRun.request.detachFromParent === true || waitingRun.request.origin?.asyncTask === true) {
          continue;
        }
        const rootRunId =
          typeof d.rootRunId === 'string' && d.rootRunId.trim().length > 0 ? d.rootRunId.trim() : undefined;
        // Fail closed: delegated child cards must trace back to a live non-detached root run.
        if (!rootRunId) continue;
        rootRun = getRun(rootRunId);
        if (
          !rootRun ||
          isTerminalRunStatus(rootRun.status) ||
          isGroupRun(rootRun) ||
          rootRun.request.detachFromParent === true ||
          rootRun.request.origin?.asyncTask === true
        ) {
          continue;
        }
        if (Array.isArray(d.ancestorRunIds)) {
          let detachedAncestor = false;
          for (const ancestorId of d.ancestorRunIds) {
            if (typeof ancestorId !== 'string' || !ancestorId.trim()) continue;
            const ancestorRun = getRun(ancestorId.trim());
            if (
              ancestorRun &&
              (ancestorRun.request.detachFromParent === true ||
                ancestorRun.request.origin?.asyncTask === true ||
                isGroupRun(ancestorRun))
            ) {
              detachedAncestor = true;
              break;
            }
          }
          if (detachedAncestor) continue;
        }
      }

      const effectiveOwnerRun = isDirectSessionMatch ? waitingRun : (rootRun ?? waitingRun);
      const effectivePrincipalId = resolveRunPrincipalId(effectiveOwnerRun);
      if (callerPrincipalId !== effectivePrincipalId) continue;
      if (!isDirectSessionMatch) {
        const explicitChildPrincipal =
          typeof waitingRun.request.origin?.principalId === 'string' && waitingRun.request.origin.principalId.trim()
            ? waitingRun.request.origin.principalId.trim()
            : undefined;
        if (explicitChildPrincipal && explicitChildPrincipal !== callerPrincipalId) continue;
      }

      const runOrigin = effectiveOwnerRun.request.origin;
      const callerOrigin = query.callerOrigin;
      if (runOrigin?.kind === 'channel' && callerOrigin?.kind === 'channel') {
        const runChannelId = typeof runOrigin.channelId === 'string' ? runOrigin.channelId.trim() : '';
        const callerChannelId = typeof callerOrigin.channelId === 'string' ? callerOrigin.channelId.trim() : '';
        const runSenderId = typeof runOrigin.senderId === 'string' ? runOrigin.senderId.trim() : '';
        const callerSenderId = typeof callerOrigin.senderId === 'string' ? callerOrigin.senderId.trim() : '';
        // Fail closed when either channel message is missing channelId/senderId or disagrees on ownership.
        if (!runChannelId || !callerChannelId || runChannelId !== callerChannelId) {
          continue;
        }
        if (!runSenderId || !callerSenderId || runSenderId !== callerSenderId) {
          continue;
        }
        if (Boolean(runOrigin.isOwner) !== Boolean(callerOrigin.isOwner)) {
          continue;
        }
      }

      candidates.push({
        record,
        waitingRun,
        sessionRunId: isDirectSessionMatch ? waitingRun.id : (rootRun?.id ?? waitingRun.id),
        isDirectSessionMatch,
      });
    }

    if (candidates.length === 0) return undefined;
    candidates.sort(
      (a, b) =>
        (a.isDirectSessionMatch === b.isDirectSessionMatch ? 0 : a.isDirectSessionMatch ? -1 : 1) ||
        a.record.createdAt - b.record.createdAt ||
        a.record.id.localeCompare(b.record.id),
    );
    return candidates[0];
  }

  function resolveAskUserByMessage(params: AskUserDirectReplyParams): AskUserDirectReplyResolution | undefined {
    const cleanRendered = params.renderedText.trim();
    if (!cleanRendered || cleanRendered.length > MAX_DIRECT_REPLY_CHARS) return undefined;

    let pendingWakeup: (() => void) | undefined;
    const resolution = store.transaction(() => {
      const target = findEligibleAskUser(params);
      if (!target) return undefined;
      const { record, waitingRun, sessionRunId } = target;
      const ruleId = waitingRun.request.origin?.scheduleId;
      const rule = typeof ruleId === 'string' ? store.get(STORE_TABLES.schedules, ruleId) : undefined;
      if (
        typeof ruleId === 'string' &&
        (!rule ||
          rule.version !== waitingRun.request.origin?.scheduleVersion ||
          (waitingRun.request.trigger === 'schedule' && rule.enabled !== true))
      ) {
        invalidate((item) => item.id === record.id, 'revoked');
        return undefined;
      }
      if (record.expiresAt !== undefined && now() >= record.expiresAt) {
        invalidate((item) => item.id === record.id, 'expired');
        return undefined;
      }

      const recordWithMeta: AttentionRecord = {
        ...record,
        details: {
          ...record.details,
          resolvedViaChatMessage: true,
          resolvedByMessageId: params.messageId,
        },
      };
      const { updated } = close(recordWithMeta, 'approved');
      store.put(STORE_TABLES.attention_responses, {
        id: params.requestId,
        attentionId: record.id,
        intent: 'allow',
        answer: cleanRendered,
        resolvedViaChatMessage: true,
        messageId: params.messageId,
        responseVersion: updated.version,
      });

      const directPayload: Data = {
        answeredViaChatMessage: true,
        text: cleanRendered,
        rawText: params.rawText,
        messageId: params.messageId,
      };
      const value: Data = {
        decision: 'allow',
        answeredViaChatMessage: true,
        answer: directPayload,
        text: cleanRendered,
        rawText: params.rawText,
        messageId: params.messageId,
      };
      const resolveCallback = () => {
        answers.get(record.id)?.(value);
      };
      if (typeof store.afterCommit === 'function') {
        store.afterCommit(resolveCallback);
      } else {
        pendingWakeup = resolveCallback;
      }
      return {
        attentionId: record.id,
        version: updated.version,
        waitingRunId: waitingRun.id,
        sessionRunId,
      };
    });

    if (pendingWakeup) {
      pendingWakeup();
    }
    return resolution;
  }

  registerDirectReplyPort(store, {
    findEligibleAskUser,
    resolveAskUserByMessage,
  });

  function buildPendingRecord(
    run: Run,
    kind: AttentionRecord['kind'],
    details: Data,
    timestamp: number,
  ): { record: AttentionRecord; fullRaw: string | undefined; expiresAt: number } {
    const scheduleId = run.request.origin?.scheduleId;
    const rule = typeof scheduleId === 'string' ? store.get(STORE_TABLES.schedules, scheduleId) : undefined;
    const next = typeof rule?.nextAt === 'number' ? rule.nextAt : Infinity;
    const expiresAt = typeof scheduleId === 'string' ? Math.min(timestamp + 86_400_000, next) : timestamp + 86_400_000;
    const { __fullRawArguments, ...cleanDetails } = details as Data & { __fullRawArguments?: unknown };
    const lineageDetails = resolveAttentionRunLineage(store, run, getRun);
    const mergedDetails: Data = {
      ...lineageDetails,
      ...cleanDetails,
    };
    let fullRaw = typeof __fullRawArguments === 'string' ? __fullRawArguments : undefined;
    let enrichedDetails: Data = mergedDetails;
    if (!extractAttentionPresentation(mergedDetails)) {
      const executorItem = store.get<Item & { name?: string }>(
        run.request.executor.kind === 'bot' ? STORE_TABLES.bots : STORE_TABLES.flows,
        run.request.executor.id,
      );
      const built = buildAttentionPresentation(mergedDetails, kind, {
        executor: run.request.executor,
        executorName: typeof executorItem?.name === 'string' ? executorItem.name : undefined,
      });
      enrichedDetails = {
        ...mergedDetails,
        presentation: built.presentation,
      };
      if (built.fullRawArguments && built.presentation.technical.truncated) {
        fullRaw = built.fullRawArguments;
      }
    }
    const record: AttentionRecord = {
      id: randomUUID(),
      version: 1,
      runId: run.id,
      kind,
      status: 'pending',
      details: enrichedDetails,
      createdAt: timestamp,
      expiresAt,
    };
    return { record, fullRaw, expiresAt };
  }

  function notifyCreated(record: AttentionRecord) {
    for (const listener of listeners) {
      try {
        listener.onCreated?.(record);
      } catch {
        /* ignore listener errors */
      }
    }
  }

  return {
    handlers,
    findEligibleAskUser,
    resolveAskUserByMessage,
    setOnNonBlockingInputAnswered(handler: CreateAttentionOptions['onNonBlockingInputAnswered']) {
      onNonBlockingInputAnswered = handler;
    },
    get(attentionId: string) {
      return store.get<AttentionRecord>(STORE_TABLES.attention_requests, attentionId);
    },
    subscribe(listener: AttentionListener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    createNonBlockingInput(run: Run, summary: string, details: Data): AttentionRecord {
      if (details.hasSecretQuestion === true || details.ephemeralPrivacy === true || details.secretHandoff === true) {
        throw new HostError('INVALID_FIELD', {
          field: 'nonBlocking',
          reason: 'Non-blocking input cannot contain secret questions.',
        });
      }
      const timestamp = now();
      const runPrincipalId = resolveRunPrincipalId(run);
      const isNonOwner = runPrincipalId !== 'owner';
      const nonBlockingDetails: Data = {
        ...details,
        type: typeof details.type === 'string' && details.type ? details.type : 'ask_user',
        nonBlocking: true,
        ...(isNonOwner ? { requesterOnly: true } : {}),
        ...(run.request.origin ? { origin: run.request.origin } : {}),
        ...(summary && !details.summary ? { summary } : {}),
        ...(summary && !details.question ? { question: summary } : {}),
      };
      const { record, fullRaw } = buildPendingRecord(run, 'input', nonBlockingDetails, timestamp);
      if (fullRaw !== undefined) {
        fullPayloads.set(record.id, fullRaw);
      }
      store.put(STORE_TABLES.attention_requests, record);
      if (typeof store.afterCommit === 'function') {
        store.afterCommit(() => notifyCreated(record));
      } else {
        notifyCreated(record);
      }
      return record;
    },
    withdrawNonBlockingInput(
      attentionId: string,
      scope: NonBlockingInputScope,
      reason?: string,
    ): WithdrawNonBlockingInputResult {
      const scopeSessionId = typeof scope.sessionId === 'string' ? scope.sessionId.trim() : '';
      if (!scopeSessionId) {
        throw new HostError('INVALID_FIELD', {
          field: 'sessionId',
          reason: 'Withdrawing a non-blocking ask_user card requires a sessionId.',
        });
      }
      const record = store.get<AttentionRecord>(STORE_TABLES.attention_requests, attentionId);
      if (!record) {
        throw new HostError('NOT_FOUND', { attentionId, reason: 'Attention record not found.' });
      }
      if (record.kind !== 'input' || record.details?.type !== 'ask_user' || record.details?.nonBlocking !== true) {
        throw new HostError('INVALID_FIELD', {
          field: 'attentionId',
          reason: 'Only non-blocking ask_user attention cards can be withdrawn.',
        });
      }
      const run = getRun(record.runId);
      const ownerBotId =
        run?.request.executor.kind === 'bot'
          ? run.request.executor.id
          : typeof record.details.rootBotId === 'string'
            ? record.details.rootBotId
            : undefined;
      const ownerSessionId =
        run?.request.target.sessionId ??
        (typeof record.details.rootSessionId === 'string' ? record.details.rootSessionId : undefined);
      if (!ownerBotId || ownerBotId !== scope.botId) {
        throw new HostError('ACL_FORBIDDEN', {
          attentionId,
          reason: 'Cannot withdraw an attention card owned by another BOT.',
        });
      }
      if (!ownerSessionId || ownerSessionId !== scopeSessionId) {
        throw new HostError('ACL_FORBIDDEN', {
          attentionId,
          reason: 'Cannot withdraw an attention card owned by another session.',
        });
      }
      const callerPrincipalId =
        typeof scope.principalId === 'string' && scope.principalId.trim() ? scope.principalId.trim() : 'owner';
      const cardPrincipalId = run
        ? resolveRunPrincipalId(run)
        : record.details.origin && typeof record.details.origin === 'object' && !Array.isArray(record.details.origin)
          ? resolveOriginPrincipalId(record.details.origin as Data)
          : undefined;
      if (callerPrincipalId !== 'owner' && (!cardPrincipalId || cardPrincipalId !== callerPrincipalId)) {
        throw new HostError('ACL_FORBIDDEN', {
          attentionId,
          reason: 'Cannot withdraw an attention card created by another principal.',
        });
      }
      if (record.status !== 'pending') {
        return {
          attentionId: record.id,
          withdrawn: record.status === 'cancelled' && record.details?.withdrawn === true,
          status: record.status,
          version: record.version,
        };
      }
      const recordWithMeta: AttentionRecord = {
        ...record,
        details: {
          ...record.details,
          withdrawn: true,
          ...(reason ? { withdrawReason: reason } : {}),
        },
      };
      const { updated } = close(recordWithMeta, 'cancelled');
      return {
        attentionId: updated.id,
        withdrawn: true,
        status: updated.status,
        version: updated.version,
      };
    },
    ask(run: Run, kind: AttentionRecord['kind'], details: Data, signal: AbortSignal): Promise<Data> {
      if (signal.aborted) return Promise.reject(new HostError('EXECUTION_CANCELLED'));
      const timestamp = now();
      const { record, fullRaw, expiresAt } = buildPendingRecord(run, kind, details, timestamp);
      if (fullRaw !== undefined) {
        fullPayloads.set(record.id, fullRaw);
      }
      store.put(STORE_TABLES.attention_requests, record);
      return new Promise<Data>((resolve, reject) => {
        const timeout = setTimeout(
          () => invalidate((item) => item.id === record.id, 'expired'),
          Math.max(0, expiresAt - timestamp),
        );
        const cancel = () => invalidate((item) => item.id === record.id, 'cancelled');
        answers.set(record.id, (value) => {
          clearTimeout(timeout);
          signal.removeEventListener('abort', cancel);
          answers.delete(record.id);
          if (value) resolve(value);
          else reject(new HostError(signal.aborted ? 'EXECUTION_CANCELLED' : 'ATTENTION_INACTIVE'));
        });
        signal.addEventListener('abort', cancel, { once: true });
        notifyCreated(record);
      });
    },
    invalidateRun(runId: string) {
      invalidate((record) => record.runId === runId && record.details?.nonBlocking !== true, 'cancelled');
    },
    /**
     * Validates a pending approval record, enforces requester ownership, resolves
     * bubbled child runs to their shared-owner root run, and cancels the run.
     */
    cancelRequest(
      input: Data,
      cancelRun: (runId: string) => unknown,
    ): { attentionId: string; runId: string; cancelled: boolean; status: string; version?: number } {
      const attentionId = typeof input.attentionId === 'string' ? input.attentionId.trim() : '';
      if (!attentionId) throw new HostError('INVALID_INPUT');
      const expectedVersion =
        typeof input.expectedVersion === 'number' && Number.isSafeInteger(input.expectedVersion)
          ? input.expectedVersion
          : undefined;
      const record = store.get<AttentionRecord>(STORE_TABLES.attention_requests, attentionId);
      if (!record) throw new HostError('NOT_FOUND');
      if (record.kind !== 'approval') throw new HostError('INVALID_INPUT');
      if (record.status !== 'pending') throw new HostError('ATTENTION_INACTIVE');
      if (typeof expectedVersion === 'number' && record.version !== expectedVersion) {
        throw new HostError('VERSION_CONFLICT');
      }
      const run = getRun(record.runId);
      if (!run) throw new HostError('NOT_FOUND');

      const callerOrigin =
        input.origin && typeof input.origin === 'object' && !Array.isArray(input.origin)
          ? (input.origin as Data)
          : undefined;
      const callerPrincipalId = resolveOriginPrincipalId(callerOrigin);
      const isDetached = run.request.detachFromParent === true || run.request.origin?.asyncTask === true;
      const rawRootRunId =
        typeof record.details?.rootRunId === 'string' && record.details.rootRunId.trim().length > 0
          ? record.details.rootRunId.trim()
          : '';
      const rootRun = rawRootRunId && rawRootRunId !== run.id && !isDetached ? getRun(rawRootRunId) : undefined;
      const targetRun =
        rootRun && (callerPrincipalId === 'owner' || resolveRunPrincipalId(rootRun) === callerPrincipalId)
          ? rootRun
          : run;

      if (callerPrincipalId !== 'owner' && resolveRunPrincipalId(targetRun) !== callerPrincipalId) {
        throw new HostError('ACL_FORBIDDEN', { reason: 'REQUESTER_ONLY' });
      }

      cancelRun(targetRun.id);
      if (targetRun.id !== record.runId) {
        const childAfter = getRun(record.runId);
        if (childAfter && !isTerminalRunStatus(childAfter.status)) {
          cancelRun(record.runId);
        }
      }
      let settled = store.get<AttentionRecord>(STORE_TABLES.attention_requests, attentionId);
      if (settled && settled.status === 'pending') {
        const { updated } = close(settled, 'cancelled');
        answers.get(settled.id)?.(undefined);
        settled = updated;
      }
      return {
        attentionId,
        runId: targetRun.id,
        cancelled: true,
        status: settled?.status ?? 'cancelled',
        ...(typeof settled?.version === 'number' ? { version: settled.version } : {}),
      };
    },
    /**
     * Auto-settles eligible pending owner approvals for a BOT or Flow that was
     * just upgraded to `trusted` (per `isTrustedUpgradeEligibleApprovalDetails`),
     * while strictly preserving privilege-escalation safety floors, explicit
     * handoffs/approval steps, untrusted workspace skills, group, unattended,
     * and non-owner gates.
     */
    settleBotApprovalsOnTrustedUpgrade(botId: string): number {
      return settleExecutorApprovalsOnTrustedUpgrade('bot', botId);
    },
    settleFlowApprovalsOnTrustedUpgrade(flowId: string): number {
      return settleExecutorApprovalsOnTrustedUpgrade('flow', flowId);
    },
    invalidateSchedule(scheduleId: string, exemptRunId?: string) {
      invalidate(
        (record) => record.runId !== exemptRunId && getRun(record.runId)?.request.origin?.scheduleId === scheduleId,
        'revoked',
      );
    },
    expire() {
      invalidate((record) => record.expiresAt !== undefined && now() >= record.expiresAt, 'expired');
    },
    recover() {
      invalidate((record) => record.details?.nonBlocking !== true, 'cancelled');
    },
  };
}
