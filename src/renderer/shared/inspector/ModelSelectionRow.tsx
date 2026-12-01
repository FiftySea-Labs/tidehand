import { createSignal, Show } from 'solid-js';
import type { ModelSelection, ObjectRef } from '../../../shared/host';
import { createHostQuery } from '../../app/host';
import { href } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { Action, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { modelLabel, ModelPicker } from '../../features/settings/ModelPicker';
import type { ModelDirectory } from '../../features/settings/model-types';

/**
 * Inline model and reasoning selector row shared by BOT and Flow inspectors.
 * Opens the shared dual-column ModelPicker in a modal without leaving the active entity.
 */
export function ModelSelectionRow(props: {
  executor: ObjectRef;
  selection?: ModelSelection;
  archived?: boolean;
  embedded?: boolean;
  onSave: (next: ModelSelection | null) => void;
}) {
  const { t, tr } = usePreferences();
  const [open, setOpen] = createSignal(false);
  const catalog = createHostQuery<ModelDirectory>('models.list');

  const fallbackSelection = () =>
    props.executor.kind === 'bot'
      ? (catalog.data()?.botSelection ?? catalog.data()?.selection)
      : catalog.data()?.selection;

  const routingHref = () =>
    props.executor.kind === 'bot'
      ? href(`settings/models/routes/${props.executor.id}`)
      : href('settings/models/routes');

  const row = () => (
    <button type="button" class="inspector-group-row" disabled={props.archived} onClick={() => setOpen(true)}>
      <span class="inspector-group-label">
        <Icon name="sparkles" />
        <span>{t('model')}</span>
      </span>
      <span class="inspector-group-pill">
        <span>{modelLabel(catalog.data(), props.selection ?? fallbackSelection()) || t('workspaceDefault')}</span>
        <Icon name="down" />
      </span>
    </button>
  );

  return (
    <>
      <Show when={!props.embedded} fallback={row()}>
        <section class="detail-section">
          <h3>{t('configure')}</h3>
          <div class="inspector-group">{row()}</div>
        </section>
      </Show>

      <Show when={open()}>
        <Modal title={tr('Model & reasoning', '模型与思考强度')} class="modal-wide" onClose={() => setOpen(false)}>
          <div class="live-stack">
            <ModelPicker
              label={t('model')}
              emptyLabel={t('inheritDefault')}
              selection={props.selection}
              autoOpen
              onChange={(next) => props.onSave(next ?? null)}
            />
            <div class="dialog-footer-actions">
              <a class="text-link" href={routingHref()} onClick={() => setOpen(false)}>
                {tr('Open smart routing settings', '打开智能路由设置')} <Icon name="next" />
              </a>
              <Action primary onClick={() => setOpen(false)}>
                {tr('Done', '完成')}
              </Action>
            </div>
          </div>
        </Modal>
      </Show>
    </>
  );
}
