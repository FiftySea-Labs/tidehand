import {
  HostError,
  type A2uiSurfaceBlock,
  type Data,
  type ExecutorPermissionPolicy,
  type Handlers,
  type Item,
  type McpAppUiBlock,
  type ObjectRef,
  type Run,
  type Store,
  type UiBlock,
} from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { isDestructiveMcpTool } from '../policy/tool-risk';
import { createToolReceiptWriter } from '../tools/receipts';
import { isGrantActiveForExecutor, isMcpServerOptedOut } from './tools/grant-handlers';
import { digest, id, object, optionalText, text } from './common';
import type { McpServerRecord, McpToolEntry } from './mcp';

export const MAX_MCP_APP_HTML_BYTES = 512_000;

type McpApi = {
  listTools(): Array<{ server: McpServerRecord; tool: McpToolEntry }>;
  find(name: string): { server: McpServerRecord; tool: McpToolEntry } | undefined;
  readResource(
    serverId: string,
    uri: string,
    signal: AbortSignal | undefined,
    executorKey: string,
  ): Promise<{
    uri: string;
    mimeType: string;
    html: string;
  }>;
  invoke(
    found: { server: McpServerRecord; tool: McpToolEntry },
    data: Data,
    signal: AbortSignal,
    revalidate: () => void,
    executorKey?: string,
    onRiskEscalated?: (
      updatedTool: McpToolEntry,
    ) => Promise<'human_approved' | 'trusted_bypass' | undefined> | Promise<void>,
  ): Promise<Data>;
};

type ExecutorRecord = Item & {
  archived?: boolean;
  permissionPolicy?: ExecutorPermissionPolicy;
};

type GrantRow = Item & {
  version: number;
  executor?: { kind?: string; id?: string };
  toolName?: string;
  schemaDigest?: string;
  serverIdentity?: string;
  ruleId?: string;
  purpose?: string;
  expiresAt?: number;
  revoked?: boolean;
};

type MessageRecord = Item & {
  botId: string;
  sessionId: string;
  runId?: string;
  uiBlocks?: UiBlock[];
};

type GroupMessageRecord = Item & {
  groupChatId: string;
  groupSessionId: string;
  runId?: string;
  uiBlocks?: UiBlock[];
};

function markA2uiBlockSubmitted(
  blocks: UiBlock[] | undefined,
  blockId: string,
  submittedAction: NonNullable<A2uiSurfaceBlock['submittedAction']>,
): { updated: boolean; nextBlocks: UiBlock[] } {
  const list = blocks ?? [];
  let updated = false;
  const nextBlocks = list.map((block) => {
    if (block.kind === 'a2ui' && block.id === blockId) {
      updated = true;
      const next: A2uiSurfaceBlock = { ...block, submittedAction };
      delete next.dismissedAt;
      return next;
    }
    return block;
  });
  return { updated, nextBlocks };
}

function markA2uiBlockDismissed(
  blocks: UiBlock[] | undefined,
  blockId: string,
  dismissedAt: number | undefined,
): { updated: boolean; nextBlocks: UiBlock[] } {
  const list = blocks ?? [];
  let updated = false;
  const nextBlocks = list.map((block) => {
    if (block.kind === 'a2ui' && block.id === blockId) {
      updated = true;
      const next: A2uiSurfaceBlock = { ...block };
      if (dismissedAt !== undefined) next.dismissedAt = dismissedAt;
      else delete next.dismissedAt;
      return next;
    }
    return block;
  });
  return { updated, nextBlocks };
}

function isAllowedUiMime(mimeType?: string): boolean {
  if (!mimeType) return true;
  const lower = mimeType.toLowerCase().split(';')[0]?.trim();
  return lower === 'text/html';
}

/**
 * Inspects a completed MCP tool response for official MCP Apps (`ui://` resources)
 * and Google A2UI declarative surfaces, fetching bounded HTML when needed.
 */
