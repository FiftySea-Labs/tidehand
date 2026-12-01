import { For } from 'solid-js';
import type { Bot } from '../bots/live-types';

/**
 * Minimalist 2-4 member miniature mosaic avatar for multi-BOT Group Chats.
 * Uses semantic avatar tone classes so it adapts seamlessly across all TideHand themes.
 */
export function GroupAvatar(props: {
  members: readonly Pick<Bot, 'id' | 'name' | 'avatarColor'>[];
  size?: 'small' | 'medium' | 'large';
}) {
  const tiles = () => props.members.slice(0, 4);
  const countClass = () => `group-avatar-count-${Math.max(1, Math.min(4, tiles().length))}`;

  return (
    <span
      class={`group-avatar group-avatar-${props.size ?? 'medium'} ${countClass()}`}
      aria-hidden="true"
    >
      <For each={tiles()}>{(member) => {
        const tone = member.avatarColor ? `avatar-tone-${member.avatarColor}` : `avatar-${member.id}`;
        const initial = (member.name.trim().slice(0, 1) || 'B').toUpperCase();
        return (
          <span class={`group-avatar-tile ${tone}`}>
            {initial}
          </span>
        );
      }}</For>
    </span>
  );
}
