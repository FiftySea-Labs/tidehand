import { createSignal, For, Show } from 'solid-js';
import { usePreferences } from '../../../i18n/preferences';
import { Icon } from '../../../ui/icons';
import { CommandButton, ErrorNotice, Status } from '../../../ui/live';
import type { MemorySuggestion } from '../live-types';
import { filterVisibleMemorySourceRefs } from './memory-format';

export function MemorySuggestionsStrip(props: {
  botId: string;
  suggestions: readonly MemorySuggestion[];
  error?: unknown;
  onRetry: () => void;
  onReview: (item: MemorySuggestion) => void;
}) {
  const { t } = usePreferences();
  const [userToggled, setUserToggled] = createSignal<boolean | undefined>(undefined);
  const expanded = () => userToggled() ?? props.suggestions.length <= 3;

  return (
    <Show when={props.suggestions.length > 0 || Boolean(props.error)}>
      <div class="memory-suggestions-strip">
        <button
          type="button"
          class="memory-suggestions-toggle"
          aria-expanded={expanded() ? 'true' : 'false'}
          onClick={() => setUserToggled(!expanded())}
        >
          <span class="memory-suggestions-title">
            <span class="memory-dot is-suggestion" aria-hidden="true" />
            <span>{t('desktop.base.memoryCandidates')}</span>
            <Show when={props.suggestions.length > 0}>
              <span class="memory-suggestions-count">{props.suggestions.length}</span>
            </Show>
          </span>
          <Icon
            name="down"
            size="xs"
            class={expanded() ? 'memory-suggestions-chevron is-open' : 'memory-suggestions-chevron'}
          />
        </button>

        <Show when={expanded()}>
          <div class="memory-suggestions-body">
            <ErrorNotice error={props.error} onRetry={props.onRetry} />
            <ul class="memory-suggestions-list">
              <For each={props.suggestions}>
                {(item) => {
                  const visibleRefs = () => filterVisibleMemorySourceRefs(item.sourceRefs);
                  return (
                    <li class="memory-suggestion-item">
                      <p class="memory-suggestion-text">{item.text}</p>
                      <Show when={visibleRefs().length > 0}>
                        <small class="memory-row-refs">{visibleRefs().join(', ')}</small>
                      </Show>
                      <Show
                        when={item.status === 'pending'}
                        fallback={
                          <div class="memory-suggestion-status">
                            <Status value={item.status} />
                          </div>
                        }
                      >
                        <div class="memory-suggestion-actions">
                          <button type="button" class="memory-suggestion-accept" onClick={() => props.onReview(item)}>
                            {t('desktop.bots.reviewSuggestion')}
                          </button>
                          <CommandButton
                            action="memory.rejectCandidate"
                            label={t('desktop.base.deny')}
                            input={() => ({ botId: props.botId, candidateId: item.id, expectedVersion: item.version })}
                          />
                        </div>
                      </Show>
                    </li>
                  );
                }}
              </For>
            </ul>
          </div>
        </Show>
      </div>
    </Show>
  );
}
