import type { EntityAvatarConfig } from '@tidehand/avatar-kit';
import { Show } from 'solid-js';
import { Icon } from '../../ui/icons';
import { Avatar } from '../bots/Avatar';
import { projectToneCssVars, resolveProjectIcon, resolveProjectTone } from './project-identity';

export type ProjectLeadBotBadgeInfo = {
  id: string;
  name?: string;
  avatarColor?: string;
  avatar?: EntityAvatarConfig;
};

export function ProjectIdentityBadge(props: {
  projectId: string;
  icon?: string;
  color?: string;
  templateId?: string;
  leadBot?: ProjectLeadBotBadgeInfo;
  size?: 'sm' | 'md' | 'lg';
  status?: 'idle' | 'running' | 'pending' | 'error';
  showLeadAvatar?: boolean;
}) {
  const tone = () => resolveProjectTone(props.color, props.projectId);
  const iconName = () => resolveProjectIcon(props.icon, props.templateId);
  const size = () => props.size ?? 'md';
  const iconSize = () => (size() === 'sm' ? 'xs' : size() === 'lg' ? 'lg' : 'md');

  return (
    <span
      class={[
        'project-identity-badge',
        `is-${size()}`,
        props.status && props.status !== 'idle' ? `is-${props.status}` : '',
      ]}
      style={projectToneCssVars(tone())}
    >
      <Icon name={iconName()} size={iconSize()} />
      <Show when={props.showLeadAvatar && props.leadBot}>
        {(bot) => (
          <span class="project-identity-lead-cutout" aria-hidden="true">
            <Avatar bot={bot()} size="xs" />
          </span>
        )}
      </Show>
      <Show when={props.status && props.status !== 'idle'}>
        <span class={['project-identity-status-dot', `is-${props.status}`]} aria-hidden="true" />
      </Show>
    </span>
  );
}
