import { usePreferences } from '../i18n/preferences';
import { Action } from '../ui/components';
import { Icon } from '../ui/icons';
import { go } from './navigation';
export function CrashRecoveryBanner(props: { dismiss: () => void }) {
  const { t } = usePreferences();
  return (
    <div class="crash-recovery-banner" role="status">
      <span>{t('desktop.nav.tidehandExitedUnexpectedlyInThe')}</span>
      <div class="crash-recovery-actions">
        <Action
          onClick={() => {
            props.dismiss();
            go('settings/diagnostics');
          }}
        >
          {t('desktop.nav.diagnostics')}
        </Action>
        <button type="button" class="icon-button" aria-label={t('desktop.base.close')} onClick={() => props.dismiss()}>
          <Icon name="close" />
        </button>
      </div>
    </div>
  );
}
