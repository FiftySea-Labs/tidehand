import { Show } from 'solid-js';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { AnimatedCopyIcon } from '../../ui/motion/AnimatedCopyIcon';

/**
 * Sticky L2 code-block header carrying language metadata, optional line count,
 * live streaming tail dot, per-block soft-wrap toggle, and morphing copy control.
 */
export function CodeBlockHeader(props: {
  lang: string;
  lineCount: number;
  isStreamingTail?: boolean;
  wrapped: boolean;
  copied: boolean;
  onToggleWrap: () => void;
  onCopy: () => void;
}) {
  const { t } = usePreferences();
  const wrapLabel = () => (props.wrapped ? t('desktop.execution.unwrapCode') : t('desktop.execution.wrapCode'));

  return (
    <div class="md-code-head">
      <span class="md-code-lang">
        {props.lang || 'text'}
        <Show when={props.lineCount > 1}>
          <span class="md-code-lines">
            {' '}
            · {props.lineCount} {t('desktop.execution.lines')}
          </span>
        </Show>
        <Show when={props.isStreamingTail}>
          <span class="th-stream-tail-dot is-header-dot" aria-hidden="true" />
        </Show>
      </span>
      <div class="md-code-actions">
        <button
          type="button"
          class={['md-code-copy md-code-wrap-btn', { 'is-active': props.wrapped }]}
          aria-pressed={props.wrapped ? 'true' : 'false'}
          title={wrapLabel()}
          onClick={props.onToggleWrap}
        >
          <Icon name="list" size="xs" />
          <span>{wrapLabel()}</span>
        </button>
        <button
          type="button"
          class="md-code-copy"
          aria-pressed={props.copied ? 'true' : 'false'}
          onClick={props.onCopy}
        >
          <AnimatedCopyIcon copied={props.copied} size="sm" />
          <span>{props.copied ? t('common.action.copied') : t('common.action.copy')}</span>
        </button>
      </div>
    </div>
  );
}