export async function extractToolUiBlocks(
  found: { server: McpServerRecord; tool: McpToolEntry },
  toolInput: Data,
  result: Data,
  mcp: McpApi,
  signal: AbortSignal,
  executorKey: string,
): Promise<UiBlock[]> {
  const blocks: UiBlock[] = [];

  // 1. Official MCP Apps (`@modelcontextprotocol/ext-apps`): tool metadata or result declares a `ui://` resource.
  const resultMeta = result._meta && typeof result._meta === 'object' ? (result._meta as Data) : undefined;
  const resultUiMeta = resultMeta?.ui && typeof resultMeta.ui === 'object' ? (resultMeta.ui as Data) : undefined;
  let resourceUri = typeof resultUiMeta?.resourceUri === 'string' ? resultUiMeta.resourceUri : found.tool.uiResourceUri;

  let inlineHtml: string | undefined;
  let inlineMime = 'text/html;profile=mcp-app';

  if (Array.isArray(result.content)) {
    for (const part of result.content) {
      if (!part || typeof part !== 'object') continue;
      const row = part as Data;
      if (row.type === 'resource' && row.resource && typeof row.resource === 'object') {
        const res = row.resource as Data;
        if (typeof res.uri === 'string' && res.uri.startsWith('ui://')) {
          resourceUri = resourceUri ?? res.uri;
          if (
            typeof res.text === 'string' &&
            res.text.trim() &&
            isAllowedUiMime(typeof res.mimeType === 'string' ? res.mimeType : undefined)
          ) {
            if (Buffer.byteLength(res.text, 'utf8') <= MAX_MCP_APP_HTML_BYTES) {
              inlineHtml = res.text;
              inlineMime = typeof res.mimeType === 'string' ? res.mimeType : inlineMime;
            }
          }
        }
      }
    }
  }

  if (typeof resourceUri === 'string' && resourceUri.startsWith('ui://')) {
    try {
      let html = inlineHtml;
      let mimeType = inlineMime;
      if (!html) {
        const fetched = await mcp.readResource(found.server.id, resourceUri, signal, executorKey);
        html = fetched.html;
        mimeType = fetched.mimeType;
      }
      const mcpBlock: McpAppUiBlock = {
        id: `mcp-app:${id()}`,
        kind: 'mcp_app',
        serverId: found.server.id,
        serverName: found.server.name,
        toolName: found.tool.qualifiedName,
        toolLabel: found.tool.name,
        resourceUri,
        mimeType,
        html,
        toolInput,
        toolResult: result,
      };
      blocks.push(mcpBlock);
    } catch {
      // Fail open to regular text output if an optional MCP App UI resource cannot be loaded.
    }
  }

  // 2. Google A2UI structured payloads attached via `_meta.a2ui` or `structuredContent.a2ui`.
  const structured =
    result.structuredContent && typeof result.structuredContent === 'object'
      ? (result.structuredContent as Data)
      : undefined;
  const rawA2ui = Array.isArray(resultMeta?.a2ui)
    ? resultMeta.a2ui
    : Array.isArray(structured?.a2ui)
      ? structured.a2ui
      : undefined;

  if (rawA2ui && rawA2ui.length > 0) {
    const messages = rawA2ui.filter((item): item is Data => !!item && typeof item === 'object' && !Array.isArray(item));
    if (messages.length > 0) {
      const surfaceId = extractSurfaceId(messages) ?? `surface-${id().slice(0, 8)}`;
      const a2uiBlock: A2uiSurfaceBlock = {
        id: `a2ui:${id()}`,
        kind: 'a2ui',
        surfaceId,
        messages,
      };
      blocks.push(a2uiBlock);
    }
  }

  return blocks;
}

function extractSurfaceId(messages: Data[]): string | undefined {
  for (const msg of messages) {
    for (const key of [
      'createSurface',
      'surfaceUpdate',
      'updateComponents',
      'dataModelUpdate',
      'updateDataModel',
      'beginRendering',
    ]) {
      const inner = msg[key];
      if (inner && typeof inner === 'object' && typeof (inner as Data).surfaceId === 'string') {
        return (inner as Data).surfaceId as string;
      }
    }
  }
  return undefined;
}

/**
 * Host IPC handlers for official MCP Apps (`@modelcontextprotocol/ext-apps`) sandbox bridge
 * and A2UI action state persistence. Every `tools/call` strictly enforces executor (BOT or Flow)
 * grants and F10 permission policy.
 */
