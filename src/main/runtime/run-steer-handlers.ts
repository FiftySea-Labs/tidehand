import { createHash, randomUUID } from 'node:crypto';
import { renderMentionDisplayText } from '@tidehand/composer-kit';
import type { SteerFallbackReason } from '@tidehand/remote-protocol';
import {
  HostError,
  type Data,
  type Domains,
  type Handlers,
  type Item,
  type Models,
  type ModelSelection,
  type Run,
  type RunRequest,
  type SteerDeliveryResult,
} from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import {
  buildVoiceDictationTurnContextSection,
  prependTurnContext,
  renderTurnContextBlock,
} from '../context/turn-context';
import { createLogger } from '../diagnostics/logger';
import { resolveRunPrincipalId } from '../remote/acl/grants';
import { OWNER_PRINCIPAL_ID } from '../remote/acl/types';
import { queryQueuedRuns } from '../storage/indexed-queries';
import type { WorkspaceStore } from '../storage/sqlite';
import { findEligibleAskUserForMessage } from './attention';

const MAX_DIRECT_REPLY_CHARS = 16_000;
/** Matches `MAX_CONVERSATION_MESSAGE_CHARS` in `domains/common.ts` without importing domain modules. */
const MAX_CONVERSATION_MESSAGE_CHARS = 100_000;

const steerLog = createLogger('runtime:steer');

function normalizeForDigest(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeForDigest);
  if (!value || typeof value !== 'object') return value;
  const source = value as Data;
  return Object.fromEntries(
    Object.keys(source)
      .sort()
      .map((key) => [key, normalizeForDigest(source[key])]),
  );
}

/** Matches `conversations.send` request fingerprint canonicalization without importing domain modules. */
function digestRequestFingerprint(value: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(normalizeForDigest(value)) ?? 'null')
    .digest('hex');
}

export interface RunSteerHandlerDeps {
  store: WorkspaceStore;
  now: () => number;
  active: Map<string, { key: string }>;
  promotingRuns: Map<string, { token: string; activeRunId: string }>;
  get: (id: string) => Run | undefined;
  runId: (input: Data) => string;
  targetKey: (request: RunRequest) => string;
  terminal: (status: Run['status']) => boolean;
  isEditLocked: (run: Run) => boolean;
  queueOrderOf: (run: Run) => number;
  update: (id: string, type: string, patch: Partial<Run>, payload?: Data) => Run;
  publish: () => void;
  getDomains: () => Domains | undefined;
  getModels: () => Models | undefined;
  resolveSteerContext?: (run: Run, text: string) => Promise<string | undefined> | string | undefined;
}

