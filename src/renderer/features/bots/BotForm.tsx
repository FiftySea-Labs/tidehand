import { href } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { Field, PreviewForm } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { SelectMenu } from '../../ui/SelectMenu';
import type { ExampleBot } from './examples';

export function BotForm(props: { bot?: ExampleBot }) {
  const { t } = usePreferences();
  return (
    <PreviewForm>
      <Field label={t('desktop.base.name')} value={props.bot && t(props.bot.name)} />
      <Field label={t('desktop.base.role')} value={props.bot && t(props.bot.role)} multiline />
      <div class="field">
        <span>{t('desktop.base.model')}</span>
        <SelectMenu
          value="default"
          onChange={() => {}}
          options={[{ value: 'default', label: t('desktop.base.inheritDefault') }]}
          ariaLabel={t('desktop.base.model')}
        />
      </div>
      <a class="text-link" href={href('settings/models')}>
        {t('desktop.base.models')}
        <Icon name="next" />
      </a>
    </PreviewForm>
  );
}
