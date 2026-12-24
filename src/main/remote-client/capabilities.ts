import {
  ATTACHMENT_PREVIEW_CAPABILITY,
  RELAY_MIGRATE_CAPABILITY,
  REMOTE_PRIVILEGE_ELEVATE_CAPABILITY,
  VIDEO_PREVIEW_CAPABILITY,
  WORKSPACE_SKILL_TRUST_CAPABILITY,
} from '@tidehand/remote-protocol';

/**
 * Full capability set advertised by the Desktop Remote Client during E2EE session
 * negotiation and enforced by `HostRouter` fast-fail allowlist checks.
 */
export const DESKTOP_REMOTE_CAPABILITY_LIST = [
  'diff-v1',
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
  'mobile-manage-v1',
  'subagent-worktree-v1',
  'attachment-download-v1',
  ATTACHMENT_PREVIEW_CAPABILITY,
  VIDEO_PREVIEW_CAPABILITY,
  'search-v1',
  'usage-v1',
  'capabilities-manage-v1',
  'composer-ux-v1',
  'library-v1',
  'proactive-v1',
  'proactive-presence-v1',
  'webhook-remote-v1',
  'memory-lifecycle-v1',
  'unified-inbox-v1',
  'settings-overview-v1',
  'onboarding-v1',
  'device-oauth-v1',
  'schedule-auto-session-v1',
  REMOTE_PRIVILEGE_ELEVATE_CAPABILITY,
  WORKSPACE_SKILL_TRUST_CAPABILITY,
  RELAY_MIGRATE_CAPABILITY,
] as const;

export const DESKTOP_REMOTE_CAPABILITIES: ReadonlySet<string> = new Set(DESKTOP_REMOTE_CAPABILITY_LIST);
