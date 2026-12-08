import type { InboxEntityRef } from '@tidehand/remote-protocol';
import type { Data, Run } from '../../shared/host';
import type { InboxSourceContext } from './inbox-types';

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/**
 * Resolves the interactive entity target for Inbox navigation from a run and attention/event
 * details. Delegated `object_call` runs carrying root lineage point to the user's interactive
 * root BOT conversation, Flow, or Group Chat instead of an internal `purpose: 'call'` session.
 */
export function resolveRunEntity(
  run: Run | undefined,
  details: Data | undefined,
  ctx: InboxSourceContext,
): InboxEntityRef {
  if (run?.request.trigger === 'object_call' && details) {
    const rootRunId = nonEmpty(details.rootRunId) ?? run.id;
    const rootGroupChatId = nonEmpty(details.rootGroupChatId);
    if (rootGroupChatId) {
      return {
        kind: 'group',
        id: rootGroupChatId,
        name: ctx.groupNames.get(rootGroupChatId) ?? rootGroupChatId,
        sessionId: nonEmpty(details.rootGroupSessionId) ?? nonEmpty(details.rootSessionId),
        runId: rootRunId,
      };
    }
    const rootBotId = nonEmpty(details.rootBotId);
    if (rootBotId) {
      return {
        kind: 'bot',
        id: rootBotId,
        name: ctx.botNames.get(rootBotId) ?? rootBotId,
        sessionId: nonEmpty(details.rootSessionId),
        runId: rootRunId,
      };
    }
    const rootFlowId = nonEmpty(details.rootFlowId);
    if (rootFlowId) {
      return {
        kind: 'flow',
        id: rootFlowId,
        name: ctx.flowNames.get(rootFlowId) ?? rootFlowId,
        runId: rootRunId,
      };
    }
  }
  if (run?.request.trigger === 'group_message' && typeof run.request.target.groupChatId === 'string') {
    const gid = run.request.target.groupChatId;
    return {
      kind: 'group',
      id: gid,
      name: ctx.groupNames.get(gid) ?? gid,
      sessionId:
        typeof run.request.target.groupSessionId === 'string'
          ? run.request.target.groupSessionId
          : typeof run.request.target.sessionId === 'string'
            ? run.request.target.sessionId
            : undefined,
      runId: run.id,
    };
  }
  if (run?.request.executor.kind === 'flow') {
    const fid = run.request.executor.id;
    return { kind: 'flow', id: fid, name: ctx.flowNames.get(fid) ?? fid, runId: run.id };
  }
  if (run?.request.executor.kind === 'bot') {
    const bid = run.request.executor.id;
    return {
      kind: 'bot',
      id: bid,
      name: ctx.botNames.get(bid) ?? bid,
      sessionId: typeof run.request.target.sessionId === 'string' ? run.request.target.sessionId : undefined,
      runId: run.id,
    };
  }
  if (typeof details?.groupChatId === 'string' && details.groupChatId) {
    const gid = details.groupChatId;
    return {
      kind: 'group',
      id: gid,
      name: ctx.groupNames.get(gid) ?? gid,
      sessionId: typeof details.sessionId === 'string' ? details.sessionId : undefined,
      runId: run?.id,
    };
  }
  if (typeof details?.flowId === 'string' && details.flowId) {
    const fid = details.flowId;
    return { kind: 'flow', id: fid, name: ctx.flowNames.get(fid) ?? fid, runId: run?.id };
  }
  if (typeof details?.botId === 'string' && details.botId) {
    const bid = details.botId;
    return {
      kind: 'bot',
      id: bid,
      name: ctx.botNames.get(bid) ?? bid,
      sessionId: typeof details.sessionId === 'string' ? details.sessionId : undefined,
      runId: run?.id,
    };
  }
  return { kind: 'system', id: 'host', name: 'TideHand', runId: run?.id };
}
