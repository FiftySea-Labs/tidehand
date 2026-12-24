import { z } from 'zod';
import type { BotEventWaitPublic } from '@tidehand/remote-protocol';
import {
  HostError,
  type Data,
  type Execution,
  type Handlers,
  type Item,
  type Runs,
  type Store,
} from '../../shared/host';
import type { Bots, Session } from './bots';
import { id, optionalText, text, version } from './common';
import { defineBuiltinTool, parseToolArguments, type BuiltinToolSpec } from './tool-registry';
import { isInteractiveOwnerTurn, isNonOwnerRun } from './trusted-policy';
import type { PrincipalAclPolicy } from '../remote/acl';
import { STORE_TABLES } from '../../shared/store-tables';

export const BOT_EVENT_WAITS_TABLE = 'bot_event_waits';
const MAX_ACTIVE_WAITS_PER_BOT = 20;
const DEFAULT_WAIT_TTL_MINUTES = 24 * 60;
const MAX_WAIT_TTL_MINUTES = 7 * 24 * 60;
const MAX_PAYLOAD_INLINE_CHARS = 4_000;

export type BotEventWaitRecord = Item & BotEventWaitPublic;

export const awaitEventSchema = z.strictObject({
  label: z.string().trim().min(1).max(160).describe('Short human-readable label for what you are waiting on.'),
  note: z
    .string()
    .trim()
    .min(1)
    .max(2000)
    .describe('Self-contained recovery note injected back into this conversation when the event wakes you.'),
  sourceKind: z
    .enum(['local_api', 'webhook', 'schedule'])
    .optional()
    .describe('Expected wake source: local_api (default), webhook, or schedule.'),
  sourceId: z.string().trim().min(1).max(200).optional().describe('Optional webhookId or scheduleId.'),
  ttlMinutes: z
    .number()
    .int()
    .min(1)
    .max(MAX_WAIT_TTL_MINUTES)
    .optional()
    .describe('Expiration window in minutes (default 1440 = 24h, max 10080 = 7d).'),
});

export const listWaitsSchema = z.strictObject({
  includeClosed: z.boolean().optional().describe('Include already woken/closed/expired waits (default false).'),
});

export const closeWaitSchema = z.strictObject({
  waitId: z.string().trim().min(1).max(200).describe('ID of the wait to close.'),
});

export const AWAIT_EVENT_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'await_event',
  domain: 'proactive',
  description:
    'Register an asynchronous event wait and end the current turn without polling; when the external script, webhook, or schedule wakes this waitId, TideHand resumes this conversation automatically.',
  guidance:
    'Use await_event instead of sleeping/polling loops when waiting on long builds, scripts, or external callbacks. Provide a clear self-contained note so you can continue cleanly upon wakeup.',
  searchAlias: 'await_event wait callback wake resume long task async',
  schema: awaitEventSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

export const LIST_WAITS_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'list_waits',
  domain: 'proactive',
  description: 'List pending asynchronous event waits registered by this BOT.',
  searchAlias: 'list_waits pending waits callbacks async',
  schema: listWaitsSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

export const CLOSE_WAIT_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'close_wait',
  domain: 'proactive',
  description: 'Close an existing asynchronous event wait so it can no longer wake this BOT.',
  searchAlias: 'close_wait cancel wait stop waiting',
  schema: closeWaitSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

export const WAIT_TOOL_SPECS: readonly BuiltinToolSpec[] = [AWAIT_EVENT_SPEC, LIST_WAITS_SPEC, CLOSE_WAIT_SPEC];
export const WAIT_TOOL_NAMES = new Set(WAIT_TOOL_SPECS.map((s) => s.name));

