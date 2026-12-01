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
  onSave: (next: ModelSelection | null) => void;
}) {
  const { t, i18nT } = usePreferences();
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

  return (
    <>
      <section class="detail-section">
        <h3>{t('configure')}</h3>
        <div class="inspector-group">
          <button type="button" class="inspector-group-row" disabled={props.archived} onClick={() => setOpen(true)}>
            <span class="inspector-group-label">
              <Icon name="sparkles" />
              {t('model')}
            </span>
            <span class="inspector-group-pill">
              <span>{modelLabel(catalog.data(), props.selection ?? fallbackSelection()) || t('workspaceDefault')}</span>
              <Icon name="down" />
            </span>
          </button>
        </div>
      </section>

      <Show when={open()}>
        <Modal title={i18nT('desktop.bots.modelReasoning')} class="modal-wide" onClose={() => setOpen(false)}>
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
                {i18nT('desktop.bots.openSmartRoutingSettings')} <Icon name="next" />
              </a>
              <Action primary onClick={() => setOpen(false)}>
                {i18nT('common.action.done')}
              </Action>
            </div>
          </div>
        </Modal>
      </Show>
    </>
  );
}
