import { createSignal, Show } from 'solid-js';
import { go } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { toast } from '../../ui/toast';
import { rememberWindowDraft, saveDraft, savedDraft } from './first-visit';

/** Reopen the saved local task in its own review screen, never in the active conversation. */
export function SavedTaskActions() {
  const { t } = usePreferences();
  const [available, setAvailable] = createSignal(Boolean(savedDraft()));
  return (
    <Show when={available()}>
      <div class="onboarding-draft-escape">
        <button
          type="button"
          class="onboarding-text-link"
          onClick={() => {
            if (!savedDraft()) {
              setAvailable(false);
              return;
            }
            go('home/saved-task');
          }}
        >
          {t('desktop.onboarding.firstRestore')}
        </button>
        <button
          type="button"
          class="onboarding-text-link"
          onClick={() => {
            if (!saveDraft('')) {
              toast.error(t('desktop.onboarding.firstSaveError'));
              return;
            }
            rememberWindowDraft(undefined);
            setAvailable(false);
          }}
        >
          {t('desktop.onboarding.firstClear')}
        </button>
      </div>
    </Show>
  );
}
