import { Show } from 'solid-js';
import { go } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { clearParkedOnboardingDraft, getParkedOnboardingDraft } from './onboarding-draft-store';

/**
 * Slim Park & Resume collar shown while the user detours to Settings → Models
 * so their one-sentence onboarding draft is never lost.
 */
export function OnboardingParkCollar(props: { visible: boolean; onReturnToModal?: () => void }) {
  const { t } = usePreferences();
  const draft = () => (props.visible ? getParkedOnboardingDraft() : null);

  function handleReturn() {
    const current = draft();
    if (!current) return;
    if (current.returnToModal && props.onReturnToModal) {
      props.onReturnToModal();
      return;
    }
    go('home');
  }

  return (
    <Show when={draft()}>
      {(item) => (
        <div class="onboarding-park-collar" role="status" aria-live="polite">
          <Icon name="sparkles" size="sm" />
          <span class="onboarding-park-text">
            {t('desktop.onboarding.parkBanner', {
              prompt: item().prompt.length > 48 ? `${item().prompt.slice(0, 48)}…` : item().prompt,
            })}
          </span>
          <button type="button" class="onboarding-park-btn is-primary" onClick={handleReturn}>
            {t('desktop.onboarding.parkReturn')}
          </button>
          <button
            type="button"
            class="onboarding-park-btn"
            aria-label={t('desktop.onboarding.parkDismiss')}
            onClick={() => clearParkedOnboardingDraft()}
          >
            <Icon name="close" size="xs" />
          </button>
        </div>
      )}
    </Show>
  );
}
