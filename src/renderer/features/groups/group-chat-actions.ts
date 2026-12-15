import {
  formatCardActionDisplayText,
  type A2uiUserAction,
  type MessageCardActionMeta,
} from '../../shared/execution/a2ui';
import type { HostInvoker } from '../bots/page/bot-page-actions';

/**
 * Dispatches an A2UI user action inside a Group Chat conversation and persists
 * submitted-state metadata for host-tracked A2UI surfaces.
 */
export async function dispatchGroupA2uiAction(params: {
  groupChatId: string;
  groupSessionId?: string;
  messageId: string;
  runId?: string;
  act: A2uiUserAction;
  summary: string;
  blockId: string;
  cardAction?: MessageCardActionMeta;
  displayText?: string;
  locale?: string;
  requestId: string;
  invoke: HostInvoker;
}): Promise<{ groupSessionId: string }> {
  const effectiveCardAction: MessageCardActionMeta = params.cardAction ?? {
    version: 1,
    kind: 'a2ui',
    surfaceId: params.act.surfaceId,
    sourceComponentId: params.act.sourceComponentId,
    actionName: params.act.name,
    actionLabel: params.summary || params.act.name,
    ...(Object.keys(params.act.context ?? {}).length > 0 ? { context: params.act.context } : {}),
    submittedAt: params.act.timestamp,
  };
  const payloadText =
    params.displayText?.trim() || formatCardActionDisplayText(effectiveCardAction, { locale: params.locale });
  const res = await params.invoke<{ groupSessionId: string }>('groupChats.send', {
    groupChatId: params.groupChatId,
    groupSessionId: params.groupSessionId,
    requestId: params.requestId,
    text: payloadText,
    cardAction: effectiveCardAction,
  });
  if (!params.blockId.startsWith('md-a2ui-')) {
    await params
      .invoke('mcpApps.recordA2uiAction', {
        ...(params.runId ? { runId: params.runId } : {}),
        groupChatId: params.groupChatId,
        ...(params.groupSessionId ? { groupSessionId: params.groupSessionId } : {}),
        messageId: params.messageId,
        blockId: params.blockId,
        actionName: params.act.name,
        actionLabel: effectiveCardAction.actionLabel,
        summary: params.summary,
        values: params.act.context,
      })
      .catch(() => {});
  }
  return res;
}
