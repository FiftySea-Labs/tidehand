import { type AvatarLiveState, type EntityAvatarConfig, resolveBotAvatar } from '@tidehand/avatar-kit';
import { EntityAvatar, type EntityAvatarSize } from '../../shared/avatar/EntityAvatar';

export function Avatar(props: {
  bot: { id: string; name?: string; avatarColor?: string; avatar?: EntityAvatarConfig };
  size?: EntityAvatarSize;
  state?: AvatarLiveState;
  alive?: boolean;
  hideEyes?: boolean;
  class?: string;
}) {
  return (
    <EntityAvatar
      entity="bot"
      config={resolveBotAvatar(props.bot)}
      name={props.bot.name}
      size={props.size ?? 'medium'}
      state={props.state}
      alive={props.alive}
      hideEyes={props.hideEyes}
      class={props.class}
    />
  );
}
