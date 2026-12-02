import { Show } from 'solid-js';
import { usePreferences } from '../i18n/preferences';

/**
 * Animated wave-dot indicator with optional subtle text shimmer for active
 * streaming or thinking states. Replaces static ellipsis placeholders and
 * degrades cleanly to a static indicator under reduced motion.
 */
export function StreamingIndicator(props: { label?: string; compact?: boolean; class?: string }) {
  const { t } = usePreferences();
  const displayLabel = () => props.label ?? (props.compact ? '' : t('desktop.execution.thinking'));

  return (
    <span
      class={['streaming-indicator', { 'is-compact': props.compact }, props.class]}
      role="status"
      aria-live="polite"
    >
      <span class="streaming-wave-dots" aria-hidden="true">
        <i />
        <i />
        <i />
      </span>
      <Show when={displayLabel()}>{(text) => <span class="streaming-shimmer-text">{text()}</span>}</Show>
    </span>
  );
}
