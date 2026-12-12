import { type AvatarLiveState, resolveBotAvatar } from '@tidehand/avatar-kit';
import { For } from 'solid-js';
import { AvatarBadge, createAvatarState, EntityAvatar } from '../../shared/avatar/EntityAvatar';
import type { Bot } from '../bots/live-types';

/** A group has one shared status. Its member portraits stay static. */
export function GroupAvatar(props: {
  members: readonly Pick<Bot, 'id' | 'name' | 'avatarColor' | 'avatar'>[];
  size?: 'small' | 'medium' | 'large';
  state?: AvatarLiveState;
}) {
  const tiles = () => props.members.slice(0, 4);
  const state = createAvatarState(() => props.state);
  const size = () => `group-avatar-${props.size ?? 'medium'}`;
  return (
    <span
      class={['entity-avatar', 'entity-avatar-group', 'group-avatar-shell', size()]}
      data-state={state()}
      aria-hidden="true"
    >
      <span class={['group-avatar', size(), `group-avatar-count-${tiles().length}`]}>
        <For each={tiles()}>
          {(member) => <EntityAvatar entity="bot" config={resolveBotAvatar(member)} name={member.name} size="mini" />}
        </For>
      </span>
      <AvatarBadge state={state()} includeActivity />
    </span>
  );
}
