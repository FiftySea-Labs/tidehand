import type { AttentionPresentation } from '@tidehand/remote-protocol';

/** A tool name alone cannot identify the action being approved. */
export function hasApprovalContext(presentation: AttentionPresentation): boolean {
  const preview = presentation.preview;
  const tool = presentation.technical.toolName;
  const has = (value: unknown): boolean => typeof value === 'string' && !!value.trim();
  switch (preview.kind) {
    case 'file':
      return has(preview.path);
    case 'shell':
      return has(preview.command) && preview.command !== tool;
    case 'outbound_message':
      return has(preview.recipient) && has(preview.messagePreview);
    case 'remote_exec':
      return has(preview.hostLabel) && has(preview.commandOrAction);
    case 'model_handoff':
      return has(preview.toLabel);
    case 'mcp':
      return has(preview.serverName) && has(preview.actionName);
    case 'browser':
      return [preview.url, preview.domain, preview.note, preview.profileName, presentation.targetLabel].some(has);
    case 'key_value': {
      const target = has(presentation.targetLabel) || preview.rows.some((row) => has(row.value));
      if (/^(write_file|edit_file|delete_file|apply_patch)$/i.test(tool)) return target;
      return target || has(preview.note) || has(preview.messagePreview);
    }
    default:
      return false;
  }
}
