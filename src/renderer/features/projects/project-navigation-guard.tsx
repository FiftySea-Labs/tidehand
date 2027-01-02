import { createSignal, onCleanup, Show } from 'solid-js';
import { registerBeforeNavigateGuard } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { Action, Modal } from '../../ui/components';
import type { DraftActions } from './projectDocumentState';

export function createProjectNavigationGuard(fileStageDirty: () => boolean, activeProjectId?: () => string) {
  const { t } = usePreferences();
  const [pendingSwitchAction, setPendingSwitchAction] = createSignal<{ run: () => void; pathChange: boolean }>();
  let draftActions: DraftActions | undefined;
  const [savingSwitch, setSavingSwitch] = createSignal(false);
  function runWithUnsavedGuard(run: () => void, pathChange = false) {
    if (draftActions?.dirty() ?? fileStageDirty()) {
      setPendingSwitchAction({ run, pathChange });
      return;
    }
    run();
  }
  const guardPathChange = (run: () => void) => runWithUnsavedGuard(run, true);

  if (activeProjectId) {
    const unregister = registerBeforeNavigateGuard((targetPath, proceed) => {
      const pid = activeProjectId();
      const cleanTarget = (targetPath.split('?')[0] ?? '').replace(/^#?\/+|\/+$/g, '');
      if (cleanTarget === `projects/${encodeURIComponent(pid)}` || cleanTarget === `projects/${pid}`) return false;
      if (!(draftActions?.dirty() ?? fileStageDirty())) return false;
      setPendingSwitchAction({ run: proceed, pathChange: false });
      return true;
    });
    onCleanup(unregister);
  }

  async function saveBeforeSwitch() {
    const request = pendingSwitchAction();
    const current = draftActions;
    if (!request || !current || savingSwitch()) return;
    setSavingSwitch(true);
    try {
      const saved = await current.save();
      if (request !== pendingSwitchAction() || current !== draftActions) return;
      setPendingSwitchAction(undefined);
      if (saved && !current.dirty()) request.run();
    } finally {
      setSavingSwitch(false);
    }
  }

  function GuardDialog() {
    return (
      <Show when={pendingSwitchAction()}>
        {(action) => (
          <Modal title={t('desktop.projects.unsavedTitle')} onClose={() => setPendingSwitchAction(undefined)}>
            <p>{t('desktop.projects.unsavedDesc')}</p>
            <div class="project-modal-actions">
              <Action onClick={() => setPendingSwitchAction(undefined)}>{t('desktop.projects.unsavedStay')}</Action>
              <Show when={!action().pathChange}>
                <button
                  type="button"
                  disabled={savingSwitch()}
                  class="project-quiet-button"
                  onClick={() => {
                    const request = action();
                    draftActions?.discard();
                    setPendingSwitchAction(undefined);
                    request.run();
                  }}
                >
                  {t('desktop.projects.unsavedDiscard')}
                </button>
              </Show>
              <button
                type="button"
                class="project-neutral-cta"
                disabled={savingSwitch()}
                onClick={() => void saveBeforeSwitch()}
              >
                {action().pathChange ? t('desktop.projects.saveContinue') : t('desktop.projects.unsavedSaveAndLeave')}
              </button>
            </div>
          </Modal>
        )}
      </Show>
    );
  }
  return {
    GuardDialog,
    runWithUnsavedGuard,
    guardPathChange,
    pendingSwitchAction,
    reset: () => setPendingSwitchAction(undefined),
    registerDraftActions: (actions: DraftActions | undefined) => {
      draftActions = actions;
    },
  };
}
