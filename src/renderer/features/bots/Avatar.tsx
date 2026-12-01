import { Show } from 'solid-js';
import { Icon, TideMark } from '../../ui/icons';

export function Avatar(props: { bot: { id: string; avatarColor?: string }; size?: 'small' | 'medium' | 'large' }) {
  const tone = () => (props.bot.avatarColor ? `avatar-tone-${props.bot.avatarColor}` : `avatar-${props.bot.id}`);
  return (
    <span class={`avatar ${tone()} avatar-${props.size ?? 'medium'}`} aria-hidden="true">
      <Show
        when={props.bot.id === 'harbor'}
        fallback={<Icon name={props.bot.id === 'atlas' ? 'compass' : 'feather'} />}
      >
        <TideMark />
      </Show>
    </span>
  );
}