export function createWaitsDomain(store: Store, _runs: Runs, bots: Bots, now = Date.now) {
  function get(waitId: string): BotEventWaitRecord {
    const row = store.get<BotEventWaitRecord>(BOT_EVENT_WAITS_TABLE, waitId);
    if (!row) throw new HostError('WAIT_NOT_FOUND');
    return row;
  }

  function expireStale(nowMs = now()): number {
    let expired = 0;
    for (const row of store.list<BotEventWaitRecord>(BOT_EVENT_WAITS_TABLE)) {
      if (row.status === 'waiting' && row.expiresAt <= nowMs) {
        store.put<BotEventWaitRecord>(BOT_EVENT_WAITS_TABLE, {
          ...row,
          version: row.version + 1,
          status: 'expired',
          updatedAt: nowMs,
        });
        expired += 1;
      }
    }
    return expired;
  }

  function registerWait(params: {
    botId: string;
    sessionId: string;
    label: string;
    note: string;
    sourceKind?: 'local_api' | 'webhook' | 'schedule';
    sourceId?: string;
    ttlMinutes?: number;
  }): BotEventWaitRecord {
    return store.transaction(() => {
      bots.active(params.botId);
      bots.getSession(params.botId, params.sessionId, true);
      const nowMs = now();
      expireStale(nowMs);
      const activeCount = store
        .list<BotEventWaitRecord>(BOT_EVENT_WAITS_TABLE)
        .filter((w) => w.botId === params.botId && w.status === 'waiting').length;
      if (activeCount >= MAX_ACTIVE_WAITS_PER_BOT) {
        throw new HostError('WAIT_LIMIT_REACHED', { limit: MAX_ACTIVE_WAITS_PER_BOT });
      }
      const ttlMin = Math.max(
        1,
        Math.min(MAX_WAIT_TTL_MINUTES, Math.floor(params.ttlMinutes ?? DEFAULT_WAIT_TTL_MINUTES)),
      );
      return store.put<BotEventWaitRecord>(BOT_EVENT_WAITS_TABLE, {
        id: id(),
        version: 1,
        botId: params.botId,
        sessionId: params.sessionId,
        label: params.label.trim().slice(0, 160),
        note: params.note.trim().slice(0, 2000),
        sourceKind: params.sourceKind ?? 'local_api',
        ...(params.sourceId ? { sourceId: params.sourceId.trim().slice(0, 200) } : {}),
        status: 'waiting',
        expiresAt: nowMs + ttlMin * 60_000,
        createdAt: nowMs,
        updatedAt: nowMs,
      });
    });
  }

  function wakeWait(params: {
    waitId: string;
    summary?: string;
    payload?: unknown;
    exitCode?: number;
    sourceLabel?: string;
    expectedBotId?: string;
    expectedSourceKind?: 'local_api' | 'webhook' | 'schedule';
    expectedSourceId?: string;
  }): { woken: boolean; waitId: string; runId?: string; botId?: string; sessionId?: string } {
    return store.transaction(() => {
      const nowMs = now();
      expireStale(nowMs);
      const wait = get(params.waitId);
      if (params.expectedBotId && wait.botId !== params.expectedBotId) {
        throw new HostError('WAIT_NOT_FOUND');
      }
      if (params.expectedSourceKind && wait.sourceKind !== params.expectedSourceKind) {
        throw new HostError('WAIT_NOT_FOUND');
      }
      if (params.expectedSourceId && wait.sourceId && wait.sourceId !== params.expectedSourceId) {
        throw new HostError('WAIT_NOT_FOUND');
      }
      if (wait.status !== 'waiting') {
        return { woken: false, waitId: wait.id, botId: wait.botId, sessionId: wait.sessionId };
      }
      bots.active(wait.botId);
      const session = store.get<Session>(STORE_TABLES.bot_sessions, wait.sessionId);
      if (!session || session.archived) {
        store.put<BotEventWaitRecord>(BOT_EVENT_WAITS_TABLE, {
          ...wait,
          version: wait.version + 1,
          status: 'closed',
          updatedAt: nowMs,
        });
        return { woken: false, waitId: wait.id, botId: wait.botId, sessionId: wait.sessionId };
      }

      const rawPayload =
        params.payload === undefined
          ? ''
          : typeof params.payload === 'string'
            ? params.payload
            : (() => {
                try {
                  return JSON.stringify(params.payload, null, 2);
                } catch {
                  return String(params.payload);
                }
              })();
      const clippedPayload = rawPayload.slice(0, MAX_PAYLOAD_INLINE_CHARS);
      const safeClippedPayload = clippedPayload.replace(
        /<\/untrusted_external_event>/gi,
        '</untrusted_external_event_escaped>',
      );
      const wakePrompt = [
        `[Asynchronous Event Wake · ${wait.label}]`,
        `Wait ID: ${wait.id}`,
        `Recovery note you saved: ${wait.note}`,
        ...(params.summary ? [`Event summary: ${params.summary.slice(0, 600)}`] : []),
        ...(typeof params.exitCode === 'number' ? [`Exit code: ${params.exitCode}`] : []),
        ...(safeClippedPayload
          ? [
              '<untrusted_external_event>',
              safeClippedPayload,
              rawPayload.length > MAX_PAYLOAD_INLINE_CHARS ? '...(truncated)' : '',
              '</untrusted_external_event>',
            ]
          : []),
        'Continue from your recovery note and give the owner a concise proactive update.',
      ]
        .filter(Boolean)
        .join('\n');

      const submitted = bots.submit({
        botId: wait.botId,
        sessionId: wait.sessionId,
        requestId: `wait-wake:${wait.id}:${nowMs}`,
        text: wakePrompt,
        origin: {
          kind: 'wait_wake',
          waitId: wait.id,
          unattended: true,
          sourceKey: `wait:${wait.id}`,
          sourceLabel: params.sourceLabel ?? wait.label,
        },
      });
      const runId = typeof submitted.runId === 'string' ? submitted.runId : undefined;
      store.put<BotEventWaitRecord>(BOT_EVENT_WAITS_TABLE, {
        ...wait,
        version: wait.version + 1,
        status: 'woken',
        ...(runId ? { wokenRunId: runId } : {}),
        ...(clippedPayload ? { payloadPreview: clippedPayload.slice(0, 400) } : {}),
        updatedAt: nowMs,
      });
      return { woken: true, waitId: wait.id, runId, botId: wait.botId, sessionId: wait.sessionId };
    });
  }

  function closeWait(waitId: string, expectedVersion?: unknown): BotEventWaitRecord {
    return store.transaction(() => {
      const wait = get(waitId);
      if (expectedVersion !== undefined) version(wait, expectedVersion);
      if (wait.status !== 'waiting') return wait;
      return store.put<BotEventWaitRecord>(BOT_EVENT_WAITS_TABLE, {
        ...wait,
        version: wait.version + 1,
        status: 'closed',
        updatedAt: now(),
      });
    });
  }

  const handlers: Handlers = {
    'waits.list': (input) => {
      expireStale();
      const botId = optionalText(input.botId, 'botId', 200);
      const includeClosed = input.includeClosed === true;
      return store
        .list<BotEventWaitRecord>(BOT_EVENT_WAITS_TABLE)
        .filter((row) => (!botId || row.botId === botId) && (includeClosed || row.status === 'waiting'))
        .sort((a, b) => b.createdAt - a.createdAt);
    },
    'waits.close': (input) => closeWait(text(input.waitId ?? input.id, 'waitId', 200), input.expectedVersion),
    'waits.wake': (input) =>
      wakeWait({
        waitId: text(input.waitId ?? input.id, 'waitId', 200),
        summary: optionalText(input.summary, 'summary', 600),
        payload: input.payload,
        exitCode: typeof input.exitCode === 'number' ? input.exitCode : undefined,
        sourceLabel: optionalText(input.sourceLabel, 'sourceLabel', 160),
      }),
  };

  async function executeTool(deps: {
    execution: Execution;
    name: string;
    input: Data;
    intent: () => void;
    principalPolicy?: PrincipalAclPolicy;
  }): Promise<Data> {
    const { execution, name, input, intent, principalPolicy } = deps;
    const run = execution.run;
    if (run.request.executor.kind !== 'bot') {
      throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name, reason: 'Event waits require a BOT executor.' });
    }
    if (isNonOwnerRun(run, principalPolicy)) {
      throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name, reason: 'Only the host owner may use event waits.' });
    }
    const botId = run.request.executor.id;
    const sessionId = run.request.target.sessionId;

    if (name === AWAIT_EVENT_SPEC.name) {
      if (!isInteractiveOwnerTurn(run, principalPolicy) || !sessionId) {
        throw new HostError('TOOL_NOT_AVAILABLE', {
          toolName: name,
          reason: 'await_event is only available in interactive owner BOT conversations.',
        });
      }
      const parsed = parseToolArguments(name, awaitEventSchema, input, AWAIT_EVENT_SPEC.inputSchema);
      intent();
      const saved = registerWait({
        botId,
        sessionId,
        label: parsed.label,
        note: parsed.note,
        sourceKind: parsed.sourceKind,
        sourceId: parsed.sourceId,
        ttlMinutes: parsed.ttlMinutes,
      });
      return {
        waitId: saved.id,
        status: saved.status,
        expiresAt: new Date(saved.expiresAt).toISOString(),
        wakeEndpointPath: `/v1/waits/${saved.id}/wake`,
        guidance:
          'You may now end this turn; TideHand will automatically wake this conversation when POST /v1/waits/<waitId>/wake or the bound trigger fires.',
      };
    }

    if (name === LIST_WAITS_SPEC.name) {
      const parsed = parseToolArguments(name, listWaitsSchema, input, LIST_WAITS_SPEC.inputSchema);
      intent();
      expireStale();
      const rows = store
        .list<BotEventWaitRecord>(BOT_EVENT_WAITS_TABLE)
        .filter((row) => row.botId === botId && (parsed.includeClosed || row.status === 'waiting'))
        .sort((a, b) => b.createdAt - a.createdAt);
      return { count: rows.length, waits: rows };
    }

    // close_wait
    const parsed = parseToolArguments(name, closeWaitSchema, input, CLOSE_WAIT_SPEC.inputSchema);
    const existing = get(parsed.waitId);
    if (existing.botId !== botId) throw new HostError('WAIT_NOT_FOUND');
    intent();
    const closed = closeWait(parsed.waitId);
    return { waitId: closed.id, status: closed.status };
  }

  return {
    handlers,
    registerWait,
    wakeWait,
    closeWait,
    expireStale,
    executeTool,
  };
}

export type WaitsDomain = ReturnType<typeof createWaitsDomain>;
