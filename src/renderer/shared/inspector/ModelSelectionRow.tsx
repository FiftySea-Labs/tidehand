import { createSignal, Show } from 'solid-js';
import type { ModelSelection, ObjectRef } from '../../../shared/host';
import { createHostQuery } from '../../app/host';
import { href } from '../../app/navigation';
import { useRemoteContext } from '../../app/remote-context';
import { canConfigureHostModelsForHost } from '../../app/remote-privilege-gates';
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
  readOnly?: boolean;
  embedded?: boolean;
  onSave: (next: ModelSelection | null) => void;
}) {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const [open, setOpen] = createSignal(false);
  const catalog = createHostQuery<ModelDirectory>('models.list');
  const isInteractive = () => !props.archived && !props.readOnly;
  const canOpenRoutingSettings = () => canConfigureHostModelsForHost(remote.activeHost(), remote.canManage());

  const fallbackSelection = () =>
    props.executor.kind === 'bot'
      ? (catalog.data()?.botSelection ?? catalog.data()?.selection)
      : catalog.data()?.selection;

  const routingHref = () =>
    props.executor.kind === 'bot'
      ? href(`settings/models/routes/${props.executor.id}`)
      : href('settings/models/routes');

  const row = () => (
    <button
      type="button"
      class="inspector-group-row"
      disabled={!isInteractive()}
      onClick={() => {
        if (isInteractive()) setOpen(true);
      }}
    >
      <span class="inspector-group-label">
        <Icon name="sparkles" />
        <span>{t('desktop.base.model')}</span>
      </span>
      <span class="inspector-group-pill">
        <span>
          {modelLabel(catalog.data(), props.selection ?? fallbackSelection()) || t('desktop.base.workspaceDefault')}
        </span>
        <Show when={isInteractive()}>
          <Icon name="down" />
        </Show>
      </span>
    </button>
  );

  return (
    <>
      <Show when={!props.embedded} fallback={row()}>
        <section class="detail-section">
          <h3>{t('desktop.base.configure')}</h3>
          <div class="inspector-group">{row()}</div>
        </section>
      </Show>

      <Show when={isInteractive() && open()}>
        <Modal title={t('desktop.bots.modelReasoning')} class="modal-wide" onClose={() => setOpen(false)}>
          <div class="live-stack">
            <ModelPicker
              label={t('desktop.base.model')}
              emptyLabel={t('desktop.base.inheritDefault')}
              selection={props.selection}
              excludeOptInEfforts={props.executor.kind === 'flow'}
              autoOpen
              onChange={(next) => props.onSave(next ?? null)}
            />
            <div class="dialog-footer-actions">
              <Show when={canOpenRoutingSettings()}>
                <a class="text-link" href={routingHref()} onClick={() => setOpen(false)}>
                  {t('desktop.bots.openSmartRoutingSettings')} <Icon name="next" />
                </a>
              </Show>
              <Action primary onClick={() => setOpen(false)}>
                {t('common.action.done')}
              </Action>
            </div>
          </div>
        </Modal>
      </Show>
    </>
  );
}
