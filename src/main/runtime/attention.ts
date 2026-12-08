import { randomUUID } from 'node:crypto';
import { extractAttentionPresentation, isTerminalRunStatus } from '@tidehand/remote-protocol';
import { HostError, type Data, type Handlers, type Item, type Run, type Store } from '../../shared/host';
import { HIGH_RISK_SENSITIVE_REASONS, isUnattendedFailClosedRun } from '../policy/trusted-policy';
import { resolveAttentionRunLineage } from './attention-lineage';
import { buildAttentionPresentation, truncateUtf8Safe } from './attention-presenter';
import { queryAttentionRecords, queryPendingAttentionRecords } from '../storage/indexed-queries';

const MAX_FULL_PAYLOAD_RPC_BYTES = 512 * 1024;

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

export function createAttention(store: Store, getRun: (id: string) => Run | undefined, now: () => number) {
  const answers = new Map<string, (value: Data | undefined) => void>();
  const fullPayloads = new Map<string, string>();
  const listeners = new Set<AttentionListener>();

  function close(record: AttentionRecord, status: string, value?: Data) {
    fullPayloads.delete(record.id);
    const updated = store.put<AttentionRecord>('attention_requests', {
      ...record,
      status,
      version: record.version + 1,
    });
    for (const listener of listeners) {
      try {
        listener.onSettled?.(updated);
      } catch {
        /* ignore listener errors */
      }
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
      const record = store.get<AttentionRecord>('attention_requests', input.attentionId);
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
      const previous = store.get('attention_responses', requestId);
      if (previous) {
        const answerMismatch = previous.redacted === true ? false : previous.answer !== input.answer;
        if (previous.attentionId !== input.attentionId || previous.intent !== input.decision || answerMismatch) {
          throw new HostError('REQUEST_CONFLICT');
        }
        return { id: previous.attentionId, version: previous.responseVersion };
      }
      const record = store.get<AttentionRecord>('attention_requests', input.attentionId);
      if (!record) throw new HostError('NOT_FOUND');
      const run = getRun(record.runId);
      if (!run || isTerminalRunStatus(run.status) || record.status !== 'pending' || !answers.has(record.id)) {
        throw new HostError('ATTENTION_INACTIVE');
      }
      if (record.version !== input.expectedVersion) throw new HostError('VERSION_CONFLICT');
      const ruleId = run.request.origin?.scheduleId;
      const rule = typeof ruleId === 'string' ? store.get('schedules', ruleId) : undefined;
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
      const shouldRedactAnswer = isSecretHandoff || isEphemeralPrivacy;
      const isRequesterOnly = record.details.requesterOnly === true;
      if (isRequesterOnly) {
        const runOwnerPrincipalId =
          typeof run.request.origin?.principalId === 'string' && run.request.origin.principalId.trim()
            ? run.request.origin.principalId.trim()
            : 'owner';
        const callerOrigin =
          input.origin && typeof input.origin === 'object' && !Array.isArray(input.origin)
            ? (input.origin as Data)
            : undefined;
        const callerPrincipalId =
          typeof callerOrigin?.principalId === 'string' && callerOrigin.principalId.trim()
            ? callerOrigin.principalId.trim()
            : 'owner';
        if (callerPrincipalId !== runOwnerPrincipalId) {
          throw new HostError('ACL_FORBIDDEN', { reason: 'REQUESTER_ONLY' });
        }
      }
      const allowEmptyAnswer = record.details.allowEmptyAnswer === true;
      const answer = typeof input.answer === 'string' ? input.answer.trim() : '';
      if (answer.length > 16000 || (decision === 'allow' && record.kind === 'input' && !answer && !allowEmptyAnswer)) {
        throw new HostError('INVALID_INPUT');
      }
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
        ...(rememberForSession ? { rememberForSession: true } : {}),
        ...(rememberRule ? { rememberRule: true } : {}),
        ...(record.kind === 'input' && decision === 'allow' ? { answer } : {}),
      };
      const sessionScopeKey =
        record.kind === 'approval' &&
        decision === 'allow' &&
        (rememberForSession || rememberRule) &&
        record.details.sessionApprovalEligible === true &&
        record.details.destructive !== true &&
        typeof record.details.sessionScopeKey === 'string' &&
        record.details.sessionScopeKey.trim().length > 0
          ? record.details.sessionScopeKey.trim()
          : undefined;
      const autoApprovedSiblings: AttentionRecord[] = [];
      const settled = store.transaction(() => {
        const { updated } = close(record, decision === 'allow' ? 'approved' : 'denied');
        const result = { id: record.id, version: updated.version };
        // Zero-touch secret handoff & ephemeral privacy invariant: NEVER persist plaintext credentials or location payloads to attention_responses.
        store.put('attention_responses', {
          id: requestId,
          attentionId: record.id,
          intent: input.decision,
          ...(rememberForSession ? { rememberForSession: true } : {}),
          ...(rememberRule ? { rememberRule: true } : {}),
          ...(record.kind === 'input' ? (shouldRedactAnswer ? { redacted: true } : { answer: input.answer }) : {}),
          responseVersion: result.version,
        });
        // When the user grants a session or persistent rule scope on a non-destructive approval,
        // automatically settle matching concurrent sibling approvals on the same run so parallel
        // tool calls don't force repetitive confirmations.
        if (sessionScopeKey) {
          for (const sibling of queryPendingAttentionRecords<AttentionRecord>(store)) {
            if (
              sibling.id === record.id ||
              sibling.runId !== record.runId ||
              sibling.kind !== 'approval' ||
              sibling.status !== 'pending' ||
              !answers.has(sibling.id)
            ) {
              continue;
            }
            if (
              sibling.details.sessionApprovalEligible === true &&
              sibling.details.destructive !== true &&
              typeof sibling.details.sessionScopeKey === 'string' &&
              sibling.details.sessionScopeKey.trim() === sessionScopeKey
            ) {
              close(sibling, 'approved');
              autoApprovedSiblings.push(sibling);
            }
          }
        }
        return result;
      });
      answers.get(record.id)?.(value);
      for (const sibling of autoApprovedSiblings) {
        answers.get(sibling.id)?.({ decision: 'allow', rememberForSession: true });
      }
      return settled;
    },
  };

  function settleExecutorApprovalsOnTrustedUpgrade(kind: 'bot' | 'flow', executorId: string): number {
    const NON_BYPASSABLE_APPROVAL_TYPES = new Set([
      'external_write',
      'browser_handoff',
      'secret_handoff',
      'mcp_setup',
      'model_handoff',
      'settings_action',
      'computer_use',
      'bot_lifecycle',
      'flow_lifecycle',
      'flow_approval',
      'schedule_lifecycle',
    ]);
    const NON_BYPASSABLE_REASONS = new Set([
      ...HIGH_RISK_SENSITIVE_REASONS,
      'BROWSER_HANDOFF_REQUEST',
      'BOT_UPDATE_CONFIRMATION',
      'GROUP_CHAT_MUTATION_APPROVAL',
    ]);
    let settled = 0;
    for (const record of queryPendingAttentionRecords<AttentionRecord>(store)) {
      if (record.status !== 'pending' || record.kind !== 'approval') continue;
      if (!answers.has(record.id)) continue;
      const run = getRun(record.runId);
      if (!run || run.status !== 'waiting_approval') continue;
      if (run.request.executor.kind !== kind || run.request.executor.id !== executorId) continue;
      if (kind === 'bot') {
        if (run.request.trigger !== 'bot_message') continue;
      } else if (run.request.trigger !== 'flow_manual' && run.request.trigger !== 'object_call') {
        continue;
      }
      if (isUnattendedFailClosedRun(run)) continue;
      // Never auto-settle group or non-owner runs.
      const isGroupChannel = run.request.origin?.kind === 'channel' && run.request.origin?.chatType === 'group';
      const isNativeGroupChat = run.request.origin?.isGroupChat === true || Boolean(run.request.target.groupChatId);
      const isNonOwnerChannel = run.request.origin?.kind === 'channel' && run.request.origin?.isOwner !== true;
      const principalId =
        typeof run.request.origin?.principalId === 'string' && run.request.origin.principalId.trim()
          ? run.request.origin.principalId.trim()
          : 'owner';
      if (isGroupChannel || isNativeGroupChat || isNonOwnerChannel || principalId !== 'owner') continue;
      // Preserve all high-risk, destructive, catastrophic, safety-floor, external-write, handoff, and non-bypassable gates.
      const d = record.details ?? {};
      if (typeof d.safetyFloorCategory === 'string' && d.safetyFloorCategory.length > 0) continue;
      if (d.nonBypassableOnTrustedUpgrade === true) continue;
      if (d.riskLevel === 'high' || d.destructive === true || d.shellCatastrophic === true) continue;
      if (d.external === true || d.externalFile === true || d.outsideWorkspace === true) continue;
      if (d.approvalRoute === 'owner_dm_only' || d.ownerDmOnly === true || d.requesterOnly === true) continue;
      const approvalKind =
        typeof d.type === 'string' ? d.type : typeof d.approvalType === 'string' ? d.approvalType : undefined;
      const reasonCode =
        typeof d.reason === 'string' ? d.reason : typeof d.sensitiveReason === 'string' ? d.sensitiveReason : undefined;
      if (approvalKind && NON_BYPASSABLE_APPROVAL_TYPES.has(approvalKind)) continue;
      if (reasonCode && NON_BYPASSABLE_REASONS.has(reasonCode)) continue;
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

  return {
    handlers,
    get(attentionId: string) {
      return store.get<AttentionRecord>('attention_requests', attentionId);
    },
    subscribe(listener: AttentionListener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    ask(run: Run, kind: AttentionRecord['kind'], details: Data, signal: AbortSignal): Promise<Data> {
      if (signal.aborted) return Promise.reject(new HostError('EXECUTION_CANCELLED'));
      const timestamp = now();
      const scheduleId = run.request.origin?.scheduleId;
      const rule = typeof scheduleId === 'string' ? store.get('schedules', scheduleId) : undefined;
      const next = typeof rule?.nextAt === 'number' ? rule.nextAt : Infinity;
      const expiresAt =
        typeof scheduleId === 'string' ? Math.min(timestamp + 86_400_000, next) : timestamp + 86_400_000;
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
          run.request.executor.kind === 'bot' ? 'bots' : 'flows',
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
      if (fullRaw !== undefined) {
        fullPayloads.set(record.id, fullRaw);
      }
      store.put('attention_requests', record);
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
        for (const listener of listeners) {
          try {
            listener.onCreated?.(record);
          } catch {
            /* ignore listener errors */
          }
        }
      });
    },
    invalidateRun(runId: string) {
      invalidate((record) => record.runId === runId, 'cancelled');
    },
    /**
     * Auto-settles pending non-high-risk owner approvals for a BOT or Flow that was
     * just upgraded to `trusted`, while strictly preserving high-risk, destructive,
     * handoff, external-write, group, unattended, and non-owner gates.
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
      invalidate(() => true, 'cancelled');
    },
  };
}