export function createRunSteerAndQueueHandlers(deps: RunSteerHandlerDeps): Handlers {
  const {
    store,
    now,
    active,
    promotingRuns,
    get,
    runId,
    targetKey,
    terminal,
    isEditLocked,
    queueOrderOf,
    update,
    publish,
    getDomains,
    getModels,
    resolveSteerContext,
  } = deps;

  const inFlightSteerRequests = new Map<string, { fingerprint: string; promise: Promise<SteerDeliveryResult> }>();

  function canLiveSteerRun(run: Run): boolean {
    return run.request.trigger === 'bot_message' && run.request.input?.silentByDefault !== true;
  }

  async function buildSteerPromptContent(
    run: Run,
    rawText: string,
    replyPreview?: string,
    voiceDictation?: boolean,
  ): Promise<string> {
    const displayText = renderMentionDisplayText(rawText);
    const trimmedReply = replyPreview?.trim();
    const bodyText = trimmedReply
      ? `Replying to earlier message: "${renderMentionDisplayText(trimmedReply)}"\n\n${displayText}`
      : displayText;
    const dictationSection = buildVoiceDictationTurnContextSection(voiceDictation === true, displayText);
    const withDictationHint = dictationSection
      ? prependTurnContext(bodyText, renderTurnContextBlock([dictationSection]))
      : bodyText;
    const resolver = resolveSteerContext ?? getDomains()?.resolveSteerContext;
    if (!resolver) return withDictationHint;
    try {
      const contextBlock = (await resolver(run, rawText))?.trim();
      return contextBlock ? `${contextBlock}\n\n${withDictationHint}` : withDictationHint;
    } catch (err) {
      steerLog.warn('Failed to resolve steer mention context; falling back to display text', {
        runId: run.id,
        error: err instanceof Error ? err.message : String(err),
      });
      return withDictationHint;
    }
  }

  function assertQueuedRunOwnership(current: Run, input: Data): void {
    const explicitOrigin =
      input.origin && typeof input.origin === 'object' && !Array.isArray(input.origin)
        ? (input.origin as Data)
        : undefined;
    const callerPrincipalId =
      typeof explicitOrigin?.principalId === 'string' && explicitOrigin.principalId.trim()
        ? explicitOrigin.principalId.trim()
        : OWNER_PRINCIPAL_ID;
    const queuedPrincipalId = resolveRunPrincipalId(current);
    if (callerPrincipalId !== OWNER_PRINCIPAL_ID && queuedPrincipalId !== callerPrincipalId) {
      throw new HostError('ACL_FORBIDDEN', {
        reason: 'CROSS_PRINCIPAL_QUEUED_RUN',
        runId: current.id,
      });
    }
  }

  /**
   * Rotate `targetRunId` to the head of `principalId`'s existing queue slots in `scopeKey`
   * without ever decrementing `queueOrder` below that principal's earliest slot.
   * This prevents a non-owner from repeatedly promoting two of their own queued runs
   * to decrement `queueOrder` past an earlier run from another principal.
   */
  function rotateSamePrincipalQueuedRunToHead(
    scopeKey: string,
    targetRunId: string,
    principalId: string,
    clearEditLock: boolean,
  ): boolean {
    const samePrincipalRuns = queryQueuedRuns(store)
      .filter((r) => targetKey(r.request) === scopeKey && resolveRunPrincipalId(r) === principalId)
      .sort((a, b) => queueOrderOf(a) - queueOrderOf(b) || a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    const targetIdx = samePrincipalRuns.findIndex((r) => r.id === targetRunId);
    if (targetIdx < 0) return false;
    if (targetIdx === 0) {
      const head = samePrincipalRuns[0];
      if (clearEditLock && head.editLockedAt !== undefined) {
        store.put<Run>(STORE_TABLES.runs, { ...head, editLockedAt: undefined });
        return true;
      }
      return false;
    }
    const prefix = samePrincipalRuns.slice(0, targetIdx + 1);
    const slots = prefix.map(queueOrderOf);
    const target = prefix[targetIdx];
    store.put<Run>(STORE_TABLES.runs, {
      ...target,
      ...(clearEditLock ? { editLockedAt: undefined } : {}),
      queueOrder: slots[0],
    });
    for (let i = 0; i < targetIdx; i += 1) {
      const shifted = prefix[i];
      const nextSlot = slots[i + 1];
      if (queueOrderOf(shifted) !== nextSlot) {
        store.put<Run>(STORE_TABLES.runs, { ...shifted, queueOrder: nextSlot });
      }
    }
    return true;
  }

  return {
    'runs.updateQueued': (input) => {
      const id = runId(input);
      const nextText = typeof input.text === 'string' ? input.text.trim() : '';
      if (!nextText || nextText.length > MAX_CONVERSATION_MESSAGE_CHARS) throw new HostError('INVALID_INPUT');
      return store.transaction(() => {
        const current = get(id);
        if (!current || current.status !== 'queued' || active.has(id)) throw new HostError('RUN_NOT_QUEUED');
        assertQueuedRunOwnership(current, input);
        if (promotingRuns.has(id)) throw new HostError('QUEUED_RUN_EDIT_LOCKED', { runId: id });
        const updated: Run = {
          ...current,
          editLockedAt: undefined,
          request: {
            ...current.request,
            input: { ...(current.request.input ?? {}), text: nextText },
          },
        };
        store.put(STORE_TABLES.runs, updated);
        const messageId = current.request.input?.messageId;
        if (typeof messageId === 'string') {
          const msg = store.get(STORE_TABLES.messages, messageId);
          if (msg && msg.role === 'user') store.put(STORE_TABLES.messages, { ...msg, text: nextText });
        }
        publish();
        return updated;
      });
    },

    'runs.resumePausedQueue': (input) => {
      const id = runId(input);
      return store.transaction(() => {
        const current = get(id);
        if (!current || current.status !== 'queued' || active.has(id)) throw new HostError('RUN_NOT_QUEUED');
        assertQueuedRunOwnership(current, input);
        if (promotingRuns.has(id)) throw new HostError('QUEUED_RUN_EDIT_LOCKED', { runId: id });
        if (!current.restorePaused && !current.userPaused) return current;
        const updated = update(id, current.userPaused ? 'queue_resumed' : 'restore_resumed', {
          restorePaused: undefined,
          restorePauseReason: undefined,
          userPaused: undefined,
          userPausedAt: undefined,
        });
        publish();
        return updated;
      });
    },

    'runs.queue.pause': (input) => {
      const id = runId(input);
      return store.transaction(() => {
        const current = get(id);
        if (!current || current.status !== 'queued' || active.has(id)) throw new HostError('RUN_NOT_QUEUED');
        assertQueuedRunOwnership(current, input);
        if (promotingRuns.has(id)) throw new HostError('QUEUED_RUN_EDIT_LOCKED', { runId: id });
        if (current.userPaused === true) return current;
        const updated = update(id, 'queue_paused', {
          userPaused: true,
          userPausedAt: now(),
          editLockedAt: undefined,
        });
        publish();
        return updated;
      });
    },

    'runs.queue.resume': (input) => {
      const id = runId(input);
      return store.transaction(() => {
        const current = get(id);
        if (!current || current.status !== 'queued' || active.has(id)) throw new HostError('RUN_NOT_QUEUED');
        assertQueuedRunOwnership(current, input);
        if (promotingRuns.has(id)) throw new HostError('QUEUED_RUN_EDIT_LOCKED', { runId: id });
        if (!current.userPaused && !current.restorePaused) return current;
        const updated = update(id, 'queue_resumed', {
          userPaused: undefined,
          userPausedAt: undefined,
          restorePaused: undefined,
          restorePauseReason: undefined,
        });
        publish();
        return updated;
      });
    },

    'runs.queue.merge': (input) => {
      const botId = typeof input.botId === 'string' ? input.botId.trim() : '';
      const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
      const rawIds = Array.isArray(input.runIds)
        ? [
            ...new Set(
              input.runIds
                .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
                .map((value) => value.trim()),
            ),
          ]
        : [];
      if (!botId || !sessionId || rawIds.length < 2) throw new HostError('INVALID_INPUT');
      const scopeKey = `bot:${botId}:${sessionId}`;
      return store.transaction(() => {
        const selected: Run[] = [];
        for (const id of rawIds) {
          const row = get(id);
          if (!row || row.status !== 'queued' || active.has(id)) throw new HostError('RUN_NOT_QUEUED', { runId: id });
          assertQueuedRunOwnership(row, input);
          if (
            row.request.trigger !== 'bot_message' ||
            row.request.executor.kind !== 'bot' ||
            targetKey(row.request) !== scopeKey
          ) {
            throw new HostError('INVALID_INPUT', { runId: id });
          }
          if (isEditLocked(row) || promotingRuns.has(row.id)) {
            throw new HostError('QUEUED_RUN_EDIT_LOCKED', { runId: id });
          }
          selected.push(row);
        }
        selected.sort(
          (a, b) => queueOrderOf(a) - queueOrderOf(b) || a.createdAt - b.createdAt || a.id.localeCompare(b.id),
        );

        const survivor = selected[0]!;
        const absorbed = selected.slice(1);
        const mergedText = selected
          .map((row) => (typeof row.request.input?.text === 'string' ? row.request.input.text.trim() : ''))
          .filter(Boolean)
          .join('\n\n');
        if (mergedText.length > MAX_CONVERSATION_MESSAGE_CHARS) {
          throw new HostError('INVALID_INPUT', { reason: 'MERGED_TEXT_TOO_LONG' });
        }

        const mergedInputRefs: string[] = [];
        const seenInputRefs = new Set<string>();
        const mergedContextRefs: Array<{ kind: string; id: string; label: string }> = [];
        const seenContextRefKeys = new Set<string>();
        let replyToMessageId: string | undefined;
        let replyPreview: string | undefined;
        let voiceDictation = false;

        for (const row of selected) {
          if (Array.isArray(row.request.inputRefs)) {
            for (const ref of row.request.inputRefs) {
              if (typeof ref === 'string' && ref.trim() && !seenInputRefs.has(ref.trim())) {
                seenInputRefs.add(ref.trim());
                mergedInputRefs.push(ref.trim());
              }
            }
          }
          const rawRefs = row.request.input?.contextRefs;
          if (Array.isArray(rawRefs)) {
            for (const entry of rawRefs) {
              if (!entry || typeof entry !== 'object') continue;
              const rec = entry as Record<string, unknown>;
              if (typeof rec.kind !== 'string' || typeof rec.id !== 'string') continue;
              const key = `${rec.kind}:${rec.id}`;
              if (seenContextRefKeys.has(key)) continue;
              seenContextRefKeys.add(key);
              mergedContextRefs.push({
                kind: rec.kind,
                id: rec.id,
                label: typeof rec.label === 'string' && rec.label.trim() ? rec.label.trim() : rec.id,
              });
            }
          }
          if (!replyToMessageId && typeof row.request.input?.replyToMessageId === 'string') {
            replyToMessageId = row.request.input.replyToMessageId;
            if (typeof row.request.input?.replyPreview === 'string') replyPreview = row.request.input.replyPreview;
          }
          if (row.request.input?.voiceDictation === true) {
            voiceDictation = true;
          }
        }

        const allPaused = selected.every((row) => row.userPaused === true || row.restorePaused === true);
        const nextInput: Data = {
          ...(survivor.request.input ?? {}),
          text: mergedText,
          ...(mergedContextRefs.length > 0 ? { contextRefs: mergedContextRefs } : {}),
          ...(replyToMessageId ? { replyToMessageId, ...(replyPreview ? { replyPreview } : {}) } : {}),
          ...(voiceDictation ? { voiceDictation: true } : {}),
        };
        const nextRequest: RunRequest = {
          ...survivor.request,
          input: nextInput,
          ...(mergedInputRefs.length > 0 ? { inputRefs: mergedInputRefs } : {}),
        };
        const updatedSurvivor = update(
          survivor.id,
          'queue_merged',
          {
            request: nextRequest,
            editLockedAt: undefined,
            ...(allPaused
              ? {
                  userPaused: true,
                  userPausedAt: survivor.userPausedAt ?? now(),
                  restorePaused: undefined,
                  restorePauseReason: undefined,
                }
              : {
                  userPaused: undefined,
                  userPausedAt: undefined,
                  restorePaused: undefined,
                  restorePauseReason: undefined,
                }),
          },
          { mergedRunIds: absorbed.map((r) => r.id) },
        );

        // Collect materialized user-message attachments before removing absorbed messages so
        // merged attachments, reply metadata, and voiceDictation stay synced on the surviving message.
        const mergedAttachments: Array<Record<string, unknown>> = [];
        const seenAttachmentIds = new Set<string>();
        const collectMessageAttachments = (rawList: unknown) => {
          if (!Array.isArray(rawList)) return;
          for (const entry of rawList) {
            if (!entry || typeof entry !== 'object') continue;
            const rec = entry as Record<string, unknown>;
            const attId = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : undefined;
            if (attId) {
              if (seenAttachmentIds.has(attId)) continue;
              seenAttachmentIds.add(attId);
            }
            mergedAttachments.push(rec);
          }
        };
        for (const row of selected) {
          const msgId = row.request.input?.messageId;
          if (typeof msgId === 'string') {
            const msg = store.get(STORE_TABLES.messages, msgId);
            if (msg && msg.role === 'user') {
              collectMessageAttachments(msg.attachments);
              if (!replyToMessageId && typeof msg.replyToMessageId === 'string' && msg.replyToMessageId.trim()) {
                replyToMessageId = msg.replyToMessageId;
                if (typeof msg.replyPreview === 'string') replyPreview = msg.replyPreview;
              }
              if (msg.voiceDictation === true) voiceDictation = true;
            }
          }
        }
        // Also hydrate any attachment metadata referenced via mergedInputRefs if not already on a materialized message.
        for (const attId of mergedInputRefs) {
          if (seenAttachmentIds.has(attId)) continue;
          const meta = store.get(STORE_TABLES.attachments, attId);
          if (meta && meta.botId === botId && meta.sessionId === sessionId) {
            seenAttachmentIds.add(attId);
            mergedAttachments.push(meta);
          }
        }

        const survivorMessageId = survivor.request.input?.messageId;
        if (typeof survivorMessageId === 'string') {
          const msg = store.get(STORE_TABLES.messages, survivorMessageId);
          if (msg && msg.role === 'user') {
            store.put(STORE_TABLES.messages, {
              ...msg,
              text: mergedText,
              ...(mergedAttachments.length > 0 ? { attachments: mergedAttachments } : {}),
              ...(replyToMessageId ? { replyToMessageId, ...(replyPreview ? { replyPreview } : {}) } : {}),
              ...(voiceDictation ? { voiceDictation: true } : {}),
            });
          }
        }

        const mergedRunIds: string[] = [];
        const ts = now();
        for (const row of absorbed) {
          mergedRunIds.push(row.id);
          update(
            row.id,
            'queue_merged',
            { status: 'cancelled', endedAt: ts, userPaused: undefined, restorePaused: undefined },
            { mergedIntoRunId: survivor.id },
          );
          const absorbedMessageId = row.request.input?.messageId;
          if (typeof absorbedMessageId === 'string' && absorbedMessageId !== survivorMessageId) {
            const msg = store.get(STORE_TABLES.messages, absorbedMessageId);
            if (msg && msg.role === 'user' && msg.runId === row.id) {
              store.remove(STORE_TABLES.messages, absorbedMessageId);
            }
          }
        }

        publish();
        return { run: updatedSurvivor, mergedRunIds };
      });
    },

    'runs.lockQueuedEdit': (input) => {
      const id = runId(input);
      const locked =
        typeof input.locked === 'boolean' ? input.locked : typeof input.lock === 'boolean' ? input.lock : false;
      if (typeof input.locked !== 'boolean' && typeof input.lock === 'boolean') {
        steerLog.debug('Deprecated `lock` field received on runs.lockQueuedEdit; prefer `locked`', { runId: id });
      }
      return store.transaction(() => {
        const current = get(id);
        if (!current || current.status !== 'queued' || active.has(id)) throw new HostError('RUN_NOT_QUEUED');
        assertQueuedRunOwnership(current, input);
        if (promotingRuns.has(id)) throw new HostError('QUEUED_RUN_EDIT_LOCKED', { runId: id });
        const updated: Run = { ...current, editLockedAt: locked ? now() : undefined };
        store.put(STORE_TABLES.runs, updated);
        // Always trigger pump() so unlocking starts immediately and locking arms the TTL wake timer.
        publish();
        return { runId: id, locked };
      });
    },

    'runs.reorderQueued': (input) => {
      const botId = typeof input.botId === 'string' ? input.botId.trim() : '';
      const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
      const orderedIds = Array.isArray(input.runIds)
        ? input.runIds.filter((value): value is string => typeof value === 'string' && value.length > 0)
        : [];
      if (!botId || !sessionId || orderedIds.length === 0) throw new HostError('INVALID_INPUT');
      const scopeKey = `bot:${botId}:${sessionId}`;
      return store.transaction(() => {
        const queuedForSession = store
          .list<Run>(STORE_TABLES.runs)
          .filter((r) => r.status === 'queued' && !active.has(r.id) && targetKey(r.request) === scopeKey)
          .sort((a, b) => queueOrderOf(a) - queueOrderOf(b) || a.createdAt - b.createdAt);
        const byId = new Map(queuedForSession.map((r) => [r.id, r]));
        const seen = new Set<string>();
        const merged: Run[] = [];
        for (const id of orderedIds) {
          if (seen.has(id)) continue;
          const row = byId.get(id);
          if (!row) {
            const existing = get(id);
            if (existing) assertQueuedRunOwnership(existing, input);
            continue;
          }
          assertQueuedRunOwnership(row, input);
          if (isEditLocked(row) || promotingRuns.has(row.id)) {
            throw new HostError('QUEUED_RUN_EDIT_LOCKED', { runId: id });
          }
          seen.add(id);
          merged.push(row);
        }
        for (const row of queuedForSession) {
          if (!seen.has(row.id)) merged.push(row);
        }
        // Defense-in-depth: non-owner callers may not displace or jump ahead of another principal's queued run.
        for (let index = 0; index < queuedForSession.length; index += 1) {
          const original = queuedForSession[index]!;
          if (merged[index]?.id !== original.id) {
            assertQueuedRunOwnership(original, input);
          }
        }
        const base = Math.min(...merged.map((r) => queueOrderOf(r)), now());
        const resultIds: string[] = [];
        merged.forEach((row, index) => {
          store.put<Run>(STORE_TABLES.runs, { ...row, queueOrder: base + index });
          resultIds.push(row.id);
        });
        publish();
        return { runIds: resultIds };
      });
    },

    'runs.steerCapability': (input) => {
      const botId = typeof input.botId === 'string' ? input.botId.trim() : '';
      const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
      const bot = botId ? store.get<Item & { selection?: ModelSelection }>(STORE_TABLES.bots, botId) : undefined;
      const session =
        botId && sessionId
          ? store.get<Item & { botId?: string; modelOverride?: ModelSelection }>(STORE_TABLES.bot_sessions, sessionId)
          : undefined;
      const scopeKey = botId && sessionId ? `bot:${botId}:${sessionId}` : undefined;
      const activeRun = scopeKey
        ? Array.from(active.entries()).find(([, entry]) => entry.key === scopeKey)?.[0]
        : undefined;
      const liveRun = activeRun ? store.get<Run>(STORE_TABLES.runs, activeRun) : undefined;
      const effectiveSelection =
        liveRun?.request.modelOverride ??
        (session && session.botId === botId ? session.modelOverride : undefined) ??
        bot?.selection;
      const mode = getModels()?.steerCapability?.(effectiveSelection, 'bot') ?? 'queue-only';
      return { mode, supported: mode === 'native' || mode === 'reported' };
    },

    'runs.steerActive': async (input) => {
      const botId = typeof input.botId === 'string' ? input.botId.trim() : '';
      const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
      const steerText = typeof input.text === 'string' ? input.text.trim() : '';
      const attachmentIds = Array.isArray(input.attachmentIds)
        ? input.attachmentIds
            .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
            .map((v) => v.trim())
        : [];
      if (!botId || !sessionId || !steerText || steerText.length > MAX_CONVERSATION_MESSAGE_CHARS)
        throw new HostError('INVALID_INPUT');
      const explicitOrigin =
        input.origin && typeof input.origin === 'object' && !Array.isArray(input.origin)
          ? (input.origin as Data)
          : undefined;
      const callerPrincipalId =
        typeof explicitOrigin?.principalId === 'string' && explicitOrigin.principalId.trim()
          ? explicitOrigin.principalId.trim()
          : OWNER_PRINCIPAL_ID;
      const scopeKey = `bot:${botId}:${sessionId}`;
      const activeEntry = Array.from(active.entries()).find(([, entry]) => entry.key === scopeKey);
      let fallbackReason: SteerFallbackReason = 'NO_ACTIVE_TURN';
      const models = getModels();
      const domains = getDomains();
      const explicitRequestId =
        typeof input.requestId === 'string' && input.requestId.trim()
          ? input.requestId.trim().slice(0, 160)
          : undefined;
      const clientReqId = explicitRequestId ?? randomUUID();
      const requestRecordId = `${botId}:${clientReqId}`;
      const requestFingerprint = digestRequestFingerprint({
        requestedSession: sessionId,
        messageText: steerText,
        retry: undefined,
        modelOverride: undefined,
        rawAttachments: attachmentIds,
        replyToMessageId: undefined,
      });

      type StoredConversationRequest = Item & {
        fingerprint?: string;
        sessionId?: string;
        messageId?: string;
        runId?: string;
        queued?: boolean;
        delivery?: 'steered' | 'queued' | 'answered_input';
        reason?: SteerFallbackReason;
        resolvedAttentionId?: string;
      };

      const resolveStoredRequest = (
        record: StoredConversationRequest | undefined,
        fallback: SteerFallbackReason,
      ): SteerDeliveryResult | undefined => {
        if (!record) return undefined;
        if (typeof record.fingerprint === 'string' && record.fingerprint !== requestFingerprint) {
          throw new HostError('REQUEST_CONFLICT');
        }
        if (record.resolvedAttentionId && typeof record.runId === 'string') {
          return {
            delivery: 'answered_input',
            runId: record.runId,
            ...(typeof record.messageId === 'string' ? { messageId: record.messageId } : {}),
            resolvedAttentionId: record.resolvedAttentionId,
          } satisfies SteerDeliveryResult;
        }
        if (record.delivery === 'steered' && typeof record.runId === 'string') {
          return {
            delivery: 'steered',
            runId: record.runId,
            ...(typeof record.messageId === 'string' ? { messageId: record.messageId } : {}),
          } satisfies SteerDeliveryResult;
        }
        if (typeof record.runId === 'string') {
          return {
            delivery: 'queued',
            runId: record.runId,
            ...(typeof record.messageId === 'string' ? { messageId: record.messageId } : {}),
            reason: record.reason ?? fallback,
            queued: record.queued === true,
          } satisfies SteerDeliveryResult;
        }
        return undefined;
      };

      // Unified idempotency across `runs.steerActive` and `conversations.send` under `${botId}:${clientReqId}`.
      const priorRecord = explicitRequestId
        ? (store.get(STORE_TABLES.conversation_requests, requestRecordId) as StoredConversationRequest | undefined)
        : undefined;
      const priorResult = resolveStoredRequest(priorRecord, fallbackReason);
      if (priorResult) return priorResult;

      if (explicitRequestId) {
        const inFlight = inFlightSteerRequests.get(requestRecordId);
        if (inFlight) {
          if (inFlight.fingerprint !== requestFingerprint) {
            throw new HostError('REQUEST_CONFLICT');
          }
          return await inFlight.promise;
        }
      }

      const executeSteer = async (): Promise<SteerDeliveryResult> => {
        const renderedDirectReply = attachmentIds.length === 0 ? renderMentionDisplayText(steerText).trim() : '';
        const canResolveAskUserDirectly =
          renderedDirectReply.length > 0 &&
          renderedDirectReply.length <= MAX_DIRECT_REPLY_CHARS &&
          Boolean(
            findEligibleAskUserForMessage(store, {
              botId,
              sessionId,
              callerPrincipalId,
              callerOrigin: explicitOrigin,
            }),
          );

        if (canResolveAskUserDirectly) {
          fallbackReason = activeEntry ? 'INPUT_BOUNDARY_BUSY' : 'NO_ACTIVE_TURN';
        }

        if (activeEntry && !canResolveAskUserDirectly) {
          const [activeRunId] = activeEntry;
          const currentRun = get(activeRunId);
          if (currentRun && (currentRun.status === 'running' || currentRun.status === 'dispatching')) {
            if (!canLiveSteerRun(currentRun)) {
              fallbackReason = 'INPUT_BOUNDARY_BUSY';
            } else {
              const activePrincipalId = resolveRunPrincipalId(currentRun);
              if (activePrincipalId !== callerPrincipalId) {
                fallbackReason = 'CROSS_PRINCIPAL_ACTIVE_TURN';
              } else if (attachmentIds.length > 0) {
                fallbackReason = 'STEER_UNSUPPORTED';
              } else {
                const steerVoiceDictation = input.voiceDictation === true;
                const steerPromptText = await buildSteerPromptContent(
                  currentRun,
                  steerText,
                  undefined,
                  steerVoiceDictation,
                );
                const outcome = models?.steer
                  ? await models.steer(activeRunId, { role: 'user', content: steerPromptText })
                  : 'unsupported';
                if (outcome === 'steered') {
                  let wroteSteer = false;
                  const steeredResult = store.transaction((): SteerDeliveryResult | undefined => {
                    if (explicitRequestId) {
                      const existingRecord = store.get(STORE_TABLES.conversation_requests, requestRecordId) as
                        | StoredConversationRequest
                        | undefined;
                      const existingResult = resolveStoredRequest(existingRecord, fallbackReason);
                      if (existingResult) return existingResult;
                    }
                    const refreshed = get(activeRunId);
                    if (!refreshed || terminal(refreshed.status)) return undefined;
                    const msg = domains?.appendSteeredMessage?.(
                      botId,
                      sessionId,
                      activeRunId,
                      steerText,
                      attachmentIds,
                    );
                    const nextSteered = [
                      ...(refreshed.steeredInputs ?? []),
                      { id: msg?.id ?? randomUUID(), text: steerText, createdAt: now() },
                    ];
                    update(
                      activeRunId,
                      'steer_injected',
                      { steeredInputs: nextSteered },
                      { messageId: msg?.id, text: steerText.slice(0, 400) },
                    );
                    store.put(STORE_TABLES.conversation_requests, {
                      id: requestRecordId,
                      botId,
                      requestId: clientReqId,
                      fingerprint: requestFingerprint,
                      sessionId,
                      ...(msg?.id ? { messageId: msg.id } : {}),
                      runId: activeRunId,
                      delivery: 'steered',
                    });
                    wroteSteer = true;
                    return {
                      delivery: 'steered',
                      runId: activeRunId,
                      ...(msg?.id ? { messageId: msg.id } : {}),
                    } satisfies SteerDeliveryResult;
                  });
                  if (steeredResult) {
                    if (wroteSteer) publish();
                    return steeredResult;
                  }
                  fallbackReason = 'ACTIVE_TURN_SETTLED';
                } else {
                  fallbackReason = outcome === 'no_active_turn' ? 'NO_ACTIVE_TURN' : 'STEER_UNSUPPORTED';
                }
              }
            }
          } else {
            fallbackReason = 'INPUT_BOUNDARY_BUSY';
          }
        }

        const sendHandler = domains?.handlers['conversations.send'];
        if (!sendHandler) throw new HostError('ACTION_UNAVAILABLE');
        const submitted = (await sendHandler({
          botId,
          sessionId,
          requestId: clientReqId,
          text: steerText,
          ...(attachmentIds.length ? { attachmentIds } : {}),
          ...(input.voiceDictation === true ? { voiceDictation: true } : {}),
          ...(explicitOrigin ? { origin: explicitOrigin } : {}),
        })) as {
          sessionId: string;
          messageId: string;
          runId: string;
          queued?: boolean;
          resolvedAttentionId?: string;
        };
        if (submitted.resolvedAttentionId) {
          return {
            delivery: 'answered_input',
            runId: submitted.runId,
            messageId: submitted.messageId,
            resolvedAttentionId: submitted.resolvedAttentionId,
          } satisfies SteerDeliveryResult;
        }
        let reordered = false;
        if (fallbackReason !== 'CROSS_PRINCIPAL_ACTIVE_TURN') {
          store.transaction(() => {
            const created = get(submitted.runId);
            if (created && created.status === 'queued') {
              if (callerPrincipalId === OWNER_PRINCIPAL_ID) {
                const queuedOthers = queryQueuedRuns(store).filter(
                  (r) => r.id !== submitted.runId && targetKey(r.request) === scopeKey,
                );
                if (queuedOthers.length > 0) {
                  const currentOrder = queueOrderOf(created);
                  const nextOrder = Math.min(currentOrder, Math.min(...queuedOthers.map(queueOrderOf)) - 1);
                  if (nextOrder < currentOrder) {
                    store.put<Run>(STORE_TABLES.runs, { ...created, queueOrder: nextOrder });
                    reordered = true;
                  }
                }
              } else {
                reordered = rotateSamePrincipalQueuedRunToHead(scopeKey, submitted.runId, callerPrincipalId, false);
              }
            }
          });
        }
        if (reordered) publish();
        return {
          delivery: 'queued',
          runId: submitted.runId,
          messageId: submitted.messageId,
          reason: fallbackReason,
          queued: submitted.queued === true,
        } satisfies SteerDeliveryResult;
      };

      const workPromise = executeSteer();
      if (explicitRequestId) {
        inFlightSteerRequests.set(requestRecordId, { fingerprint: requestFingerprint, promise: workPromise });
      }
      try {
        return await workPromise;
      } finally {
        if (explicitRequestId && inFlightSteerRequests.get(requestRecordId)?.promise === workPromise) {
          inFlightSteerRequests.delete(requestRecordId);
        }
      }
    },

    'runs.promoteQueuedToSteer': async (input) => {
      const id = runId(input);
      const explicitOrigin =
        input.origin && typeof input.origin === 'object' && !Array.isArray(input.origin)
          ? (input.origin as Data)
          : undefined;
      const callerPrincipalId =
        typeof explicitOrigin?.principalId === 'string' && explicitOrigin.principalId.trim()
          ? explicitOrigin.principalId.trim()
          : OWNER_PRINCIPAL_ID;
      const models = getModels();

      let lockToken: string | undefined;
      let targetActiveRunId: string | undefined;
      let targetActiveRun: Run | undefined;
      let queuedText = '';
      let queuedReplyPreview: string | undefined;
      let queuedVoiceDictation = false;
      let scopeKey = '';
      let fallbackReason: SteerFallbackReason = 'NO_ACTIVE_TURN';

      let lockRegistered = false;
      try {
        store.transaction(() => {
          const queuedRun = get(id);
          if (!queuedRun || queuedRun.status !== 'queued' || active.has(id)) {
            throw new HostError('RUN_NOT_QUEUED');
          }
          assertQueuedRunOwnership(queuedRun, input);
          if (queuedRun.userPaused === true) {
            throw new HostError('QUEUED_RUN_PAUSED', { runId: id });
          }
          if (isEditLocked(queuedRun) || promotingRuns.has(id)) {
            throw new HostError('QUEUED_RUN_EDIT_LOCKED', { runId: id });
          }
          scopeKey = targetKey(queuedRun.request);
          queuedText = typeof queuedRun.request.input?.text === 'string' ? queuedRun.request.input.text.trim() : '';
          queuedVoiceDictation = queuedRun.request.input?.voiceDictation === true;
          if (!queuedText) throw new HostError('INVALID_INPUT');

          const activeEntry = Array.from(active.entries()).find(([, entry]) => entry.key === scopeKey);
          if (!activeEntry) {
            fallbackReason = 'NO_ACTIVE_TURN';
            return;
          }
          const [activeRunId] = activeEntry;
          const currentRun = get(activeRunId);
          if (
            !currentRun ||
            (currentRun.status !== 'running' && currentRun.status !== 'dispatching') ||
            !canLiveSteerRun(currentRun)
          ) {
            fallbackReason = 'INPUT_BOUNDARY_BUSY';
            return;
          }
          const queuedPrincipal = resolveRunPrincipalId(queuedRun);
          const activePrincipal = resolveRunPrincipalId(currentRun);
          if (callerPrincipalId !== activePrincipal || queuedPrincipal !== activePrincipal) {
            fallbackReason = 'CROSS_PRINCIPAL_ACTIVE_TURN';
            return;
          }
          const hasContextRefs =
            Array.isArray(queuedRun.request.input?.contextRefs) && queuedRun.request.input.contextRefs.length > 0;
          const hasCardAction = Boolean(queuedRun.request.input?.cardAction);
          if ((queuedRun.request.inputRefs?.length ?? 0) > 0 || hasContextRefs || hasCardAction) {
            fallbackReason = 'STEER_UNSUPPORTED';
            return;
          }
          queuedReplyPreview =
            typeof queuedRun.request.input?.replyPreview === 'string' && queuedRun.request.input.replyPreview.trim()
              ? queuedRun.request.input.replyPreview.trim()
              : undefined;
          lockToken = randomUUID();
          targetActiveRunId = activeRunId;
          targetActiveRun = currentRun;
          // Register the promotion guard before writing/committing so synchronous onChange listeners cannot race it.
          promotingRuns.set(id, { token: lockToken, activeRunId: targetActiveRunId });
          lockRegistered = true;
          store.put<Run>(STORE_TABLES.runs, { ...queuedRun, editLockedAt: now() });
        });
      } catch (err) {
        if (lockRegistered && lockToken && promotingRuns.get(id)?.token === lockToken) {
          promotingRuns.delete(id);
        }
        throw err;
      }

      if (lockToken && targetActiveRunId) {
        let steerThrew = false;
        try {
          const queuedPromptText = targetActiveRun
            ? await buildSteerPromptContent(targetActiveRun, queuedText, queuedReplyPreview, queuedVoiceDictation)
            : queuedReplyPreview
              ? `Replying to earlier message: "${renderMentionDisplayText(queuedReplyPreview)}"\n\n${renderMentionDisplayText(queuedText)}`
              : renderMentionDisplayText(queuedText);
          const outcome = models?.steer
            ? await models.steer(targetActiveRunId, { role: 'user', content: queuedPromptText })
            : 'unsupported';
          if (outcome === 'steered') {
            let deliveredSteer = false;
            let deliveredMessageId: string | undefined;
            store.transaction(() => {
              const refreshed = get(targetActiveRunId!);
              if (!refreshed || terminal(refreshed.status)) {
                // Active turn already settled while models.steer was in flight: preserve the queued run
                // at the head of its same-principal queue segment instead of cancelling and dropping it.
                const stillQueued = get(id);
                if (stillQueued && stillQueued.status === 'queued') {
                  const queuedPrincipal = resolveRunPrincipalId(stillQueued);
                  if (callerPrincipalId === OWNER_PRINCIPAL_ID) {
                    const queuedOthers = queryQueuedRuns(store).filter(
                      (r) => r.id !== id && targetKey(r.request) === scopeKey,
                    );
                    const currentOrder = queueOrderOf(stillQueued);
                    const nextOrder = queuedOthers.length
                      ? Math.min(currentOrder, Math.min(...queuedOthers.map(queueOrderOf)) - 1)
                      : currentOrder;
                    store.put<Run>(STORE_TABLES.runs, {
                      ...stillQueued,
                      editLockedAt: undefined,
                      queueOrder: nextOrder,
                    });
                  } else {
                    rotateSamePrincipalQueuedRunToHead(scopeKey, id, queuedPrincipal, true);
                  }
                }
                return;
              }
              const latestQueued = get(id);
              if (latestQueued && latestQueued.status === 'queued') {
                update(
                  id,
                  'settled',
                  {
                    status: 'cancelled',
                    endedAt: now(),
                    editLockedAt: undefined,
                    error: undefined,
                    steeredIntoRunId: targetActiveRunId,
                  },
                  { status: 'cancelled', steeredIntoRunId: targetActiveRunId },
                );
                const msgId = latestQueued.request.input?.messageId;
                if (typeof msgId === 'string') {
                  const existingMsg = store.get(STORE_TABLES.messages, msgId);
                  if (existingMsg) {
                    store.put(STORE_TABLES.messages, { ...existingMsg, runId: targetActiveRunId, steered: true });
                  } else if (
                    latestQueued.request.executor.kind === 'bot' &&
                    typeof latestQueued.request.target.sessionId === 'string'
                  ) {
                    getDomains()?.appendSteeredMessage?.(
                      latestQueued.request.executor.id,
                      latestQueued.request.target.sessionId,
                      targetActiveRunId!,
                      queuedText,
                      latestQueued.request.inputRefs,
                      msgId,
                      {
                        replyToMessageId:
                          typeof latestQueued.request.input?.replyToMessageId === 'string'
                            ? latestQueued.request.input.replyToMessageId
                            : undefined,
                        replyPreview:
                          typeof latestQueued.request.input?.replyPreview === 'string'
                            ? latestQueued.request.input.replyPreview
                            : undefined,
                        location: latestQueued.request.input?.location,
                      },
                    );
                  }
                }
              }
              const steeredMessageId =
                typeof latestQueued?.request.input?.messageId === 'string' ? latestQueued.request.input.messageId : id;
              const nextSteered = [
                ...(refreshed.steeredInputs ?? []),
                {
                  id: steeredMessageId,
                  text: queuedText,
                  createdAt: now(),
                },
              ];
              update(
                targetActiveRunId!,
                'steer_injected',
                { steeredInputs: nextSteered },
                { promotedRunId: id, messageId: steeredMessageId, text: queuedText.slice(0, 400) },
              );
              deliveredMessageId = steeredMessageId;
              deliveredSteer = true;
            });
            promotingRuns.delete(id);
            publish();
            if (deliveredSteer) {
              return {
                delivery: 'steered',
                runId: targetActiveRunId,
                ...(deliveredMessageId ? { messageId: deliveredMessageId } : {}),
              } satisfies SteerDeliveryResult;
            }
            return {
              delivery: 'queued',
              runId: id,
              reason: 'ACTIVE_TURN_SETTLED',
            } satisfies SteerDeliveryResult;
          }
          fallbackReason = outcome === 'no_active_turn' ? 'NO_ACTIVE_TURN' : 'STEER_UNSUPPORTED';
        } catch (err) {
          steerThrew = true;
          throw err;
        } finally {
          if (promotingRuns.get(id)?.token === lockToken) {
            promotingRuns.delete(id);
            if (steerThrew) {
              store.transaction(() => {
                const stillQueued = get(id);
                if (stillQueued && stillQueued.status === 'queued' && stillQueued.editLockedAt !== undefined) {
                  store.put<Run>(STORE_TABLES.runs, { ...stillQueued, editLockedAt: undefined });
                }
              });
              publish();
            }
          }
        }
      }

      store.transaction(() => {
        const stillQueued = get(id);
        if (stillQueued && stillQueued.status === 'queued') {
          if (fallbackReason === 'CROSS_PRINCIPAL_ACTIVE_TURN') {
            if (stillQueued.editLockedAt !== undefined) {
              store.put<Run>(STORE_TABLES.runs, { ...stillQueued, editLockedAt: undefined });
            }
            return;
          }
          const queuedPrincipal = resolveRunPrincipalId(stillQueued);
          if (callerPrincipalId === OWNER_PRINCIPAL_ID) {
            const queuedOthers = queryQueuedRuns(store).filter((r) => r.id !== id && targetKey(r.request) === scopeKey);
            const currentOrder = queueOrderOf(stillQueued);
            const nextOrder = queuedOthers.length
              ? Math.min(currentOrder, Math.min(...queuedOthers.map(queueOrderOf)) - 1)
              : currentOrder;
            store.put<Run>(STORE_TABLES.runs, { ...stillQueued, editLockedAt: undefined, queueOrder: nextOrder });
          } else {
            rotateSamePrincipalQueuedRunToHead(scopeKey, id, queuedPrincipal, true);
          }
        }
      });
      publish();
      return { delivery: 'queued', runId: id, reason: fallbackReason } satisfies SteerDeliveryResult;
    },
  };
}
