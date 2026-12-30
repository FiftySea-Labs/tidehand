import {
  buildFallbackAttentionPresentation,
  isHighRiskAttentionDetails,
  type AttentionPresentation,
} from './attention-presentation';

/** A tool name alone cannot identify the action being approved. */
export function hasApprovalContext(presentation: AttentionPresentation): boolean {
  const preview = presentation.preview;
  const tool = presentation.technical.toolName;
  const has = (value: unknown): boolean => typeof value === 'string' && !!value.trim();
  if (tool === 'channel_send_file' && preview.kind !== 'outbound_message') return false;
  switch (preview.kind) {
    case 'file':
      return has(preview.path);
    case 'shell':
      return has(preview.command) && preview.command !== tool;
    case 'outbound_message':
      if (!has(preview.recipient)) return false;
      if (tool !== 'channel_send_file') return !preview.file && has(preview.messagePreview);
      return (
        has(preview.file?.name) &&
        has(preview.file?.path) &&
        Number.isSafeInteger(preview.file?.bytes) &&
        (preview.file?.bytes ?? -1) >= 0
      );
    case 'remote_exec':
      return has(preview.hostLabel) && has(preview.commandOrAction);
    case 'model_handoff':
      return has(preview.toLabel);
    case 'mcp':
      return has(preview.serverName) && has(preview.actionName);
    case 'browser':
      return [preview.url, preview.domain, preview.note, preview.profileName, presentation.targetLabel].some(has);
    case 'key_value': {
      const target =
        has(presentation.targetLabel) || (Array.isArray(preview.rows) && preview.rows.some((row) => has(row?.value)));
      if (!has(tool) || tool === 'action') return false;
      if (/^(write_file|edit_file|delete_file|apply_patch)$/i.test(tool)) return target;
      return target || has(preview.note) || has(preview.messagePreview);
    }
    default:
      return false;
  }
}

/** Re-evaluate current host data before offering or executing an approval shortcut. */
export function canQuickApproveDetails(details: Record<string, unknown> | undefined): boolean {
  if (!details || isHighRiskAttentionDetails(details)) return false;
  const presentation = buildFallbackAttentionPresentation({ kind: 'approval', details });
  return (
    hasApprovalContext(presentation) &&
    presentation.notification?.canQuickApprove === true &&
    presentation.risk.level !== 'high' &&
    !presentation.risk.destructive &&
    !presentation.capabilities?.requireStrongConfirm &&
    !presentation.technical.truncated
  );
}
