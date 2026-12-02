import type { ObjectRef } from '../../../shared/host';
import { createHostQuery } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { ErrorNotice, SelectField } from '../../ui/live';
import type { Bot } from '../bots/live-types';
import type { Flow } from '../flows/live-types';

export function refValue(ref?: ObjectRef) {
  return ref ? `${ref.kind}:${ref.id}` : '';
}

export function parseRef(value: string): ObjectRef | undefined {
  const match = /^(bot|flow):(.+)$/.exec(value);
  return match ? { kind: match[1] as ObjectRef['kind'], id: match[2] } : undefined;
}

export function createExecutorDirectory() {
  const bots = createHostQuery<Bot[]>('bots.list', () => ({ includeArchived: true }));
  const flows = createHostQuery<Flow[]>('flows.list', () => ({ includeArchived: true }));
  const items = () => [
    ...(bots.data() ?? []).map((item) => ({
      id: item.id,
      kind: 'bot' as const,
      name: item.name,
      archived: item.archived,
    })),
    ...(flows.data() ?? []).map((item) => ({
      id: item.id,
      kind: 'flow' as const,
      name: item.name,
      archived: item.archived,
    })),
  ];
  const label = (ref: ObjectRef) => items().find((item) => refValue(ref) === refValue(item))?.name ?? ref.id;
  return {
    items,
    label,
    error: () => bots.error() ?? flows.error(),
    refresh: () => {
      bots.refresh();
      flows.refresh();
    },
  };
}

export function CapabilityTarget(props: {
  chosen: string;
  onChange: (value: string) => void;
  directory: ReturnType<typeof createExecutorDirectory>;
}) {
  const { t } = usePreferences();
  return (
    <>
      <SelectField
        label={t('desktop.base.executor')}
        value={props.chosen}
        required
        onChange={props.onChange}
        items={[
          { value: '', label: '—' },
          ...props.directory
            .items()
            .filter((item) => !item.archived || refValue(item) === props.chosen)
            .map((item) => ({
              value: refValue(item),
              label: `${t(item.kind === 'bot' ? 'desktop.base.botMode' : 'desktop.base.flowMode')} · ${item.name}`,
              disabled: item.archived,
            })),
        ]}
      />
      <ErrorNotice error={props.directory.error()} onRetry={props.directory.refresh} />
    </>
  );
}
