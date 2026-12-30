import type { ProjectFileFilterKind, ProjectSearchKind } from '../../../shared/projects';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { SelectMenu } from '../../ui/SelectMenu';

type FilterProps =
  | { search?: false; value: ProjectFileFilterKind; onChange: (value: ProjectFileFilterKind) => void }
  | { search: true; value: ProjectSearchKind; onChange: (value: ProjectSearchKind) => void };

export function ProjectFileFilter(props: FilterProps) {
  const { t } = usePreferences();
  const options = (): { value: ProjectSearchKind; label: string }[] => [
    { value: 'all', label: t('desktop.projects.filterAll') },
    { value: 'md', label: t('desktop.projects.filterMd') },
    { value: 'pdf', label: t('desktop.projects.filterPdf') },
    { value: 'media', label: t('desktop.projects.filterMedia') },
    { value: 'sheet', label: t('desktop.projects.filterSheet') },
    ...(props.search ? [{ value: 'code' as const, label: t('desktop.projects.filterCode') }] : []),
  ];
  return (
    <div class={['project-type-filter', { 'is-filtered': props.value !== 'all' }]}>
      <Icon name="sliders" size="sm" />
      <SelectMenu
        variant="ghost"
        align="start"
        ariaLabel={t('desktop.projects.filterType')}
        title={t('desktop.projects.filterType')}
        value={props.value}
        options={options()}
        onChange={(value) => {
          const kind = options().find((entry) => entry.value === value)?.value;
          if (!kind) return;
          if (props.search) props.onChange(kind);
          else if (kind !== 'code') props.onChange(kind);
        }}
      />
    </div>
  );
}
