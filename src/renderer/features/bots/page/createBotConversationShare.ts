import { createCardActionDisplayOptions, formatLocalizedSystemNotice } from '@tidehand/i18n';
import { collectA2uiBlocksFromMessages, resolveUserMessagePlainDisplayText } from '@tidehand/remote-protocol';
import { type Accessor, createMemo } from 'solid-js';
import type { Run } from '../../../../shared/host';
import { activeRunStatuses } from '../../../app/host';
import { usePreferences } from '../../../i18n/preferences';
import {
  createDesktopConversationShare,
  type DesktopConversationShareController,
} from '../../../shared/execution/ConversationShareOverlay';
import type { DesktopShareableMessage } from '../../../shared/execution/conversationShareExport';
import type { Bot, Conversation, ConversationMessage } from '../live-types';

/** Finds the active (preferring running over queued) run to cancel for a bot session. */
export function findStoppableSessionRun(runs: readonly Run[], botId: string, sessionId: string): Run | undefined {
  const sessionActiveRuns = runs.filter(
    (r) =>
      r.request.executor.kind === 'bot' &&
      r.request.executor.id === botId &&
      r.request.target.sessionId === sessionId &&
      activeRunStatuses.has(r.status),
  );
  return sessionActiveRuns.find((r) => r.status !== 'queued') ?? sessionActiveRuns[0];
}

/**
 * Projects a 1:1 BOT transcript into shareable messages and wires the desktop
 * dual-mode share controller (plain text copy + multi-select long-image PNG preview).
 */
export function createBotConversationShare(options: {
  bot: Accessor<Bot>;
  session: Accessor<Conversation | undefined>;
  sessionId: Accessor<string | undefined>;
  transcript: Accessor<readonly ConversationMessage[]>;
  onNotice?: (text: string) => void;
}): DesktopConversationShareController {
  const { t, language } = usePreferences();

  const shareableMessages = createMemo<DesktopShareableMessage[]>(() => {
    const bot = options.bot();
    const lang = language();
    const userLabel = t('common.turnNav.you');
    const transcript = options.transcript();
    const surfaceBlocks = collectA2uiBlocksFromMessages(transcript);
    const cardDisplayOpts = { ...createCardActionDisplayOptions(lang), surfaceBlocks };
    const out: DesktopShareableMessage[] = [];
    for (const msg of transcript) {
      if (msg.role !== 'user' && msg.role !== 'assistant') continue;
      if (msg.kind === 'compaction' || msg.kind === 'delegation_result') continue;
      const text =
        msg.role === 'assistant'
          ? formatLocalizedSystemNotice(msg.text, msg.systemNotice, lang)
          : resolveUserMessagePlainDisplayText(msg, cardDisplayOpts);
      if (!text.trim() && !msg.attachments?.length) continue;
      out.push({
        id: msg.id,
        role: msg.role === 'user' ? 'user' : 'assistant',
        senderName: msg.role === 'user' ? userLabel : bot.name,
        text,
        createdAt: msg.createdAt,
        attachments: msg.attachments,
        attachmentOwner: { kind: 'bot', id: bot.id },
      });
    }
    return out;
  });

  return createDesktopConversationShare({
    messages: shareableMessages,
    conversationTitle: () => options.session()?.title ?? options.bot().name,
    resetKey: () => `${options.bot().id}:${options.sessionId() ?? ''}`,
    onNotice: options.onNotice,
  });
}
