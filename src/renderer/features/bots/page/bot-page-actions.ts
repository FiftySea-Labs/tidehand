import { resolveEntityAvatarState } from '@tidehand/avatar-kit';
import { createCardActionDisplayOptions } from '@tidehand/i18n';
import type { ModelSelection, Run } from '../../../../shared/host';
import { runToAvatarSnapshot } from '../../../shared/avatar/live-state';
import type { AttentionItem } from '../../operations/live-types';
import { isInternalProactiveReflectionRun } from '../queued-run-utils';
import { hasScopedPendingAttention } from './session-attention-state';
import {
  collectA2uiBlocksFromMessages,
  ensureCardActionMeta,
  formatCardActionDisplayText,
  resolveUserMessagePlainDisplayText,
  type A2uiUserAction,
  type MessageCardActionMeta,
} from '../../../shared/execution/a2ui';
import { resolveAttachmentsWithBurnIn, type HostInvoker } from '../../../shared/execution/attachment-burn-in';
import type { WorkspacePanel } from '../../../app/workspace/WorkspaceLayout';
import type { BotGroup } from '../../groups/live-types';
import type { ModelDirectory } from '../../settings/model-types';
import type { Bot } from '../live-types';
import type { SessionProjectRef } from '../SessionPopover';

export { resolveAttachmentsWithBurnIn, type HostInvoker };

export const BOT_REFRESH_SCOPES = {
  planMode: ['bot_sessions'],
  send: ['messages', 'bot_sessions', 'runs'],
  editMessage: ['messages', 'bot_sessions', 'runs', 'turn_change_sets', 'control_actions'],
  fork: ['messages', 'bot_sessions'],
  compact: ['messages', 'bot_sessions', 'session_compactions'],
  cancelRun: ['runs', 'bot_sessions', 'attention_requests'],
  cancelTask: ['async_bot_tasks', 'messages', 'bot_sessions', 'runs'],
  avatar: ['bots'],
} as const;

export function formatBotCompactNotice(
  result: { beforeTokens?: number; afterTokens?: number } | undefined,
  formatTokens: (n: number) => string,
  deltaNotice: (before: string, after: string) => string,
  plainNotice: string,
): string {
  if (typeof result?.beforeTokens === 'number' && typeof result?.afterTokens === 'number') {
    return deltaNotice(formatTokens(result.beforeTokens), formatTokens(result.afterTokens));
  }
  return plainNotice;
}

/** Consumes a pending Cmd+K session jump ID from sessionStorage if it exists in `sessions`. */
export function consumeJumpSessionIf(sessions: ReadonlyArray<{ id: string }> | undefined): string | undefined {
  if (!sessions?.length) return undefined;
  let jumpId: string | null = null;
  try {
    jumpId = sessionStorage.getItem('tidehand:jump-session');
  } catch {
    // Ignore storage restrictions.
  }
  if (!jumpId || !sessions.some((s) => s.id === jumpId)) return undefined;
  try {
    sessionStorage.removeItem('tidehand:jump-session');
  } catch {
    // Ignore storage restrictions.
  }
  return jumpId;
}

export interface BotPageProps {
  bot: Bot;
  sessionId?: string;
  allBots?: readonly Bot[];
  botGroups?: readonly BotGroup[];
  projects?: readonly SessionProjectRef[];
  panel: WorkspacePanel;
}

/**
 * Exports a BOT conversation transcript as Markdown to disk, falling back to clipboard copy
 * when the save dialog is cancelled or unavailable.
 */
export async function exportBotSessionMarkdown(params: {
  botId: string;
  sessionId: string;
  invoke: HostInvoker;
  writeClipboard?: (text: string) => Promise<void>;
}): Promise<{ destination: 'file' | 'clipboard'; fileName: string }> {
  const data = await params.invoke<{ fileName: string; markdown: string }>('conversations.exportMarkdown', {
    botId: params.botId,
    sessionId: params.sessionId,
    includeSteps: true,
  });
  const saved = await params
    .invoke<{ saved: boolean; path?: string }>('files.saveText', {
      defaultName: data.fileName,
      content: data.markdown,
    })
    .catch(() => ({ saved: false }));
  if (saved.saved) {
    return { destination: 'file', fileName: data.fileName };
  }
  if (params.writeClipboard) {
    await params.writeClipboard(data.markdown).catch(() => {});
  }
  return { destination: 'clipboard', fileName: data.fileName };
}

