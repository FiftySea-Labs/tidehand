import type { DesktopTranslate } from '@tidehand/i18n/desktop';
import {
  ensureCardActionMeta,
  formatCardActionDisplayText,
  type A2uiUserAction,
  type MessageCardActionMeta,
} from '../../shared/execution/a2ui';
import type { HostInvoker } from '../bots/page/bot-page-actions';
import type { GroupRoutingReason } from './live-types';

export function routingReasonLabel(reason: GroupRoutingReason | undefined, t: DesktopTranslate): string | undefined {
  switch (reason) {
    case 'lead':
      return t('desktop.nav.lead');
    case 'mention_all':
      return '@all';
    case 'reply':
      return t('desktop.bots.reply');
    case 'auto':
      return t('desktop.nav.autoRouted');
    case 'handoff':
      return t('desktop.nav.handoff');
    default:
      return undefined;
  }
}

/**
 * Dispatches an A2UI user action inside a Group Chat conversation and persists
 * submitted-state metadata for host-tracked A2UI surfaces.
 */
export async function dispatchGroupA2uiAction(params: {
  groupChatId: string;
  groupSessionId?: string;
  projectId?: string;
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
  const effectiveCardAction = ensureCardActionMeta(params.act, params.summary, params.cardAction);
  const payloadText =
    params.displayText?.trim() || formatCardActionDisplayText(effectiveCardAction, { locale: params.locale });
  const res = await params.invoke<{ groupSessionId: string }>('groupChats.send', {
    groupChatId: params.groupChatId,
    groupSessionId: params.groupSessionId,
    ...(!params.groupSessionId && params.projectId ? { projectId: params.projectId } : {}),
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
