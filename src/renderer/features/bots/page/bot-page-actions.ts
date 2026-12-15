import type { ModelSelection } from '../../../../shared/host';
import { summarizeAnnotationRegions, type ImageAnnotationItem } from '../../../../shared/image-annotation';
import { formatA2uiActionMessage, type A2uiUserAction } from '../../../shared/execution/a2ui';
import { annotatedFileName, burnAnnotationsToPng } from '../../../shared/execution/annotation-burn-in';
import type { ModelDirectory } from '../../settings/model-types';
import type { AttachmentMeta } from '../live-types';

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
  requestId: string;
  invoke: HostInvoker;
}): Promise<{ sessionId: string; runId: string }> {
  const payload = formatA2uiActionMessage(params.summary, params.act);
  const result = await params.invoke<{ sessionId: string; runId: string }>('conversations.send', {
    botId: params.botId,
    sessionId: params.sessionId,
    requestId: params.requestId,
    text: payload,
  });
  if (params.sessionId && !params.blockId.startsWith('md-a2ui-')) {
    void params
      .invoke('mcpApps.recordA2uiAction', {
        botId: params.botId,
        sessionId: params.sessionId,
        messageId: params.messageId,
        blockId: params.blockId,
        actionName: params.act.name,
        summary: params.summary,
        values: params.act.context,
      })
      .catch(() => {});
  }
  return result;
}

/**
 * Resolves whether the active model selection routes to a step-committed streaming plugin.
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
    return (
      dir.connections.find((c) => c.id === sel.connectionId)?.pluginCapabilities?.streamingMode === 'step-committed'
    );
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