/**
 * Dispatches an A2UI user action inside a BOT conversation and records persisted block state
 * for host-tracked A2UI surfaces.
 */
export async function dispatchBotA2uiAction(params: {
  botId: string;
  sessionId?: string;
  messageId: string;
  act: A2uiUserAction;
  summary: string;
  blockId: string;
  cardAction?: MessageCardActionMeta;
  displayText?: string;
  requestId: string;
  invoke: HostInvoker;
}): Promise<{ sessionId: string; runId: string }> {
  const effectiveCardAction = ensureCardActionMeta(params.act, params.summary, params.cardAction);
  const payloadText = params.displayText?.trim() || formatCardActionDisplayText(effectiveCardAction);
  const result = await params.invoke<{ sessionId: string; runId: string }>('conversations.send', {
    botId: params.botId,
    sessionId: params.sessionId,
    requestId: params.requestId,
    text: payloadText,
    cardAction: effectiveCardAction,
  });
  if (params.sessionId && !params.blockId.startsWith('md-a2ui-')) {
    void params
      .invoke('mcpApps.recordA2uiAction', {
        botId: params.botId,
        sessionId: params.sessionId,
        messageId: params.messageId,
        blockId: params.blockId,
        actionName: params.act.name,
        actionLabel: effectiveCardAction.actionLabel,
        summary: params.summary,
        values: params.act.context,
      })
      .catch(() => {});
  }
  return result;
}

export type ModelSetupBannerMode = 'none' | 'local' | 'remote_owner';

/**
 * Resolves whether the chat transcript should display a cold-start model setup banner.
 * - Non-owner remote sessions receive ACL-scrubbed `connections: []` and have no privilege to
 *   configure host providers, so the banner is strictly suppressed.
 * - Remote offline/degraded fallback payloads never flash a false empty-provider warning.
 * - Online remote owners with zero active host connections see a calm read-only remote notice
 *   without a dead-end `settings/models` link.
 */
export function resolveBotModelSetupBannerMode(params: {
  directory: ModelDirectory | undefined;
  isRemote: boolean;
  canManage: boolean;
  hostOnline?: boolean;
  offlineFallback?: boolean;
}): ModelSetupBannerMode {
  const { directory, isRemote, canManage, hostOnline, offlineFallback } = params;
  if (!directory || !Array.isArray(directory.connections)) return 'none';
  if (directory.connectionsScrubbed === true) return 'none';
  if (isRemote) {
    if (!canManage) return 'none';
    if (offlineFallback || hostOnline === false) return 'none';
  }
  const hasActiveConnection = directory.connections.some(
    (conn) => conn && !conn.removed && !conn.disconnected && conn.enabled !== false,
  );
  if (hasActiveConnection) return 'none';
  return isRemote ? 'remote_owner' : 'local';
}

/**
 * Resolves whether the active model selection routes to a step-committed streaming plugin.
 * Supports both owner catalogs (connection-level capabilities) and ACL-scrubbed non-owner
 * catalogs where `connections` is empty and `streamingMode` is forwarded on model items.
 */
