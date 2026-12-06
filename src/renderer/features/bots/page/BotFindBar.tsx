import { Show } from 'solid-js';
import { usePreferences } from '../../../i18n/preferences';
import { Icon } from '../../../ui/icons';

export interface BotFindBarProps {
  open: boolean;
  query: string;
  matchCount: number;
  activeIndex: number;
  inputRef: (el: HTMLInputElement) => void;
  onQueryChange: (value: string) => void;
  onPrev: () => void;
  onNext: () => void;
  onClose: () => void;
}

export function BotFindBar(props: BotFindBarProps) {
  const { t } = usePreferences();

  return (
    <Show when={props.open}>
      <div class="chat-find-bar" role="search" aria-label={t('desktop.bots.findInConversation')}>
        <Icon name="search" />
        <input
          ref={props.inputRef}
          type="search"
          placeholder={t('desktop.bots.findInConversation2')}
          value={props.query}
          onInput={(e) => props.onQueryChange(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && props.matchCount > 0) {
              e.preventDefault();
              if (e.shiftKey) props.onPrev();
              else props.onNext();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              props.onClose();
            }
          }}
        />
        <span class="chat-find-count muted">
          {props.matchCount ? `${props.activeIndex + 1} / ${props.matchCount}` : '0'}
        </span>
        <button
          type="button"
          class="mini-icon-btn"
          disabled={!props.matchCount}
          title={t('desktop.bots.previousMatch')}
          onClick={props.onPrev}
        >
          <Icon name="up" />
        </button>
        <button
          type="button"
          class="mini-icon-btn"
          disabled={!props.matchCount}
          title={t('desktop.bots.nextMatch')}
          onClick={props.onNext}
        >
          <Icon name="down" />
        </button>
        <button type="button" class="mini-icon-btn" title={t('desktop.base.close')} onClick={props.onClose}>
          <Icon name="close" />
        </button>
      </div>
    </Show>
  );
}
