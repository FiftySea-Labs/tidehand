import { href } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import type { ExampleRun } from './examples';

export function RunEntry(props: { run: ExampleRun; inFlow?: boolean; selected?: boolean }) {
  const { t } = usePreferences();
  const path = () => (props.inFlow ? `flows/${props.run.flowId}/runs/${props.run.id}` : `runs/${props.run.id}`);
  return (
    <a class="entry" href={href(path())} aria-current={props.selected ? 'true' : undefined}>
      <span class="item-mark">
        <Icon name="clock" />
      </span>
      <span class="entry-copy">
        <strong>{t(props.run.name)}</strong>
        <span>
          {t(`desktop.base.${props.run.origin}`)} · {t('desktop.base.runDate')}
        </span>
      </span>
      <span class="entry-trailing">{t(`desktop.base.${props.run.status}`)}</span>
      <Icon name="next" />
    </a>
  );
}