export function isStepCommittedSelection(
  dir: ModelDirectory | undefined,
  sessionOverride: ModelSelection | undefined,
  botSelection: ModelSelection | undefined,
): boolean {
  if (!dir) return false;
  const sel = sessionOverride ?? botSelection ?? dir.botSelection ?? dir.selection;
  if (!sel) return false;
  if (sel.kind === 'direct') {
    const byConn = dir.connections.find((c) => c.id === sel.connectionId)?.pluginCapabilities?.streamingMode;
    if (byConn) return byConn === 'step-committed';
    const byModel = dir.models.find(
      (m) =>
        (m.id === sel.modelId || m.modelId === sel.modelId) &&
        (!m.connectionId || !sel.connectionId || m.connectionId === sel.connectionId),
    );
    return byModel?.streamingMode === 'step-committed';
  }
  const route = dir.routes.find((r) => r.id === sel.routeId);
  const firstCandidateId = route?.candidates.find((c) => c.enabled !== false)?.connectionId;
  if (!firstCandidateId) return false;
  return dir.connections.find((c) => c.id === firstCandidateId)?.pluginCapabilities?.streamingMode === 'step-committed';
}

/**
 * Begins interactive pointer drag resizing between primary and secondary split-view panes.
 */
export function beginSplitPaneResize(params: {
  container: HTMLDivElement | undefined;
  event: PointerEvent;
  onDragging: (active: boolean) => void;
  onRatio: (pct: number) => void;
}): void {
  const { container, event, onDragging, onRatio } = params;
  if (!container) return;
  event.preventDefault();
  onDragging(true);
  const rect = container.getBoundingClientRect();
  const onMove = (e: PointerEvent) => {
    if (rect.width <= 0) return;
    const pct = ((e.clientX - rect.left) / rect.width) * 100;
    onRatio(Math.max(35, Math.min(65, Math.round(pct * 10) / 10)));
  };
  const onUp = () => {
    onDragging(false);
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onUp);
  };
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', onUp);
}

/**
 * Extracts readable user input history strings from a BOT transcript, resolving
 * structured or legacy A2UI card action submissions into plain display text.
 */
export function extractBotUserHistory(
  transcript: ReadonlyArray<{ role: string; text: string; cardAction?: MessageCardActionMeta; uiBlocks?: unknown[] }>,
  locale?: string,
): string[] {
  const blocks = collectA2uiBlocksFromMessages(transcript);
  const displayOpts = { ...createCardActionDisplayOptions(locale), surfaceBlocks: blocks };
  return [...transcript]
    .reverse()
    .filter((item) => item.role === 'user' && item.text.trim())
    .map((item) => resolveUserMessagePlainDisplayText(item, displayOpts))
    .filter(Boolean);
}

/**
 * Finds message IDs in a BOT transcript matching an in-conversation search query,
 * resolving user card-action messages to their readable display text.
 */
export function findBotTranscriptMatches(
  transcript: ReadonlyArray<{
    id: string;
    role: string;
    text: string;
    cardAction?: MessageCardActionMeta;
    uiBlocks?: unknown[];
  }>,
  rawQuery: string,
  locale?: string,
): string[] {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return [];
  const blocks = collectA2uiBlocksFromMessages(transcript);
  const displayOpts = { ...createCardActionDisplayOptions(locale), surfaceBlocks: blocks };
  return transcript
    .filter((msg) => {
      const display = msg.role === 'user' ? resolveUserMessagePlainDisplayText(msg, displayOpts) : msg.text;
      return display.toLowerCase().includes(q);
    })
    .map((msg) => msg.id);
}

export function reportFocusedBotConversation(invoke: HostInvoker, botId: string, sessionId: string | undefined): void {
  void invoke('conversations.setFocused', {
    botId,
    sessionId: sessionId ?? null,
    clientId: 'desktop-main',
  }).catch(() => {});
}

export function resolveBotLiveAvatarState(params: {
  botId: string;
  archived?: boolean;
  runs?: readonly Run[];
  attentions?: readonly AttentionItem[];
}) {
  const list = (params.runs ?? []).filter((run) => !isInternalProactiveReflectionRun(run));
  if (!params.archived && hasScopedPendingAttention(params.attentions, list, { botId: params.botId })) {
    return 'waiting' as const;
  }
  return resolveEntityAvatarState({
    runs: list.map((run) => runToAvatarSnapshot(run, { selected: true })),
    archived: params.archived,
  });
}
