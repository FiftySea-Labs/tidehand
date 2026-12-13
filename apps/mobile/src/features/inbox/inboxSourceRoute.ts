/**
 * Builds the Expo Router destination path for navigating from a Mobile Unified Inbox item
 * to its owning BOT session, Group Chat session, Flow run detail, or Flow overview.
 */
export function buildMobileEntitySourceRoute(params: {
  botId?: string;
  flowId?: string;
  sessionId?: string;
  groupId?: string;
  runId?: string;
}): string | null {
  const { botId, flowId, sessionId, groupId, runId } = params;
  if (groupId) {
    return sessionId
      ? `/groups/${encodeURIComponent(groupId)}?sessionId=${encodeURIComponent(sessionId)}`
      : `/groups/${encodeURIComponent(groupId)}`;
  }
  if (botId) {
    return sessionId
      ? `/bots/${encodeURIComponent(botId)}?sessionId=${encodeURIComponent(sessionId)}`
      : `/bots/${encodeURIComponent(botId)}`;
  }
  if (flowId) {
    return runId
      ? `/flows/${encodeURIComponent(flowId)}/runs/${encodeURIComponent(runId)}`
      : `/flows/${encodeURIComponent(flowId)}`;
  }
  return null;
}