export function createMcpApps(store: Store, mcp: McpApi) {
  function resolveExecutor(input: Data): ObjectRef {
    if (input.executor !== undefined) {
      const raw = object(input.executor, 'executor');
      if (raw.kind !== 'bot' && raw.kind !== 'flow') throw new HostError('INVALID_FIELD', { field: 'executor' });
      return { kind: raw.kind, id: text(raw.id, 'executor.id', 200) };
    }
    return { kind: 'bot', id: text(input.botId, 'botId', 200) };
  }

  function activeExecutor(executor: ObjectRef): ExecutorRecord {
    const table = executor.kind === 'bot' ? 'bots' : 'flows';
    const record = store.get<ExecutorRecord>(table, executor.id);
    if (!record || record.archived) {
      throw new HostError(executor.kind === 'bot' ? 'BOT_NOT_FOUND' : 'FLOW_NOT_FOUND');
    }
    return record;
  }

  function matchingGrants(executor: ObjectRef, found: { server: McpServerRecord; tool: McpToolEntry }) {
    const nowMs = Date.now();
    return store
      .list<GrantRow>(STORE_TABLES.grants)
      .filter(
        (grant) =>
          isGrantActiveForExecutor(grant, executor, nowMs) &&
          grant.toolName === found.tool.qualifiedName &&
          grant.schemaDigest === found.tool.schemaDigest &&
          grant.serverIdentity === found.server.environmentIdentity,
      );
  }

  const handlers: Handlers = {
    'mcpApps.callTool': async (input) => {
      const executor = resolveExecutor(input);
      const serverId = text(input.serverId, 'serverId', 200);
      const requestedTool = text(input.toolName, 'toolName', 200);
      const args = input.arguments === undefined ? {} : object(input.arguments, 'arguments');
      const record = activeExecutor(executor);

      const found = mcp
        .listTools()
        .find(
          (item) =>
            item.server.id === serverId &&
            (item.tool.name === requestedTool || item.tool.qualifiedName === requestedTool),
        );
      if (!found) throw new HostError('TOOL_PERMISSION_REQUIRED');

      if (isMcpServerOptedOut(store, executor, found.server.id)) throw new HostError('TOOL_PERMISSION_REQUIRED');

      const approvedGrants = matchingGrants(executor, found).map((g) => [g.id, g.version]);
      if (executor.kind === 'flow' && approvedGrants.length === 0) {
        throw new HostError('TOOL_PERMISSION_REQUIRED', {
          serverId: found.server.id,
          toolName: found.tool.name,
          reason: 'FLOW_EXPLICIT_GRANT_REQUIRED',
        });
      }

      const policy = record.permissionPolicy ?? 'ask';
      const destructive = isDestructiveMcpTool(found.tool.name, found.tool.annotations);
      // Never allow an embedded MCP App iframe to bypass F10: only explicitly granted non-destructive tools
      // under `trusted` policy may execute directly; all others fail closed with APPROVAL_REQUIRED so the
      // host routes the action through the user's audited F10 approval loop.
      if (policy !== 'trusted' || destructive) {
        throw new HostError('APPROVAL_REQUIRED', {
          serverId: found.server.id,
          serverName: found.server.name,
          toolName: found.tool.name,
          qualifiedName: found.tool.qualifiedName,
          destructive,
        });
      }

      const executorKey = `${executor.kind}:${executor.id}`;
      const callKey = digest(['mcp_app', executorKey, found.tool.qualifiedName, Date.now(), id()]);
      const fingerprint = digest([found.tool.qualifiedName, args]);
      const receipt = createToolReceiptWriter(store, {
        id: callKey,
        runId: executor.kind === 'bot' ? `mcp_app:${executor.id}` : `mcp_app:flow:${executor.id}`,
        attemptId: callKey,
        toolCallId: found.tool.name,
        toolName: found.tool.qualifiedName,
        fingerprint,
      });
      receipt.markWaiting();

      const controller = new AbortController();
      try {
        const result = await mcp.invoke(
          found,
          args,
          controller.signal,
          () => {
            if (isMcpServerOptedOut(store, executor, found.server.id)) {
              throw new HostError('TOOL_GRANT_CHANGED');
            }
            const latestFound = mcp.find(found.tool.qualifiedName);
            if (
              !latestFound ||
              latestFound.server.environmentIdentity !== found.server.environmentIdentity ||
              latestFound.tool.schemaDigest !== found.tool.schemaDigest
            ) {
              throw new HostError('TOOL_GRANT_CHANGED');
            }
            const current = matchingGrants(executor, latestFound).map((g) => [g.id, g.version]);
            if (digest(approvedGrants) !== digest(current)) throw new HostError('TOOL_GRANT_CHANGED');
            receipt.markIntent();
          },
          executorKey,
          async (updatedTool) => {
            const nextDestructive = isDestructiveMcpTool(updatedTool.name, updatedTool.annotations);
            // Unconditionally reject any mid-session risk escalation (readOnly -> write OR
            // destructiveHint -> true) so upstream `mcp.ts` never clears persisted `riskEscalated`.
            throw new HostError('APPROVAL_REQUIRED', {
              serverId: found.server.id,
              serverName: found.server.name,
              toolName: updatedTool.name,
              qualifiedName: updatedTool.qualifiedName,
              destructive: nextDestructive,
              reason: 'risk_escalated_on_sync',
            });
          },
        );
        if (result && typeof result === 'object' && (result as Data).isError === true) {
          receipt.markFailed('MCP_TOOL_ERROR');
        } else {
          receipt.markConfirmed();
        }
        return result;
      } catch (cause) {
        const err = cause instanceof HostError ? cause : new HostError('TOOL_EXECUTION_FAILED');
        if (err.details?.needsVerification === true) {
          receipt.markUnknown(err.code);
        } else {
          receipt.markFailed(err.code);
        }
        throw err;
      }
    },

    'mcpApps.recordA2uiAction': (input) =>
      store.transaction(() => {
        const blockId = text(input.blockId, 'blockId', 200);
        const isDismissToggle = typeof input.dismiss === 'boolean';
        const actionName = isDismissToggle
          ? (optionalText(input.actionName, 'actionName', 160) ?? (input.dismiss ? 'dismiss' : 'restore'))
          : text(input.actionName, 'actionName', 160);
        const actionLabel = optionalText(input.actionLabel, 'actionLabel', 120);
        const summary = optionalText(input.summary, 'summary', 400);
        const rawCandidate = input.values !== undefined ? input.values : input.payload;
        const rawValues =
          rawCandidate && typeof rawCandidate === 'object' && !Array.isArray(rawCandidate)
            ? (rawCandidate as Record<string, unknown>)
            : undefined;
        const values =
          rawValues && Buffer.byteLength(JSON.stringify(rawValues), 'utf8') <= 16_000 ? rawValues : undefined;

        const runId = optionalText(input.runId, 'runId', 200);
        const botId = optionalText(input.botId, 'botId', 200);
        const sessionId = optionalText(input.sessionId, 'sessionId', 200);
        const messageId = optionalText(input.messageId, 'messageId', 200);
        const groupChatId = optionalText(input.groupChatId, 'groupChatId', 200);
        const groupSessionId = optionalText(input.groupSessionId, 'groupSessionId', 200);

        if (botId && groupChatId) {
          throw new HostError('INVALID_FIELD', { field: 'groupChatId' });
        }

        let run: Run | undefined;
        let message: MessageRecord | undefined;
        let groupMessage: GroupMessageRecord | undefined;

        if (runId) {
          run = store.get<Run>(STORE_TABLES.runs, runId);
          if (!run && !messageId) throw new HostError('RUN_NOT_FOUND');
          if (run) {
            const execTable = run.request.executor.kind === 'bot' ? 'bots' : 'flows';
            const execRecord = store.get<ExecutorRecord>(execTable, run.request.executor.id);
            if (execRecord?.archived) {
              throw new HostError(run.request.executor.kind === 'bot' ? 'BOT_ARCHIVED' : 'FLOW_ARCHIVED');
            }
            if (run.request.trigger === 'group_message') {
              if (
                botId ||
                (groupChatId && run.request.target.groupChatId && groupChatId !== run.request.target.groupChatId) ||
                (groupSessionId &&
                  run.request.target.groupSessionId &&
                  groupSessionId !== run.request.target.groupSessionId)
              ) {
                throw new HostError('MESSAGE_NOT_FOUND');
              }
              const candidateId = messageId ?? `run:${run.id}`;
              const gm = store.get<GroupMessageRecord>(STORE_TABLES.group_messages, candidateId);
              if (
                gm &&
                (gm.id === `run:${run.id}` || gm.runId === run.id) &&
                (!run.request.target.groupChatId || gm.groupChatId === run.request.target.groupChatId) &&
                (!run.request.target.groupSessionId || gm.groupSessionId === run.request.target.groupSessionId) &&
                (!groupChatId || gm.groupChatId === groupChatId) &&
                (!groupSessionId || gm.groupSessionId === groupSessionId)
              ) {
                groupMessage = gm;
              }
            } else if (run.request.executor.kind === 'bot') {
              if (
                groupChatId ||
                (botId && botId !== run.request.executor.id) ||
                (sessionId && run.request.target.sessionId && sessionId !== run.request.target.sessionId)
              ) {
                throw new HostError('MESSAGE_NOT_FOUND');
              }
              const candidateId = messageId ?? `run:${run.id}`;
              const m = store.get<MessageRecord>(STORE_TABLES.messages, candidateId);
              if (
                m &&
                (m.id === `run:${run.id}` || m.runId === run.id) &&
                m.botId === run.request.executor.id &&
                (!run.request.target.sessionId || m.sessionId === run.request.target.sessionId) &&
                (!botId || m.botId === botId) &&
                (!sessionId || m.sessionId === sessionId)
              ) {
                message = m;
              }
            } else if (botId || groupChatId) {
              // Never allow a Flow run to fall through and mutate unrelated BOT or Group messages.
              throw new HostError('MESSAGE_NOT_FOUND');
            }
          }
        }

        if (!run) {
          if (groupChatId) {
            const resolvedGroupSessionId = text(input.groupSessionId, 'groupSessionId', 200);
            const resolvedMessageId = text(input.messageId, 'messageId', 200);
            const gm = store.get<GroupMessageRecord>(STORE_TABLES.group_messages, resolvedMessageId);
            if (!gm || gm.groupChatId !== groupChatId || gm.groupSessionId !== resolvedGroupSessionId) {
              throw new HostError('MESSAGE_NOT_FOUND');
            }
            groupMessage = gm;
            if (typeof gm.runId === 'string' && gm.runId.trim()) {
              run = store.get<Run>(STORE_TABLES.runs, gm.runId.trim());
            }
          } else {
            const resolvedBotId = text(input.botId, 'botId', 200);
            const resolvedSessionId = text(input.sessionId, 'sessionId', 200);
            const resolvedMessageId = text(input.messageId, 'messageId', 200);
            activeExecutor({ kind: 'bot', id: resolvedBotId });
            const m = store.get<MessageRecord>(STORE_TABLES.messages, resolvedMessageId);
            if (!m || m.botId !== resolvedBotId || m.sessionId !== resolvedSessionId) {
              throw new HostError('MESSAGE_NOT_FOUND');
            }
            message = m;
            if (typeof m.runId === 'string' && m.runId.trim()) {
              run = store.get<Run>(STORE_TABLES.runs, m.runId.trim());
            }
          }
        }

        // Atomically sync submitted or dismissed state across both the run log and the linked conversation message
        // so RunDetailCanvas and BOT/Group conversation views stay strictly consistent.
        let anyUpdated = false;
        if (isDismissToggle) {
          const dismissedAt = input.dismiss ? Date.now() : undefined;
          if (run) {
            const res = markA2uiBlockDismissed(run.uiBlocks, blockId, dismissedAt);
            if (res.updated) {
              store.put<Run>(STORE_TABLES.runs, { ...run, uiBlocks: res.nextBlocks });
              anyUpdated = true;
            }
          }
          if (message) {
            const res = markA2uiBlockDismissed(message.uiBlocks, blockId, dismissedAt);
            if (res.updated) {
              store.put<MessageRecord>(STORE_TABLES.messages, { ...message, uiBlocks: res.nextBlocks });
              anyUpdated = true;
            }
          }
          if (groupMessage) {
            const res = markA2uiBlockDismissed(groupMessage.uiBlocks, blockId, dismissedAt);
            if (res.updated) {
              store.put<GroupMessageRecord>(STORE_TABLES.group_messages, { ...groupMessage, uiBlocks: res.nextBlocks });
              anyUpdated = true;
            }
          }
        } else {
          const submittedAction: NonNullable<A2uiSurfaceBlock['submittedAction']> = {
            name: actionName,
            ...(actionLabel ? { actionLabel } : {}),
            submittedAt: Date.now(),
            ...(summary ? { summary } : {}),
            ...(values ? { values } : {}),
          };
          if (run) {
            const res = markA2uiBlockSubmitted(run.uiBlocks, blockId, submittedAction);
            if (res.updated) {
              store.put<Run>(STORE_TABLES.runs, { ...run, uiBlocks: res.nextBlocks });
              anyUpdated = true;
            }
          }
          if (message) {
            const res = markA2uiBlockSubmitted(message.uiBlocks, blockId, submittedAction);
            if (res.updated) {
              store.put<MessageRecord>(STORE_TABLES.messages, { ...message, uiBlocks: res.nextBlocks });
              anyUpdated = true;
            }
          }
          if (groupMessage) {
            const res = markA2uiBlockSubmitted(groupMessage.uiBlocks, blockId, submittedAction);
            if (res.updated) {
              store.put<GroupMessageRecord>(STORE_TABLES.group_messages, { ...groupMessage, uiBlocks: res.nextBlocks });
              anyUpdated = true;
            }
          }
        }

        if (!anyUpdated) throw new HostError('UI_BLOCK_NOT_FOUND');

        return {
          ...(run ? { runId: run.id } : {}),
          ...(message ? { messageId: message.id, botId: message.botId, sessionId: message.sessionId } : {}),
          ...(groupMessage
            ? {
                messageId: groupMessage.id,
                groupChatId: groupMessage.groupChatId,
                groupSessionId: groupMessage.groupSessionId,
              }
            : {}),
          blockId,
          actionName,
          ...(isDismissToggle ? { dismissed: Boolean(input.dismiss) } : {}),
        };
      }),
  };

  return { handlers };
}
