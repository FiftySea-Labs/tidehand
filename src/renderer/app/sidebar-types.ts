import type { EntityAvatarConfig } from '@tidehand/avatar-kit';
import type { GroupChat } from '../features/groups/live-types';

export type SidebarEntityRow = {
  id: string;
  name: string;
  title: string;
  lastMessagePreview?: string;
  lastActivityAt?: number;
  unreadCount?: number;
  latestRunStatus?: string;
  latestRunAt?: number;
  activeStepProgress?: string;
  avatarColor?: string;
  avatar?: EntityAvatarConfig;
  allowShell?: boolean;
  allowWebSearch?: boolean;
  executionMode?: string;
  edges?: readonly unknown[];
  groupId?: string;
  updatedAt?: number;
  paused?: boolean;
};

export type UnifiedRosterItem =
  | {
      kind: 'bot';
      id: string;
      name: string;
      title: string;
      groupId?: string;
      updatedAt: number;
      unreadCount: number;
      bot: SidebarEntityRow;
    }
  | {
      kind: 'group';
      id: string;
      name: string;
      title: string;
      groupId?: string;
      updatedAt: number;
      unreadCount: number;
      groupChat: GroupChat;
      memberBots: SidebarEntityRow[];
    };

export type SidebarMenuTarget = {
  kind: 'bot' | 'group' | 'flow';
  id: string;
  groupId?: string;
};

export type SidebarFilterPillEntry = {
  id: string;
  name: string;
  count: number;
  unreadCount: number;
  attentionTier: 'decide' | 'fix' | null;
};
