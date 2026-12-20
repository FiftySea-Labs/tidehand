import { createCardActionDisplayOptions } from '@tidehand/i18n';
import type { ModelSelection } from '../../../../shared/host';
import { summarizeAnnotationRegions, type ImageAnnotationItem } from '../../../../shared/image-annotation';
import {
  collectA2uiBlocksFromMessages,
  ensureCardActionMeta,
  formatCardActionDisplayText,
  resolveUserMessagePlainDisplayText,
  type A2uiUserAction,
  type MessageCardActionMeta,
} from '../../../shared/execution/a2ui';
import { annotatedFileName, burnAnnotationsToPng } from '../../../shared/execution/annotation-burn-in';
import type { WorkspacePanel } from '../../../app/workspace/WorkspaceLayout';
import type { ModelDirectory } from '../../settings/model-types';
import type { AttachmentMeta, Bot } from '../live-types';
import type { SessionProjectRef } from '../SessionPopover';

export interface BotPageProps {
  bot: Bot;
  sessionId?: string;
  projects?: readonly SessionProjectRef[];
  panel: WorkspacePanel;
}

export type HostInvoker = <T = unknown>(action: string, input?: Record<string, unknown>) => Promise<T>;

/**
 * Atomically burns vector annotations into natural-resolution PNG copies before sending.
 * Enforces `burnFailure: 'abort'`: if any annotated image fails to burn or stage,
 * throws immediately so the message is NOT sent and all user draft/strokes stay intact.
 */
export async function resolveAttachmentsWithBurnIn(params: {
  botId: string;
  attachmentIds: string[];
  annotationsByAttachmentId: Record<string, ImageAnnotationItem[]>;
  invoke: HostInvoker;
  burn?: typeof burnAnnotationsToPng;
}): Promise<string[]> {
  const { botId, attachmentIds, annotationsByAttachmentId, invoke, burn = burnAnnotationsToPng } = params;
  const needsBurn = attachmentIds.some((id) => (annotationsByAttachmentId[id]?.length ?? 0) > 0);
  if (!needsBurn) return attachmentIds;

  const resolved: string[] = [];
  for (const attId of attachmentIds) {
    const marks = annotationsByAttachmentId[attId];
    if (!marks?.length) {
      resolved.push(attId);
      continue;
    }
    const payload = await invoke<{ meta: AttachmentMeta; dataUrl?: string }>('attachments.read', {
      botId,
      attachmentId: attId,
    });
    if (!payload.dataUrl) throw new Error('BURN_IN_SOURCE_UNAVAILABLE');
    const burned = await burn(payload.dataUrl, marks);
    const summary = summarizeAnnotationRegions(marks);
    const staged = await invoke<AttachmentMeta>('attachments.stageFromData', {
      botId,
      name: annotatedFileName(payload.meta.name),
      mimeType: 'image/png',
      base64: burned.base64,
      annotationSummary: summary,
      originalAttachmentId: attId,
    });
    resolved.push(staged.id);
  }
  return resolved;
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
