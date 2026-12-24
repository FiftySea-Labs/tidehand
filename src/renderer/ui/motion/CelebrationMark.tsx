/**
 * Restrained SVG checkmark stroke-draw & soft single-halo completion mark.
 * Used for calm milestone moments such as Inbox Zero. Degrades to a static crisp
 * checkmark under Reduce Motion.
 */
export function CelebrationMark(props: { class?: string; size?: number }) {
  const size = () => props.size ?? 44;
  return (
    <span
      class={['ui-celebration-mark', props.class]}
      style={{ width: `${size()}px`, height: `${size()}px` }}
      aria-hidden="true"
    >
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1.9"
        stroke-linecap="round"
        stroke-linejoin="round"
      >
        <path class="ui-celebration-check" d="M5.5 12.75l4.25 4.25L18.5 7.75" />
      </svg>
    </span>
  );
}
