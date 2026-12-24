import { Show } from 'solid-js';
import { usePreferences } from '../../../i18n/preferences';
import { Icon } from '../../../ui/icons';
import { createPresence } from '../../../ui/motion/createPresence';

/**
 * Centered L3 floating capsule above the Command Dock that surfaces whenever the user
 * scrolls away from the conversation tail. Expands into a calm live indicator while a
 * turn is actively streaming, and collapses into a compact down-arrow jump pill at rest.
 */
export function JumpToBottomPill(props: { visible: boolean; streaming?: boolean; onJump: () => void }) {
  const { t } = usePreferences();
  const presence = createPresence(() => props.visible, { exitMs: 140 });
  const label = () => (props.streaming ? t('desktop.bots.replyingJumpToBottom') : t('desktop.bots.jumpToBottom'));

  return (
    <Show when={presence.mounted()}>
      <div
        class={['jump-bottom-wrap', { 'is-streaming': Boolean(props.streaming) }]}
        data-state={presence.state()}
        onAnimationEnd={presence.onAnimationEnd}
      >
        <button
          type="button"
          class={['jump-bottom-pill', { 'is-compact': !props.streaming }]}
          aria-label={label()}
          title={label()}
          onClick={props.onJump}
        >
          <Show when={props.streaming}>
            <span class="jump-bottom-live-dot" aria-hidden="true" />
            <span class="jump-bottom-label">{label()}</span>
          </Show>
          <Icon name="down" size="sm" />
        </button>
      </div>
    </Show>
  );
}
