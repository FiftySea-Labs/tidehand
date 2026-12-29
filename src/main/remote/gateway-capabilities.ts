import {
  APPROVAL_RUN_SCOPE_CAPABILITY,
  ATTACHMENT_PREVIEW_CAPABILITY,
  HOST_UPDATE_CAPABILITY,
  MEMORY_OPT_OUT_CAPABILITY,
  MOBILE_ACTION_HANDOFF_CAPABILITY,
  MOBILE_CONTEXT_CAPABILITY,
  MOBILE_DEVICE_HANDOFF_CAPABILITY,
  RELAY_MIGRATE_CAPABILITY,
  REMOTE_PRIVILEGE_ELEVATE_CAPABILITY,
  SCHEDULE_ARCHIVE_CAPABILITY,
  SCHEDULE_AUTO_SESSION_CAPABILITY,
  SCHEDULE_END_TIME_CAPABILITY,
  VIDEO_PREVIEW_CAPABILITY,
  WORKSPACE_PREVIEW_CAPABILITY,
  WORKSPACE_SKILL_TRUST_CAPABILITY,
} from '@tidehand/remote-protocol';

export const BASE_REMOTE_GATEWAY_CAPABILITIES = [
  'diff-v1',
  'voice-host-stt-v1',
  'sync-v1',
  'compress-v1',
  'no-redundant-ack-v1',
  'delta-sync-v1',
  'bot-groups-v1',
  'flow-groups-v1',
  'group-chat-v1',
  'projects-v1',
  'projects-v2',
  'projects-v3',
  'projects-v4',
  'projects-v5',
  'projects-v6',
  'projects-v7',
  'projects-v8',
  'projects-v9',
  'projects-v10',
  'mobile-manage-v1',
  'subagent-worktree-v1',
  'attachment-download-v1',
  ATTACHMENT_PREVIEW_CAPABILITY,
  'search-v1',
  'usage-v1',
  'capabilities-manage-v1',
  MOBILE_CONTEXT_CAPABILITY,
  MOBILE_DEVICE_HANDOFF_CAPABILITY,
  'composer-ux-v1',
  'library-v1',
  'proactive-v1',
  'proactive-presence-v1',
  'webhook-remote-v1',
  'memory-lifecycle-v1',
  MEMORY_OPT_OUT_CAPABILITY,
  'unified-inbox-v1',
  'settings-overview-v1',
  'onboarding-v1',
  'device-oauth-v1',
  HOST_UPDATE_CAPABILITY,
  MOBILE_ACTION_HANDOFF_CAPABILITY,
  SCHEDULE_AUTO_SESSION_CAPABILITY,
  SCHEDULE_END_TIME_CAPABILITY,
  SCHEDULE_ARCHIVE_CAPABILITY,
  APPROVAL_RUN_SCOPE_CAPABILITY,
  REMOTE_PRIVILEGE_ELEVATE_CAPABILITY,
  WORKSPACE_SKILL_TRUST_CAPABILITY,
  WORKSPACE_PREVIEW_CAPABILITY,
  RELAY_MIGRATE_CAPABILITY,
] as const;

export function buildDefaultGatewayCapabilities(options: {
  videoPreviewAvailable: boolean;
  pushEnabled: boolean;
}): string[] {
  const list: string[] = [...BASE_REMOTE_GATEWAY_CAPABILITIES];
  if (options.videoPreviewAvailable) list.push(VIDEO_PREVIEW_CAPABILITY);
  if (options.pushEnabled) list.push('push-seal-v1');
  return list;
}
