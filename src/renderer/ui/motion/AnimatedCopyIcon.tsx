import { Icon, type IconSize } from '../icons';

/**
 * Reusable Copy <-> Check spring cross-morph icon with success tint confirmation.
 * Keeps both glyphs stacked in a single inline slot so layout width never shifts.
 */
export function AnimatedCopyIcon(props: { copied: boolean; size?: IconSize; class?: string }) {
  return (
    <span class={['ui-copy-morph', { 'is-copied': props.copied }, props.class]} aria-hidden="true">
      <span class="ui-copy-morph-slot is-copy">
        <Icon name="copy" size={props.size ?? 'md'} />
      </span>
      <span class="ui-copy-morph-slot is-check">
        <Icon name="check" size={props.size ?? 'md'} />
      </span>
    </span>
  );
}
